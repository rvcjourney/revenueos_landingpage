import { supabase } from '../lib/supabase.js';
import { setStage, STAGES } from '../lib/stages.js';
import { cancelBuildPoll, storeImageManifest, completeBuildAndContinue } from '../lib/buildPoller.js';
import { generateAndInjectImages } from '../lib/imagePipeline.js';
import { runGithubSync } from '../lib/githubSync.js';
import { runValidation } from '../lib/validate.js';
import { runDeployment } from '../lib/deploy.js';
import { ensureImagesPresent } from '../lib/imageVerify.js';
import { getStructuredContent } from '../lib/mcpBridge.js';
import { isAdminUser } from '../lib/admin.js';
import { createRouter } from '../lib/asyncHandler.js';

const router = createRouter();

router.get('/', async (req, res) => {
  const limit = Number(req.query.limit) || 20;
  const { data, error } = await supabase
    .from('lpb_generations')
    .select('id, project_id, stage, stage_status, created_at')
    .eq('user_id', req.user.id)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) {
    console.error('Supabase select from lpb_generations failed:', error);
    return res.status(500).json({ error: error.message, supabaseError: error.message });
  }
  res.json(data);
});

router.get('/:id', async (req, res) => {
  const { data, error } = await supabase
    .from('lpb_generations')
    .select('*')
    .eq('id', req.params.id)
    .eq('user_id', req.user.id)
    .single();
  if (error || !data) {
    return res.status(404).json({ error: 'generation not found' });
  }
  let githubRepo = null;
  let liveUrl = null;
  if (data.project_id) {
    const { data: proj } = await supabase
      .from('lpb_projects')
      .select('github_repo, live_url')
      .eq('id', data.project_id)
      .single();
    githubRepo = proj?.github_repo || null;
    liveUrl = proj?.live_url || null;
  }

  // Non-admins get `stage`/`stage_status`/`liveUrl`/timestamps only — enough
  // to drive the friendly SimpleStatus view — never repo names, replId/
  // replUrl, validation internals, or raw bridge/deploy payloads. This is
  // enforced here, not just by what the frontend chooses to render, so a
  // curious user opening devtools' Network tab can't see it either. Fields
  // set to `undefined` are dropped entirely by JSON.stringify.
  const admin = isAdminUser(req.user.id);
  res.json({
    stage: data.stage,
    stage_status: data.stage_status,
    error: admin ? data.error_message : undefined,
    replId: admin ? getStructuredContent(data.bridge_response)?.replId || null : undefined,
    replUrl: admin ? getStructuredContent(data.bridge_response)?.replUrl || null : undefined,
    imageManifest: admin ? data.image_manifest || null : undefined,
    generatedImages: admin ? data.generated_images || null : undefined,
    githubRepo: admin ? githubRepo : undefined,
    validationResult: admin ? data.validation_result || null : undefined,
    liveUrl,
    projectId: data.project_id || null,
    createdAt: data.created_at,
    updatedAt: data.updated_at,
    bridgeResponse: admin ? data.bridge_response || null : undefined,
    deployResult: admin ? data.deploy_result || null : undefined,
  });
});

router.post('/:id/complete', async (req, res) => {
  const generationId = req.params.id;

  const { data, error } = await supabase
    .from('lpb_generations')
    .select('bridge_response, mode')
    .eq('id', generationId)
    .eq('user_id', req.user.id)
    .single();
  if (error || !data) {
    return res.status(404).json({ error: 'generation not found' });
  }

  cancelBuildPoll(generationId);

  const replId = getStructuredContent(data?.bridge_response)?.replId;
  if (!replId) {
    // Surfaced as a failed stage rather than silently doing nothing — a
    // missing replId used to mean the button did nothing with zero
    // indication why, which read as a stall identical to a stuck poll.
    await setStage(
      generationId,
      'replit_building',
      'failed',
      'Could not determine replId for this generation — cannot continue the pipeline'
    );
    return res.json({ ok: true });
  }

  // Fire-and-forget: the downstream chain can take minutes (images, GitHub
  // push polling, deploy), and this button's response shouldn't wait on it.
  // skipImages keeps this manual path consistent with the automatic poller
  // (buildPoller.js) — an update-mode generation never touches
  // image-manifest.json, so there's nothing to regenerate here either.
  completeBuildAndContinue(generationId, replId, data.mode === 'update').catch((err) =>
    console.error(`completeBuildAndContinue failed for generation ${generationId}:`, err)
  );

  res.json({ ok: true });
});

// Re-triggers the pipeline continuation from whatever stage a generation is
// currently stuck on, without regenerating from scratch (which re-spends
// Replit credits). Only meaningful once a Replit build exists — scraping/
// prompt_compilation happen inline in POST /api/generate itself, before any
// bridge call, so there's nothing on Replit's side yet to resume.
router.post('/:id/resume', async (req, res) => {
  const generationId = req.params.id;
  const { data: gen, error } = await supabase
    .from('lpb_generations')
    .select('*')
    .eq('id', generationId)
    .eq('user_id', req.user.id)
    .single();
  if (error || !gen) {
    return res.status(404).json({ error: 'generation not found' });
  }

  // ?from=<stage> rewinds the row to an earlier stage before dispatching —
  // e.g. a generation already past `validation` and stuck at `deployment`
  // can be sent back through validation's app-dir re-scoring without
  // hand-editing Supabase. Omit it (default) to resume from wherever the
  // row currently sits, unchanged behavior.
  const from = req.query.from;
  if (from !== undefined && !STAGES.includes(from)) {
    return res.status(400).json({ error: `Unknown stage "${from}" for ?from=` });
  }
  const stage = from || gen.stage;
  if (from && from !== gen.stage) {
    await setStage(generationId, from, 'running');
  }

  if (!stage || stage === 'scraping' || stage === 'prompt_compilation') {
    return res.status(400).json({
      error: `Cannot resume from stage "${stage || 'none'}" — no Replit build has started yet for this generation. Submit a new generation instead.`,
    });
  }

  const replId = getStructuredContent(gen.bridge_response)?.replId;
  if (!replId) {
    return res.status(400).json({ error: 'Could not determine replId for this generation — cannot resume' });
  }

  let project = null;
  if (gen.project_id) {
    const { data: proj } = await supabase
      .from('lpb_projects')
      .select('github_repo, last_pushed_commit')
      .eq('id', gen.project_id)
      .single();
    project = proj;
  }

  let resumeFn;
  switch (stage) {
    case 'replit_building':
      // Same skipImages consistency as POST /:id/complete above — an
      // update-mode generation resumed from here shouldn't regenerate images.
      resumeFn = () => completeBuildAndContinue(generationId, replId, gen.mode === 'update');
      break;
    case 'image_manifest':
      resumeFn = () => storeImageManifest(generationId, replId);
      break;
    case 'image_generation':
    case 'image_injection':
      if (!gen.image_manifest) {
        return res.status(400).json({ error: 'No stored image manifest to resume image generation from' });
      }
      // Re-runs the whole manifest, including entries that already
      // succeeded last time — this is correct but not optimally cheap; see
      // CLAUDE.md §7 for the known limitation.
      resumeFn = () => generateAndInjectImages(generationId, replId, gen.image_manifest);
      break;
    case 'github_sync':
      resumeFn = () => runGithubSync(generationId, replId);
      break;
    case 'validation': {
      if (!project?.github_repo || !project?.last_pushed_commit) {
        return res.status(400).json({ error: 'Missing github_repo/last_pushed_commit — resume github_sync first' });
      }
      const slashIdx = project.github_repo.indexOf('/');
      const org = project.github_repo.slice(0, slashIdx);
      const repoName = project.github_repo.slice(slashIdx + 1);
      resumeFn = () => runValidation(generationId, gen.project_id, org, repoName, project.last_pushed_commit);
      break;
    }
    case 'image_verification':
      if (!project?.github_repo) {
        return res.status(400).json({ error: 'Missing github_repo — resume github_sync first' });
      }
      // Only continues on to deployment if verification actually passes (or
      // legitimately found nothing to verify) — same gate validate.js's own
      // continuation uses, so resuming from here can never skip straight to
      // deployment past a genuine image_verification failure.
      resumeFn = async () => {
        const result = await ensureImagesPresent(generationId);
        if (result.ok) {
          await runDeployment(generationId, gen.project_id, project.github_repo);
        }
      };
      break;
    case 'deployment':
    case 'live':
      if (!project?.github_repo) {
        return res.status(400).json({ error: 'Missing github_repo — resume github_sync first' });
      }
      resumeFn = () => runDeployment(generationId, gen.project_id, project.github_repo);
      break;
    default:
      return res.status(400).json({ error: `Unknown stage "${stage}"` });
  }

  resumeFn().catch((err) => console.error(`Resume failed for generation ${generationId} at stage ${stage}:`, err));
  res.json({ ok: true, resumedFrom: stage });
});

export default router;
