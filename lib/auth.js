import { db } from './supabase.js';
import { unauthorized } from './errors.js';

// Verifies the Supabase JWT, looks up the profile, attaches req.user and req.role
export async function requireAuth(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) throw unauthorized();

    const { data, error } = await db.auth.getUser(token);
    if (error || !data?.user) throw unauthorized('Invalid or expired token');

    const { data: profile, error: pErr } = await db
      .from('profiles')
      .select('*')
      .eq('id', data.user.id)
      .single();

    if (pErr || !profile) throw unauthorized('Profile not found. Please sign up again.');

    req.user = { id: profile.id, email: profile.email };
    req.role = profile.role;
    req.profile = profile;
    next();
  } catch (e) {
    next(e);
  }
}

// Optional auth — attaches user if token present, otherwise continues
export async function optionalAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return next();
  try {
    const { data } = await db.auth.getUser(token);
    if (data?.user) {
      const { data: profile } = await db.from('profiles').select('*').eq('id', data.user.id).single();
      if (profile) {
        req.user = { id: profile.id, email: profile.email };
        req.role = profile.role;
        req.profile = profile;
      }
    }
  } catch { /* ignore */ }
  next();
}