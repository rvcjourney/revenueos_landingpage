import { supabase } from '../lib/supabase.js';
import { isAdminUser } from '../lib/admin.js';
import { createRouter } from '../lib/asyncHandler.js';
import { grantCredits } from '../lib/credits.js';

const router = createRouter();

// shortcut: lists up to 1000 users and matches by email, case-
// insensitively — this app's user base is small enough that one page
// covers everyone today. Revisit (paginate) once that stops being true.
async function resolveUserIdByEmail(email) {
  const { data, error } = await supabase.auth.admin.listUsers({ page: 1, perPage: 1000 });
  if (error) throw new Error(`Could not look up users: ${error.message}`);
  const match = data.users.find((u) => (u.email || '').toLowerCase() === email.toLowerCase());
  if (!match) throw new Error(`No user found with email "${email}"`);
  return match.id;
}

// GET /api/admin/usage?project_id=&generation_id= — read-only cost/usage
// report over landingpage_usage_events (lib/usage.js's recordUsage() table).
// Admin-only (isAdminUser(), same gate as PSEO's run-scheduler/
// reconcile-mappings, CLAUDE.md §6.5) — this reads cost data across
// whichever project/generation is asked for, with no per-user ownership
// check of its own, same reasoning as those other admin-only endpoints.
// At least one of project_id/generation_id is required — an unscoped full-
// table scan isn't what this endpoint is for.
// Aggregated in JS, not via a Postgres GROUP BY — same "plain queries plus
// merge in JS" convention this codebase already uses elsewhere (e.g.
// pseoRoutes.js's published-pages endpoint) for a result set this small
// (one project/generation's own usage rows).
router.get('/usage', async (req, res) => {
  if (!isAdminUser(req.user.id)) {
    return res.status(403).json({ error: 'Admin access required' });
  }

  const { project_id: projectId, generation_id: generationId } = req.query;
  if (!projectId && !generationId) {
    return res.status(400).json({ error: 'project_id or generation_id is required' });
  }

  let query = supabase.from('landingpage_usage_events').select('*');
  if (projectId) query = query.eq('project_id', projectId);
  if (generationId) query = query.eq('generation_id', generationId);

  const { data: events, error } = await query;
  if (error) {
    console.error('Supabase select from landingpage_usage_events failed:', error);
    return res.status(500).json({ error: error.message });
  }

  const byStep = new Map();
  let grandTotalCost = 0;
  for (const e of events || []) {
    const key = e.step || '(no step)';
    const bucket = byStep.get(key) || {
      step: key,
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheWriteTokens: 0,
      cacheReadTokens: 0,
      images: 0,
      costUsd: 0,
    };
    bucket.calls += 1;
    bucket.inputTokens += e.input_tokens || 0;
    bucket.outputTokens += e.output_tokens || 0;
    bucket.cacheWriteTokens += e.cache_write_tokens || 0;
    bucket.cacheReadTokens += e.cache_read_tokens || 0;
    bucket.images += e.images || 0;
    bucket.costUsd += Number(e.cost_usd) || 0;
    byStep.set(key, bucket);
    grandTotalCost += Number(e.cost_usd) || 0;
  }

  const steps = [...byStep.values()]
    .map((b) => ({ ...b, costUsd: Number(b.costUsd.toFixed(5)) }))
    .sort((a, b) => b.costUsd - a.costUsd);

  res.json({
    projectId: projectId || null,
    generationId: generationId || null,
    totalEvents: events?.length || 0,
    grandTotalCostUsd: Number(grandTotalCost.toFixed(5)),
    steps,
  });
});

// GET /api/admin/plans — every plan, active or not, for the admin's own
// assign-a-plan picker (the public GET /api/plans, server/routes/plans.js,
// only returns active ones — for the marketing/Billing pages).
router.get('/plans', async (req, res) => {
  if (!isAdminUser(req.user.id)) {
    return res.status(403).json({ error: 'Admin access required' });
  }
  const { data, error } = await supabase.from('landingpage_plans').select('*').order('sort_order', { ascending: true });
  if (error) {
    console.error('Supabase select from landingpage_plans failed:', error);
    return res.status(500).json({ error: error.message });
  }
  res.json({ plans: data || [] });
});

// POST /api/admin/plans/assign — body { email, planId }. A REAL wallet
// change (credit_grant, below) — never shadow-logged, regardless of
// lpb_mode, since this is an explicit admin action, not a product-usage
// charge. Keeps plan-assignment HISTORY: always inserts a new
// landingpage_user_plans row rather than updating a prior one in place, so
// re-assigning a user never loses the record of what they had before.
router.post('/plans/assign', async (req, res) => {
  if (!isAdminUser(req.user.id)) {
    return res.status(403).json({ error: 'Admin access required' });
  }
  const { email, planId } = req.body || {};
  if (!email || !planId) {
    return res.status(400).json({ error: 'email and planId are required' });
  }

  const { data: plan, error: planError } = await supabase.from('landingpage_plans').select('*').eq('id', planId).single();
  if (planError || !plan) {
    return res.status(404).json({ error: 'Plan not found' });
  }

  let userId;
  try {
    userId = await resolveUserIdByEmail(email);
  } catch (err) {
    return res.status(404).json({ error: err.message });
  }

  const assignedAt = new Date();
  const periodEnd = new Date(assignedAt);
  periodEnd.setMonth(periodEnd.getMonth() + 1);

  const { data: userPlan, error: insertError } = await supabase
    .from('landingpage_user_plans')
    .insert({
      user_id: userId,
      plan_id: plan.id,
      status: 'active',
      assigned_at: assignedAt.toISOString(),
      period_end: periodEnd.toISOString(),
    })
    .select()
    .single();
  if (insertError) {
    console.error('Supabase insert into landingpage_user_plans failed:', insertError);
    return res.status(500).json({ error: insertError.message });
  }

  try {
    await grantCredits({ userId, credits: plan.monthly_credits, reason: `plan: ${plan.name}`, actorUserId: req.user.id });
  } catch (err) {
    // The plan assignment itself already succeeded and is visible — only
    // the grant failed, so this is reported as a partial failure with the
    // userPlan row attached, not a plain 500 that would read as "nothing
    // happened."
    console.error('credit_grant failed during plan assignment:', err.message);
    return res.status(502).json({ error: `Plan assigned, but granting credits failed: ${err.message}`, userPlan });
  }

  res.json({ ok: true, userPlan, grantedCredits: plan.monthly_credits });
});

export default router;
