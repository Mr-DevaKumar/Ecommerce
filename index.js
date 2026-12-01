import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';

import productsRouter from './routes/products.js';
import authRouter from './routes/auth.js';
import ordersRouter from './routes/orders.js';
import paymentsRouter from './routes/payments.js';
import adminRouter from './routes/admin.js';
import newsletterRouter from './routes/newsletter.js';
import { razorpayWebhook } from './routes/webhook.js';
import { HttpError } from './lib/errors.js';

// ---- fail fast on missing configuration ----
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']) {
  if (!process.env[k]) {
    console.error(`Missing ${k} in server/.env`);
    process.exit(1);
  }
}
if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
  console.warn('⚠️  Razorpay keys not set: checkout is disabled until RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET are added.');
}
if (!process.env.RAZORPAY_WEBHOOK_SECRET) {
  console.warn('⚠️  RAZORPAY_WEBHOOK_SECRET not set: payment webhook is disabled.');
}

const app = express();
app.disable('x-powered-by');
// Set TRUST_PROXY=1 when deployed behind a reverse proxy / host (Render, Nginx...) so rate limits see real client IPs.
if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY) || 1);

app.use(helmet());

const origins = (process.env.CORS_ORIGIN || 'http://localhost:5173').split(',').map((s) => s.trim());
app.use(cors({ origin: origins, credentials: true }));

const limiter = (windowMin, max) =>
  rateLimit({
    windowMs: windowMin * 60 * 1000,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many requests. Please try again shortly.' },
  });

// Webhook needs the RAW body for signature checking, so it is mounted before express.json().
app.post('/api/payments/webhook', express.raw({ type: 'application/json', limit: '200kb' }), razorpayWebhook);

app.use(express.json({ limit: '100kb' }));
app.use('/api', limiter(15, 600));
// Authenticated/personal responses must never be cached by browsers or shared proxies
app.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

// health
app.get('/health', (req, res) => res.json({ ok: true, time: new Date().toISOString() }));

// routes
app.use('/api/products', productsRouter);
app.use('/api/auth', limiter(15, 100), authRouter);
app.use('/api/orders', ordersRouter);
app.use('/api/payments', limiter(15, 40), paymentsRouter);
app.use('/api/admin', adminRouter);
app.use('/api/newsletter', newsletterRouter);

// 404
app.use((req, res) => res.status(404).json({ success: false, message: `Route not found: ${req.method} ${req.path}` }));

// error handler: never leak internal/DB error text to clients
app.use((err, req, res, next) => {
  const isHttp = err instanceof HttpError;
  const status = isHttp ? err.status : err.type === 'entity.too.large' ? 413 : err.type === 'entity.parse.failed' ? 400 : 500;
  if (status === 500) console.error('[ERROR]', err);
  const message = isHttp ? err.message : status === 500 ? 'Something went wrong. Please try again.' : 'Bad request';
  res.status(status).json({ success: false, message });
});

const PORT = Number(process.env.PORT || 5000);

// ✅ Only start the local server if NOT running on Vercel
if (!process.env.VERCEL) {
  app.listen(PORT, () => console.log(`✅ API running on http://localhost:${PORT}`));
}

// ✅ Export the app so Vercel can use it as a serverless function
export default app;
