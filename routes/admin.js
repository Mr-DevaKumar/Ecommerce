import { Router } from 'express';
import { db } from '../lib/supabase.js';
import { requireRole } from '../lib/requireRole.js';
import { badRequest, notFound } from '../lib/errors.js';
import { requireAuth } from '../lib/auth.js';
import { parseProduct, assertUuid, safeSearchTerm } from '../lib/validate.js';
import { cancelOrder } from '../lib/orderActions.js';

const r = Router();

// All admin routes require admin role
r.use(requireAuth);
r.use(requireRole('admin'));
// ---------- dashboard stats ----------
r.get('/stats', async (req, res, next) => {
  try {
    const [{ count: orders }, { count: customers }, { count: products }, { data: paid }] = await Promise.all([
      db.from('orders').select('*', { count: 'exact', head: true }),
      db.from('profiles').select('*', { count: 'exact', head: true }).eq('role', 'customer'),
      db.from('products').select('*', { count: 'exact', head: true }),
      db.from('orders').select('total').eq('payment_status', 'paid'), // refunded orders are excluded automatically
    ]);
    const revenue = (paid || []).reduce((s, o) => s + Number(o.total), 0);
    const { count: needsReview } = await db.from('orders').select('id', { count: 'exact', head: true }).eq('needs_review', true);
    const { data: lowStock } = await db.from('products').select('*').lte('stock', 5).order('stock').limit(5);
    const { data: recent } = await db.from('orders').select('*').order('created_at', { ascending: false }).limit(5);
    const ids = [...new Set((recent || []).map((o) => o.user_id))];
    const { data: profs } = ids.length ? await db.from('profiles').select('id,full_name,email').in('id', ids) : { data: [] };
    const byId = Object.fromEntries((profs || []).map((p) => [p.id, p]));
    const recentOrders = (recent || []).map((o) => ({ ...o, customer: byId[o.user_id] || null }));

    res.json({ success: true, data: { revenue, orders, customers, products, needsReview: needsReview || 0, lowStock: lowStock || [], recentOrders } });
  } catch (e) { next(e); }
});

// ---------- products ----------
r.get('/products', async (req, res, next) => {
  try {
    const { data, error, count } = await db.from('products').select('*', { count: 'exact' }).order('created_at', { ascending: false });
    if (error) throw error;
    res.json({ success: true, data: { items: data, total: count } });
  } catch (e) { next(e); }
});

function mapDbError(error) {
  if (error?.code === '23505') return badRequest('A product with this slug already exists');
  return error;
}

r.get('/products/:id', async (req, res, next) => {
  try {
    const id = assertUuid(req.params.id, 'product id');
    const { data, error } = await db.from('products').select('*').eq('id', id).single();
    if (error || !data) throw notFound('Product not found');
    res.json({ success: true, data });
  } catch (e) { next(e); }
});

r.post('/products', async (req, res, next) => {
  try {
    const payload = parseProduct(req.body);
    const { data, error } = await db.from('products').insert(payload).select().single();
    if (error) throw mapDbError(error);
    res.json({ success: true, data });
  } catch (e) { next(e); }
});

r.patch('/products/:id', async (req, res, next) => {
  try {
    const id = assertUuid(req.params.id, 'product id');
    const payload = parseProduct(req.body, { partial: true });

    // changing only price OR only mrp: validate the pair against what is stored
    if ((payload.price !== undefined) !== (payload.mrp !== undefined)) {
      const { data: cur } = await db.from('products').select('price,mrp').eq('id', id).single();
      if (!cur) throw notFound('Product not found');
      const price = payload.price ?? Number(cur.price);
      const mrp = payload.mrp ?? Number(cur.mrp);
      if (mrp < price) throw badRequest('MRP cannot be less than the selling price');
    }

    const { data, error } = await db.from('products').update(payload).eq('id', id).select().single();
    if (error?.code === 'PGRST116' || (!error && !data)) throw notFound('Product not found');
    if (error) throw mapDbError(error);
    res.json({ success: true, data });
  } catch (e) { next(e); }
});

r.delete('/products/:id', async (req, res, next) => {
  try {
    const id = assertUuid(req.params.id, 'product id');
    const { error } = await db.from('products').delete().eq('id', id);
    if (error) throw error;
    res.json({ success: true, data: { id } });
  } catch (e) { next(e); }
});

// ---------- orders ----------
r.get('/orders', async (req, res, next) => {
  try {
    let q = db.from('orders').select('*').order('created_at', { ascending: false }).limit(500);
    if (typeof req.query.status === 'string' && req.query.status) q = q.eq('status', req.query.status.slice(0, 20));
    const { data, error } = await q;
    if (error) throw error;
    // attach customer info
    const userIds = [...new Set(data.map((o) => o.user_id))];
    const { data: profiles } = userIds.length ? await db.from('profiles').select('id,full_name,email,phone').in('id', userIds) : { data: [] };
    const byId = Object.fromEntries((profiles || []).map((p) => [p.id, p]));
    const withCustomer = data.map((o) => ({ ...o, customer: byId[o.user_id] || null }));
    res.json({ success: true, data: withCustomer });
  } catch (e) { next(e); }
});

r.patch('/orders/:id/status', async (req, res, next) => {
  try {
    const { status } = req.body;
    // 'paid' is deliberately not settable here: only a verified Razorpay payment can mark an order paid.
    const allowed = ['processing', 'shipped', 'delivered', 'cancelled'];
    if (!allowed.includes(status)) throw badRequest('Invalid status');
    const id = assertUuid(req.params.id, 'order id');
    const { data: current } = await db.from('orders').select('*').eq('id', id).single();
    if (!current) throw notFound('Order not found');

    // Cancelling refunds a paid order via Razorpay and restores its stock
    if (status === 'cancelled') {
      const updated = await cancelOrder(current, { admin: true });
      return res.json({ success: true, data: updated });
    }

    if (current.payment_status !== 'paid') throw badRequest('Only paid orders can be processed, shipped or delivered');
    if (current.status === 'cancelled') throw badRequest('This order is cancelled');
    const rank = { paid: 1, processing: 2, shipped: 3, delivered: 4 };
    if ((rank[status] || 0) < (rank[current.status] || 0)) throw badRequest('An order cannot move backwards');

    const { data, error } = await db.from('orders').update({ status, needs_review: false }).eq('id', id).select().single();
    if (error || !data) throw notFound('Order not found');
    res.json({ success: true, data });
  } catch (e) { next(e); }
});

// ---------- customers ----------
r.get('/customers', async (req, res, next) => {
  try {
    let q = db.from('profiles').select('*').eq('role', 'customer').order('created_at', { ascending: false }).limit(500);
    const search = safeSearchTerm(req.query.search);
    if (search) q = q.or(`full_name.ilike.%${search}%,email.ilike.%${search}%,phone.ilike.%${search}%`);
    const { data: customers, error } = await q;
    if (error) throw error;

    // aggregate orders per customer
    const ids = customers.map((c) => c.id);
    const { data: orders } = ids.length ? await db.from('orders').select('user_id,total,payment_status').in('user_id', ids).eq('payment_status', 'paid') : { data: [] };
    const agg = {};
    (orders || []).forEach((o) => {
      agg[o.user_id] = agg[o.user_id] || { count: 0, spent: 0 };
      agg[o.user_id].count += 1;
      agg[o.user_id].spent += Number(o.total);
    });
    const rows = customers.map((c) => ({
      ...c,
      orders_count: agg[c.id]?.count || 0,
      total_spent: agg[c.id]?.spent || 0,
    }));
    res.json({ success: true, data: rows });
  } catch (e) { next(e); }
});

r.get('/customers/:id', async (req, res, next) => {
  try {
    assertUuid(req.params.id, 'customer id');
    const { data: customer, error } = await db.from('profiles').select('*').eq('id', req.params.id).eq('role', 'customer').single();
    if (error || !customer) throw notFound('Customer not found');
    const { data: orders } = await db.from('orders').select('*').eq('user_id', req.params.id).order('created_at', { ascending: false });
    res.json({ success: true, data: { ...customer, orders: orders || [] } });
  } catch (e) { next(e); }
});

export default r;