import { createClient } from '@supabase/supabase-js';

// Anon-key client, used only for auth (sign up/in/out, session, Google
// OAuth redirect) — never for direct table access. All data access goes
// through the backend API (api.js), which enforces per-user ownership.
export const supabase = createClient(import.meta.env.VITE_SUPABASE_URL, import.meta.env.VITE_SUPABASE_ANON_KEY);
