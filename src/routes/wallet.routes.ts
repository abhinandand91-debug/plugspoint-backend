import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { requireAuth } from '../middleware/auth';
import { notifyUser } from '../services/notificationService';

export const walletRouter = Router();

walletRouter.use(requireAuth);

// ---------------------------------------------------------------------------
// GET /api/v1/wallet/transactions — the authenticated user's real wallet
// ledger (TOPUP / BOOKING_CHARGE / REFUND rows), newest first. This data has
// always been written to the DB by /topup and the booking routes -- there
// was just no way to read it back, so the FE kept its own separate,
// device-local copy in SharedPreferences that could drift from what actually
// happened server-side (e.g. it never saw BOOKING_CHARGE or REFUND rows at
// all, only topups made from that specific device).
// ---------------------------------------------------------------------------
walletRouter.get('/transactions', async (req, res) => {
  const userId = req.user!.id;

  const transactions = await prisma.walletTransaction.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
  });

  res.json(
    transactions.map((t) => ({
      id: t.id,
      amount: t.amount,
      type: t.type,
      bookingId: t.bookingId,
      createdAt: t.createdAt.toISOString(),
    })),
  );
});

// POST /api/v1/wallet/topup
walletRouter.post('/topup', async (req, res) => {
  const { userId, amount } = req.body ?? {};

  if (!userId || !amount || amount <= 0) {
    return res.status(400).json({ status: 'error', message: 'userId and a positive amount are required' });
  }
  if (userId !== req.user!.id) {
    return res.status(403).json({ status: 'error', message: 'Cannot top up another user\'s wallet' });
  }

  const driverProfile = await prisma.driverProfile.findUnique({ where: { userId } });
  if (!driverProfile) {
    return res.status(404).json({ status: 'error', message: 'Driver profile not found' });
  }

  const updated = await prisma.driverProfile.update({
    where: { userId },
    data: { walletBalance: { increment: amount } },
  });

  await prisma.walletTransaction.create({
    data: { userId, amount, type: 'TOPUP' },
  });

  notifyUser(userId, 'Wallet topped up', `₹${amount.toFixed(2)} added. New balance: ₹${updated.walletBalance.toFixed(2)}.`, {
    type: 'WALLET_TOPUP',
  }).catch((err) => console.error('[notifications] topup notify failed', err));

  res.json({
    status: 'success',
    userId,
    walletBalance: updated.walletBalance,
    message: `Wallet topped up successfully by ₹${amount.toFixed(2)}.`,
  });
});
