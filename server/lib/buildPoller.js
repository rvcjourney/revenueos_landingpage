import { supabase } from './supabase.js';
import { callBridgeTool, fetchImageManifest, getStructuredContent, normalizeManifest } from './mcpBridge.js';
import { setStage } from './stages.js';
import { generateAndInjectImages } from './imagePipeline.js';
import { runGithubSync, githubHeaders } from './githubSync.js';

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Last-resort fallback, tried only after ask_question-based retrieval
// (fetchImageManifest, including its own 30s retry above) has already
// failed twice. Confirmed as a real, non-theoretical gap: a real generation
// (motsb2b-3) had the Agent genuinely write image-manifest.json, but
// ask_question's retrieval never surfaced usable JSON from it — the stage
// failed and the deploy went out imageless with the file sitting in the
// repo the whole time. Reading it straight from GitHub via the Contents API
// spends zero Replit/Agent credits (unlike every other path here), since
// the pushed file — not the Agent's live answer to a question about it — is
// the actual source of truth. Only possible once a github_repo already
// exists for this project (a prior partial attempt already ran
// github_sync) — the very first pass through image_manifest for a
// brand-new generation has nothing pushed yet, so this simply returns
// { ok: false } there and the normal failure path below is unchanged.
async function fetchManifestFromGithub(generationId) {
  const { data: gen } = await supabase.from('landingpage_generations').select('project_id').eq('id', generationId).single();
  if (!gen?.project_id) return { ok: false, error: 'no project_id on this generation' };
  const { data: project } = await supabase
    .from('landingpage_projects')
    .select('github_repo, app_dir, last_pushed_commit')
    .eq('id', gen.project_id)
    .single();
  if (!project?.github_repo || !project.last_pushed_commit) {
    return { ok: false, error: 'no github_repo/last_pushed_commit on record yet — nothing to read' };
  }
  const [org, repoName] = project.github_repo.split('/');
  const appDir = project.app_dir || '';
  // Same "check appDir first, then repo root" order as the one-off recovery
  // that unblocked the real incident this fixes — a stray root-level copy
  // has shown up alongside the real one in real repos.
  const candidatePaths = appDir ? [`${appDir}/image-manifest.json`, 'image-manifest.json'] : ['image-manifest.json'];
  for (const relPath of candidatePaths) {
    try {
      const res = await fetch(
        `https://api.github.com/repos/${org}/${repoName}/contents/${relPath}?ref=${project.last_pushed_commit}`,
        { headers: githubHeaders() }
      );
      if (!res.ok) continue;
      const data = await res.json();
      const text = Buffer.from(data.content || '', 'base64').toString('utf8');
      const parsed = JSON.parse(text);
      const manifest = normalizeManifest(parsed);
      if (manifest) return { ok: true, manifest, source: relPath };
    } catch {
      // Not found, unparseable, or not manifest-shaped at this path — try
      // the next candidate; the loop's own final return covers "none worked".
    }
  }
  return { ok: false, error: 'image-manifest.json not found (or not manifest-shaped) in the repo' };
}

// Called right after site_building reaches 'done'. One retry after 30s if
// the first attempt fails — the Agent may still be writing
// image-manifest.json right after it reports the build DONE.
export async function storeImageManifest(generationId, replId) {
  await setStage(generationId, 'image_manifest', 'running');
  let result = await fetchImageManifest(replId);
  if (!result.ok) {
    await delay(30000);
    result = await fetchImageManifest(replId);
  }
  if (!result.ok) {
    const githubResult = await fetchManifestFromGithub(generationId);
    if (githubResult.ok) {
      console.log(
        `[image-manifest:${generationId}] ask_question retrieval failed — recovered manifest from GitHub (${githubResult.source}, ${githubResult.manifest.length} entries)`
      );
      result = { ok: true, manifest: githubResult.manifest };
    }
  }
  if (!result.ok) {
    await setStage(generationId, 'image_manifest', 'failed', result.error);
    // No manifest means the image stages never run — github_sync is still
    // the next step (see CLAUDE.md §7).
    await runGithubSync(generationId, replId);
    return;
  }
  const { error } = await supabase
    .from('landingpage_generations')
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

// The single place site_building flips to done and the downstream chain
// (image_manifest -> image_generation -> ... -> live) starts. Called from
// tick()'s DONE detection below, and from routes/generations.js's "Mark as
// complete" and "resume" endpoints — sharing this one function is what
// guarantees those paths can never diverge from each other again (see
// CLAUDE.md §7 — this used to be two separately-written call sites).
// skipImages is true for update-mode generations (see startBuildPoll below)
// — an update instruction never touches image-manifest.json, so the
// existing manifest/images are unaffected by a plain "make changes" request
// and there's nothing to regenerate. Skips straight to github_sync instead
// of spending a full Gemini regeneration + re-injection cycle on every
// trivial update.
export async function completeBuildAndContinue(generationId, replId, skipImages = false) {
  await setStage(generationId, 'site_building', 'done');
  if (skipImages) {
    await runGithubSync(generationId, replId);
    return;
  }
  await storeImageManifest(generationId, replId);
}

// ask_question spends Agent credits per call — default interval is
// deliberately 30s, not tighter, to keep that spend reasonable. Both are
// env-overridable, neither is required (see env.js).
const POLL_INTERVAL_MS = Number(process.env.BUILD_POLL_INTERVAL_MS) || 30000;
const POLL_TIMEOUT_MS = Number(process.env.BUILD_POLL_TIMEOUT_MS) || 20 * 60 * 1000;

const activePolls = new Map(); // generationId -> setInterval handle

export function startBuildPoll(generationId, replId, deadline = Date.now() + POLL_TIMEOUT_MS, skipImages = false) {
  // Guards against double-registration (e.g. a duplicate call racing the
  // first tick's own DONE detection) — without this, the old interval was
  // silently orphaned/leaked while a second one started, both hitting
  // ask_question for the same replId concurrently.
  cancelBuildPoll(generationId);
  // Armed by the first strict-DONE reading, only acted on if the VERY NEXT
  // tick reads strict-DONE again — see isStrictDone below for why a single
  // reading isn't trusted anymore. Reset on any tick that isn't strict-DONE.
  let sawDoneOnce = false;
  const tick = async () => {
    if (Date.now() > deadline) {
      cancelBuildPoll(generationId);
      const minutes = Math.round(POLL_TIMEOUT_MS / 60000);
      await setStage(
        generationId,
        'site_building',
        'failed',
        `Timed out waiting for build completion after ${minutes} minutes — use "Mark as complete" if the app is actually running.`
      );
      return;
    }
    const result = await callBridgeTool('ask_question', {
      replId,
      question: 'Is the build finished and the app running? Answer only DONE or IN PROGRESS.',
    });
    if (!result.ok) {
      // Logged (not just silently skipped) so a run of consistent bridge
      // failures leaves a trail instead of looking identical to "still
      // building" — this and the log below are the only diagnostics into
      // what ask_question actually returned, see CLAUDE.md §7.
      console.error(`[build-poll:${generationId}] ask_question failed: ${result.data?.error || 'unknown error'}`);
      return;
    }
    const answer = (getStructuredContent(result.data)?.response || '').trim().toUpperCase();
    console.log(`[build-poll:${generationId}] ask_question answer: "${answer}"`);
    // Strict match only — a bare "DONE" (optional trailing period), nothing
    // else. Confirmed as a real false positive in production: the old
    // answer.startsWith('DONE') check let a hedged/blocked reply like
    // "Done, but waiting on your permission to continue" through, since it
    // begins with the word "DONE" while actually describing a build that's
    // still stuck (e.g. on a Replit permission prompt). The question's own
    // "Answer only DONE or IN PROGRESS" instruction asks for exactly a bare
    // token — any extra text is itself a signal of a non-terminal state.
    const isStrictDone = /^DONE\.?$/.test(answer);
    if (!isStrictDone) {
      if (sawDoneOnce) {
        console.log(`[build-poll:${generationId}] DONE confirmation lost — reply was not a strict DONE, resetting`);
      }
      sawDoneOnce = false;
      return;
    }
    if (!sawDoneOnce) {
      // First strict DONE — arm, but don't act on a single reading. Only a
      // second consecutive strict-DONE tick (next interval) is trusted.
      sawDoneOnce = true;
      console.log(`[build-poll:${generationId}] DONE seen — awaiting a second consecutive confirmation before completing`);
      return;
    }
    console.log(`[build-poll:${generationId}] DONE confirmed on second consecutive reading — completing`);
    cancelBuildPoll(generationId);
    await completeBuildAndContinue(generationId, replId, skipImages);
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
    .from('landingpage_generations')
    .select('id, updated_at, bridge_response, mode')
    .in('stage', ['replit_building', 'site_building'])
    .eq('stage_status', 'running');
  if (error) {
    console.error('Failed to query interrupted builds on boot:', error);
    return;
  }
  for (const row of data || []) {
    const replId = getStructuredContent(row.bridge_response)?.replId;
    const deadline = new Date(row.updated_at).getTime() + POLL_TIMEOUT_MS;
    if (!replId || Date.now() > deadline) {
      await setStage(row.id, 'site_building', 'failed', 'poll lost on restart');
      continue;
    }
    // Reads the persisted `mode` column (added alongside this fix) rather
    // than any inferred heuristic, so a restart correctly resumes an
    // update-mode generation without re-triggering image regeneration.
    startBuildPoll(row.id, replId, deadline, row.mode === 'update');
    console.log(`Resumed build poll for generation ${row.id}`);
  }
}
