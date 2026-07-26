import { Router } from 'express';
import { supabase } from '../lib/supabase.js';
import { setStage } from '../lib/stages.js';
import { cancelBuildPoll, storeImageManifest } from '../lib/buildPoller.js';

const router = Router();

router.get('/', async (req, res) => {
  const limit = Number(req.query.limit) || 20;
  const { data, error } = await supabase
    .from('lpb_generations')
    .select('id, project_id, stage, stage_status, created_at')
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) {
    console.error('Supabase select from lpb_generations failed:', error);
    return res.status(500).json({ error: error.message, supabaseError: error.message });
  }
  res.json(data);
});

router.get('/:id', async (req, res) => {
  const { data, error } = await supabase.from('lpb_generations').select('*').eq('id', req.params.id).single();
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
  res.json({
    stage: data.stage,
    stage_status: data.stage_status,
    error: data.error_message,
    replId: data.bridge_response?.structuredContent?.replId || null,
    replUrl: data.bridge_response?.structuredContent?.replUrl || null,
    imageManifest: data.image_manifest || null,
    generatedImages: data.generated_images || null,
    githubRepo,
    validationResult: data.validation_result || null,
    liveUrl,
    projectId: data.project_id || null,
    createdAt: data.created_at,
    updatedAt: data.updated_at,
    bridgeResponse: data.bridge_response || null,
    deployResult: data.deploy_result || null,
  });
});

router.post('/:id/complete', async (req, res) => {
  const generationId = req.params.id;
  cancelBuildPoll(generationId);
  await setStage(generationId, 'replit_building', 'done');

  // Fire-and-forget: storeImageManifest can take 30s+ if it needs its retry,
  // and this button's response shouldn't wait on that.
  const { data } = await supabase
    .from('lpb_generations')
    .select('bridge_response')
    .eq('id', generationId)
    .single();
  const replId = data?.bridge_response?.structuredContent?.replId;
  if (replId) {
    storeImageManifest(generationId, replId).catch((err) =>
      console.error(`storeImageManifest failed for generation ${generationId}:`, err)
    );
  }

  res.json({ ok: true });
});

export default router;
