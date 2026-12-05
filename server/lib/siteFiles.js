import fs from 'node:fs/promises';
import path from 'node:path';
import { GITHUB_API, githubHeaders } from './githubSync.js';
import { TEXT_FILE_EXTENSIONS, BINARY_FILE_EXTENSIONS } from './htmlSitePush.js';
import genConfig from '../gen/config.js';

// Durability fix for the preview-publish feature — server/gen/runs/ is
// gitignored and ephemeral (confirmed for real: generation 3a1b1044's
// project, globalsdo-2, is stage 'live'/'done' in Supabase right now but
// its runs/globalsdo-2/ directory no longer exists on this disk). Once a
// project has been published at least once, GitHub (client-<projectId>) is
// the durable source of truth for its site files — this rehydrates
// runs/<projectId>/html-site/ from there on demand, so /edit and /publish
// (server/routes/generations.js) can keep working even after the local
// run directory has vanished.
//
// GitHub read helpers reused/mirrored here:
// - GITHUB_API / githubHeaders() (server/lib/githubSync.js) — the exact
//   same base URL + auth headers every other GitHub call in this codebase
//   already uses (validate.js, publishPage.js, imageVerify.js, ...).
// - The tree fetch below is shaped identically to validate.js's own
//   fetchTree() (same endpoint: GET .../git/trees/{ref}?recursive=1, same
//   response parsing) but is NOT that function verbatim — validate.js's
//   version only keeps each entry's `path` (all it needs for its own
//   required-files checks) and discards `sha`; this needs each entry's
//   blob `sha` too, to fetch its actual content below, so it's a small,
//   deliberate variant rather than a reuse of a private, unexported
//   function shaped for a different purpose.
// - The blob fetch is the read-side mirror of publishPage.js's own
//   createBlob() (write side) — same Git Data API, opposite direction:
//   GET .../git/blobs/{sha} rather than POST. Chosen over the simpler
//   Contents API (GET .../contents/{path}) that fetchFileText()
//   (publishPage.js) already uses elsewhere in this codebase specifically
//   because the Contents API caps inline content at 1MB — fine for the
//   small text reads it's used for today, but not a safe assumption for an
//   arbitrary generated image asset. The Git Data API blob endpoint used
//   here has no such practical ceiling.

// Written every time this file writes runs/<projectId>/html-site/ (a fresh
// rehydration below), and by lib/htmlSitePush.js right after a successful
// push — the only two moments local content is actually KNOWN to match a
// specific GitHub commit. Read back on the next call to decide whether the
// fast path below is actually safe, instead of trusting "the file exists"
// alone (confirmed as a real incident: a stale local copy from weeks
// earlier was trusted as current and overwrote real GitHub-side edits —
// see migrate-html-gen-partials.js's own investigation notes).
const SYNC_MARKER_FILENAME = '.lpb-synced-commit';

export async function writeSyncMarker(siteDir, sha) {
  if (!sha) return;
  try {
    await fs.writeFile(path.join(siteDir, SYNC_MARKER_FILENAME), sha, 'utf8');
  } catch (err) {
    console.warn(`[siteFiles] failed to write sync marker at ${siteDir}: ${err.message}`);
  }
}

async function readSyncMarker(siteDir) {
  try {
    return (await fs.readFile(path.join(siteDir, SYNC_MARKER_FILENAME), 'utf8')).trim() || null;
  } catch {
    return null;
  }
}

// The repo's ACTUAL current main HEAD — deliberately not `ref` as passed by
// a caller (often landingpage_projects.last_pushed_commit), which only reflects
// what THIS APP last pushed and is never updated by a push that happened
// outside it (a dev's own commit, a migration script, anything using the
// GitHub API directly) — main's own ref on GitHub is the one thing that
// can't be stale. Returns null (never throws) on any failure, so callers
// degrade to "can't verify, don't trust the cache blindly" rather than
// crashing.
async function getMainHeadSha(org, repoName) {
  try {
    const res = await fetch(`${GITHUB_API}/repos/${org}/${repoName}/git/ref/heads/main`, { headers: githubHeaders() });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.object?.sha || null;
  } catch {
    return null;
  }
}

async function fetchTreeWithShas(org, repoName, ref) {
  const res = await fetch(`${GITHUB_API}/repos/${org}/${repoName}/git/trees/${ref}?recursive=1`, {
    headers: githubHeaders(),
  });
  if (!res.ok) throw new Error(`Failed to fetch repo tree for rehydration: HTTP ${res.status}`);
  const data = await res.json();
  if (!Array.isArray(data.tree)) throw new Error('Repo tree response for rehydration had no tree array');
  return data.tree.filter((entry) => entry.type === 'blob');
}

async function fetchBlobContent(org, repoName, sha) {
  const res = await fetch(`${GITHUB_API}/repos/${org}/${repoName}/git/blobs/${sha}`, { headers: githubHeaders() });
  if (!res.ok) throw new Error(`Failed to fetch blob ${sha} for rehydration: HTTP ${res.status}`);
  const data = await res.json();
  return data.content; // base64 — GitHub always encodes blob content this way, text or binary alike
}

// Swaps tempDir in to replace finalDir, atomically (a plain fs.rename is a
// metadata-only operation on the same volume — both live under the same
// genConfig.runDir(projectId), so this never copies bytes and never leaves
// a half-old-half-new directory visible at finalDir). Same rename-aside/
// rename-in/cleanup shape as vps-deploy-service/distSnapshot.js's own
// withRescuedDist() — this codebase's established pattern for a safe
// directory swap, not a new idea introduced here.
//
// This is the actual fix for a real incident found in production: a prior
// version of this file's rehydration only ever wrote/overwrote files from
// the fetched tree, so a file the repo no longer has (e.g. partials/ from
// a since-reverted commit) stayed behind on disk forever — confirmed when
// a reverted migration left a stale runs/balaji-springs/html-site/partials/
// on disk, which the migration script's own "already migrated" check then
// read back as if it were real, AND which a later studio publish could
// have pushed back into the repo as an orphaned, undead file. Building the
// fresh copy in a temp dir and swapping it wholesale in means finalDir is
// NEVER a union of old+new — it's always either the complete old tree or
// the complete new one, so a deleted-upstream file is gone locally too.
async function atomicReplaceDir(tempDir, finalDir) {
  const trashDir = `${finalDir}.stale-${process.pid}-${Date.now()}`;
  const finalExists = await fs
    .access(finalDir)
    .then(() => true)
    .catch(() => false);
  if (finalExists) {
    await fs.rename(finalDir, trashDir);
  }
  try {
    await fs.rename(tempDir, finalDir);
  } catch (err) {
    // Put the old content back rather than leaving finalDir missing —
    // same "a failed swap must never leave the site worse off than before
    // it started" principle as distSnapshot.js's own withDistSnapshot().
    if (finalExists) await fs.rename(trashDir, finalDir).catch(() => {});
    throw err;
  }
  if (finalExists) {
    await fs.rm(trashDir, { recursive: true, force: true }).catch(() => {});
  }
}

// { projectId, org, repoName, ref? } — `ref` defaults to 'main' (this
// pipeline is the sole writer of client-<projectId> repos, so the branch
// tip and the row's own last_pushed_commit should always agree in
// practice), but a caller that already has the exact commit SHA on hand
// (server/routes/generations.js does, from landingpage_projects.last_pushed_commit)
// should pass it — the most correct, unambiguous source for "what's really
// live right now," so an edit is applied to the real live version and a
// no-op re-publish stays a true no-op.
//
// Fast path: if runs/<projectId>/html-site/index.html already exists, this
// returns immediately — zero GitHub API calls, zero writes. This is what
// keeps the fresh-generation path (run dir just created by generateSite())
// and every other caller that already has its files on disk completely
// unaffected by this fix.
//
// If the directory is missing AND the project was never published (no
// org/repoName given — i.e. github_repo was never set), there is nothing
// to recover: this returns the (still-missing) siteDir path unchanged, and
// the caller's own existing fs.readFile/fs.access check fails exactly as
// it did before this fix, surfacing the same graceful 400 it always has.
export async function ensureSiteFilesOnDisk({ projectId, org, repoName, ref = 'main' }) {
  const siteDir = path.join(genConfig.runDir(projectId), 'html-site');

  const localExists = await fs
    .access(path.join(siteDir, 'index.html'))
    .then(() => true)
    .catch(() => false);

  if (!org || !repoName) {
    // Never published (github_repo not set yet) — there is nothing on
    // GitHub to compare against at all; local is the only truth there is,
    // same as before this fix (the normal first-publish case, right after
    // generateSite() just wrote it).
    return siteDir;
  }

  // Always resolve against the repo's ACTUAL current main HEAD — not the
  // caller-supplied `ref` — to decide whether the cache is trustworthy.
  // See getMainHeadSha()'s own comment for why `ref` alone isn't safe to
  // trust here even when a caller does pass a specific commit SHA.
  const currentHeadSha = await getMainHeadSha(org, repoName);

  if (localExists) {
    if (!currentHeadSha) {
      // Couldn't verify at all (network hiccup, etc.) — same conservative
      // principle as everywhere else in this codebase that doesn't trust a
      // value it can't independently confirm: don't risk serving a cache
      // that might be stale, re-fetch below instead of silently trusting it.
      console.warn(`[siteFiles] runs/${projectId}/html-site/ exists locally but ${org}/${repoName}@main's HEAD could not be verified — re-fetching to be safe`);
    } else {
      const cachedSha = await readSyncMarker(siteDir);
      if (cachedSha === currentHeadSha) {
        return siteDir; // verified current — zero extra GitHub calls beyond the one HEAD lookup above
      }
      console.log(`[siteFiles] runs/${projectId}/html-site/ is stale (cached ${cachedSha || '(none recorded)'}, main HEAD is ${currentHeadSha}) — re-fetching from GitHub`);
    }
  } else {
    console.log(`[siteFiles] runs/${projectId}/html-site/ missing on disk — rehydrating from ${org}/${repoName}@${currentHeadSha || ref}`);
  }

  const resolvedRef = currentHeadSha || ref;
  const entries = await fetchTreeWithShas(org, repoName, resolvedRef);

  // Built entirely in a TEMP directory first, never touching siteDir until
  // it's complete — see atomicReplaceDir()'s own comment for why (an exact
  // mirror of the repo, with nothing left over from whatever siteDir used
  // to contain, and no risk of a half-written siteDir if this throws
  // partway through).
  const tempDir = path.join(genConfig.runDir(projectId), `.html-site-tmp-${process.pid}-${Date.now()}`);
  await fs.rm(tempDir, { recursive: true, force: true }); // paranoia — shouldn't exist, but never swap in leftovers from a prior crash
  await fs.mkdir(tempDir, { recursive: true });

  let written = 0;
  try {
    for (const entry of entries) {
      const ext = path.extname(entry.path).toLowerCase();
      const isText = TEXT_FILE_EXTENSIONS.has(ext);
      const isBinary = BINARY_FILE_EXTENSIONS.has(ext);
      if (!isText && !isBinary) continue; // same "anything else is silently skipped" rule as collectSiteFiles()

      const destPath = path.join(tempDir, entry.path);
      await fs.mkdir(path.dirname(destPath), { recursive: true });
      const base64 = await fetchBlobContent(org, repoName, entry.sha);
      if (isText) {
        // Mirrors collectSiteFiles()'s own read: html was pushed as a plain
        // utf-8 string (createBlob(..., content, 'utf-8')), so decoding the
        // base64 GitHub wraps it in back to a utf8 string round-trips exactly.
        await fs.writeFile(destPath, Buffer.from(base64, 'base64').toString('utf8'), 'utf8');
      } else {
        // Mirrors collectSiteFiles()'s own read for binaries: the original
        // file's raw bytes were base64-encoded before push (encoding:
        // 'base64'), so decoding back to a Buffer and writing it raw
        // reproduces the exact original bytes — no utf8 interpretation, which
        // would corrupt binary data.
        await fs.writeFile(destPath, Buffer.from(base64, 'base64'));
      }
      written++;
    }

    // Written into tempDir (not siteDir directly) so it swaps in as part of
    // the same atomic operation, rather than as a separate write afterward
    // that could itself be interrupted. Only meaningful when we actually
    // know the real HEAD sha (resolvedRef might be a branch NAME like
    // 'main' when currentHeadSha itself couldn't be resolved, in which case
    // there's nothing trustworthy to record — the next call will just
    // re-verify again, same conservative behavior).
    if (currentHeadSha) {
      await fs.writeFile(path.join(tempDir, SYNC_MARKER_FILENAME), currentHeadSha, 'utf8');
    }

    await atomicReplaceDir(tempDir, siteDir);
  } catch (err) {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }

  console.log(`[siteFiles] rehydrated ${written} file(s) into runs/${projectId}/html-site/ — exact mirror of ${org}/${repoName}@${resolvedRef}, nothing left over from before`);
  return siteDir;
}
