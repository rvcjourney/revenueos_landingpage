import { supabase } from './supabase.js';
import { callBridgeTool } from './mcpBridge.js';
import { setStage } from './stages.js';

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
