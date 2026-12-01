import Razorpay from 'razorpay';
import crypto from 'node:crypto';
import { HttpError } from './errors.js';

const keyId = process.env.RAZORPAY_KEY_ID;
const keySecret = process.env.RAZORPAY_KEY_SECRET;

export const RAZORPAY_KEY_ID = keyId;

export const rzp =
  keyId && keySecret
    ? new Razorpay({
        key_id: keyId,
        key_secret: keySecret,
      })
    : null;

export function assertRazorpayConfigured() {
  if (!rzp || !keyId || !keySecret) {
    throw new HttpError(
      500,
      'Razorpay is not configured. Add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in server/.env'
    );
  }
}

export function verifyRazorpaySignature({
  razorpay_order_id,
  razorpay_payment_id,
  razorpay_signature,
}) {
  if (!keySecret) return false;
  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) return false;

  const expectedSignature = crypto
    .createHmac('sha256', keySecret)
    .update(`${razorpay_order_id}|${razorpay_payment_id}`)
    .digest('hex');

  try {
    const expected = Buffer.from(expectedSignature, 'hex');
    const received = Buffer.from(String(razorpay_signature), 'hex');

    if (expected.length !== received.length) return false;

    return crypto.timingSafeEqual(expected, received);
  } catch {
    return false;
  }
}