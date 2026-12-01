import { badRequest } from './errors.js';

export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function assertUuid(value, label = 'id') {
  if (!UUID_RE.test(String(value))) throw badRequest(`Invalid ${label}`);
  return String(value);
}

// ---------------------------------------------------------------
// Google Drive image links
// Admin pastes a share link such as
//   https://drive.google.com/file/d/<ID>/view?usp=sharing
//   https://drive.google.com/open?id=<ID>
// We store a direct, embeddable thumbnail URL. The file must be shared
// as "Anyone with the link can view".
// Only Drive hosts are accepted, so product images can never point at
// arbitrary third-party servers (tracking pixels, javascript:, etc.).
// ---------------------------------------------------------------
const DRIVE_HOSTS = new Set(['drive.google.com', 'docs.google.com']);
const DRIVE_ID_RE = /^[A-Za-z0-9_-]{10,}$/;

export function normalizeDriveImageUrl(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return null;

  let u;
  try {
    u = new URL(raw);
  } catch {
    throw badRequest('Image link is not a valid URL');
  }
  if (u.protocol !== 'https:' || !DRIVE_HOSTS.has(u.hostname)) {
    throw badRequest('Image must be a Google Drive link (https://drive.google.com/...)');
  }

  const id = u.pathname.match(/\/d\/([A-Za-z0-9_-]+)/)?.[1] || u.searchParams.get('id');
  if (!id || !DRIVE_ID_RE.test(id)) {
    throw badRequest('Could not find a file id in that Drive link. Share the image file (not a folder) and paste its link.');
  }
  return `https://drive.google.com/thumbnail?id=${id}&sz=w1000`;
}

// ---------------------------------------------------------------
// Product payload: whitelist + validate. Never pass req.body straight
// to the database.
// ---------------------------------------------------------------
function str(v, label, { min = 0, max }) {
  const s = String(v ?? '').trim();
  if (s.length < min) throw badRequest(`${label} is required`);
  if (s.length > max) throw badRequest(`${label} must be at most ${max} characters`);
  return s;
}

function slugify(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 120);
}

export function parseProduct(body, { partial = false } = {}) {
  const b = body && typeof body === 'object' ? body : {};
  const has = (k) => b[k] !== undefined;
  const need = (k) => !partial || has(k);
  const out = {};

  if (need('name')) out.name = str(b.name, 'Name', { min: 1, max: 150 });

  if (has('slug') || (!partial && b.name)) {
    const slug = slugify(b.slug || b.name);
    if (!slug) throw badRequest('Slug is invalid');
    out.slug = slug;
  }

  if (need('dealer_name')) out.dealer_name = str(b.dealer_name, 'Dealer name', { min: 1, max: 100 });
  if (has('description')) out.description = str(b.description, 'Description', { max: 5000 });
  if (has('category') || !partial) out.category = str(b.category || 'General', 'Category', { min: 1, max: 60 });

  if (need('price')) {
    const price = Number(b.price);
    if (!Number.isFinite(price) || price <= 0 || price > 10_000_000) throw badRequest('Price must be greater than 0');
    out.price = Math.round(price * 100) / 100;
  }
  if (has('mrp') || !partial) {
    const mrp = Number(b.mrp || b.price);
    if (!Number.isFinite(mrp) || mrp <= 0 || mrp > 10_000_000) throw badRequest('MRP is invalid');
    out.mrp = Math.round(mrp * 100) / 100;
  }
  if (out.price !== undefined && out.mrp !== undefined && out.mrp < out.price) {
    throw badRequest('MRP cannot be less than selling price');
  }

  if (need('stock')) {
    const stock = Number(b.stock ?? 0);
    if (!Number.isInteger(stock) || stock < 0 || stock > 1_000_000) throw badRequest('Stock must be a whole number, 0 or more');
    out.stock = stock;
  }

  if (has('image_url')) out.image_url = normalizeDriveImageUrl(b.image_url);
  if (has('is_active')) out.is_active = b.is_active === true;
  else if (!partial) out.is_active = true;

  if (partial && Object.keys(out).length === 0) throw badRequest('Nothing to update');
  return out;
}

// Strip characters that have meaning inside a PostgREST `.or()` filter
// (commas, parentheses, dots-as-operators, wildcards, quotes, backslashes).
export function safeSearchTerm(input) {
  return String(input ?? '')
    .slice(0, 80)
    .replace(/[^\p{L}\p{N} \-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
