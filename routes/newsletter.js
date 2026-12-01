import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { db } from '../lib/supabase.js';
import { badRequest } from '../lib/errors.js';

const r = Router();

// strict limit: this endpoint is public and writes to the database
const limiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many attempts. Please try again later.' },
});

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// POST /api/newsletter  { email }
r.post('/', limiter, async (req, res, next) => {
  try {
    const email = String(req.body?.email ?? '').trim().toLowerCase();
    if (email.length > 254 || !EMAIL_RE.test(email)) throw badRequest('Please enter a valid email address');

    const { error } = await db.from('newsletter_subscribers').insert({ email });
    // 23505 = already subscribed: answer the same way so emails cannot be probed
    if (error && error.code !== '23505') {
      console.error('[newsletter]', error.message);
      throw badRequest('Subscription is temporarily unavailable. Please try again later.');
    }
    res.json({ success: true, data: { subscribed: true } });
  } catch (e) { next(e); }
});

export default r;
