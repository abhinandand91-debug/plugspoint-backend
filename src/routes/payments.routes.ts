import { Router } from 'express';
import crypto from 'crypto';
import { prisma } from '../lib/prisma';
import { requireAuth } from '../middleware/auth';
import { razorpay, RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET } from '../lib/razorpay';
import { notifyUser } from '../services/notificationService';

export const paymentsRouter = Router();

/**
 * Credits a driver's wallet for a CREATED Payment and marks it PAID.
 * Idempotent: if the payment is already PAID (e.g. the client-side verify
 * call and the async webhook both fire for the same payment), this is a
 * no-op on the second call instead of double-crediting the wallet.
 */
async function creditWalletForPayment(paymentId: string, providerPaymentId: string) {
  const result = await prisma.$transaction(async (tx) => {
    const payment = await tx.payment.findUnique({ where: { id: paymentId } });
    if (!payment || payment.status === 'PAID') return null;

    await tx.payment.update({
      where: { id: paymentId },
      data: { status: 'PAID', providerPaymentId },
    });
    const driverProfile = await tx.driverProfile.update({
      where: { userId: payment.userId },
      data: { walletBalance: { increment: payment.amount } },
    });
    await tx.walletTransaction.create({
      data: { userId: payment.userId, amount: payment.amount, type: 'TOPUP' },
    });
    return { payment, driverProfile };
  });

  if (result) {
    notifyUser(
      result.payment.userId,
      'Wallet topped up',
      `₹${result.payment.amount.toFixed(2)} added via Razorpay. New balance: ₹${result.driverProfile.walletBalance.toFixed(2)}.`,
      { type: 'WALLET_TOPUP' },
    ).catch((err) => console.error('[notifications] razorpay topup notify failed', err));
  }
  return result?.payment ?? (await prisma.payment.findUnique({ where: { id: paymentId } }));
}

// ---------------------------------------------------------------------------
// POST /api/v1/payments/razorpay/order — create a Razorpay order for a wallet
// top-up. The client hands `orderId` + `keyId` to Razorpay's Checkout SDK,
// which returns razorpay_payment_id/order_id/signature on success — those
// go to /verify below. (Not yet called by the Android app — this is the
// backend half of that integration; the FE checkout screen is a follow-up.)
// ---------------------------------------------------------------------------
paymentsRouter.post('/razorpay/order', requireAuth, async (req, res) => {
  if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) {
    return res.status(503).json({ error: 'Razorpay is not configured on this server yet' });
  }

  const { amount } = req.body ?? {};
  if (!amount || amount <= 0) {
    return res.status(400).json({ error: 'A positive amount (in rupees) is required' });
  }

  const userId = req.user!.id;
  const driverProfile = await prisma.driverProfile.findUnique({ where: { userId } });
  if (!driverProfile) {
    return res.status(404).json({ error: 'Only drivers have a wallet to top up' });
  }

  try {
    const order = await razorpay.orders.create({
      amount: Math.round(amount * 100), // paise
      currency: 'INR',
      receipt: `topup_${userId}_${Date.now()}`,
      notes: { userId },
    });

    await prisma.payment.create({
      data: {
        userId,
        providerOrderId: order.id,
        amount,
        currency: 'INR',
        status: 'CREATED',
      },
    });

    res.status(201).json({
      orderId: order.id,
      amount,
      currency: 'INR',
      keyId: RAZORPAY_KEY_ID,
    });
  } catch (err) {
    console.error('[razorpay] order creation failed', err);
    res.status(502).json({ error: 'Could not create Razorpay order' });
  }
});

// ---------------------------------------------------------------------------
// POST /api/v1/payments/razorpay/verify — called by the client right after
// Razorpay Checkout succeeds. Verifies the HMAC signature server-side before
// crediting anything — never trust a client-reported "payment succeeded".
// ---------------------------------------------------------------------------
paymentsRouter.post('/razorpay/verify', requireAuth, async (req, res) => {
  if (!RAZORPAY_KEY_SECRET) {
    return res.status(503).json({ error: 'Razorpay is not configured on this server yet' });
  }

  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body ?? {};
  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    return res.status(400).json({ error: 'razorpay_order_id, razorpay_payment_id and razorpay_signature are required' });
  }

  const payment = await prisma.payment.findUnique({ where: { providerOrderId: razorpay_order_id } });
  if (!payment || payment.userId !== req.user!.id) {
    return res.status(404).json({ error: 'No matching order for this user' });
  }

  const expectedSignature = crypto
    .createHmac('sha256', RAZORPAY_KEY_SECRET)
    .update(`${razorpay_order_id}|${razorpay_payment_id}`)
    .digest('hex');

  const valid =
    expectedSignature.length === razorpay_signature.length &&
    crypto.timingSafeEqual(Buffer.from(expectedSignature), Buffer.from(razorpay_signature));

  if (!valid) {
    await prisma.payment.update({ where: { id: payment.id }, data: { status: 'FAILED' } });
    return res.status(400).json({ status: 'error', message: 'Signature verification failed' });
  }

  await creditWalletForPayment(payment.id, razorpay_payment_id);
  const driverProfile = await prisma.driverProfile.findUnique({ where: { userId: payment.userId } });

  res.json({
    status: 'success',
    userId: payment.userId,
    walletBalance: driverProfile?.walletBalance ?? 0,
    message: `Wallet topped up successfully by ₹${payment.amount.toFixed(2)}.`,
  });
});

// ---------------------------------------------------------------------------
// POST /api/v1/payments/razorpay/webhook — server-to-server confirmation.
// This is the safety net if the client's /verify call never happens (app
// killed mid-payment, network drop right after Checkout closes, etc).
// Configure this URL + a webhook secret in the Razorpay dashboard, subscribed
// to the `payment.captured` event.
// ---------------------------------------------------------------------------
paymentsRouter.post('/razorpay/webhook', async (req, res) => {
  if (!RAZORPAY_WEBHOOK_SECRET) {
    return res.status(503).json({ error: 'Webhook secret not configured' });
  }

  const signature = req.headers['x-razorpay-signature'];
  const rawBody = (req as any).rawBody as Buffer | undefined;
  if (!signature || !rawBody) {
    return res.status(400).json({ error: 'Missing signature or raw body' });
  }

  const expected = crypto.createHmac('sha256', RAZORPAY_WEBHOOK_SECRET).update(rawBody).digest('hex');
  if (expected !== signature) {
    return res.status(400).json({ error: 'Invalid webhook signature' });
  }

  const event = req.body;
  if (event?.event === 'payment.captured') {
    const entity = event.payload?.payment?.entity;
    const orderId = entity?.order_id;
    const paymentId = entity?.id;
    if (orderId && paymentId) {
      const payment = await prisma.payment.findUnique({ where: { providerOrderId: orderId } });
      if (payment) await creditWalletForPayment(payment.id, paymentId);
    }
  }

  res.json({ received: true });
});
