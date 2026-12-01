import { Router } from 'express';
import { db } from '../lib/supabase.js';
import { requireAuth } from '../lib/auth.js';
import { badRequest } from '../lib/errors.js';

const r = Router();

r.get('/me', requireAuth, async (req, res, next) => {
  try {
    const { data, error } = await db.from('profiles').select('*').eq('id', req.user.id).single();
    if (error) throw error;
    res.json({ success: true, data });
  } catch (e) { next(e); }
});

r.patch('/me', requireAuth, async (req, res, next) => {
  try {
    const { full_name, phone } = req.body;
    if (full_name !== undefined && !full_name.trim()) throw badRequest('Name required');
    if (phone !== undefined && !/^[6-9]\d{9}$/.test(phone)) throw badRequest('Invalid phone');

    const { data, error } = await db
      .from('profiles')
      .update({ full_name, phone })
      .eq('id', req.user.id)
      .select()
      .single();
    if (error) throw error;
    res.json({ success: true, data });
  } catch (e) { next(e); }
});

export default r;