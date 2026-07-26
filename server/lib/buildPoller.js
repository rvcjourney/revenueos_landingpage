import { supabase } from './supabase.js';
import { callBridgeTool, fetchImageManifest } from './mcpBridge.js';
import { setStage } from './stages.js';
import { generateAndInjectImages } from './imagePipeline.js';
import { runGithubSync } from './githubSync.js';

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Called right after replit_building reaches 'done' (from tick() below, or
// from the manual "Mark as complete" override in routes/generations.js). One
// retry after 30s if the first attempt fails — the Agent may still be
// writing image-manifest.json right after it reports the build DONE.
export async function storeImageManifest(generationId, replId) {
  await setStage(generationId, 'image_manifest', 'running');
  let result = await fetchImageManifest(replId);
  if (!result.ok) {
    await delay(30000);
    result = await fetchImageManifest(replId);
  }
  if (!result.ok) {
    await setStage(generationId, 'image_manifest', 'failed', result.error);
    // No manifest means the image stages never run — github_sync is still
    // the next step (see CLAUDE.md §7).
    await runGithubSync(generationId, replId);
    return;
  }
  const { error } = await supabase
    .from('lpb_generations')
    .update({ image_manifest: result.manifest })
    .eq('id', generationId);
  if (error) {
    console.error('Supabase update image_manifest failed:', error);
    await setStage(generationId, 'image_manifest', 'failed', error.message);
    return;
  }
  await setStage(generationId, 'image_manifest', 'done');
  await generateAndInjectImages(generationId, replId, result.manifest);
}

// ask_question spends Agent credits per call — default interval is
// deliberately 30s, not tighter, to keep that spend reasonable. Both are
// env-overridable, neither is required (see env.js).
const POLL_INTERVAL_MS = Number(process.env.BUILD_POLL_INTERVAL_MS) || 30000;
const POLL_TIMEOUT_MS = Number(process.env.BUILD_POLL_TIMEOUT_MS) || 20 * 60 * 1000;

const activePolls = new Map(); // generationId -> setInterval handle

export function startBuildPoll(generationId, replId, deadline = Date.now() + POLL_TIMEOUT_MS) {
  const tick = async () => {
    if (Date.now() > deadline) {
      cancelBuildPoll(generationId);
      const minutes = Math.round(POLL_TIMEOUT_MS / 60000);
      await setStage(
        generationId,
        'replit_building',
        'failed',
        `Timed out waiting for build completion after ${minutes} minutes — use "Mark as complete" if the app is actually running.`
      );
      return;
    }
    const result = await callBridgeTool('ask_question', {
      replId,
      question: 'Is the build finished and the app running? Answer only DONE or IN PROGRESS.',
    });
    if (!result.ok) return; // transient bridge failure — just try again next tick
    const answer = (result.data?.structuredContent?.response || '').trim().toUpperCase();
    if (answer.startsWith('DONE')) {
      cancelBuildPoll(generationId);
      await setStage(generationId, 'replit_building', 'done');
      await storeImageManifest(generationId, replId);
    }
  };
  const intervalId = setInterval(() => {
    tick().catch((err) => console.error(`Build poll error for generation ${generationId}:`, err));
  }, POLL_INTERVAL_MS);
  activePolls.set(generationId, intervalId);
}

export function cancelBuildPoll(generationId) {
  const intervalId = activePolls.get(generationId);
  if (intervalId) {
    clearInterval(intervalId);
    activePolls.delete(generationId);
  }
}

// Called once on server boot. The poll registry above is in-memory, so a
// restart silently drops any poll in progress — this resumes each one still
// within its original timeout window, and fails (rather than hangs forever)
// any that already ran out the clock while the server was down.
export async function resumeInterruptedPolls() {
  const { data, error } = await supabase
    .from('lpb_generations')
    .select('id, updated_at, bridge_response')
    .eq('stage', 'replit_building')
    .eq('stage_status', 'running');
  if (error) {
    console.error('Failed to query interrupted builds on boot:', error);
    return;
  }
  for (const row of data || []) {
    const replId = row.bridge_response?.structuredContent?.replId;
    const deadline = new Date(row.updated_at).getTime() + POLL_TIMEOUT_MS;
    if (!replId || Date.now() > deadline) {
      await setStage(row.id, 'replit_building', 'failed', 'poll lost on restart');
      continue;
    }
    startBuildPoll(row.id, replId, deadline);
    console.log(`Resumed build poll for generation ${row.id}`);
  }
}
