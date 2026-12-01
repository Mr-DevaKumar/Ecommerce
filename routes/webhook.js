import crypto from 'node:crypto';
import { db } from '../lib/supabase.js';

// POST /api/payments/webhook   (mounted with express.raw in index.js)
//
// Safety net for the case where the customer pays but closes the browser
// before /payments/verify runs. Razorpay calls this endpoint server-to-server;
// the request is trusted ONLY if its HMAC matches RAZORPAY_WEBHOOK_SECRET.
// Configure in Razorpay Dashboard -> Settings -> Webhooks, events:
//   payment.captured, order.paid
export async function razorpayWebhook(req, res) {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret) return res.status(503).json({ success: false, message: 'Webhook not configured' });

  const raw = req.body; // Buffer (express.raw)
  const signature = String(req.headers['x-razorpay-signature'] || '');
  if (!Buffer.isBuffer(raw) || !signature) return res.status(400).json({ success: false });

  const expected = crypto.createHmac('sha256', secret).update(raw).digest();
  let received;
  try { received = Buffer.from(signature, 'hex'); } catch { received = Buffer.alloc(0); }
  if (received.length !== expected.length || !crypto.timingSafeEqual(expected, received)) {
    return res.status(400).json({ success: false, message: 'Invalid signature' });
  }

  let event;
  try { event = JSON.parse(raw.toString('utf8')); } catch { return res.status(400).json({ success: false }); }

  if (event.event !== 'payment.captured' && event.event !== 'order.paid') {
    return res.json({ success: true, ignored: true });
  }

  try {
    const payment = event.payload?.payment?.entity;
    if (!payment?.id || !payment?.order_id) return res.json({ success: true, ignored: true });

    const { data: order } = await db
      .from('orders')
      .select('*')
      .eq('razorpay_order_id', payment.order_id)
      .maybeSingle();

    // Unknown order, or already handled by /verify: acknowledge so Razorpay stops retrying.
    if (!order || order.payment_status === 'paid') return res.json({ success: true });

    const expectedAmount = Math.round(Number(order.total) * 100);
    if (payment.status !== 'captured' || payment.currency !== 'INR' || Number(payment.amount) !== expectedAmount) {
      console.warn('[webhook] mismatch for order', order.id);
      return res.json({ success: true, ignored: true });
    }

    const { error } = await db.rpc('mark_order_paid_and_decrement_stock', {
      p_order_id: order.id,
      p_user_id: order.user_id,
      p_razorpay_order_id: payment.order_id,
      p_razorpay_payment_id: payment.id,
    });

    if (error) {
      // /verify may have won the race; re-check before asking Razorpay to retry.
      const { data: fresh } = await db.from('orders').select('payment_status').eq('id', order.id).single();
      if (fresh?.payment_status !== 'paid') {
        console.error('[webhook] could not finalise order', order.id, error.message);
        return res.status(500).json({ success: false });
      }
    }
    res.json({ success: true });
  } catch (e) {
    console.error('[webhook] error', e);
    res.status(500).json({ success: false });
  }
}
