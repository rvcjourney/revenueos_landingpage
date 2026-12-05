import { supabase } from '../lib/supabase.js';
import { callBridgeTool, getStructuredContent } from '../lib/mcpBridge.js';
import { makeProjectId } from '../lib/slug.js';
import { createRouter } from '../lib/asyncHandler.js';

const router = createRouter();

router.get('/', async (req, res) => {
  const { query, limit } = req.query;
  const result = await callBridgeTool('list_apps', { query, limit: limit ? Number(limit) : undefined });
  if (!result.ok) {
    return res.status(502).json({ error: 'Failed to list apps from bridge', bridgeResponse: result.data });
  }
  res.json({ apps: getStructuredContent(result.data)?.apps || [] });
});

router.post('/import', async (req, res) => {
  const { replId, title } = req.body;
  if (!replId) return res.status(400).json({ error: 'replId is required' });

  const { data: existing, error: lookupError } = await supabase
    .from('landingpage_projects')
    .select('*')
    .eq('repl_id', replId)
    .maybeSingle();
  if (lookupError) console.error('Supabase select from landingpage_projects failed:', lookupError);
  if (existing) return res.json({ project: existing, alreadyExists: true });

  const id = await makeProjectId(title);
  const { data, error } = await supabase
    .from('landingpage_projects')
    .insert({ id, repl_id: replId, company_name: title || 'Untitled', user_id: req.user.id, is_lpb_project: true })
    .select()
    .single();
  if (error) {
    console.error('Supabase insert into landingpage_projects failed (import):', error);
    return res.status(500).json({ error: error.message, supabaseError: error.message });
  }
  res.json({ project: data });
});

export default router;
