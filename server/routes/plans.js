import { supabase } from '../lib/supabase.js';
import { wrapHandler } from '../lib/asyncHandler.js';

// Public — no auth required. Mounted directly on `app` in index.js,
// BEFORE the global `app.use('/api', requireAuth)` gate, same "ask"
// pattern as domains.js's askHandler — registration ORDER is what keeps
// this public, not its path. Read by both the logged-out marketing page
// (Home.jsx's pricing section) and the signed-in Billing page, so it has
// to work without a session either way.
//
// Only active plans, sorted for display. No pricing is ever hardcoded —
// this table (supabase/schema.sql's landingpage_plans) is the single source of
// truth an admin can edit directly.
export const getPlansHandler = wrapHandler(async (req, res) => {
  const { data, error } = await supabase
    .from('landingpage_plans')
    .select('id, name, price_inr, monthly_credits, includes_seo, sort_order')
    .eq('active', true)
    .order('sort_order', { ascending: true });
  if (error) {
    console.error('Supabase select from landingpage_plans failed:', error);
    return res.status(500).json({ error: error.message });
  }
  res.json({ plans: data || [] });
});
