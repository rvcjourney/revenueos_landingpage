import { supabase } from './supabase.js';

// scraping/prompt_compilation/replit_building/image_manifest/image_generation/
// image_injection are implemented today; the rest are reserved for the
// future github sync / deploy pipeline.
export const STAGES = [
  'scraping',
  'prompt_compilation',
  'replit_building',
  'image_manifest',
  'image_generation',
  'image_injection',
  'github_sync',
  'validation',
  'deployment',
  'live',
];

export async function setStage(generationId, stage, status, errorMessage = null) {
  if (!generationId) return;
  const { error } = await supabase
    .from('lpb_generations')
    .update({ stage, stage_status: status, error_message: errorMessage, updated_at: new Date().toISOString() })
    .eq('id', generationId);
  if (error) console.error(`Supabase setStage(${stage}, ${status}) failed:`, error);
}
