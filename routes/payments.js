import { Router } from 'express';
import { db } from '../lib/supabase.js';
import { requireAuth } from '../lib/auth.js';
import {
  rzp,
  RAZORPAY_KEY_ID,
  assertRazorpayConfigured,
  verifyRazorpaySignature,
} from '../lib/razorpay.js';
import { computeTotals } from '../lib/pricing.js';
import { badRequest, notFound, HttpError } from '../lib/errors.js';
import { UUID_RE } from '../lib/validate.js';

const r = Router();


function validateAddress(address) {
  if (!address) throw badRequest('Shipping address is required');

  const clean = {
    full_name: String(address.full_name || '').trim(),
    phone: String(address.phone || '').trim(),
    line1: String(address.line1 || '').trim(),
    line2: String(address.line2 || '').trim(),
    city: String(address.city || '').trim(),
    state: String(address.state || '').trim(),
    pincode: String(address.pincode || '').trim(),
  };

  if (Object.values(clean).some((v) => v.length > 120)) throw badRequest('Address fields are too long');
  if (!clean.full_name) throw badRequest('Full name is required');
  if (!/^[6-9]\d{9}$/.test(clean.phone)) throw badRequest('Enter a valid 10-digit mobile number');
  if (!clean.line1) throw badRequest('Address line 1 is required');
  if (!clean.city) throw badRequest('City is required');
  if (!clean.state) throw badRequest('State is required');
  if (!/^\d{6}$/.test(clean.pincode)) throw badRequest('Enter a valid 6-digit pincode');

  return clean;
}

async function buildOrderLines(items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw badRequest('Cart is empty');
  }
  if (items.length > 50) throw badRequest('Too many items in one order');

  // Merge duplicate product ids safely
  const qtyByProduct = new Map();

  for (const item of items) {
    const productId = String(item?.product_id || '');
    const qty = Number(item?.qty);

    if (!UUID_RE.test(productId)) {
      throw badRequest('Invalid product id');
    }

    if (!Number.isInteger(qty) || qty <= 0) {
      throw badRequest('Invalid product quantity');
    }

    qtyByProduct.set(productId, (qtyByProduct.get(productId) || 0) + qty);
  }
  for (const q of qtyByProduct.values()) {
    if (q > 20) throw badRequest('You can order at most 20 units of one product at a time');
  }

  const ids = [...qtyByProduct.keys()];

  const { data: products, error } = await db
    .from('products')
    .select('*')
    .in('id', ids)
    .eq('is_active', true);

  if (error) throw error;

  const productMap = new Map((products || []).map((p) => [p.id, p]));

  const lines = [];
  let subtotal = 0;

  for (const [productId, qty] of qtyByProduct.entries()) {
    const product = productMap.get(productId);

    if (!product) {
      throw badRequest('Product unavailable');
    }

    if (product.stock < qty) {
      throw badRequest(`${product.name}: only ${product.stock} left`);
    }

    const price = Number(product.price);

    lines.push({
      product_id: product.id,
      name: product.name,
      dealer_name: product.dealer_name,
      image_url: product.image_url,
      price,
      qty,
    });

    subtotal += price * qty;
  }

  const totals = computeTotals(subtotal);

  return {
    lines,
    subtotal: totals.subtotal,
    shipping_fee: totals.shipping,
    total: totals.total,
  };
}

// ============================================================
// POST /api/payments/create-order
// Creates internal order + Razorpay order
// ============================================================
r.post('/create-order', requireAuth, async (req, res, next) => {
  try {
    assertRazorpayConfigured();

    const address = validateAddress(req.body.address);
    const { lines, subtotal, shipping_fee, total } = await buildOrderLines(req.body.items);

    const amountInPaise = Math.round(total * 100);

    if (amountInPaise < 100) {
      throw badRequest('Minimum payable amount is ₹1');
    }

    // Abuse guard: a user cannot pile up unpaid orders
    const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const { count: pendingCount } = await db
      .from('orders')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', req.user.id)
      .eq('payment_status', 'pending')
      .gte('created_at', since);
    if ((pendingCount || 0) >= 10) {
      throw new HttpError(429, 'Too many unpaid orders. Please complete or wait before trying again.');
    }

    // 1. Create pending order in our DB
    const { data: order, error: orderError } = await db
      .from('orders')
      .insert({
        user_id: req.user.id,
        items: lines,
        subtotal,
        shipping_fee,
        total,
        status: 'pending',
        payment_status: 'pending',
        address,
      })
      .select()
      .single();

    if (orderError) throw orderError;

    // 2. Create Razorpay order
    let razorpayOrder;

    try {
      razorpayOrder = await rzp.orders.create({
        amount: amountInPaise,
        currency: 'INR',
        receipt: `rcpt_${order.id.replace(/-/g, '').slice(0, 16)}`,
        notes: {
          internal_order_id: order.id,
          user_id: req.user.id,
        },
      });
    } catch (razorpayError) {
      await db
        .from('orders')
        .update({
          payment_status: 'failed',
          status: 'failed',
        })
        .eq('id', order.id);

      throw badRequest(
        razorpayError?.error?.description ||
          razorpayError.message ||
          'Failed to create Razorpay order'
      );
    }

    // 3. Save Razorpay order id
    const { data: updatedOrder, error: updateError } = await db
      .from('orders')
      .update({
        razorpay_order_id: razorpayOrder.id,
      })
      .eq('id', order.id)
      .select()
      .single();

    if (updateError) throw updateError;

    res.json({
      success: true,
      data: {
        orderId: updatedOrder.id,
        razorpayOrderId: razorpayOrder.id,
        amount: razorpayOrder.amount,
        currency: razorpayOrder.currency,
        keyId: RAZORPAY_KEY_ID,
      },
    });
  } catch (e) {
    next(e);
  }
});

// ============================================================
// POST /api/payments/verify
// Verifies Razorpay signature, marks paid, decrements stock
// ============================================================
r.post('/verify', requireAuth, async (req, res, next) => {
  try {
    assertRazorpayConfigured();

    const {
      orderId,
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
    } = req.body;

    if (!orderId || !razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      throw badRequest('Missing payment verification details');
    }
    if (!UUID_RE.test(String(orderId))) throw badRequest('Invalid order id');
    for (const v of [razorpay_order_id, razorpay_payment_id, razorpay_signature]) {
      if (typeof v !== 'string' || v.length > 100) throw badRequest('Invalid payment details');
    }

    const { data: order, error } = await db
      .from('orders')
      .select('*')
      .eq('id', orderId)
      .single();

    if (error || !order) throw notFound('Order not found');

    if (order.user_id !== req.user.id) {
      throw badRequest('Order does not belong to user');
    }

    if (order.razorpay_order_id !== razorpay_order_id) {
      throw badRequest('Razorpay order id mismatch');
    }

    // If frontend retries verification, do not process again
    if (order.payment_status === 'paid') {
      return res.json({ success: true, data: order });
    }

    // 1. Verify HMAC signature
    const validSignature = verifyRazorpaySignature({
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
    });

    if (!validSignature) {
      // only a still-untouched order may be marked failed (never overwrite cancelled/paid/refunded)
      await db
        .from('orders')
        .update({
          payment_status: 'failed',
          status: 'failed',
        })
        .eq('id', order.id)
        .eq('payment_status', 'pending')
        .eq('status', 'pending');

      throw badRequest('Payment signature verification failed');
    }

    // 2. Fetch payment from Razorpay to confirm amount and status
    let payment = await rzp.payments.fetch(razorpay_payment_id);

    if (payment.order_id !== razorpay_order_id) {
      throw badRequest('Payment does not belong to this Razorpay order');
    }

    const expectedAmount = Math.round(Number(order.total) * 100);

    if (Number(payment.amount) !== expectedAmount) {
      throw badRequest('Payment amount mismatch');
    }

    if (payment.currency !== 'INR') {
      throw badRequest('Invalid payment currency');
    }

    // Some accounts use manual capture. If authorized, capture it.
    if (payment.status === 'authorized') {
      try {
        payment = await rzp.payments.capture(
          razorpay_payment_id,
          expectedAmount,
          'INR'
        );
      } catch (captureError) {
        // If already captured by auto-capture, fetch again and continue.
        const freshPayment = await rzp.payments.fetch(razorpay_payment_id);

        if (freshPayment.status !== 'captured') {
          throw badRequest(
            captureError?.error?.description ||
              captureError.message ||
              'Payment capture failed'
          );
        }

        payment = freshPayment;
      }
    }

    if (payment.status !== 'captured') {
      throw badRequest(`Payment is not completed. Current status: ${payment.status}`);
    }

    // 3. Mark paid + decrement stock atomically
    const { data: paidOrder, error: rpcError } = await db.rpc(
      'mark_order_paid_and_decrement_stock',
      {
        p_order_id: order.id,
        p_user_id: req.user.id,
        p_razorpay_order_id: razorpay_order_id,
        p_razorpay_payment_id: razorpay_payment_id,
      }
    );

    if (rpcError) {
      console.error('[verify] could not finalise order', order.id, rpcError.message);
      throw new HttpError(500, 'Your payment was received but we could not finish your order yet. It will update automatically; please check My orders shortly.');
    }

    res.json({
      success: true,
      data: paidOrder,
    });
  } catch (e) {
    next(e);
  }
});

export default r;