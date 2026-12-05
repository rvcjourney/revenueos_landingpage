import { supabase } from './supabase.js';
import { setStage } from './stages.js';
import { callBridgeTool } from './mcpBridge.js';
import { GITHUB_API, githubHeaders, runExclusiveForProject } from './githubSync.js';
import { buildImageInjectionInstruction } from './imagePipeline.js';

// image_verification stage — runs after validation, before deployment (see
// validate.js). A self-healing check that every image the pipeline
// successfully generated AND uploaded to Storage actually landed in the
// pushed repo's public/images/ — not just that images.ts (and the Agent's
// own report) claims it did. buildImageInjectionInstruction's own "FINAL
// VERIFICATION" text only asks the Agent to self-check before reporting
// done; nothing on our side previously re-read the repo to confirm it
// actually happened.

const MAX_ATTEMPTS = 3;
const BACKOFF_MS = [15000, 30000, 45000]; // 15s, 30s, 45s between retries
const PUSH_POLL_INTERVAL_MS = 15000;
const PUSH_POLL_TIMEOUT_MS = 3 * 60 * 1000; // 3 min per attempt — this is a small follow-up push, not the original build

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function basename(p) {
  const idx = (p || '').lastIndexOf('/');
  return idx === -1 ? p : p.slice(idx + 1);
}

// Lists public/images/ in the repo via the Contents API (a directory GET
// returns an array of entries, unlike a single-file GET's base64 blob).
// Non-ok / non-array / any thrown error all degrade to "empty" — treating
// the directory as having nothing in it, i.e. every expected file reads as
// missing, which is exactly the safe default (never silently assume present
// on an ambiguous response).
async function listImagesDir(org, repoName, appDir, ref) {
  const dirPath = `${appDir ? `${appDir}/` : ''}public/images`;
  const url = `${GITHUB_API}/repos/${org}/${repoName}/contents/${dirPath}${ref ? `?ref=${ref}` : ''}`;
  try {
    const res = await fetch(url, { headers: githubHeaders() });
    if (!res.ok) return new Set();
    const data = await res.json();
    if (!Array.isArray(data)) return new Set();
    return new Set(data.map((entry) => entry.name));
  } catch {
    return new Set();
  }
}

async function getHeadSha(org, repoName) {
  try {
    const res = await fetch(`${GITHUB_API}/repos/${org}/${repoName}/commits?per_page=1`, { headers: githubHeaders() });
    if (!res.ok) return null;
    const commits = await res.json();
    return Array.isArray(commits) && commits.length ? commits[0].sha : null;
  } catch {
    return null;
  }
}

// Polls until a commit NEWER than baselineSha shows up — same "compare
// against a captured baseline, don't just check any commit exists" principle
// as githubSync.js's own waitForPush(), reimplemented locally here rather
// than calling runGithubSync() directly: runGithubSync() always chains into
// runValidation() on a successful push (see CLAUDE.md §7), and this function
// is itself called from inside validate.js's runValidation() success path —
// calling runGithubSync() here would re-enter runValidation() recursively,
// which would call ensureImagesPresent() again, which could call
// runDeployment() a second time for the same generation once the recursive
// path found the images already present. This local poll gets the same
// "confirm a new commit actually landed" guarantee without that recursion.
async function waitForNewPush(org, repoName, baselineSha) {
  const deadline = Date.now() + PUSH_POLL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const sha = await getHeadSha(org, repoName);
    if (sha && sha !== baselineSha) return sha;
    await delay(PUSH_POLL_INTERVAL_MS);
  }
  return null;
}

// One combined instruction: wire the still-missing images in (same shape as
// the original injection call), then commit and push — self-contained so
// this never needs to re-enter githubSync.js's own push+validate chain. The
// Agent's `origin` remote is already configured from the project's original
// github_sync push, so a plain push (no remote add) is enough here.
function buildSelfHealInstruction(reinjectable, generationId) {
  const injectionText = buildImageInjectionInstruction(reinjectable, null);
  return `${injectionText}

Then commit and push these changes so they go live: run this exact single shell command (the second push only runs if the first fails): git add -A && git commit -m "self-heal missing images ${generationId}" && (git push --force-with-lease origin main || git push -u origin main)`;
}

// Exported for routes/generations.js's resume dispatch (?from=image_verification).
export async function ensureImagesPresent(generationId) {
  const { data: gen, error: genError } = await supabase
    .from('landingpage_generations')
    .select('image_manifest, generated_images, project_id')
    .eq('id', generationId)
    .single();
  if (genError || !gen) {
    await setStage(generationId, 'image_verification', 'failed', 'Could not load generation row');
    return { ok: false };
  }

  // No manifest at all (image_generation never ran, or GEMINI_API_KEY was
  // unset) — nothing was ever supposed to be injected, nothing to verify.
  // Never block a run that legitimately has no images.
  if (!gen.image_manifest || (Array.isArray(gen.image_manifest) && gen.image_manifest.length === 0)) {
    await setStage(generationId, 'image_verification', 'done');
    return { ok: true };
  }

  // The set of images this generation actually claims to have uploaded.
  // generated_images[].path is the exact final path (already webp-converted
  // by imagePipeline.js's generateImages(), which can differ from the raw
  // image_manifest entry's own path/extension) that the injection
  // instruction told the Agent to curl into the repo — the only unambiguous
  // source for "what filename should exist." An entry that never reached
  // 'uploaded' (Gemini failure, no API key, upload failure) was never
  // something injection could have wired in — checking for it here would
  // incorrectly block deployment on an already-accepted partial-failure case
  // (see CLAUDE.md §7 — image_generation partial failures are a normal,
  // non-blocking outcome today, e.g. when Gemini billing isn't enabled).
  const uploadedEntries = (gen.generated_images || []).filter((r) => r.status === 'uploaded' && r.storage_url && r.path);
  if (!uploadedEntries.length) {
    await setStage(generationId, 'image_verification', 'done');
    return { ok: true };
  }

  const { data: project, error: projectError } = await supabase
    .from('landingpage_projects')
    .select('github_repo, app_dir, last_pushed_commit, repl_id')
    .eq('id', gen.project_id)
    .single();
  if (projectError || !project?.github_repo) {
    await setStage(
      generationId,
      'image_verification',
      'failed',
      'No github_repo on record for this project — cannot verify images'
    );
    return { ok: false };
  }

  const [org, repoName] = project.github_repo.split('/');
  const appDir = project.app_dir || '';
  const expected = uploadedEntries.map((r) => basename(r.path));

  const presentNames = await listImagesDir(org, repoName, appDir, project.last_pushed_commit);
  const missing = expected.filter((name) => !presentNames.has(name));

  if (!missing.length) {
    // Fast path: a run with images already present costs exactly one
    // read-only GitHub API call and zero Agent/bridge calls.
    await setStage(generationId, 'image_verification', 'done');
    return { ok: true };
  }

  const replId = project.repl_id;
  if (!replId) {
    await setStage(
      generationId,
      'image_verification',
      'failed',
      `Images missing (${missing.join(', ')}) and no replId on record to attempt a re-injection`
    );
    return { ok: false, missing };
  }

  console.log(
    `[image-verify:${generationId}] ${missing.length} of ${expected.length} uploaded image(s) missing from the repo: ${missing.join(', ')} — attempting self-heal`
  );

  // The retry loop's own git-mutating work (push + poll) is serialized per
  // project_id, same reason githubSync.js's own git-mutating section is —
  // a concurrent "make changes" push to the same repo must never race this.
  const result = await runExclusiveForProject(gen.project_id, async () => {
    let currentMissing = missing;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const reinjectable = uploadedEntries.filter((r) => currentMissing.includes(basename(r.path)));
      console.log(
        `[image-verify:${generationId}] attempt ${attempt + 1}/${MAX_ATTEMPTS} — re-injecting ${reinjectable.length} image(s): ${currentMissing.join(', ')}`
      );

      const baselineSha = await getHeadSha(org, repoName);

      const bridgeResult = await callBridgeTool('update_app_using_prompt', {
        replId,
        changeDescription: buildSelfHealInstruction(reinjectable, generationId),
      });
      if (!bridgeResult.ok) {
        console.error(
          `[image-verify:${generationId}] self-heal bridge call failed: ${bridgeResult.data?.error || 'unknown error'}`
        );
      } else {
        const newSha = await waitForNewPush(org, repoName, baselineSha);
        if (newSha) {
          await supabase.from('landingpage_projects').update({ last_pushed_commit: newSha }).eq('id', gen.project_id);
        } else {
          console.error(`[image-verify:${generationId}] attempt ${attempt + 1}: timed out waiting for the self-heal push to land`);
        }
      }

      const refForListing = (await getHeadSha(org, repoName)) || project.last_pushed_commit;
      const nowPresent = await listImagesDir(org, repoName, appDir, refForListing);
      currentMissing = expected.filter((name) => !nowPresent.has(name));

      if (!currentMissing.length) {
        console.log(`[image-verify:${generationId}] all images now present after attempt ${attempt + 1}`);
        return { ok: true };
      }

      if (attempt < MAX_ATTEMPTS - 1) {
        await delay(BACKOFF_MS[attempt]);
      }
    }
    return { ok: false, missing: currentMissing };
  });

  if (result.ok) {
    await setStage(generationId, 'image_verification', 'done');
    return { ok: true };
  }

  await setStage(
    generationId,
    'image_verification',
    'failed',
    `Images still missing after retries: ${result.missing.join(', ')}`
  );
  return { ok: false, missing: result.missing };
}
