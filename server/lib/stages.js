import { supabase } from './supabase.js';

// Every stage in this list is implemented.
//
// preview_ready — HTML-gen path only (server/routes/generate.js's
// runHtmlGenBuild(), behind USE_HTML_GEN). Sits after the generation stages
// (site_building/image_manifest/image_generation/image_injection) and
// before github_sync: once generateSite() finishes, the row is deliberately
// left here at stage_status 'done' — nothing is pushed to GitHub or deployed
// yet, that only happens once a separate, user-triggered "Publish" action
// calls pushHtmlSiteAndContinue() (server/lib/htmlSitePush.js) directly, a
// later step. The Replit path never sets this stage at all — its own flow
// goes straight from image_injection-adjacent processing into github_sync
// via runGithubSync(), completely independent of this stage's existence.
export const STAGES = [
  'scraping',
  'prompt_compilation',
  'site_building',
  'image_manifest',
  'image_generation',
  'image_injection',
  'preview_ready',
  'github_sync',
  'validation',
  'image_verification',
  'deployment',
  'live',
];

export async function setStage(generationId, stage, status, errorMessage = null) {
  if (!generationId) return;
  const { error } = await supabase
    .from('landingpage_generations')
    .update({ stage, stage_status: status, error_message: errorMessage, updated_at: new Date().toISOString() })
    .eq('id', generationId);
  if (error) console.error(`Supabase setStage(${stage}, ${status}) failed:`, error);
}
