import multer from 'multer';
import Papa from 'papaparse';
import { supabase } from '../lib/supabase.js';
import { generatePlan } from './plannerAgent.js';
import { readSiteProfile } from './readSite.js';
import { researchCompetitors } from './competitorResearch.js';
import { planPage } from './pagePlanner.js';
import { regeneratePiece } from './contentWriter.js';
import { renderPageTsx, relativeImportPath, findToken } from './renderPage.js';
import { publishPage, fetchFileText, insertPageImport, insertOrReplaceRoute, commitFilesToRepo } from './publishPage.js';
import { deployViaVpsService, checkLive } from '../lib/deploy.js';
import { runExclusiveForProject } from '../lib/githubSync.js';
import { getContentForEntry, publishEntry, loadCompanyData } from './publishEntry.js';
import { runScheduledPublishes } from './scheduler.js';
import { isAdminUser } from '../lib/admin.js';
import { createRouter } from '../lib/asyncHandler.js';
import { BASE_DOMAIN } from '../lib/platformDomain.js';

const router = createRouter();
const upload = multer({ storage: multer.memoryStorage() });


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
// one landingpage_pseo_plans row plus its landingpage_pseo_entries rows. Phase 1 scaffold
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
      .from('landingpage_projects')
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

    // company_data/scraped_text live on landingpage_generations, not landingpage_projects —
    // pull them from this project's most recent generation, the same
    // plain-queries-plus-merge pattern projects.js already uses for
    // stage/thumbnail. Not scoped to mode="new" specifically — an update-mode
    // generation's company_data (raw free text) is still better context than
    // nothing if that's all that exists for this project.
    const { data: latestGeneration } = await supabase
      .from('landingpage_generations')
      .select('company_data, scraped_text')
      .eq('project_id', projectId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    const { data: latestPlan, error: latestPlanError } = await supabase
      .from('landingpage_pseo_plans')
      .select('month_index')
      .eq('project_id', projectId)
      .order('month_index', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (latestPlanError) {
      console.error('Supabase select from landingpage_pseo_plans failed:', latestPlanError);
      return res.status(500).json({ error: latestPlanError.message });
    }
    const monthIndex = (latestPlan?.month_index || 0) + 1;

    // Only meaningful from month 2 onward, but harmless (and simpler) to always
    // fetch — reads state fresh from the DB rather than trusting anything held
    // in memory across requests.
    const { data: priorEntries, error: priorEntriesError } = await supabase
      .from('landingpage_pseo_entries')
      .select('keyword')
      .eq('project_id', projectId);
    if (priorEntriesError) {
      console.error('Supabase select from landingpage_pseo_entries failed:', priorEntriesError);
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
        existingKeywords,
        { userId: req.user.id, projectId, action: 'pseo_plan' }
      );
      console.log(`[pseo:plans] generatePlan returned — entryCount=${entries.length}`);
    } catch (err) {
      console.error('[pseo:plans] generatePlan threw:', err);
      return res.status(502).json({ error: `Planner agent failed: ${err.message}` });
    }

    console.log(`[pseo:plans] inserting landingpage_pseo_plans row — monthIndex=${monthIndex}`);
    const { data: plan, error: planError } = await supabase
      .from('landingpage_pseo_plans')
      .insert({ project_id: projectId, user_id: req.user.id, month_index: monthIndex, status: 'draft' })
      .select()
      .single();
    if (planError) {
      console.error('Supabase insert into landingpage_pseo_plans failed:', planError);
      return res.status(500).json({ error: planError.message });
    }
    console.log(`[pseo:plans] plan inserted — planId=${plan.id}, inserting ${entries.length} entries`);

    const { data: insertedEntries, error: entriesError } = await supabase
      .from('landingpage_pseo_entries')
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
      console.error('Supabase insert into landingpage_pseo_entries failed:', entriesError);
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
    .from('landingpage_pseo_plans')
    .select('*')
    .eq('project_id', projectId)
    .eq('user_id', req.user.id)
    .order('month_index', { ascending: true });
  if (plansError) {
    console.error('Supabase select from landingpage_pseo_plans failed:', plansError);
    return res.status(500).json({ error: plansError.message });
  }

  if (!plans.length) {
    return res.json([]);
  }

  const { data: entries, error: entriesError } = await supabase
    .from('landingpage_pseo_entries')
    .select('*')
    .in(
      'plan_id',
      plans.map((p) => p.id)
    )
    .eq('user_id', req.user.id)
    .order('created_at', { ascending: true });
  if (entriesError) {
    console.error('Supabase select from landingpage_pseo_entries failed:', entriesError);
    return res.status(500).json({ error: entriesError.message });
  }

  const entriesByPlan = new Map();
  for (const entry of entries) {
    if (!entriesByPlan.has(entry.plan_id)) entriesByPlan.set(entry.plan_id, []);
    entriesByPlan.get(entry.plan_id).push(entry);
  }

  res.json(plans.map((plan) => ({ ...plan, entries: entriesByPlan.get(plan.id) || [] })));
});

// GET /api/pseo/published-pages/:projectId — read-only listing of every
// published (and scheduled) page for a project, across ALL of its plans, for
// the "All Generated Pages" view (CLAUDE.md §14). No Claude calls — a plain
// Supabase read plus an in-process merge for each entry's plan month_index,
// same "plain-queries-plus-merge" convention as GET /plans/:projectId above
// rather than a PostgREST embedded join.
router.get('/published-pages/:projectId', async (req, res) => {
  const { projectId } = req.params;
  console.log(`[pseo:published-pages] request received — projectId=${projectId} userId=${req.user?.id}`);

  // Same ownership check as every other route above — an id belonging to
  // another user 404s exactly like a nonexistent one.
  const { data: project, error: projectError } = await supabase
    .from('landingpage_projects')
    .select('id')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) {
    return res.status(404).json({ error: 'project not found' });
  }

  const { data: entries, error: entriesError } = await supabase
    .from('landingpage_pseo_entries')
    .select('*')
    .eq('project_id', projectId)
    .eq('user_id', req.user.id)
    .in('status', ['published', 'scheduled']);
  if (entriesError) {
    console.error('[pseo:published-pages] Supabase select from landingpage_pseo_entries failed:', entriesError);
    return res.status(500).json({ error: entriesError.message });
  }

  if (!entries.length) {
    console.log(`[pseo:published-pages] none found — projectId=${projectId}`);
    return res.json({ pages: [], total: 0 });
  }

  // month_index lives on landingpage_pseo_plans, not the entry itself — one extra
  // query plus a Map lookup, same pattern as GET /plans/:projectId's own
  // entries-by-plan merge above, not a join.
  const planIds = [...new Set(entries.map((e) => e.plan_id).filter(Boolean))];
  const { data: plans, error: plansError } = await supabase
    .from('landingpage_pseo_plans')
    .select('id, month_index')
    .in('id', planIds);
  if (plansError) {
    console.error('[pseo:published-pages] Supabase select from landingpage_pseo_plans failed:', plansError);
    return res.status(500).json({ error: plansError.message });
  }
  const monthIndexByPlanId = new Map((plans || []).map((p) => [p.id, p.month_index]));

  // published_at is set explicitly by publishPage.js at the moment an entry
  // goes live (added specifically for this view — see schema.sql); falls
  // back to created_at for any entry published before that column existed,
  // rather than showing no date at all.
  const pages = entries
    .map((e) => ({
      id: e.id,
      keyword: e.keyword,
      title: e.generated_content?.meta?.title || e.keyword,
      liveUrl: e.live_url,
      pagePath: e.page_path,
      status: e.status,
      pageType: e.page_type,
      monthIndex: monthIndexByPlanId.get(e.plan_id) ?? null,
      datePublished: e.published_at || e.created_at,
    }))
    .sort((a, b) => new Date(b.datePublished) - new Date(a.datePublished));

  console.log(`[pseo:published-pages] found ${pages.length} page(s) — projectId=${projectId}`);
  res.json({ pages, total: pages.length });
});

// Validates an IANA timezone name via Intl itself rather than a lookup
// table — Intl.DateTimeFormat throws RangeError for anything it doesn't
// recognize, which is exactly the check needed here.
function isValidTimezone(tz) {
  try {
    Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function serializeSchedule(row, projectId) {
  return {
    projectId: row?.project_id ?? projectId,
    autoPublishEnabled: row?.auto_publish_enabled ?? false,
    pagesPerDay: row?.pages_per_day ?? 1,
    publishHour: row?.publish_hour ?? 9,
    timezone: row?.timezone ?? 'UTC',
    lastRunDate: row?.last_run_date ?? null,
  };
}

// POST /api/pseo/schedule — body { projectId, autoPublishEnabled,
// pagesPerDay, publishHour?, timezone? }. Upserts this project's auto-publish
// schedule (one row per project — see schema.sql's landingpage_pseo_schedule and
// CLAUDE.md §14 for why per-project rather than per-plan). User+project
// scoped like every other route above.
router.post('/schedule', async (req, res) => {
  const { projectId, autoPublishEnabled, pagesPerDay, publishHour, timezone } = req.body;
  if (!projectId) return res.status(400).json({ error: 'projectId is required' });

  const { data: project, error: projectError } = await supabase
    .from('landingpage_projects')
    .select('id')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) {
    return res.status(404).json({ error: 'project not found' });
  }

  const pagesPerDayNum = Number(pagesPerDay);
  if (!Number.isInteger(pagesPerDayNum) || pagesPerDayNum < 1) {
    return res.status(400).json({ error: 'pagesPerDay must be a positive integer' });
  }
  const publishHourNum = publishHour === undefined || publishHour === null || publishHour === '' ? 9 : Number(publishHour);
  if (!Number.isInteger(publishHourNum) || publishHourNum < 0 || publishHourNum > 23) {
    return res.status(400).json({ error: 'publishHour must be an integer between 0 and 23' });
  }
  const tz = timezone || 'UTC';
  if (!isValidTimezone(tz)) {
    return res.status(400).json({ error: `"${tz}" is not a valid timezone` });
  }

  const { data, error } = await supabase
    .from('landingpage_pseo_schedule')
    .upsert(
      {
        project_id: projectId,
        user_id: req.user.id,
        auto_publish_enabled: Boolean(autoPublishEnabled),
        pages_per_day: pagesPerDayNum,
        publish_hour: publishHourNum,
        timezone: tz,
      },
      { onConflict: 'project_id' }
    )
    .select()
    .single();
  if (error) {
    console.error('[pseo:schedule] Supabase upsert into landingpage_pseo_schedule failed:', error);
    return res.status(500).json({ error: error.message });
  }

  console.log(
    `[pseo:schedule] saved — projectId=${projectId} enabled=${data.auto_publish_enabled} pagesPerDay=${data.pages_per_day} publishHour=${data.publish_hour} timezone=${data.timezone}`
  );
  res.json(serializeSchedule(data));
});

// GET /api/pseo/schedule/:projectId — returns this project's current
// schedule, or sensible all-off defaults if none has been saved yet, so the
// frontend never has to special-case "no row exists yet".
router.get('/schedule/:projectId', async (req, res) => {
  const { projectId } = req.params;

  const { data: project, error: projectError } = await supabase
    .from('landingpage_projects')
    .select('id')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) {
    return res.status(404).json({ error: 'project not found' });
  }

  const { data, error } = await supabase
    .from('landingpage_pseo_schedule')
    .select('*')
    .eq('project_id', projectId)
    .eq('user_id', req.user.id)
    .maybeSingle();
  if (error) {
    console.error('[pseo:schedule] Supabase select from landingpage_pseo_schedule failed:', error);
    return res.status(500).json({ error: error.message });
  }

  res.json(serializeSchedule(data, projectId));
});

// POST /api/pseo/run-scheduler — admin-only manual trigger. Runs the FULL
// auto-publish sweep once, across every project with auto-publish enabled
// system-wide (not scoped to the caller's own projects) — exactly what the
// setInterval timer in server/index.js does on its own tick, just on-demand,
// so the scheduler can be tested right after a deploy without waiting for
// the timer (see CLAUDE.md §14). Gated behind isAdminUser() specifically
// because this endpoint has no project scoping at all — without the gate,
// any signed-in user could trigger real publishes (git commits + deploys)
// against ANY user's project, not just their own.
router.post('/run-scheduler', async (req, res) => {
  if (!isAdminUser(req.user.id)) {
    return res.status(403).json({ error: 'admin only' });
  }
  console.log(`[pseo:run-scheduler] manually triggered by userId=${req.user.id}`);
  try {
    await runScheduledPublishes();
    res.json({ ok: true });
  } catch (err) {
    // runScheduledPublishes() is designed to never throw (every project is
    // individually try/caught) — this is only a safety net for a genuinely
    // unexpected bug, same convention as every other route's catch-all above.
    console.error('[pseo:run-scheduler] unhandled error:', err);
    res.status(500).json({ error: err.message });
  }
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
    .from('landingpage_projects')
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
    .from('landingpage_projects')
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
    .from('landingpage_pseo_entries')
    .select('*')
    .eq('id', entryId)
    .eq('project_id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (entryError || !entry) {
    return res.status(404).json({ error: 'entry not found' });
  }

  // company_data lives on landingpage_generations, not landingpage_projects — same lookup as
  // POST /plans above.
  const { data: latestGeneration } = await supabase
    .from('landingpage_generations')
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
      usageContext: { userId: req.user.id, projectId, action: 'pseo_page' },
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

// POST /api/pseo/write-content — body { projectId, entryId, regenerate? }.
// Test endpoint for the "content writer" agent (step 4 of the
// page-generation pipeline, CLAUDE.md §14) — chains steps 1 -> 2 -> 3 -> 4
// for one real plan entry via getContentForEntry(), which reuses this
// entry's saved generated_content/page_blueprint instead of re-running the
// expensive chain unless regenerate is true or nothing's saved yet. When it
// DOES run the full chain, this runs 3 Claude-heavy steps plus a per-section
// content-writing loop (each section, the FAQ, and the answer-first block
// are all their own streaming call), so expect that path to take several
// minutes, not seconds — that's normal, not a hang. No template rendering,
// no page creation/deploy.
router.post('/write-content', async (req, res) => {
  const { projectId, entryId, regenerate } = req.body;
  if (!projectId || !entryId) return res.status(400).json({ error: 'projectId and entryId are required' });

  const { data: project, error: projectError } = await supabase
    .from('landingpage_projects')
    .select('*')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) {
    return res.status(404).json({ error: 'project not found' });
  }

  const { data: entry, error: entryError } = await supabase
    .from('landingpage_pseo_entries')
    .select('*')
    .eq('id', entryId)
    .eq('project_id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (entryError || !entry) {
    return res.status(404).json({ error: 'entry not found' });
  }

  try {
    const { blueprint, content, usedSavedContent } = await getContentForEntry({
      project,
      entry,
      regenerate: Boolean(regenerate),
      logTag: '[pseo:content-writer]',
      usageContext: { userId: req.user.id, projectId, action: 'pseo_page' },
    });
    res.json({ blueprint, content, usedSavedContent });
  } catch (err) {
    // writePageContent() itself never throws (a bad section/FAQ/answer-first
    // block degrades to an inline error marker instead) — a throw reaching
    // here almost certainly came from planPage()'s own malformed-blueprint
    // check, same as POST /plan-page's catch above.
    console.error('[pseo:content-writer] unhandled error:', err);
    res.status(502).json({ error: err.message });
  }
});

// POST /api/pseo/render-page — body { projectId, entryId, regenerate? }.
// Test endpoint for the deterministic .tsx renderer (step 6 of the
// page-generation pipeline, CLAUDE.md §14) — chains steps 1 -> 2 -> 3 -> 4 ->
// 6 for one real plan entry and returns the generated source for review, via
// getContentForEntry() for steps 1-4 (reuses saved content unless regenerate
// is true or nothing's saved yet — see that function's own comment).
// renderPageTsx() itself makes NO Claude call (deterministic, from a fixed
// template). Does NOT write the file to the repo, register a route, or
// deploy anything — see POST /publish below for the step that actually does.
router.post('/render-page', async (req, res) => {
  const { projectId, entryId, regenerate } = req.body;
  if (!projectId || !entryId) return res.status(400).json({ error: 'projectId and entryId are required' });

  const { data: project, error: projectError } = await supabase
    .from('landingpage_projects')
    .select('*')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) {
    return res.status(404).json({ error: 'project not found' });
  }

  const { data: entry, error: entryError } = await supabase
    .from('landingpage_pseo_entries')
    .select('*')
    .eq('id', entryId)
    .eq('project_id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (entryError || !entry) {
    return res.status(404).json({ error: 'entry not found' });
  }

  try {
    const { siteProfile, blueprint, content, usedSavedContent } = await getContentForEntry({
      project,
      entry,
      regenerate: Boolean(regenerate),
      logTag: '[pseo:render-page]',
      usageContext: { userId: req.user.id, projectId, action: 'pseo_page' },
    });
    const rendered = renderPageTsx({
      content,
      blueprint,
      siteProfile,
      entry,
      slug: entry.keyword,
      companyName: project.company_name,
    });
    res.json({ ...rendered, usedSavedContent });
  } catch (err) {
    // renderPageTsx() itself is synchronous and never throws (no I/O, no
    // Claude call) — a throw reaching here came from one of the earlier
    // steps, same as POST /write-content's catch above.
    console.error('[pseo:render-page] unhandled error:', err);
    res.status(502).json({ error: err.message });
  }
});

// POST /api/pseo/publish — body { projectId, entryId, regenerate? }. The
// full, real "keyword -> live page" pipeline (steps 1 -> 2 -> 3 -> 4 -> 6 ->
// 7, CLAUDE.md §14) — chains everything from site profiling through actually
// publishing the page: writes the new page file + updated routing file (or
// the site's own detected posts array — see publishPage.js) to GitHub in one
// commit, redeploys the site, live-checks, and marks the entry published
// (fallback path only — see publishPage.js for the blogStructure path's
// different bookkeeping). Steps 1-4 go through getContentForEntry(), so a
// re-publish of an entry that already has saved content is FREE (no Claude,
// no SerpAPI) unless regenerate is explicitly true — this is what makes
// iterating on template/styling changes cheap: publish once for real content,
// then re-publish (or use POST /rerender below) as many times as needed
// while only renderPage.js/publishPage.js themselves change. Manually
// triggered for a single entry — see POST /publish-batch below for
// publishing several at once.
router.post('/publish', async (req, res) => {
  const { projectId, entryId, regenerate } = req.body;
  if (!projectId || !entryId) return res.status(400).json({ error: 'projectId and entryId are required' });

  const { data: project, error: projectError } = await supabase
    .from('landingpage_projects')
    .select('*')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) {
    return res.status(404).json({ error: 'project not found' });
  }

  const { data: entry, error: entryError } = await supabase
    .from('landingpage_pseo_entries')
    .select('*')
    .eq('id', entryId)
    .eq('project_id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (entryError || !entry) {
    return res.status(404).json({ error: 'entry not found' });
  }

  try {
    const result = await publishEntry({ project, entry, regenerate, logTag: '[pseo:publish]', usageContext: { userId: req.user.id, projectId, action: 'pseo_page' } });
    res.json(result);
  } catch (err) {
    // publishPage() throws a step-tagged error message (e.g. "[deploy] ...")
    // for any genuine failure — never leaves a partial-publish state silently.
    console.error('[pseo:publish] unhandled error:', err);
    res.status(502).json({ error: err.message });
  }
});

// POST /api/pseo/publish-batch — body { projectId, entryIds: [...],
// regenerate? }. Publishes multiple entries by reusing publishEntry() (the
// exact same function POST /publish above uses) for each one, STRICTLY
// SEQUENTIALLY — never in parallel. This matters because a publish commits +
// deploys to the SAME project repo; githubSync.js's runExclusiveForProject()
// already serializes the git-mutating section per project_id so parallel
// calls couldn't actually corrupt anything, but firing them concurrently
// would still mean N simultaneous deploys racing each other for no benefit,
// so this loop awaits each entry fully before starting the next — matching
// the frontend's own sequential-by-design batch loop (see PseoPlan.jsx).
// One entry's failure is caught and recorded in `results`, never aborting
// the rest of the batch. The frontend does NOT call this endpoint today —
// it drives its own sequential loop via repeated POST /publish calls instead,
// specifically so a large batch's total runtime (which can be many minutes)
// is never bound by a single HTTP request's timeout, and so each row's
// status can update live as it completes. This endpoint is kept as a real,
// working alternative for a future scheduler/automation to call directly in
// one request, where a single long-lived server-side call is fine.
router.post('/publish-batch', async (req, res) => {
  const { projectId, entryIds, regenerate } = req.body;
  if (!projectId) return res.status(400).json({ error: 'projectId is required' });
  if (!Array.isArray(entryIds) || !entryIds.length) {
    return res.status(400).json({ error: 'entryIds must be a non-empty array' });
  }

  const { data: project, error: projectError } = await supabase
    .from('landingpage_projects')
    .select('*')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) {
    return res.status(404).json({ error: 'project not found' });
  }

  console.log(`[pseo:publish-batch] starting — projectId=${projectId} entryCount=${entryIds.length}`);

  const results = [];
  let successCount = 0;
  let failCount = 0;

  for (let i = 0; i < entryIds.length; i++) {
    const entryId = entryIds[i];
    const progress = `${i + 1}/${entryIds.length}`;

    // Looked up per-entry, inside the loop, rather than in one batch
    // .in('id', entryIds) query up front — this is a handful of ids at a
    // time (a UI selection), not worth optimizing into one query, and doing
    // it per-entry keeps this loop's shape identical to POST /publish's own
    // lookup, so the two can never drift.
    const { data: entry, error: entryError } = await supabase
      .from('landingpage_pseo_entries')
      .select('*')
      .eq('id', entryId)
      .eq('project_id', projectId)
      .eq('user_id', req.user.id)
      .single();

    if (entryError || !entry) {
      console.error(`[pseo:publish-batch] ${progress} entry not found — entryId=${entryId}`);
      results.push({ entryId, ok: false, error: 'entry not found' });
      failCount++;
      continue;
    }

    try {
      const result = await publishEntry({ project, entry, regenerate, logTag: '[pseo:publish-batch]', usageContext: { userId: req.user.id, projectId, action: 'pseo_page' } });
      console.log(`[pseo:publish-batch] ${progress} done — entryId=${entryId} liveUrl=${result.liveUrl}`);
      results.push({ entryId, ok: true, liveUrl: result.liveUrl });
      successCount++;
    } catch (err) {
      console.error(`[pseo:publish-batch] ${progress} failed — entryId=${entryId}:`, err);
      results.push({ entryId, ok: false, error: err.message });
      failCount++;
    }
  }

  console.log(`[pseo:publish-batch] complete — projectId=${projectId} successCount=${successCount} failCount=${failCount}`);
  res.json({ results, successCount, failCount });
});

// POST /api/pseo/rerender — body { projectId, entryId }. Lightweight
// companion to POST /publish above, for fast design iteration: re-renders +
// re-publishes an entry using ONLY its already-saved generated_content/
// page_blueprint — never regenerates, and errors clearly (400, not a
// confusing downstream failure) if nothing's saved yet. This is the
// endpoint to hit repeatedly while tweaking renderPage.js/publishPage.js
// styling on a page whose content is already right, since it can never
// accidentally spend a Claude/SerpAPI call.
router.post('/rerender', async (req, res) => {
  const { projectId, entryId } = req.body;
  if (!projectId || !entryId) return res.status(400).json({ error: 'projectId and entryId are required' });

  const { data: project, error: projectError } = await supabase
    .from('landingpage_projects')
    .select('*')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) {
    return res.status(404).json({ error: 'project not found' });
  }

  const { data: entry, error: entryError } = await supabase
    .from('landingpage_pseo_entries')
    .select('*')
    .eq('id', entryId)
    .eq('project_id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (entryError || !entry) {
    return res.status(404).json({ error: 'entry not found' });
  }

  if (!entry.generated_content) {
    return res.status(400).json({
      error: 'No saved content for this entry yet — run POST /publish (or /write-content, /render-page) at least once before using /rerender.',
    });
  }

  try {
    console.log(`[pseo:rerender] using saved content (no Claude calls) — entryId=${entry.id}`);
    const siteProfile = await readSiteProfile(project);
    const rendered = renderPageTsx({
      content: entry.generated_content,
      blueprint: entry.page_blueprint,
      siteProfile,
      entry,
      slug: entry.keyword,
      companyName: project.company_name,
    });
    const publishResult = await publishPage({ project, rendered, entry, siteProfile, content: entry.generated_content });
    res.json({ ...publishResult, usedSavedContent: true });
  } catch (err) {
    console.error('[pseo:rerender] unhandled error:', err);
    res.status(502).json({ error: err.message });
  }
});

// ============================================================================
// PSEO PAGE EDITOR (CLAUDE.md §14) — lets a user hand-edit an already-
// published page's saved content (meta/lead/sections/FAQ/CTA), optionally
// regenerating one piece at a time via AI, then re-publish via the existing
// POST /rerender above (free — re-renders + re-publishes saved content, no
// regeneration). None of the three endpoints below touch GitHub/deploy at
// all; only /rerender does that, same as every other "just editing saved
// content" path in this file (getContentForEntry's own reuse logic).
// ============================================================================

// GET /api/pseo/entry-content/:entryId — loads an entry's saved content for
// the editor. Scoped by entryId + user_id (no separate projectId in the URL,
// per this feature's own spec) — project ownership is then re-derived from
// entry.project_id and re-checked below, so this can never leak a project
// the caller doesn't own even indirectly through an entry id.
router.get('/entry-content/:entryId', async (req, res) => {
  const { entryId } = req.params;

  const { data: entry, error: entryError } = await supabase
    .from('landingpage_pseo_entries')
    .select('*')
    .eq('id', entryId)
    .eq('user_id', req.user.id)
    .single();
  if (entryError || !entry) {
    return res.status(404).json({ error: 'entry not found' });
  }
  if (!entry.generated_content) {
    return res.status(400).json({
      error: 'No saved content for this entry yet — publish it at least once (POST /publish) before editing.',
    });
  }

  const { data: project, error: projectError } = await supabase
    .from('landingpage_projects')
    .select('*')
    .eq('id', entry.project_id)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) {
    return res.status(404).json({ error: 'project not found' });
  }

  // Read fresh (cheap — no Claude/SerpAPI) so the editor's link-insertion
  // suggestions always reflect the site's current real routes/blog section,
  // not a stale snapshot from whenever this page was first generated.
  // readSiteProfile() is designed to never throw (degrades to a partial
  // profile instead) — this try/catch is only a safety net for a genuinely
  // unexpected bug, same convention as every other caller of it.
  let siteProfile = null;
  try {
    siteProfile = await readSiteProfile(project);
  } catch (err) {
    console.error('[pseo:entry-content] readSiteProfile threw unexpectedly:', err);
  }

  console.log(`[pseo:entry-content] loaded — entryId=${entryId} projectId=${project.id}`);
  res.json({
    entryId: entry.id,
    projectId: entry.project_id,
    keyword: entry.keyword,
    pageType: entry.page_type,
    status: entry.status,
    liveUrl: entry.live_url,
    content: entry.generated_content,
    existingPages: siteProfile?.existingPages || [],
    blogListingRoute: siteProfile?.blogStructure?.listingRoute || null,
  });
});

// Checks generated_content is well-formed enough to save and later render —
// returns a human-readable error string, or null if valid. Deliberately
// permissive on individual field values (any string is fine) but strict on
// the STRUCTURE renderPageTsx() actually depends on (sections/faq must be
// arrays of the right shape) — a malformed save here would otherwise only
// surface as a confusing crash much later, inside POST /rerender's call into
// renderPageTsx().
function validateContentShape(content) {
  if (!content || typeof content !== 'object' || Array.isArray(content)) return 'content must be an object';
  if (content.meta !== undefined && (typeof content.meta !== 'object' || content.meta === null)) {
    return 'meta must be an object';
  }
  if (content.answerFirst !== undefined && content.answerFirst !== null && typeof content.answerFirst !== 'string') {
    return 'answerFirst must be a string';
  }
  if (!Array.isArray(content.sections)) return 'sections must be an array';
  for (let i = 0; i < content.sections.length; i++) {
    const s = content.sections[i];
    if (!s || typeof s !== 'object' || typeof s.heading !== 'string' || typeof s.bodyHtml !== 'string') {
      return `sections[${i}] must have a string "heading" and "bodyHtml"`;
    }
  }
  if (!Array.isArray(content.faq)) return 'faq must be an array';
  for (let i = 0; i < content.faq.length; i++) {
    const f = content.faq[i];
    if (!f || typeof f !== 'object' || typeof f.question !== 'string' || typeof f.answerHtml !== 'string') {
      return `faq[${i}] must have a string "question" and "answerHtml"`;
    }
  }
  if (content.cta !== undefined && content.cta !== null && typeof content.cta !== 'object') {
    return 'cta must be an object';
  }
  return null;
}

// PATCH /api/pseo/entry-content/:entryId — body { content }. Saves an edited
// generated_content object back onto the entry — a plain "save draft," never
// auto-publishes (that's a separate, explicit "Publish changes" action in
// the editor, calling POST /rerender). Same entryId+user_id scoping as GET
// above.
router.patch('/entry-content/:entryId', async (req, res) => {
  const { entryId } = req.params;
  const { content } = req.body;

  const { data: entry, error: entryError } = await supabase
    .from('landingpage_pseo_entries')
    .select('id')
    .eq('id', entryId)
    .eq('user_id', req.user.id)
    .single();
  if (entryError || !entry) {
    return res.status(404).json({ error: 'entry not found' });
  }

  const shapeError = validateContentShape(content);
  if (shapeError) {
    return res.status(400).json({ error: `Invalid content: ${shapeError}` });
  }

  const { data, error } = await supabase
    .from('landingpage_pseo_entries')
    .update({ generated_content: content })
    .eq('id', entryId)
    .select('generated_content')
    .single();
  if (error) {
    console.error('[pseo:entry-content] Supabase update failed:', error);
    return res.status(500).json({ error: error.message });
  }

  console.log(`[pseo:entry-content] saved draft — entryId=${entryId}`);
  res.json({ ok: true, content: data.generated_content });
});

// Parses the editor's flat sectionId scheme into { pieceType, index } —
// "answerFirst"/"cta" for the two singleton pieces, "section:<n>"/"faq:<n>"
// for an array item. Returns null for anything unrecognized so the route can
// 400 clearly rather than crashing on a bad index further down.
function parsePieceId(sectionId) {
  if (sectionId === 'answerFirst' || sectionId === 'cta') return { pieceType: sectionId, index: null };
  const sectionMatch = /^section:(\d+)$/.exec(sectionId || '');
  if (sectionMatch) return { pieceType: 'section', index: Number(sectionMatch[1]) };
  const faqMatch = /^faq:(\d+)$/.exec(sectionId || '');
  if (faqMatch) return { pieceType: 'faq', index: Number(faqMatch[1]) };
  return null;
}

// POST /api/pseo/regenerate-section — body { entryId, sectionId, instruction }.
// Regenerates ONE piece of an entry's already-written content — an existing
// section, the answer-first lead, the CTA, or a single FAQ answer — via
// contentWriter.js's regeneratePiece() (a single Claude call, reusing that
// file's own streaming/retry/fence-stripping machinery, per this feature's
// "reuse the content-writer's section-generation approach" spec). This is
// the ONLY paid operation anywhere in the page editor — every other editor
// action (typing directly, adding/removing an FAQ item, saving a draft,
// inserting a link) is free, plain-Supabase editing of already-saved
// content. Cheap even so: one section/lead/CTA/FAQ-answer per call, not a
// full-page regeneration. On success, the updated piece is merged into the
// entry's generated_content and saved immediately (not left for the
// frontend to separately PATCH) — this endpoint owns its own persistence, so
// an AI rewrite is never lost if the user navigates away before hitting
// "Save draft."
router.post('/regenerate-section', async (req, res) => {
  const { entryId, sectionId, instruction } = req.body;
  if (!entryId || !sectionId || !instruction) {
    return res.status(400).json({ error: 'entryId, sectionId, and instruction are required' });
  }

  const parsed = parsePieceId(sectionId);
  if (!parsed) {
    return res.status(400).json({
      error: `Invalid sectionId "${sectionId}" — expected "answerFirst", "cta", "section:<index>", or "faq:<index>"`,
    });
  }

  const { data: entry, error: entryError } = await supabase
    .from('landingpage_pseo_entries')
    .select('*')
    .eq('id', entryId)
    .eq('user_id', req.user.id)
    .single();
  if (entryError || !entry) {
    return res.status(404).json({ error: 'entry not found' });
  }
  if (!entry.generated_content) {
    return res.status(400).json({ error: 'No saved content for this entry yet.' });
  }

  const { data: project, error: projectError } = await supabase
    .from('landingpage_projects')
    .select('*')
    .eq('id', entry.project_id)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) {
    return res.status(404).json({ error: 'project not found' });
  }

  const content = entry.generated_content;
  let existing;
  if (parsed.pieceType === 'answerFirst') existing = { html: content.answerFirst };
  else if (parsed.pieceType === 'cta') existing = content.cta || {};
  else if (parsed.pieceType === 'section') existing = (content.sections || [])[parsed.index];
  else existing = (content.faq || [])[parsed.index];

  if ((parsed.pieceType === 'section' || parsed.pieceType === 'faq') && !existing) {
    return res.status(404).json({ error: `No ${parsed.pieceType} at index ${parsed.index}` });
  }

  console.log(
    `[pseo:regenerate-section] entryId=${entryId} pieceType=${parsed.pieceType}${parsed.index !== null ? ` index=${parsed.index}` : ''}`
  );

  try {
    const [companyData, siteProfile] = await Promise.all([loadCompanyData(project.id), readSiteProfile(project)]);
    const result = await regeneratePiece({
      pieceType: parsed.pieceType,
      existing,
      instruction,
      blueprint: entry.page_blueprint,
      companyData,
      siteProfile,
      usageContext: { userId: req.user.id, projectId: project.id, action: 'pseo_page' },
    });

    const updatedContent = { ...content };
    if (parsed.pieceType === 'answerFirst') {
      updatedContent.answerFirst = result.html;
    } else if (parsed.pieceType === 'cta') {
      updatedContent.cta = { ...(content.cta || {}), ...result };
    } else if (parsed.pieceType === 'section') {
      updatedContent.sections = [...content.sections];
      updatedContent.sections[parsed.index] = { ...updatedContent.sections[parsed.index], ...result };
    } else {
      updatedContent.faq = [...content.faq];
      updatedContent.faq[parsed.index] = { ...updatedContent.faq[parsed.index], ...result };
    }

    const { error: updateError } = await supabase
      .from('landingpage_pseo_entries')
      .update({ generated_content: updatedContent })
      .eq('id', entryId);
    if (updateError) {
      // The regeneration itself succeeded — don't fail the request over a
      // bookkeeping write error, but do surface it so the frontend can warn
      // the user this change may not have actually persisted.
      console.error('[pseo:regenerate-section] Supabase save failed:', updateError);
      return res.json({ ...result, content: updatedContent, saveWarning: updateError.message });
    }

    console.log(`[pseo:regenerate-section] saved — entryId=${entryId} pieceType=${parsed.pieceType}`);
    res.json({ ...result, content: updatedContent });
  } catch (err) {
    // regeneratePiece() deliberately THROWS on failure (unlike
    // writePageContent()'s own pieces) so a failed rewrite never silently
    // overwrites the user's existing, already-published content.
    console.error('[pseo:regenerate-section] failed:', err);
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
    .from('landingpage_projects')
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
  const subdomain = project.subdomain || `${slug}.${BASE_DOMAIN}`;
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

// Normalizes a header cell for flexible column matching: trims, lowercases,
// strips everything but letters/digits — so "Page Type", "page_type",
// "PageType", and "page-type" all collapse to the same "pagetype" key.
function normalizeHeader(cell) {
  return String(cell ?? '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Reads the header row and returns the column index to use for each field of
// interest, or -1 if that column wasn't present. keywordIdx falls back to
// column 0 (the first column) if no column is literally named
// keyword/keywords — matching the task's stated flexible-detection rule.
function detectUploadColumns(headerRow) {
  const normalized = headerRow.map(normalizeHeader);
  const find = (names) => normalized.findIndex((h) => names.includes(h));
  const keywordIdx = find(['keyword', 'keywords']);
  return {
    keywordIdx: keywordIdx !== -1 ? keywordIdx : 0,
    topicIdx: find(['topic']),
    pageTypeIdx: find(['pagetype']),
    industryIdx: find(['industry']),
    cityIdx: find(['city']),
  };
}

// Turns parsed CSV rows (array-of-arrays, first row = headers) into
// candidate entries. Never throws — a row that can't be read is skipped and
// noted in `warnings`, same "one bad row doesn't fail the whole upload"
// convention as generate.js's per-file extraction (§2/§6). Blank-keyword rows
// are skipped silently (not a warning-worthy problem — trailing blank lines
// are normal in a spreadsheet export).
function extractCandidateEntries(rows, warnings) {
  if (!rows.length) return { candidates: [], blankRowCount: 0 };
  const { keywordIdx, topicIdx, pageTypeIdx, industryIdx, cityIdx } = detectUploadColumns(rows[0]);

  const candidates = [];
  let blankRowCount = 0;
  for (let i = 1; i < rows.length; i++) {
    const rowNum = i + 1; // 1-indexed, matching what a spreadsheet app would show
    try {
      const row = rows[i] || [];
      const keyword = String(row[keywordIdx] ?? '').trim();
      if (!keyword) {
        blankRowCount++;
        continue;
      }
      const topic = topicIdx !== -1 ? String(row[topicIdx] ?? '').trim() : '';
      const pageType = pageTypeIdx !== -1 ? String(row[pageTypeIdx] ?? '').trim() : '';
      // industry/city have no dedicated landingpage_pseo_entries columns — folded
      // into `topic` (the closest existing free-text descriptive field)
      // rather than inventing new schema for two optional columns.
      const industry = industryIdx !== -1 ? String(row[industryIdx] ?? '').trim() : '';
      const city = cityIdx !== -1 ? String(row[cityIdx] ?? '').trim() : '';
      const extra = [industry, city].filter(Boolean).join(', ');
      const finalTopic = [topic, extra].filter(Boolean).join(' — ') || null;

      candidates.push({ keyword, topic: finalTopic, page_type: pageType || null });
    } catch (err) {
      warnings.push(`Row ${rowNum}: ${err.message}`);
    }
  }
  return { candidates, blankRowCount };
}

// Attaches uploaded keywords to the project's latest plan (highest
// month_index), creating a fresh draft plan if none exists yet. Deliberately
// NOT the full POST /plans logic (generatePlan(), existingKeywords, Claude) —
// this upload path spends zero Claude calls, so it only needs the plan-row
// shell to attach entries to, not AI-generated ones.
async function getOrCreateLatestPlan(projectId, userId) {
  const { data: latestPlan, error } = await supabase
    .from('landingpage_pseo_plans')
    .select('*')
    .eq('project_id', projectId)
    .order('month_index', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`Supabase select from landingpage_pseo_plans failed: ${error.message}`);
  if (latestPlan) return latestPlan;

  const { data: newPlan, error: insertError } = await supabase
    .from('landingpage_pseo_plans')
    .insert({ project_id: projectId, user_id: userId, month_index: 1, status: 'draft' })
    .select()
    .single();
  if (insertError) throw new Error(`Supabase insert into landingpage_pseo_plans failed: ${insertError.message}`);
  return newPlan;
}

// POST /api/pseo/entries/upload — multipart body { projectId, file }, file
// is a .csv (Excel/.xlsx/.xls support was deliberately left out of this pass
// — the npm `xlsx` package is pinned to a version with two unpatched
// high-severity CVEs (prototype pollution, ReDoS) that SheetJS only fixed in
// versions distributed via their own CDN rather than the npm registry;
// parsing untrusted uploaded files with it wasn't worth that risk. Revisit
// with the CDN-tarball install if Excel support becomes a real need).
// Bulk-adds keywords to a plan WITHOUT spending any Claude calls — no
// generatePlan(), no page-generation pipeline, just parsing + row inserts,
// so this is cheap and safe to test repeatedly. Never throws on a bad row
// (see extractCandidateEntries above); dedupes against every keyword already
// in this project's plans (case-insensitive, trimmed) plus duplicates within
// the same upload.
router.post('/entries/upload', upload.single('file'), async (req, res) => {
  const { projectId } = req.body;
  if (!projectId) return res.status(400).json({ error: 'projectId is required' });
  if (!req.file) return res.status(400).json({ error: 'file is required' });

  const { data: project, error: projectError } = await supabase
    .from('landingpage_projects')
    .select('id')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) {
    return res.status(404).json({ error: 'project not found' });
  }

  console.log(
    `[pseo:upload] request received — projectId=${projectId} userId=${req.user.id} filename=${req.file.originalname}`
  );

  const ext = (req.file.originalname.split('.').pop() || '').toLowerCase();
  if (ext !== 'csv') {
    return res.status(400).json({
      error: `Unsupported file type ".${ext}" — only .csv is supported right now (see CLAUDE.md §14 for why .xlsx/.xls were deferred).`,
    });
  }

  const parseResult = Papa.parse(req.file.buffer.toString('utf-8').trim(), { skipEmptyLines: true });
  const rows = parseResult.data;
  if (!rows.length) {
    return res.json({ added: 0, skipped: 0, duplicates: 0, warnings: ['File is empty'] });
  }

  const warnings = [];
  const { candidates, blankRowCount } = extractCandidateEntries(rows, warnings);
  console.log(
    `[pseo:upload] parsed ${candidates.length} candidate keyword(s) from ${rows.length - 1} data row(s), ${blankRowCount} blank`
  );

  const { data: existingEntries, error: existingError } = await supabase
    .from('landingpage_pseo_entries')
    .select('keyword')
    .eq('project_id', projectId);
  if (existingError) {
    console.error('[pseo:upload] Supabase select from landingpage_pseo_entries failed:', existingError);
    return res.status(500).json({ error: existingError.message });
  }
  const existingKeywords = new Set((existingEntries || []).map((e) => (e.keyword || '').trim().toLowerCase()));

  const toInsert = [];
  const seenInBatch = new Set();
  let duplicates = 0;
  for (const candidate of candidates) {
    const normalized = candidate.keyword.trim().toLowerCase();
    if (existingKeywords.has(normalized) || seenInBatch.has(normalized)) {
      duplicates++;
      continue;
    }
    seenInBatch.add(normalized);
    toInsert.push(candidate);
  }

  if (!toInsert.length) {
    console.log(`[pseo:upload] nothing new to insert — candidates=${candidates.length} duplicates=${duplicates}`);
    return res.json({ added: 0, skipped: blankRowCount, duplicates, warnings });
  }

  let plan;
  try {
    plan = await getOrCreateLatestPlan(projectId, req.user.id);
  } catch (err) {
    console.error('[pseo:upload] failed to get/create plan:', err);
    return res.status(500).json({ error: err.message });
  }
  console.log(`[pseo:upload] attaching to plan — planId=${plan.id} monthIndex=${plan.month_index}`);

  const { data: inserted, error: insertError } = await supabase
    .from('landingpage_pseo_entries')
    .insert(
      toInsert.map((c) => ({
        plan_id: plan.id,
        project_id: projectId,
        user_id: req.user.id,
        keyword: c.keyword,
        topic: c.topic,
        page_type: c.page_type,
        status: 'pending',
      }))
    )
    .select();
  if (insertError) {
    console.error('[pseo:upload] Supabase insert into landingpage_pseo_entries failed:', insertError);
    return res.status(500).json({ error: insertError.message });
  }

  console.log(
    `[pseo:upload] complete — added=${inserted.length} skipped=${blankRowCount} duplicates=${duplicates} warnings=${warnings.length}`
  );
  res.json({ added: inserted.length, skipped: blankRowCount, duplicates, warnings, planId: plan.id });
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
    .from('landingpage_projects')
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
      .from('landingpage_pseo_entries')
      .select('keyword, page_path, live_url')
      .eq('project_id', projectId)
      .eq('user_id', req.user.id)
      .eq('status', 'published');
    if (entriesError) {
      console.error('[pseo:insights-hub] Supabase select from landingpage_pseo_entries failed:', entriesError);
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
    const subdomain = project.subdomain || `${slug}.${BASE_DOMAIN}`;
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
    .from('landingpage_pseo_entries')
    .update({ status })
    .in('id', ids)
    .eq('user_id', req.user.id)
    .select();
  if (error) {
    console.error('Supabase bulk update to landingpage_pseo_entries failed:', error);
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
    .from('landingpage_pseo_entries')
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
