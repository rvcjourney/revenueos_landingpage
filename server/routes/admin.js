import { supabase } from '../lib/supabase.js';
import { isAdminUser } from '../lib/admin.js';
import { createRouter } from '../lib/asyncHandler.js';

const router = createRouter();

// GET /api/admin/usage?project_id=&generation_id= — read-only cost/usage
// report over lpb_usage_events (lib/usage.js's recordUsage() table).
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

  let query = supabase.from('lpb_usage_events').select('*');
  if (projectId) query = query.eq('project_id', projectId);
  if (generationId) query = query.eq('generation_id', generationId);

  const { data: events, error } = await query;
  if (error) {
    console.error('Supabase select from lpb_usage_events failed:', error);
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

export default router;
