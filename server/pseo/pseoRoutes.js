import { Router } from 'express';
import { supabase } from '../lib/supabase.js';
import { generatePlan } from './plannerAgent.js';
import { readSiteProfile } from './readSite.js';
import { researchCompetitors } from './competitorResearch.js';
import { planPage } from './pagePlanner.js';
import { writePageContent } from './contentWriter.js';
import { renderPageTsx } from './renderPage.js';

const router = Router();

const ENTRY_STATUSES = ['pending', 'approved', 'scheduled', 'published'];
// Only these are user-editable via PATCH — plan_id/project_id/user_id/id/
// created_at/scheduled_date/live_url/page_path are either identity columns
// or owned by a later phase (scheduler/publish) that doesn't exist yet.
const ENTRY_EDITABLE_FIELDS = ['keyword', 'topic', 'page_type', 'seo_notes', 'geo_notes', 'aeo_notes', 'status'];

// POST /api/pseo/plans — body { projectId }
// Generates the next monthly PSEO plan for a project: pulls stored company
// context + prior months' keywords, calls the planner agent, and persists
// one lpb_pseo_plans row plus its lpb_pseo_entries rows. Phase 1 scaffold
// only — no scheduling/publish logic here yet, see CLAUDE.md §14.
router.post('/plans', async (req, res) => {
  const { projectId } = req.body;
  // DIAGNOSTIC (temporary — see the PSEO-hang investigation): confirms the
  // request is even reaching this handler at all, and with what identity.
  console.log(`[pseo:plans] request received — projectId=${projectId} userId=${req.user?.id}`);

  try {
    if (!projectId) return res.status(400).json({ error: 'projectId is required' });

    // Scoped to the caller's own project — an id belonging to another user
    // 404s exactly like a nonexistent one, same convention as generate.js's
    // update-mode project lookup.
    const { data: project, error: projectError } = await supabase
      .from('lpb_projects')
      .select('*')
      .eq('id', projectId)
      .eq('user_id', req.user.id)
      .single();
    console.log(
      `[pseo:plans] project ownership check — found=${!!project} error=${projectError?.message || 'none'}`
    );
    if (projectError || !project) {
      return res.status(404).json({ error: 'project not found' });
    }

    // company_data/scraped_text live on lpb_generations, not lpb_projects —
    // pull them from this project's most recent generation, the same
    // plain-queries-plus-merge pattern projects.js already uses for
    // stage/thumbnail. Not scoped to mode="new" specifically — an update-mode
    // generation's company_data (raw free text) is still better context than
    // nothing if that's all that exists for this project.
    const { data: latestGeneration } = await supabase
      .from('lpb_generations')
      .select('company_data, scraped_text')
      .eq('project_id', projectId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    const { data: latestPlan, error: latestPlanError } = await supabase
      .from('lpb_pseo_plans')
      .select('month_index')
      .eq('project_id', projectId)
      .order('month_index', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (latestPlanError) {
      console.error('Supabase select from lpb_pseo_plans failed:', latestPlanError);
      return res.status(500).json({ error: latestPlanError.message });
    }
    const monthIndex = (latestPlan?.month_index || 0) + 1;

    // Only meaningful from month 2 onward, but harmless (and simpler) to always
    // fetch — reads state fresh from the DB rather than trusting anything held
    // in memory across requests.
    const { data: priorEntries, error: priorEntriesError } = await supabase
      .from('lpb_pseo_entries')
      .select('keyword')
      .eq('project_id', projectId);
    if (priorEntriesError) {
      console.error('Supabase select from lpb_pseo_entries failed:', priorEntriesError);
      return res.status(500).json({ error: priorEntriesError.message });
    }
    const existingKeywords = (priorEntries || []).map((e) => e.keyword).filter(Boolean);

    let entries;
    try {
      console.log(
        `[pseo:plans] calling generatePlan — monthIndex=${monthIndex} existingKeywords=${existingKeywords.length}`
      );
      entries = await generatePlan(
        {
          company_name: project.company_name,
          live_url: project.live_url,
          company_data: latestGeneration?.company_data || null,
          scraped_text: latestGeneration?.scraped_text || null,
        },
        monthIndex,
        existingKeywords
      );
      console.log(`[pseo:plans] generatePlan returned — entryCount=${entries.length}`);
    } catch (err) {
      console.error('[pseo:plans] generatePlan threw:', err);
      return res.status(502).json({ error: `Planner agent failed: ${err.message}` });
    }

    console.log(`[pseo:plans] inserting lpb_pseo_plans row — monthIndex=${monthIndex}`);
    const { data: plan, error: planError } = await supabase
      .from('lpb_pseo_plans')
      .insert({ project_id: projectId, user_id: req.user.id, month_index: monthIndex, status: 'draft' })
      .select()
      .single();
    if (planError) {
      console.error('Supabase insert into lpb_pseo_plans failed:', planError);
      return res.status(500).json({ error: planError.message });
    }
    console.log(`[pseo:plans] plan inserted — planId=${plan.id}, inserting ${entries.length} entries`);

    const { data: insertedEntries, error: entriesError } = await supabase
      .from('lpb_pseo_entries')
      .insert(
        entries.map((entry) => ({
          plan_id: plan.id,
          project_id: projectId,
          user_id: req.user.id,
          keyword: entry.keyword,
          topic: entry.topic,
          page_type: entry.page_type,
          seo_notes: entry.seo_notes,
          geo_notes: entry.geo_notes,
          aeo_notes: entry.aeo_notes,
          status: 'pending',
        }))
      )
      .select();
    if (entriesError) {
      console.error('Supabase insert into lpb_pseo_entries failed:', entriesError);
      return res.status(500).json({ error: entriesError.message, plan });
    }
    console.log(`[pseo:plans] entries inserted — count=${insertedEntries.length}, responding 200`);

    res.json({ plan, entries: insertedEntries });
  } catch (err) {
    // DIAGNOSTIC: catch-all so an unexpected throw anywhere above (a bug, a
    // client library throwing instead of returning {error}, etc.) can never
    // leave the request hanging with no response and no server-side trace.
    console.error('[pseo:plans] unhandled error:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: err.message });
    }
  }
});

// GET /api/pseo/plans/:projectId — all plans + their entries for a project,
// user-scoped, ordered by month_index. Always reads from the DB rather than
// any in-memory state, so progress is fully persistent across arbitrarily
// long gaps between sessions.
router.get('/plans/:projectId', async (req, res) => {
  const { projectId } = req.params;

  const { data: plans, error: plansError } = await supabase
    .from('lpb_pseo_plans')
    .select('*')
    .eq('project_id', projectId)
    .eq('user_id', req.user.id)
    .order('month_index', { ascending: true });
  if (plansError) {
    console.error('Supabase select from lpb_pseo_plans failed:', plansError);
    return res.status(500).json({ error: plansError.message });
  }

  if (!plans.length) {
    return res.json([]);
  }

  const { data: entries, error: entriesError } = await supabase
    .from('lpb_pseo_entries')
    .select('*')
    .in(
      'plan_id',
      plans.map((p) => p.id)
    )
    .eq('user_id', req.user.id)
    .order('created_at', { ascending: true });
  if (entriesError) {
    console.error('Supabase select from lpb_pseo_entries failed:', entriesError);
    return res.status(500).json({ error: entriesError.message });
  }

  const entriesByPlan = new Map();
  for (const entry of entries) {
    if (!entriesByPlan.has(entry.plan_id)) entriesByPlan.set(entry.plan_id, []);
    entriesByPlan.get(entry.plan_id).push(entry);
  }

  res.json(plans.map((plan) => ({ ...plan, entries: entriesByPlan.get(plan.id) || [] })));
});

// POST /api/pseo/read-site — body { projectId }. Test endpoint for the
// "read the site" agent (step 1 of the page-generation pipeline, CLAUDE.md
// §14) — just runs readSiteProfile() and returns whatever it found. Does NOT
// persist the profile anywhere or trigger any further step; that wiring is
// deliberately deferred until the profile shape itself has been reviewed.
router.post('/read-site', async (req, res) => {
  const { projectId } = req.body;
  if (!projectId) return res.status(400).json({ error: 'projectId is required' });

  // Same ownership check as POST /plans above — an id belonging to another
  // user 404s exactly like a nonexistent one.
  const { data: project, error: projectError } = await supabase
    .from('lpb_projects')
    .select('*')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) {
    return res.status(404).json({ error: 'project not found' });
  }

  try {
    const profile = await readSiteProfile(project);
    res.json(profile);
  } catch (err) {
    // readSiteProfile is designed to never throw (it degrades to a partial
    // profile with `errors` populated instead) — this is only a safety net
    // for a genuinely unexpected bug, same convention as POST /plans' own
    // catch-all above.
    console.error('[pseo:read-site] unhandled error:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/pseo/research — body { keyword }. Test endpoint for the
// "competitor research" agent (step 2 of the page-generation pipeline,
// CLAUDE.md §14) — just runs researchCompetitors() and returns whatever it
// found. Takes a raw keyword string, not a project/entry id, since this is
// standalone testing before it's wired into the plan-entry flow; no
// persistence, no chaining into any further step.
router.post('/research', async (req, res) => {
  const { keyword } = req.body;
  if (!keyword) return res.status(400).json({ error: 'keyword is required' });

  try {
    const result = await researchCompetitors(keyword);
    res.json(result);
  } catch (err) {
    // researchCompetitors is designed to never throw (it degrades to the
    // same shape with `errors` populated instead) — this is only a safety
    // net for a genuinely unexpected bug, same convention as the other test
    // endpoints above.
    console.error('[pseo:competitor] unhandled error:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/pseo/plan-page — body { projectId, entryId }. Test endpoint for
// the "page planner" agent (step 3 of the page-generation pipeline, CLAUDE.md
// §14) — chains step 1 (read-site) -> step 2 (competitor research, honoring
// PSEO_RESEARCH_FIXTURE) -> step 3 (page planner) for one real plan entry and
// returns all three so a bad blueprint can be traced back to bad input from
// an earlier step. No persistence, no chaining into content writing/page
// creation.
router.post('/plan-page', async (req, res) => {
  const { projectId, entryId } = req.body;
  if (!projectId || !entryId) return res.status(400).json({ error: 'projectId and entryId are required' });

  // Scoped to the caller's own project — same convention as every other
  // route above.
  const { data: project, error: projectError } = await supabase
    .from('lpb_projects')
    .select('*')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) {
    return res.status(404).json({ error: 'project not found' });
  }

  // Scoped to both this project AND this user, not just the user — an entry
  // id that's real but belongs to a different project than projectId still
  // 404s, same don't-leak-which-part-was-wrong principle as elsewhere.
  const { data: entry, error: entryError } = await supabase
    .from('lpb_pseo_entries')
    .select('*')
    .eq('id', entryId)
    .eq('project_id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (entryError || !entry) {
    return res.status(404).json({ error: 'entry not found' });
  }

  // company_data lives on lpb_generations, not lpb_projects — same lookup as
  // POST /plans above.
  const { data: latestGeneration } = await supabase
    .from('lpb_generations')
    .select('company_data')
    .eq('project_id', projectId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  try {
    const siteProfile = await readSiteProfile(project);
    const competitorInsights = await researchCompetitors(entry.keyword);
    const blueprint = await planPage({
      entry,
      companyData: latestGeneration?.company_data || null,
      siteProfile,
      competitorInsights,
    });
    res.json({ siteProfile, competitorInsights, blueprint });
  } catch (err) {
    // Unlike readSiteProfile()/researchCompetitors(), planPage() is designed
    // to THROW on a malformed blueprint rather than degrade to a partial
    // result (a broken blueprint isn't safely usable by a content-writing
    // step) — so a genuine failure here is expected to be possible, not just
    // an unexpected-bug safety net. Same 502 convention as POST /plans'
    // "Planner agent failed" for an AI-call failure.
    console.error('[pseo:page-planner] unhandled error:', err);
    res.status(502).json({ error: err.message });
  }
});

// POST /api/pseo/write-content — body { projectId, entryId }. Test endpoint
// for the "content writer" agent (step 4 of the page-generation pipeline,
// CLAUDE.md §14) — chains steps 1 -> 2 -> 3 -> 4 for one real plan entry.
// This runs 3 Claude-heavy steps plus a per-section content-writing loop
// (each section, the FAQ, and the answer-first block are all their own
// streaming call), so expect this to take several minutes, not seconds —
// that's normal, not a hang. No persistence, no template rendering, no page
// creation/deploy.
router.post('/write-content', async (req, res) => {
  const { projectId, entryId } = req.body;
  if (!projectId || !entryId) return res.status(400).json({ error: 'projectId and entryId are required' });

  const { data: project, error: projectError } = await supabase
    .from('lpb_projects')
    .select('*')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) {
    return res.status(404).json({ error: 'project not found' });
  }

  const { data: entry, error: entryError } = await supabase
    .from('lpb_pseo_entries')
    .select('*')
    .eq('id', entryId)
    .eq('project_id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (entryError || !entry) {
    return res.status(404).json({ error: 'entry not found' });
  }

  const { data: latestGeneration } = await supabase
    .from('lpb_generations')
    .select('company_data')
    .eq('project_id', projectId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  const companyData = latestGeneration?.company_data || null;

  try {
    const siteProfile = await readSiteProfile(project);
    const competitorInsights = await researchCompetitors(entry.keyword);
    const blueprint = await planPage({ entry, companyData, siteProfile, competitorInsights });
    const content = await writePageContent({ blueprint, companyData, siteProfile });
    res.json({ blueprint, content });
  } catch (err) {
    // writePageContent() itself never throws (a bad section/FAQ/answer-first
    // block degrades to an inline error marker instead) — a throw reaching
    // here almost certainly came from planPage()'s own malformed-blueprint
    // check, same as POST /plan-page's catch above.
    console.error('[pseo:content-writer] unhandled error:', err);
    res.status(502).json({ error: err.message });
  }
});

// POST /api/pseo/render-page — body { projectId, entryId }. Test endpoint
// for the deterministic .tsx renderer (step 6 of the page-generation
// pipeline, CLAUDE.md §14) — chains steps 1 -> 2 -> 3 -> 4 -> 6 for one real
// plan entry and returns the generated source for review. renderPageTsx()
// itself makes NO Claude call (deterministic, from a fixed template) — every
// Claude-heavy step here is 1/2/3/4, same as POST /write-content. Does NOT
// write the file to the repo, register a route, or deploy anything — that's
// step 7, not built yet.
router.post('/render-page', async (req, res) => {
  const { projectId, entryId } = req.body;
  if (!projectId || !entryId) return res.status(400).json({ error: 'projectId and entryId are required' });

  const { data: project, error: projectError } = await supabase
    .from('lpb_projects')
    .select('*')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) {
    return res.status(404).json({ error: 'project not found' });
  }

  const { data: entry, error: entryError } = await supabase
    .from('lpb_pseo_entries')
    .select('*')
    .eq('id', entryId)
    .eq('project_id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (entryError || !entry) {
    return res.status(404).json({ error: 'entry not found' });
  }

  const { data: latestGeneration } = await supabase
    .from('lpb_generations')
    .select('company_data')
    .eq('project_id', projectId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  const companyData = latestGeneration?.company_data || null;

  try {
    const siteProfile = await readSiteProfile(project);
    const competitorInsights = await researchCompetitors(entry.keyword);
    const blueprint = await planPage({ entry, companyData, siteProfile, competitorInsights });
    const content = await writePageContent({ blueprint, companyData, siteProfile });
    const rendered = renderPageTsx({
      content,
      blueprint,
      siteProfile,
      entry,
      slug: entry.keyword,
      companyName: project.company_name,
    });
    res.json(rendered);
  } catch (err) {
    // renderPageTsx() itself is synchronous and never throws (no I/O, no
    // Claude call) — a throw reaching here came from one of the earlier
    // steps, same as POST /write-content's catch above.
    console.error('[pseo:render-page] unhandled error:', err);
    res.status(502).json({ error: err.message });
  }
});

// PATCH /api/pseo/entries/bulk — body { ids: [...], status }. Bulk approve
// (or any other single-status bulk transition) in one round trip instead of
// looping the single-entry PATCH below client-side. Registered before
// PATCH /entries/:id so Express doesn't match "bulk" as an :id value.
router.patch('/entries/bulk', async (req, res) => {
  const { ids, status } = req.body;
  if (!Array.isArray(ids) || !ids.length) {
    return res.status(400).json({ error: 'ids must be a non-empty array' });
  }
  if (!ENTRY_STATUSES.includes(status)) {
    return res.status(400).json({ error: `status must be one of: ${ENTRY_STATUSES.join(', ')}` });
  }

  // .eq('user_id', ...) is what actually enforces ownership here — ids the
  // caller doesn't own are silently excluded from the update rather than
  // erroring, same "matching rows only" semantics as every other user-scoped
  // update in this codebase.
  const { data, error } = await supabase
    .from('lpb_pseo_entries')
    .update({ status })
    .in('id', ids)
    .eq('user_id', req.user.id)
    .select();
  if (error) {
    console.error('Supabase bulk update to lpb_pseo_entries failed:', error);
    return res.status(500).json({ error: error.message });
  }

  res.json({ entries: data });
});

// PATCH /api/pseo/entries/:id — updates one entry's editable fields. Only
// keys in ENTRY_EDITABLE_FIELDS that are actually present in the body are
// applied — everything else on the row (plan_id, project_id, timestamps,
// the not-yet-used scheduling/publish columns) is left untouched.
router.patch('/entries/:id', async (req, res) => {
  const { id } = req.params;

  if (Object.prototype.hasOwnProperty.call(req.body, 'status') && !ENTRY_STATUSES.includes(req.body.status)) {
    return res.status(400).json({ error: `status must be one of: ${ENTRY_STATUSES.join(', ')}` });
  }

  const updates = {};
  for (const field of ENTRY_EDITABLE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(req.body, field)) {
      updates[field] = req.body[field];
    }
  }
  if (!Object.keys(updates).length) {
    return res.status(400).json({ error: 'No editable fields provided' });
  }

  // Scoped to the caller's own entry — an id belonging to another user 404s
  // exactly like a nonexistent one, same convention used everywhere else in
  // this codebase (generate.js's project lookup, POST /plans above).
  const { data, error } = await supabase
    .from('lpb_pseo_entries')
    .update(updates)
    .eq('id', id)
    .eq('user_id', req.user.id)
    .select()
    .single();
  if (error || !data) {
    return res.status(404).json({ error: 'entry not found' });
  }

  res.json(data);
});

export default router;
