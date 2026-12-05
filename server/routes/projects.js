import { supabase } from '../lib/supabase.js';
import { createRouter } from '../lib/asyncHandler.js';

const router = createRouter();

// Picks a thumbnail candidate from a generation's already-generated images —
// no separate capture/screenshot pipeline, just reuses the Gemini image
// pipeline's own output. Prefers the manifest entry whose `section` is
// "hero"; null if there's no manifest yet or nothing uploaded successfully.
function pickThumbnailUrl(generation) {
  if (!generation?.image_manifest || !generation?.generated_images) return null;
  const heroEntry = generation.image_manifest.find((m) => m.section === 'hero');
  if (!heroEntry) return null;
  const uploaded = generation.generated_images.find((g) => g.id === heroEntry.id && g.status === 'uploaded');
  return uploaded?.storage_url || null;
}

// Must match server/gen/htmlAgent.js's own GA_ID_RE exactly — that's the
// regex actually gating what gets injected into generated pages, this one
// only gates what's allowed to be SAVED. Duplicated rather than imported
// (this file has no existing dependency on the gen/ pipeline, and it's one
// line) — if either changes, update both.
const GA_ID_RE = /^G-[A-Z0-9]+$/;

// The dashboard-list endpoint: this project's rows plus each one's latest
// generation's stage/status/thumbnail, merged in JS — not a SQL view or
// nested PostgREST select, same plain-queries-plus-merge pattern already
// used elsewhere in this codebase (e.g. generations.js's githubRepo/liveUrl
// lookup).
router.get('/', async (req, res) => {
  const { data: projects, error: projectsError } = await supabase
    .from('landingpage_projects')
    .select('*')
    .eq('user_id', req.user.id)
    .order('created_at', { ascending: false });

  if (projectsError) {
    console.error('Supabase select from landingpage_projects failed:', projectsError);
    return res.status(500).json({ error: projectsError.message, supabaseError: projectsError.message });
  }

  if (!projects.length) {
    return res.json([]);
  }

  const { data: generations, error: generationsError } = await supabase
    .from('landingpage_generations')
    .select('id, project_id, stage, stage_status, image_manifest, generated_images, created_at')
    .in(
      'project_id',
      projects.map((p) => p.id)
    )
    .order('created_at', { ascending: false });

  if (generationsError) {
    console.error('Supabase select from landingpage_generations failed:', generationsError);
    return res.status(500).json({ error: generationsError.message, supabaseError: generationsError.message });
  }

  // generations is newest-first, so the first match per project_id is its
  // latest generation.
  const latestByProject = new Map();
  for (const gen of generations) {
    if (!latestByProject.has(gen.project_id)) latestByProject.set(gen.project_id, gen);
  }

  const result = projects.map((project) => {
    const latest = latestByProject.get(project.id);
    return {
      ...project,
      stage: latest?.stage || null,
      stageStatus: latest?.stage_status || null,
      thumbnailUrl: pickThumbnailUrl(latest),
      latestGenerationId: latest?.id || null,
    };
  });

  res.json(result);
});

// Saves or clears this project's GA4 measurement id. Empty string and null
// both mean "clear it" (stored as null either way) — anything else must
// match GA_ID_RE or the request is rejected outright, so a typo'd id can
// never silently reach a generated page's <head> (server/gen/htmlAgent.js's
// injectAnalyticsSnippet() trusts this column's value without re-validating
// it at injection time, aside from its own identical GA_ID_RE no-op guard).
router.patch('/:id', async (req, res) => {
  const { ga_measurement_id: rawValue } = req.body || {};

  let value;
  if (rawValue === null || rawValue === '') {
    value = null;
  } else if (typeof rawValue === 'string' && GA_ID_RE.test(rawValue)) {
    value = rawValue;
  } else {
    return res.status(400).json({ error: 'ga_measurement_id must match G-XXXXXXXXXX, or be empty/null to clear it' });
  }

  const { data, error } = await supabase
    .from('landingpage_projects')
    .update({ ga_measurement_id: value })
    .eq('id', req.params.id)
    .eq('user_id', req.user.id)
    .select('ga_measurement_id')
    .maybeSingle();
  if (error) {
    console.error('Supabase update to landingpage_projects (ga_measurement_id) failed:', error);
    return res.status(500).json({ error: error.message });
  }
  if (!data) return res.status(404).json({ error: 'project not found' });

  res.json({ ga_measurement_id: data.ga_measurement_id });
});

export default router;
