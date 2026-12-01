import { createClient } from '@supabase/supabase-js';

// service_role bypasses RLS — used only by trusted server code
export const db = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false, autoRefreshToken: false } }
);