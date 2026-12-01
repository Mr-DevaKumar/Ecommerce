import { Router } from 'express';
import { db } from '../lib/supabase.js';
import { requireAuth } from '../lib/auth.js';
import { notFound, forbidden } from '../lib/errors.js';
import { assertUuid } from '../lib/validate.js';
import { cancelOrder } from '../lib/orderActions.js';

const r = Router();

r.get('/', requireAuth, async (req, res, next) => {
  try {
    const { data, error } = await db
      .from('orders')
      .select('*')
      .eq('user_id', req.user.id)
      .order('created_at', { ascending: false })
      .limit(200);
    if (error) throw error;
    res.json({ success: true, data });
  } catch (e) { next(e); }
});

r.get('/:id', requireAuth, async (req, res, next) => {
  try {
    const id = assertUuid(req.params.id, 'order id');
    const { data, error } = await db.from('orders').select('*').eq('id', id).single();
    if (error || !data) throw notFound('Order not found');
    if (data.user_id !== req.user.id && req.role !== 'admin') throw forbidden();
    res.json({ success: true, data });
  } catch (e) { next(e); }
});

// POST /api/orders/:id/cancel — customer cancels their own order before it ships.
// Paid orders are refunded automatically to the original payment method.
r.post('/:id/cancel', requireAuth, async (req, res, next) => {
  try {
    const id = assertUuid(req.params.id, 'order id');
    const { data: order, error } = await db.from('orders').select('*').eq('id', id).single();
    // same answer for "missing" and "someone else's" so order ids cannot be probed
    if (error || !order || order.user_id !== req.user.id) throw notFound('Order not found');

    if (order.status === 'cancelled') return res.json({ success: true, data: order }); // idempotent
    const updated = await cancelOrder(order);
    res.json({ success: true, data: updated });
  } catch (e) { next(e); }
});

export default r;
