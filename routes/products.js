import { Router } from 'express';
import { db } from '../lib/supabase.js';
import { notFound } from '../lib/errors.js';
import { safeSearchTerm, UUID_RE } from '../lib/validate.js';

const r = Router();

// ============================================================
// GET /api/products
// Query params: search, category, sort, page, limit
// ============================================================
r.get('/', async (req, res, next) => {
  try {
    const { search, category, sort = 'newest', page = '1', limit = '12' } = req.query;

    let q = db.from('products').select('*', { count: 'exact' }).eq('is_active', true);

    const term = safeSearchTerm(search);
    if (term) {
      q = q.or(
        `name.ilike.%${term}%,description.ilike.%${term}%,category.ilike.%${term}%,dealer_name.ilike.%${term}%`
      );
    }
    if (category && typeof category === 'string' && category.length <= 60) {
      q = q.eq('category', category);
    }

    const maxPrice = Number(req.query.max_price);
    if (Number.isFinite(maxPrice) && maxPrice > 0) q = q.lte('price', maxPrice);
    // needs the `on_sale` column from supabase/002_sale_and_newsletter.sql
    if (req.query.sale === '1') q = q.eq('on_sale', true);

    // ✅ FIXED: parse sort into column + direction
    const sortConfig = {
      newest:     { column: 'created_at', ascending: false },
      price_asc:  { column: 'price',      ascending: true  },
      price_desc: { column: 'price',      ascending: false },
      name:       { column: 'name',       ascending: true  },
    };
    const { column, ascending } = Object.hasOwn(sortConfig, String(sort)) ? sortConfig[String(sort)] : sortConfig.newest;
    q = q.order(column, { ascending });

    const p = Math.max(1, Math.floor(Number(page)) || 1);
    const l = Math.min(50, Math.max(1, Math.floor(Number(limit)) || 12));
    q = q.range((p - 1) * l, p * l - 1);

    const { data, error, count } = await q;
    if (error) throw error;

    res.json({
      success: true,
      data: {
        items: data,
        total: count,
        page: p,
        pages: Math.max(1, Math.ceil(count / l)),
      },
    });
  } catch (e) {
    next(e);
  }
});

// ============================================================
// GET /api/products/categories
// ============================================================
r.get('/categories', async (req, res, next) => {
  try {
    const { data, error } = await db
      .from('products')
      .select('category')
      .eq('is_active', true);

    if (error) throw error;

    const cats = [...new Set(data.map((r) => r.category))].sort();
    res.json({ success: true, data: cats });
  } catch (e) {
    next(e);
  }
});

// ============================================================
// GET /api/products/dealers  — distinct dealer names (brand strip)
// ============================================================
r.get('/dealers', async (req, res, next) => {
  try {
    const { data, error } = await db.from('products').select('dealer_name').eq('is_active', true);
    if (error) throw error;
    const names = [...new Set((data || []).map((x) => x.dealer_name).filter(Boolean))].sort();
    res.json({ success: true, data: names });
  } catch (e) { next(e); }
});

// ============================================================
// GET /api/products/by-ids?ids=a,b,c  — fresh price/stock for cart items
// ============================================================
r.get('/by-ids', async (req, res, next) => {
  try {
    const ids = String(req.query.ids || '').split(',').map((s) => s.trim()).filter((s) => UUID_RE.test(s)).slice(0, 30);
    if (!ids.length) return res.json({ success: true, data: [] });
    const { data, error } = await db
      .from('products')
      .select('id,name,price,mrp,stock,image_url,dealer_name,category')
      .in('id', ids)
      .eq('is_active', true);
    if (error) throw error;
    res.json({ success: true, data: data || [] });
  } catch (e) { next(e); }
});

// ============================================================
// GET /api/products/:id
// :id can be UUID or slug
// ============================================================
r.get('/:id', async (req, res, next) => {
  try {
    const { id } = req.params;
    if (id.length > 150) throw notFound('Product not found');
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
    const col = isUuid ? 'id' : 'slug';

    const { data, error } = await db
      .from('products')
      .select('*')
      .eq(col, id)
      .eq('is_active', true)
      .single();

    if (error || !data) throw notFound('Product not found');

    res.json({ success: true, data });
  } catch (e) {
    next(e);
  }
});

export default r;