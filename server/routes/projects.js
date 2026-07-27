import { Router } from 'express';
import { supabase } from '../lib/supabase.js';

const router = Router();

router.get('/', async (req, res) => {
  const { data, error } = await supabase
    .from('lpb_projects')
    .select('*')
    .eq('user_id', req.user.id)
    .order('created_at', { ascending: false });

  if (error) {
    console.error('Supabase select from lpb_projects failed:', error);
    return res.status(500).json({ error: error.message, supabaseError: error.message });
  }
  res.json(data);
});

export default router;
