import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { supabase } from './supabase.js';
import { setStage } from './stages.js';
import { runExclusiveForProject, ensureRepo, GITHUB_API, githubHeaders } from './githubSync.js';
import { runValidation } from './validate.js';
import { commitFilesToRepo } from '../pseo/publishPage.js';
import { writeSyncMarker } from './siteFiles.js';

// Shared by server/routes/generate.js (fresh HTML-gen build, right after
// generateSite() produces html-site/ on disk) AND server/routes/
// generations.js (POST /:id/resume?from=github_sync for an HTML-gen
// generation stuck at that stage) — the exact same "push whatever's on disk,
// then continue the generator-agnostic chain" sequence, factored out here so
// the two call sites can never drift apart (CLAUDE.md §10's "own file only
// if shared across multiple files" rule).

// GitHub's blob-create endpoint (createBlob(), server/pseo/publishPage.js)
// supports both encodings explicitly — 'utf-8' for text, 'base64' for
// binary (pushing a binary image buffer through as a plain 'utf-8' string
// would corrupt it, since utf-8 "encoding" of arbitrary bytes is lossy).
// Every generated page (.html) is text; every generated image in
// html-site/assets/ (whatever extension the design/html agent's own
// manifest chose) is binary. Anything with an extension in neither set is
// silently skipped rather than guessed at.
//
// Exported for server/lib/siteFiles.js's ensureSiteFilesOnDisk() — the
// read-side (GitHub -> disk) mirror of collectSiteFiles() below, which
// needs to apply this EXACT SAME text-vs-binary split in reverse (decode
// as utf8 vs. write raw bytes) so a rehydrated file is byte-for-byte
// identical to what was originally pushed, not just structurally similar.
// A single shared source for "what counts as a site file and how" means
// the two directions can never quietly drift apart.
export const TEXT_FILE_EXTENSIONS = new Set(['.html']);
export const BINARY_FILE_EXTENSIONS = new Set(['.webp', '.jpg', '.jpeg', '.png', '.svg', '.ico', '.gif', '.woff2', '.woff', '.ttf', '.otf']);

// Walks a generateSite() run's html-site/ directory recursively (including
// assets/), returning [{ path, content, encoding? }] with POSIX-style
// relative paths — GitHub's API always expects '/', never a Windows '\\',
// regardless of the host OS this server happens to run on. An empty (or
// entirely absent) assets/ dir — the normal case whenever Gemini billing/
// credits are unavailable, same as the Replit path today — simply
// contributes zero entries here, not an error.
export async function collectSiteFiles(dir, baseDir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectSiteFiles(full, baseDir)));
      continue;
    }
    const ext = path.extname(entry.name).toLowerCase();
    const relPath = path.relative(baseDir, full).split(path.sep).join('/');
    if (TEXT_FILE_EXTENSIONS.has(ext)) {
      const content = await fs.readFile(full, 'utf8');
      files.push({ path: relPath, content });
    } else if (BINARY_FILE_EXTENSIONS.has(ext)) {
      const buffer = await fs.readFile(full);
      files.push({ path: relPath, content: buffer.toString('base64'), encoding: 'base64' });
    }
  }
  return files;
}

// Visibility, not a hard block, for an UPDATE push (the repo already has
// prior content) — fetches the repo's current tree's path list and returns
// it so the caller can log which about-to-be-pushed paths aren't in it yet.
// A genuinely new file is completely normal here (a new page from an edit,
// partials/*.html written by htmlAgent.js's writeSitePartials() or the
// migration script) — this never rejects anything, it only makes "why is
// this path here" answerable from the deploy log instead of invisible, the
// same auditability gap that let a stale local file (runs/.../partials/
// left over after a reverted migration) ride along silently in a push
// without anyone noticing until it was already live. Returns null (not an
// empty set) when the tree can't be fetched, so callers can tell "verified
// nothing new" apart from "couldn't verify" and skip logging rather than
// falsely reporting every path as new.
// Exported only for a direct unit test of the comparison logic — every
// real caller is inside this same file.
export async function fetchRepoTreePaths(org, repoName) {
  try {
    const res = await fetch(`${GITHUB_API}/repos/${org}/${repoName}/git/trees/main?recursive=1`, { headers: githubHeaders() });
    if (!res.ok) return null;
    const data = await res.json();
    if (!Array.isArray(data.tree)) return null;
    return new Set(data.tree.filter((entry) => entry.type === 'blob').map((entry) => entry.path));
  } catch {
    return null;
  }
}

// Absolute path to client-tools/shipped/ (the bundled local-preview tool —
// see client-tools/build.js) regardless of this process's cwd.
const SHIPPED_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'client-tools', 'shipped');

// The local partials-preview tool, pushed into every HTML-gen client repo
// alongside its own generated pages — reads client-tools/shipped/'s
// already-built files directly (never re-bundles here; that only happens
// via `npm run build:lpb-preview`, see client-tools/build.js) so this is
// always byte-for-byte whatever was last built. Idempotent to call on
// every push, not just a repo's very first one — re-pushing the same
// unchanged content is harmless, and there's no cheap way to tell "is
// this the very first push" from here without an extra GitHub API round
// trip that isn't worth it for 2 small, rarely-changing files. Never
// throws — a missing/unbuilt shipped/ directory (e.g. a dev checkout that
// hasn't run the build yet) just means these 2 files are skipped for this
// push, logged clearly, rather than failing the whole site push over a
// developer-tooling file.
async function localPreviewFiles(generationId) {
  const entries = [
    { from: 'preview.js', to: '.lpb/preview.js' },
    { from: 'README-PREVIEW.md', to: 'README-PREVIEW.md' },
  ];
  const files = [];
  for (const { from, to } of entries) {
    try {
      const content = await fs.readFile(path.join(SHIPPED_DIR, from), 'utf8');
      files.push({ path: to, content });
    } catch (err) {
      console.error(`[gen:${generationId}:github_sync] could not read client-tools/shipped/${from} — skipping ${to} for this push: ${err.message}`);
    }
  }
  return files;
}

// Pushes an already-on-disk html-site/ directory to GitHub and continues the
// generator-agnostic downstream chain (validation -> image_verification ->
// deployment -> live, all inside runValidation() itself, { static: true }).
// Always resolves (never throws past its own try/catch) — every failure
// path is a setStage(..., 'failed', ...) call instead, same "this always
// runs fire-and-forget, an unhandled rejection here would be invisible"
// convention as generate.js's own runHtmlGenBuild().
export async function pushHtmlSiteAndContinue({ generationId, projectId, siteDir }) {
  try {
    const files = [...(await collectSiteFiles(siteDir, siteDir)), ...(await localPreviewFiles(generationId))];
    if (!files.some((f) => f.path.endsWith('.html'))) {
      await setStage(generationId, 'github_sync', 'failed', 'No HTML files were produced to push');
      return;
    }

    const org = process.env.GITHUB_ORG;
    const repoName = `client-${projectId}`;

    await setStage(generationId, 'github_sync', 'running');
    // autoInit: true — this repo is only ever populated by this file's own
    // commitFilesToRepo() (the GitHub Git Data API), never a Replit Agent
    // `git push`, so a GitHub-seeded initial commit/README is just a normal
    // base to build on top of, not a conflict (see ensureRepo()'s own
    // comment in githubSync.js for why the Replit path can't do the same).
    // Seeding the repo means it's never truly empty by the time
    // commitFilesToRepo() runs — both the branch-ref 404/409 AND a genuine
    // empty-repo blob-create 409 (confirmed against a real repo, generation
    // 3a1b1044 — GitHub's blob endpoint itself can 409 on a zero-commit
    // repo, not just the branch-ref lookup the previous fix handled) are
    // avoided at the source. commitFilesToRepo()'s own empty-repo fallback
    // path stays in place regardless, as a harmless safety net for the rare
    // case auto_init's seed commit somehow isn't there yet even after
    // getBranchHeadSha()'s retry below, or for any other caller that hits
    // this function against a genuinely empty repo in the future.
    const ensured = await ensureRepo(repoName, { autoInit: true });
    if (!ensured.ok) {
      console.error(`[gen:${generationId}:github_sync] repo setup failed: ${ensured.error}`);
      await setStage(generationId, 'github_sync', 'failed', ensured.error);
      return;
    }

    // ensured.created === false means the repo already existed (a 422 —
    // the normal update path) — only then is there an existing tree worth
    // comparing against at all; a brand-new repo has nothing to compare to
    // and every path in `files` is trivially "new" by definition.
    if (!ensured.created) {
      const existingPaths = await fetchRepoTreePaths(org, repoName);
      if (existingPaths) {
        const newPaths = files.map((f) => f.path).filter((p) => !existingPaths.has(p));
        if (newPaths.length) {
          console.log(`[gen:${generationId}:github_sync] pushing ${newPaths.length} path(s) not yet in the repo's current tree: ${newPaths.join(', ')}`);
        }
      }
    }

    let sha;
    try {
      sha = await runExclusiveForProject(projectId, () =>
        commitFilesToRepo(org, repoName, 'main', files, `automated static build ${generationId}`)
      );
    } catch (err) {
      console.error(`[gen:${generationId}:github_sync] commit failed: ${err.message}`);
      await setStage(generationId, 'github_sync', 'failed', err.message);
      return;
    }

    const { error: repoUpdateError } = await supabase
      .from('landingpage_projects')
      .update({ github_repo: `${org}/${repoName}`, last_pushed_commit: sha })
      .eq('id', projectId);
    if (repoUpdateError) console.error('Supabase update to landingpage_projects (github fields) failed:', repoUpdateError);

    // What was just pushed IS what's on disk (siteDir is literally the
    // source of `files` above) — record that, so the very next
    // ensureSiteFilesOnDisk() call for this project can use its fast path
    // instead of needlessly re-downloading what we already know is current.
    await writeSyncMarker(siteDir, sha);

    await setStage(generationId, 'github_sync', 'done');

    await runValidation(generationId, projectId, org, repoName, sha, { static: true });
  } catch (err) {
    console.error(`[gen:${generationId}] pushHtmlSiteAndContinue failed:`, err);
    await setStage(generationId, 'github_sync', 'failed', err.message);
  }
}
