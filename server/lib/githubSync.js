import { supabase } from './supabase.js';
import { callBridgeTool } from './mcpBridge.js';
import { setStage } from './stages.js';
import { runValidation } from './validate.js';

// Shared by imagePipeline.js (after image_injection settles) and
// buildPoller.js (when there was no manifest to act on at all) — see
// CLAUDE.md §7.
export const GITHUB_API = 'https://api.github.com';
const POLL_INTERVAL_MS = Number(process.env.GITHUB_SYNC_POLL_INTERVAL_MS) || 30000;
const POLL_TIMEOUT_MS = Number(process.env.GITHUB_SYNC_POLL_TIMEOUT_MS) || 10 * 60 * 1000;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Per-project_id serialization for the git-mutating section below — two
// concurrent generations for the SAME project (e.g. a user re-submitting
// "make changes" before the first finishes) must never push to the same
// repo at the same time, or one could see the other's commit and falsely
// conclude its own push landed. Different projects are never blocked by
// each other — this only chains work for the same project_id onto the same
// promise tail. Deployment already has its own independent per-slug lock
// (vps-deploy-service's `inFlight` Set), so this only needs to cover the
// git create/push/poll section, not the whole downstream validation/deploy
// chain.
const projectSyncQueues = new Map(); // project_id -> tail promise

// Exported for server/pseo/publishPage.js (CLAUDE.md §14, page-generation
// pipeline step 7) — a PSEO publish's own git-mutating section (read head
// sha -> build tree -> commit -> update ref) needs the exact same per-project
// serialization as this file's own git_sync stage, for the exact same reason:
// a PSEO publish racing a concurrent "make changes" push to the same repo
// could otherwise land on a stale base and silently lose one of the two.
export function runExclusiveForProject(projectId, fn) {
  const previousTail = projectSyncQueues.get(projectId) || Promise.resolve();
  const result = previousTail.then(fn, fn);
  // Swallowed so a failure here doesn't poison the queue for the NEXT
  // generation of this project — this map is only ever used to sequence
  // work, never to propagate rejections.
  projectSyncQueues.set(projectId, result.catch(() => {}));
  return result;
}

// Exported for validate.js — same GitHub auth pattern, no reason to duplicate it.
export function githubHeaders() {
  return {
    Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
  };
}

// Returns { ok: true, created } or { ok: false, error }. A 422 means the repo
// already exists — that's the update path, not a failure.
async function ensureRepo(repoName) {
  try {
    const res = await fetch(`${GITHUB_API}/orgs/${process.env.GITHUB_ORG}/repos`, {
      method: 'POST',
      headers: githubHeaders(),
      body: JSON.stringify({ name: repoName, private: true, auto_init: false }),
    });
    if (res.ok) return { ok: true, created: true };
    if (res.status === 422) return { ok: true, created: false };
    const text = await res.text();
    return { ok: false, error: `GitHub repo create failed: HTTP ${res.status} ${text}` };
  } catch (err) {
    return { ok: false, error: `GitHub repo create failed: ${err.message}` };
  }
}

// ==== Export providers ====
// The swappable mechanism for actually landing the project's code on GitHub.
// Selected by GITHUB_EXPORT_PROVIDER (env, optional, default 'agent'). Each
// provider takes { replId, repoUrl, tokenizedUrl, generationId } and either
// returns { ok, detail } or throws — runGithubSync() below treats both the
// same way. Providers never decide success on their own: waitForPush() is
// the one source of truth regardless of which provider ran (see CLAUDE.md
// §7) — this is the safety net for an unreliable provider that claims
// success without actually having pushed anything.

// Current approach: instructs the Replit Agent to run git directly. No
// isUpdate/repoExisted flag in the signature on purpose — the provider
// shouldn't need to know whether the repo pre-existed, just land the code on
// main, so the push line is a single fallback command instead.
async function exportViaAgent({ replId, tokenizedUrl, generationId }) {
  const instruction = `Push the complete project to GitHub:
1. Initialize git if this isn't already a repo: git init
2. Point the remote at this URL (replace any existing origin): git remote remove origin 2>/dev/null; git remote add origin ${tokenizedUrl}
3. Stage and commit everything: git add -A && git commit -m "automated build ${generationId}"
4. Push — run this exact single line as one shell command; the second push must only execute if the first one fails (that's what || does), never run both pushes separately: git push --force-with-lease origin main || git push -u origin main

Never print, log, save to a file, or commit the remote URL or the token it contains — use it only inline in this git command, nowhere else in the project.`;

  const bridgeResult = await callBridgeTool('update_app_using_prompt', { replId, changeDescription: instruction });
  if (!bridgeResult.ok) {
    return { ok: false, detail: bridgeResult.data?.error || 'Push instruction bridge call failed' };
  }
  return { ok: true, detail: 'Push instruction sent to Agent' };
}

// Placeholder, not built out. Exists so the swap is a one-line env var change
// (GITHUB_EXPORT_PROVIDER=replit_native) the moment the agent provider proves
// unreliable in the real end-to-end test — see CLAUDE.md §7 for how to switch.
async function exportViaReplitNative() {
  throw new Error('not implemented — Replit native GitHub integration provider is a fallback, see CLAUDE.md');
}

const EXPORT_PROVIDERS = { agent: exportViaAgent, replit_native: exportViaReplitNative };

// Polls until a commit shows up on the default branch, or times out. Runs
// regardless of provider — see the "Export providers" note above.
async function waitForPush(org, repoName) {
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${GITHUB_API}/repos/${org}/${repoName}/commits`, { headers: githubHeaders() });
      if (res.ok) {
        const commits = await res.json();
        if (Array.isArray(commits) && commits.length) {
          return { ok: true, sha: commits[0].sha };
        }
      }
    } catch {
      // transient network error — just try again next tick
    }
    await delay(POLL_INTERVAL_MS);
  }
  return { ok: false };
}

// Orchestration — mechanism-agnostic, doesn't change when providers are
// swapped. Callers only have generationId/replId in scope, so this looks up
// the project itself. GITHUB_TOKEN/GITHUB_ORG are required env vars (see
// env.js) — unlike Gemini, a generation with no GitHub push isn't a degraded
// success, it's a broken handoff, so this never has a "skip gracefully" path.
export async function runGithubSync(generationId, replId) {
  await setStage(generationId, 'github_sync', 'running');

  const { data: gen, error: genError } = await supabase
    .from('lpb_generations')
    .select('project_id')
    .eq('id', generationId)
    .single();
  if (genError || !gen?.project_id) {
    await setStage(generationId, 'github_sync', 'failed', 'No project associated with this generation');
    return;
  }

  const org = process.env.GITHUB_ORG;
  const repoName = `client-${gen.project_id}`;
  const repoUrl = `https://github.com/${org}/${repoName}`;
  const tokenizedUrl = `https://x-access-token:${process.env.GITHUB_TOKEN}@github.com/${org}/${repoName}.git`;

  // Everything that actually touches the repo's git state is serialized per
  // project_id (see runExclusiveForProject above) — a second concurrent
  // generation for this same project waits its turn rather than racing.
  const syncResult = await runExclusiveForProject(gen.project_id, async () => {
    const ensured = await ensureRepo(repoName);
    if (!ensured.ok) return { ok: false, detail: ensured.error };

    const providerName = process.env.GITHUB_EXPORT_PROVIDER || 'agent';
    const provider = EXPORT_PROVIDERS[providerName];
    if (!provider) return { ok: false, detail: `Unknown GITHUB_EXPORT_PROVIDER: ${providerName}` };

    let result;
    try {
      result = await provider({ replId, repoUrl, tokenizedUrl, generationId });
    } catch (err) {
      result = { ok: false, detail: err.message };
    }
    if (!result.ok) return result;

    const pushResult = await waitForPush(org, repoName);
    if (!pushResult.ok) {
      const minutes = Math.round(POLL_TIMEOUT_MS / 60000);
      return { ok: false, detail: `Timed out waiting for push after ${minutes} minutes` };
    }
    return { ok: true, sha: pushResult.sha };
  });

  if (!syncResult.ok) {
    await setStage(generationId, 'github_sync', 'failed', syncResult.detail);
    return;
  }

  const { error: updateError } = await supabase
    .from('lpb_projects')
    .update({ github_repo: `${org}/${repoName}`, last_pushed_commit: syncResult.sha })
    .eq('id', gen.project_id);
  if (updateError) console.error('Supabase update to lpb_projects (github fields) failed:', updateError);

  await setStage(generationId, 'github_sync', 'done');

  // validation only ever runs after a confirmed github_sync — see
  // CLAUDE.md §7 for the full check list.
  await runValidation(generationId, gen.project_id, org, repoName, syncResult.sha);
}
