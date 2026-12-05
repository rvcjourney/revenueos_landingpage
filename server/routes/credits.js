import { supabase } from '../lib/supabase.js';
import { createRouter } from '../lib/asyncHandler.js';

const router = createRouter();

// GET /api/credits/me — the caller's own balance + current plan, for the
// Billing page and the sidebar credit badge. Two plain queries, merged in
// JS, not a PostgREST embedded join — same "plain queries plus merge"
// convention this codebase already uses elsewhere (e.g. pseoRoutes.js's
// published-pages endpoint) — also sidesteps relying on PostgREST's
// schema-cache having already picked up the landingpage_user_plans -> landingpage_plans
// foreign key right after a fresh migration.
router.get('/me', async (req, res) => {
  const userId = req.user.id;

  const { data: account, error: accountError } = await supabase
    .from('lpb_credit_accounts')
    .select('balance, reserved')
    .eq('user_id', userId)
    .maybeSingle();
  if (accountError) {
    console.error('Supabase select from lpb_credit_accounts failed:', accountError);
    return res.status(500).json({ error: accountError.message });
  }

  // No account row yet is the normal case for most users today (this
  // wallet is shared with QuickSEO; an LPB user has no row until their
  // first charge or an admin grant creates one) — 0/0, not an error.
  const balance = Number(account?.balance) || 0;
  const reserved = Number(account?.reserved) || 0;

  const { data: userPlan, error: planAssignError } = await supabase
    .from('landingpage_user_plans')
    .select('plan_id, status, assigned_at, period_end')
    .eq('user_id', userId)
    .eq('status', 'active')
    .order('assigned_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (planAssignError) {
    console.error('Supabase select from landingpage_user_plans failed:', planAssignError);
    return res.status(500).json({ error: planAssignError.message });
  }

  let plan = null;
  if (userPlan) {
    const { data: planRow, error: planError } = await supabase
      .from('landingpage_plans')
      .select('id, name, price_inr, monthly_credits, includes_seo')
      .eq('id', userPlan.plan_id)
      .single();
    if (planError) console.error('Supabase select from landingpage_plans failed:', planError);
    plan = planRow || null;
  }

  res.json({
    balance,
    reserved,
    available: balance - reserved,
    plan,
    periodEnd: userPlan?.period_end || null,
  });
});

// GET /api/credits/packs — the shared top-up packs (lpb_credit_packs,
// pre-existing, created by QuickSEO, never written to from here). No
// payment gateway yet (CLAUDE.md's standing note) — the Billing page
// shows these with a "Coming soon" button, this just needs the catalog.
router.get('/packs', async (req, res) => {
  const { data, error } = await supabase
    .from('lpb_credit_packs')
    .select('id, name, price_inr, bonus_credits, validity_months, sort_order')
    .eq('active', true)
    .order('sort_order', { ascending: true });
  if (error) {
    console.error('Supabase select from lpb_credit_packs failed:', error);
    return res.status(500).json({ error: error.message });
  }
  res.json({ packs: data || [] });
});

export default router;
