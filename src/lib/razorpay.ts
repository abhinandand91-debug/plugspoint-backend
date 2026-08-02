import Razorpay from 'razorpay';

const keyId = process.env.RAZORPAY_KEY_ID ?? '';
const keySecret = process.env.RAZORPAY_KEY_SECRET ?? '';

if (!keyId || !keySecret) {
  // eslint-disable-next-line no-console
  console.warn(
    '[razorpay] RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET are not set — /api/v1/payments routes will fail until you add your test keys to .env',
  );
}

export const razorpay = new Razorpay({ key_id: keyId, key_secret: keySecret });
export const RAZORPAY_KEY_ID = keyId;
export const RAZORPAY_KEY_SECRET = keySecret;
export const RAZORPAY_WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET ?? '';
