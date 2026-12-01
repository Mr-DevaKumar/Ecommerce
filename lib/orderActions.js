import { db } from './supabase.js';
import { rzp, assertRazorpayConfigured } from './razorpay.js';
import { HttpError, badRequest } from './errors.js';

// An order can be cancelled until it has been shipped.
const CANCELLABLE = new Set(['pending', 'paid', 'processing']);

/**
 * Cancel an order, refund it through Razorpay if it was paid, and put its stock back.
 * Safe to retry: the refund step tolerates "already refunded" and the SQL function is idempotent.
 *
 * `admin: true` additionally lets staff refund an order that was cancelled by the customer
 * but whose payment arrived late (flagged `needs_review`).
 */
export async function cancelOrder(order, { admin = false } = {}) {
  const lateRefund = admin && order.status === 'cancelled' && order.payment_status === 'paid';
  if (!CANCELLABLE.has(order.status) && !lateRefund) {
    throw badRequest(
      order.status === 'cancelled'
        ? 'This order is already cancelled'
        : 'This order has already been shipped and can no longer be cancelled'
    );
  }

  let newPaymentStatus = null;
  let refundId = null;

  if (order.payment_status === 'paid') {
    assertRazorpayConfigured();
    if (!order.razorpay_payment_id) throw badRequest('No payment is recorded for this order');
    try {
      // no amount => full refund
      const refund = await rzp.payments.refund(order.razorpay_payment_id, {
        speed: 'normal',
        notes: { order_id: order.id, reason: 'order_cancelled' },
      });
      refundId = refund?.id || null;
    } catch (err) {
      const desc = err?.error?.description || err?.message || 'unknown error';
      if (!/already.*refund|fully refunded/i.test(desc)) {
        throw new HttpError(502, `The refund could not be processed (${desc}). The order was not changed.`);
      }
    }
    newPaymentStatus = 'refunded';
  }

  const { data, error } = await db.rpc('cancel_order_restore_stock', {
    p_order_id: order.id,
    p_payment_status: newPaymentStatus,
  });
  if (error) throw error;
  if (refundId) await db.from('orders').update({ refund_id: refundId }).eq('id', order.id);
  return data;
}
