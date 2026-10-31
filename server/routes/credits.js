import { supabase } from '../lib/supabase.js';
import { createRouter } from '../lib/asyncHandler.js';

const router = createRouter();

// GET /api/credits/me — the caller's own balance + current plan, for the
// Billing page and the sidebar credit badge. Two plain queries, merged in
// JS, not a PostgREST embedded join — same "plain queries plus merge"
// convention this codebase already uses elsewhere (e.g. pseoRoutes.js's
// published-pages endpoint) — also sidesteps relying on PostgREST's
// schema-cache having already picked up the lpb_user_plans -> lpb_plans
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
    .from('lpb_user_plans')
    .select('plan_id, status, assigned_at, period_end')
    .eq('user_id', userId)
    .eq('status', 'active')
    .order('assigned_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (planAssignError) {
    console.error('Supabase select from lpb_user_plans failed:', planAssignError);
    return res.status(500).json({ error: planAssignError.message });
  }

  let plan = null;
  if (userPlan) {
    const { data: planRow, error: planError } = await supabase
      .from('lpb_plans')
      .select('id, name, price_inr, monthly_credits, includes_seo')
      .eq('id', userPlan.plan_id)
      .single();
    if (planError) console.error('Supabase select from lpb_plans failed:', planError);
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

export default router;
