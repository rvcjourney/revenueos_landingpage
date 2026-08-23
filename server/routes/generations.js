import fs from 'node:fs/promises';
import path from 'node:path';
import { supabase } from '../lib/supabase.js';
import { setStage, STAGES } from '../lib/stages.js';
import { cancelBuildPoll, storeImageManifest, completeBuildAndContinue } from '../lib/buildPoller.js';
import { generateAndInjectImages } from '../lib/imagePipeline.js';
import { runGithubSync } from '../lib/githubSync.js';
import { runValidation } from '../lib/validate.js';
import { runDeployment } from '../lib/deploy.js';
import { ensureImagesPresent } from '../lib/imageVerify.js';
import { pushHtmlSiteAndContinue } from '../lib/htmlSitePush.js';
import { getStructuredContent } from '../lib/mcpBridge.js';
import { isAdminUser } from '../lib/admin.js';
import { createRouter } from '../lib/asyncHandler.js';
import genConfig from '../gen/config.js';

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
    // Friendly HTML-gen sub-stage text (e.g. "Writing page content
    // (/services)") — deliberately NOT gated behind `admin` like every field
    // below it. It's plain, non-technical progress text (never a repo name,
    // id, or raw error), safe for every user to see, and is exactly what
    // lets a regular user's SimpleStatus view show real movement instead of
    // one frozen "Building" phase. Always null for a Replit-path row (that
    // path never writes this column) and null once the HTML-gen pipeline
    // itself moves past replit_building (see generate.js's runHtmlGenBuild()).
    subStage: data.sub_stage || null,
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

  // HTML-vs-Replit signal: an HTML-gen generation (server/gen, behind
  // USE_HTML_GEN — see generate.js's runHtmlGenBuild()) never calls the MCP
  // bridge at all, so bridge_response is never set for it — not at insert
  // time, and no later write sets it either (unlike the Replit path, which
  // always writes bridge_response — even {ok:false, data:{error:...}} on a
  // failed bridge call — in its own final lpb_generations update before
  // responding). By the time a generation can reach this route at all, every
  // Replit-path row has therefore already had bridge_response written, so
  // "no bridge_response" reliably means "this is an HTML-gen row" for any
  // generation whose stage is replit_building or later — earlier stages
  // (scraping/prompt_compilation) are already rejected above. repl_id being
  // null is NOT used as the primary signal on its own: a rare historical
  // edge case (CLAUDE.md §5/§11's ".result-wrapper" incident) could in
  // theory leave a genuine Replit-path project row with repl_id: null too.
  const isHtmlGen = !gen.bridge_response;

  let replId = null;
  if (!isHtmlGen) {
    replId = getStructuredContent(gen.bridge_response)?.replId;
    if (!replId) {
      return res.status(400).json({ error: 'Could not determine replId for this generation — cannot resume' });
    }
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

  if (isHtmlGen) {
    // HTML-gen generator-agnostic downstream chain — same stages as the
    // Replit path from github_sync onward (validation/image_verification/
    // deployment/live all run inside runValidation() itself), but every
    // validation/deployment call here must carry { static: true } — a
    // pushed static-HTML site has no Vite monorepo to locate and no build
    // step to check for; omitting this flag is exactly the bug this resume
    // path is fixing (see CLAUDE.md's own audit note on this).
    switch (stage) {
      case 'replit_building':
        // HTML-gen has no async external build to poll — generateSite() and
        // the downstream push already run synchronously inside one
        // fire-and-forget call (runHtmlGenBuild()). A generation stuck
        // 'running' here means the server died mid-generateSite() call —
        // the only way to resume is to run generateSite() again from
        // scratch, which necessarily re-spends real Claude/Gemini credits
        // (the compiled COMPANY_DATA text isn't persisted anywhere for this
        // path — see CLAUDE.md's own trace). Deliberately NOT done
        // automatically; same "never silently regenerate" principle as the
        // scraping/prompt_compilation rejection above.
        return res.status(400).json({
          error:
            'Cannot resume "replit_building" for an HTML-gen generation — the site was never finished generating, and resuming would require regenerating it from scratch (real Claude/Gemini cost). Submit a new generation instead.',
        });
      case 'image_manifest':
      case 'image_generation':
      case 'image_injection':
        // These are Replit-only stages (server/lib/buildPoller.js /
        // imagePipeline.js) — the HTML-gen pipeline generates and writes its
        // own images directly into html-site/assets/ inside generateSite()
        // itself, before anything is ever pushed, so a generation actually
        // stuck at one of these stage names could not really be HTML-gen in
        // the first place.
        return res.status(400).json({
          error: `Stage "${stage}" does not apply to HTML-gen generations (no separate image-manifest step) — cannot resume from here.`,
        });
      case 'github_sync': {
        // The one case this fix specifically targets: re-collect whatever
        // generateSite() already wrote to disk and re-enter the same push
        // + validate/deploy chain generate.js's own fresh-build path uses
        // (server/lib/htmlSitePush.js — shared, not reimplemented).
        if (!gen.project_id) {
          return res.status(400).json({ error: 'This generation has no project_id — cannot resume' });
        }
        const siteDir = path.join(genConfig.runDir(gen.project_id), 'html-site');
        try {
          await fs.access(siteDir);
        } catch {
          // Flagged, not silently regenerated — the run directory not
          // existing means this generation's site files are gone (e.g. never
          // written, or removed since), and re-collecting from disk is
          // impossible. Resuming from here would require a full
          // regeneration, which this route deliberately never does on its
          // own.
          return res.status(400).json({
            error: `Cannot resume "github_sync" — no generated site files found on disk at ${siteDir}. The site must be regenerated from scratch to resume (not done automatically here).`,
          });
        }
        resumeFn = () => pushHtmlSiteAndContinue({ generationId, projectId: gen.project_id, siteDir });
        break;
      }
      case 'validation': {
        if (!project?.github_repo || !project?.last_pushed_commit) {
          return res.status(400).json({ error: 'Missing github_repo/last_pushed_commit — resume github_sync first' });
        }
        const slashIdx = project.github_repo.indexOf('/');
        const org = project.github_repo.slice(0, slashIdx);
        const repoName = project.github_repo.slice(slashIdx + 1);
        resumeFn = () =>
          runValidation(generationId, gen.project_id, org, repoName, project.last_pushed_commit, { static: true });
        break;
      }
      case 'image_verification':
        if (!project?.github_repo) {
          return res.status(400).json({ error: 'Missing github_repo — resume github_sync first' });
        }
        resumeFn = async () => {
          const result = await ensureImagesPresent(generationId);
          if (result.ok) {
            await runDeployment(generationId, gen.project_id, project.github_repo, { static: true });
          }
        };
        break;
      case 'deployment':
      case 'live':
        if (!project?.github_repo) {
          return res.status(400).json({ error: 'Missing github_repo — resume github_sync first' });
        }
        resumeFn = () => runDeployment(generationId, gen.project_id, project.github_repo, { static: true });
        break;
      default:
        return res.status(400).json({ error: `Unknown stage "${stage}"` });
    }
  } else {
    // Replit path — UNCHANGED from before this fix.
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
  }

  resumeFn().catch((err) => console.error(`Resume failed for generation ${generationId} at stage ${stage}:`, err));
  res.json({ ok: true, resumedFrom: stage, htmlGen: isHtmlGen });
});

export default router;
