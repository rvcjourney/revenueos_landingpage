import { Router } from 'express';
import { supabase } from '../lib/supabase.js';
import { generatePlan } from './plannerAgent.js';
import { readSiteProfile } from './readSite.js';
import { researchCompetitors } from './competitorResearch.js';
import { planPage } from './pagePlanner.js';
import { writePageContent } from './contentWriter.js';
import { renderPageTsx, relativeImportPath, findToken } from './renderPage.js';
import { publishPage, fetchFileText, insertPageImport, insertOrReplaceRoute, commitFilesToRepo } from './publishPage.js';
import { deployViaVpsService, checkLive } from '../lib/deploy.js';
import { runExclusiveForProject } from '../lib/githubSync.js';

const router = Router();

// Same local constant as publishPage.js/deploy.js — not exported from either,
// so duplicated here rather than threading a new export through for one use.
const DOMAIN_SUFFIX = 'b2botix.ai';

// DIAGNOSTIC (temporary — see the deploy-staleness investigation): the
// specific page path a redeploy currently isn't picking up, hardcoded here
// only for isolating that one incident. Not meant to be a general-purpose
// per-page live-check.
const DIAGNOSTIC_NEW_PAGE_PATH = '/b2b-lead-generation-for-manufacturing-companies';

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
// write the file to the repo, register a route, or deploy anything — see
// POST /publish below for the step that actually does.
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

// POST /api/pseo/publish — body { projectId, entryId }. The full, real
// "keyword -> live page" pipeline (steps 1 -> 2 -> 3 -> 4 -> 6 -> 7,
// CLAUDE.md §14) — chains everything from site profiling through actually
// publishing the page: writes the new page file + updated routing file to
// GitHub in one commit, redeploys the site, live-checks the new page's own
// URL, and marks the entry published. This is manually triggered for a
// single entry — no scheduler, no batch, no daily automation wraps around
// this yet.
router.post('/publish', async (req, res) => {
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
    const publishResult = await publishPage({ project, rendered, entry, siteProfile });
    res.json(publishResult);
  } catch (err) {
    // publishPage() throws a step-tagged error message (e.g. "[deploy] ...")
    // for any genuine failure — never leaves a partial-publish state silently.
    console.error('[pseo:publish] unhandled error:', err);
    res.status(502).json({ error: err.message });
  }
});

// POST /api/pseo/redeploy — body { projectId }. Diagnostic-only endpoint to
// isolate the deploy-timing issue: redeploys the project's CURRENT main
// (whatever the deploy service's cloneOrPull() fetches at invocation time)
// with no content regeneration — no read-site, no competitor research, no
// Claude call, no GitHub write. Exactly the same deployViaVpsService() call
// publishPage() makes (step 7), reused directly rather than duplicated, then
// live-checks both the site root and the specific page path that was found
// 404ing, so a stale-checkout race can be isolated without re-spending Claude
// credits on a full publish. Not part of the page-generation pipeline proper
// — a standalone debugging tool for this one incident.
router.post('/redeploy', async (req, res) => {
  const { projectId } = req.body;
  if (!projectId) return res.status(400).json({ error: 'projectId is required' });

  // Same ownership check as every other route above — an id belonging to
  // another user 404s exactly like a nonexistent one.
  const { data: project, error: projectError } = await supabase
    .from('lpb_projects')
    .select('id, github_repo, subdomain, app_dir')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) {
    return res.status(404).json({ error: 'project not found' });
  }
  if (!project.github_repo) {
    return res.status(400).json({ error: 'project has no github_repo — has github_sync ever succeeded for it?' });
  }

  const slug = project.id;
  const subdomain = project.subdomain || `${slug}.${DOMAIN_SUFFIX}`;
  const appDir = project.app_dir || '';
  const rootUrl = `https://${subdomain}`;
  const newPageUrl = `https://${subdomain}${DIAGNOSTIC_NEW_PAGE_PATH}`;

  console.log(`[pseo:redeploy] starting — project=${slug} repo=${project.github_repo} appDir="${appDir}"`);

  try {
    const deployResult = await deployViaVpsService({ repoFullName: project.github_repo, slug, subdomain, appDir });
    console.log(
      `[pseo:redeploy] deploy call returned — ok=${deployResult.ok} liveUrl=${deployResult.liveUrl || 'n/a'} detail=${deployResult.detail || 'none'}`
    );

    let rootLive = false;
    let newPageLive = false;
    if (deployResult.ok) {
      console.log(`[pseo:redeploy] checking root — ${rootUrl}`);
      rootLive = await checkLive(rootUrl);
      console.log(`[pseo:redeploy] root live=${rootLive}`);

      console.log(`[pseo:redeploy] checking new page — ${newPageUrl}`);
      newPageLive = await checkLive(newPageUrl);
      console.log(`[pseo:redeploy] new page live=${newPageLive}`);
    }

    const result = {
      deployOk: deployResult.ok,
      rootLive,
      newPageLive,
      details: {
        repo: project.github_repo,
        slug,
        subdomain,
        appDir,
        rootUrl,
        newPageUrl,
        deployDetail: deployResult.detail || null,
        deployLiveUrl: deployResult.liveUrl || null,
      },
    };
    console.log(`[pseo:redeploy] done — deployOk=${result.deployOk} rootLive=${rootLive} newPageLive=${newPageLive}`);
    res.json(result);
  } catch (err) {
    // deployViaVpsService()/checkLive() are both designed to never throw
    // (they normalize failures into { ok: false }/false returns instead) —
    // this is only a safety net for a genuinely unexpected bug, same
    // convention as every other route's catch-all above.
    console.error('[pseo:redeploy] unhandled error:', err);
    res.status(502).json({ error: err.message });
  }
});

// ============================================================================
// TEMPORARY DEMO SCAFFOLDING — remove after demo.
//
// The Replit Agent build path (githubSync.js's `agent` export provider) has
// proven unreliable for building a real Insights hub page, so this bypasses
// it entirely: the hub page is generated deterministically (no Claude call,
// same philosophy as renderPage.js's step 6) and committed straight to
// GitHub via the same Git Data API sequence publishPage.js already uses for
// real PSEO publishes (step 7) — reused via the exports above
// (fetchFileText/insertPageImport/insertOrReplaceRoute/commitFilesToRepo),
// not duplicated. This whole block — the helper function, the route, and
// nothing else in this file — should be deleted once the demo is done; it
// has no place in the real page-generation pipeline (CLAUDE.md §14) and was
// never part of its planned 7 steps.
// ============================================================================

const jsExprDemo = (value) => JSON.stringify(value ?? '');

// Deterministically builds the Insights hub .tsx: a responsive grid of cards,
// one per already-published PSEO page (keyword as title, linking to its
// route), or a simple "coming soon" message if none are published yet. Same
// scoped-style-block-with-detected-theme-tokens approach as renderPage.js
// (colors via findToken()/var(--...) with a safe fallback, never inventing a
// token the site doesn't have) so the hub visually matches real PSEO pages.
function buildInsightsHubTsx({ siteProfile, publishedEntries, companyName, appDir }) {
  const componentName = 'Insights';
  const filePath = appDir ? `${appDir}/src/pages/Insights.tsx` : 'src/pages/Insights.tsx';

  const usesLayout = Boolean(siteProfile?.layoutComponentPath);
  const layoutImport = usesLayout
    ? `import Layout from '${relativeImportPath(filePath, siteProfile.layoutComponentPath)}';`
    : null;

  const props = siteProfile?.themeTokens?.customProperties || {};
  const foregroundName = findToken(props, ['foreground', 'text', 'color-text']);
  const backgroundName = findToken(props, ['background', 'bg', 'color-background']);
  const primaryName = findToken(props, ['primary', 'accent', 'color-primary']);
  const mutedName = findToken(props, ['muted-foreground', 'secondary-foreground', 'color-muted', 'muted']);
  const cardBgName = findToken(props, ['card', 'color-card', 'muted']);
  const borderName = findToken(props, ['border', 'color-border']);

  const foregroundVar = foregroundName ? `var(--${foregroundName}, inherit)` : 'inherit';
  const backgroundVar = backgroundName ? `var(--${backgroundName}, inherit)` : 'inherit';
  const primaryVar = primaryName ? `var(--${primaryName}, var(--color-primary, #2563eb))` : 'var(--color-primary, #2563eb)';
  const mutedVar = mutedName ? `var(--${mutedName}, inherit)` : 'inherit';
  const cardBgVar = cardBgName ? `var(--${cardBgName}, rgba(255,255,255,0.04))` : 'rgba(255,255,255,0.04)';
  const borderVar = borderName ? `var(--${borderName}, rgba(255,255,255,0.12))` : 'rgba(255,255,255,0.12)';

  const styleBlock = `.insights-hub {
  max-width: 72rem;
  margin: 0 auto;
  padding: 3rem 1.5rem;
  color: ${foregroundVar};
  background-color: ${backgroundVar};
}
.insights-hub h1 {
  font-size: 2.25rem;
  font-weight: 700;
  margin-bottom: 0.5rem;
}
.insights-hub .insights-subhead {
  color: ${mutedVar};
  margin-bottom: 2.5rem;
}
.insights-hub .insights-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: 1.5rem;
}
.insights-hub .insights-card {
  display: block;
  padding: 1.5rem;
  border-radius: 0.75rem;
  border: 1px solid ${borderVar};
  background-color: ${cardBgVar};
  color: ${foregroundVar};
  text-decoration: none;
  transition: border-color 0.15s ease;
}
.insights-hub .insights-card:hover {
  border-color: ${primaryVar};
}
.insights-hub .insights-card h2 {
  font-size: 1.125rem;
  font-weight: 600;
  margin: 0;
  color: ${primaryVar};
}
.insights-hub .insights-empty {
  color: ${mutedVar};
}`;

  const cardsTsx = publishedEntries
    .map(
      (e) => `          <a href={${jsExprDemo(e.page_path)}} className="insights-card">
            <h2>{${jsExprDemo(e.keyword)}}</h2>
          </a>`
    )
    .join('\n');

  const bodyContentTsx = publishedEntries.length
    ? `        <div className="insights-grid">\n${cardsTsx}\n        </div>`
    : `        <p className="insights-empty">{${jsExprDemo('More insights coming soon.')}}</p>`;

  const subhead = `Practical guidance and industry insights${companyName ? ` from ${companyName}` : ''}.`;
  const metaDescription = `Insights and resources${companyName ? ` from ${companyName}` : ''}.`;

  const innerTsx = `      <div className="insights-hub">
        <h1>{${jsExprDemo('Insights')}}</h1>
        <p className="insights-subhead">{${jsExprDemo(subhead)}}</p>
${bodyContentTsx}
      </div>`;

  const bodyTsx = usesLayout ? `      <Layout>\n${innerTsx}\n      </Layout>` : innerTsx;

  const tsxSource = `import { Helmet } from 'react-helmet-async';
${layoutImport ? `${layoutImport}\n` : ''}
// TEMPORARY DEMO SCAFFOLDING — remove after demo. Deterministically built by
// POST /api/pseo/build-insights-hub (server/pseo/pseoRoutes.js), bypassing
// the unreliable Replit Agent build entirely — same GitHub-API-injection
// approach as the real PSEO publish pipeline (CLAUDE.md §14, step 7), just
// for one hand-authored hub page instead of a content-writer-produced one.
export default function ${componentName}() {
  return (
    <>
      <Helmet>
        <title>{${jsExprDemo('Insights')}}</title>
        <meta name="description" content={${jsExprDemo(metaDescription)}} />
        <style dangerouslySetInnerHTML={{ __html: ${jsExprDemo(styleBlock)} }} />
      </Helmet>
${bodyTsx}
    </>
  );
}
`;

  return { tsxSource, filePath, componentName };
}

// POST /api/pseo/build-insights-hub — body { projectId }. TEMPORARY DEMO
// SCAFFOLDING (see the block comment above) — builds a real Insights hub
// page ourselves (deterministic, no Claude, no Replit Agent) and injects it
// straight into the repo via the same GitHub Git Data API path
// publishPage() uses, since the Agent build for this page has proven
// unreliable. Reuses fetchFileText/insertPageImport/insertOrReplaceRoute/
// commitFilesToRepo from publishPage.js and runExclusiveForProject from
// githubSync.js rather than re-implementing any of the git-mutating logic.
router.post('/build-insights-hub', async (req, res) => {
  const { projectId } = req.body;
  if (!projectId) return res.status(400).json({ error: 'projectId is required' });

  console.log(`[pseo:insights-hub] request received — projectId=${projectId} userId=${req.user?.id}`);

  // Same ownership check as every other route above.
  const { data: project, error: projectError } = await supabase
    .from('lpb_projects')
    .select('*')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) {
    return res.status(404).json({ error: 'project not found' });
  }
  if (!project.github_repo) {
    return res.status(400).json({ error: 'project has no github_repo — has github_sync ever succeeded for it?' });
  }

  try {
    console.log(`[pseo:insights-hub] reading site profile — project=${project.id}`);
    const siteProfile = await readSiteProfile(project);
    if (!siteProfile?.routingFile) {
      return res.status(400).json({ error: 'could not determine routingFile from siteProfile — cannot locate App.tsx' });
    }

    const { data: publishedEntries, error: entriesError } = await supabase
      .from('lpb_pseo_entries')
      .select('keyword, page_path, live_url')
      .eq('project_id', projectId)
      .eq('user_id', req.user.id)
      .eq('status', 'published');
    if (entriesError) {
      console.error('[pseo:insights-hub] Supabase select from lpb_pseo_entries failed:', entriesError);
      return res.status(500).json({ error: entriesError.message });
    }
    const entries = publishedEntries || [];
    console.log(`[pseo:insights-hub] found ${entries.length} published PSEO page(s)`);

    const appDir = siteProfile.appDir ?? project.app_dir ?? '';
    const { tsxSource, filePath, componentName } = buildInsightsHubTsx({
      siteProfile,
      publishedEntries: entries,
      companyName: project.company_name,
      appDir,
    });
    console.log(`[pseo:insights-hub] generated ${componentName} — filePath=${filePath}`);

    const slashIdx = project.github_repo.indexOf('/');
    const org = project.github_repo.slice(0, slashIdx);
    const repoName = project.github_repo.slice(slashIdx + 1);
    const routingFilePath = siteProfile.routingFile;
    const branch = 'main';

    console.log(`[pseo:insights-hub] fetching current routing file — ${routingFilePath}`);
    const currentAppTsx = await fetchFileText(org, repoName, branch, routingFilePath);

    console.log(`[pseo:insights-hub] inserting import + replacing /insights route`);
    let updatedAppTsx;
    try {
      updatedAppTsx = insertPageImport(currentAppTsx, componentName);
      updatedAppTsx = insertOrReplaceRoute(updatedAppTsx, { routePath: '/insights', componentName });
    } catch (err) {
      throw new Error(`[insert route] ${err.message}`);
    }

    // Same per-project_id serialization as publishPage.js's own git-mutating
    // section — this writes to the same repo/routing file a concurrent PSEO
    // publish could also be touching.
    console.log(`[pseo:insights-hub] committing ${filePath} + ${routingFilePath}`);
    const commitSha = await runExclusiveForProject(project.id, () =>
      commitFilesToRepo(
        org,
        repoName,
        branch,
        [
          { path: filePath, content: tsxSource },
          { path: routingFilePath, content: updatedAppTsx },
        ],
        'pseo: build Insights hub page (temporary demo scaffolding)'
      )
    );
    console.log(`[pseo:insights-hub] commit pushed — sha=${commitSha}`);

    const slug = project.id;
    const subdomain = project.subdomain || `${slug}.b2botix.ai`;
    const deployAppDir = project.app_dir || '';

    console.log(`[pseo:insights-hub] triggering deploy — repo=${project.github_repo} slug=${slug}`);
    const deployResult = await deployViaVpsService({ repoFullName: project.github_repo, slug, subdomain, appDir: deployAppDir });
    if (!deployResult.ok) {
      console.error(`[pseo:insights-hub] deploy failed — ${deployResult.detail}`);
      return res.status(502).json({ error: `[deploy] ${deployResult.detail || 'deploy failed'}`, commitSha });
    }
    console.log(`[pseo:insights-hub] deploy reported success`);

    const liveUrl = `https://${subdomain}/insights`;
    console.log(`[pseo:insights-hub] live-checking — ${liveUrl}`);
    const reachable = await checkLive(liveUrl);
    if (!reachable) {
      console.error(`[pseo:insights-hub] live-check failed — ${liveUrl}`);
      return res.status(502).json({
        error: `[live-check] deployed but ${liveUrl} did not respond OK after retries`,
        commitSha,
      });
    }
    console.log(`[pseo:insights-hub] confirmed live — ${liveUrl}`);

    res.json({ ok: true, liveUrl, commitSha, publishedPageCount: entries.length });
  } catch (err) {
    console.error('[pseo:insights-hub] unhandled error:', err);
    res.status(502).json({ error: err.message });
  }
});
// ============================================================================
// END TEMPORARY DEMO SCAFFOLDING
// ============================================================================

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
