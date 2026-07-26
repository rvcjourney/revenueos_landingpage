import { Router } from 'express';
import { supabase } from '../lib/supabase.js';
import { setStage } from '../lib/stages.js';
import { cancelBuildPoll } from '../lib/buildPoller.js';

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
  res.json({
    stage: data.stage,
    stage_status: data.stage_status,
    error: data.error_message,
    replId: data.bridge_response?.structuredContent?.replId || null,
    replUrl: data.bridge_response?.structuredContent?.replUrl || null,
  });
});

router.post('/:id/complete', async (req, res) => {
  const generationId = req.params.id;
  cancelBuildPoll(generationId);
  await setStage(generationId, 'replit_building', 'done');
  res.json({ ok: true });
});

export default router;
