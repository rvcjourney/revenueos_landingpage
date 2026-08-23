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

// { projectId, org, repoName, ref? } — `ref` defaults to 'main' (this
// pipeline is the sole writer of client-<projectId> repos, so the branch
// tip and the row's own last_pushed_commit should always agree in
// practice), but a caller that already has the exact commit SHA on hand
// (server/routes/generations.js does, from lpb_projects.last_pushed_commit)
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

  try {
    await fs.access(path.join(siteDir, 'index.html'));
    return siteDir;
  } catch {
    // fall through to rehydration below
  }

  if (!org || !repoName) {
    return siteDir;
  }

  console.log(`[siteFiles] runs/${projectId}/html-site/ missing on disk — rehydrating from ${org}/${repoName}@${ref}`);

  const entries = await fetchTreeWithShas(org, repoName, ref);
  await fs.mkdir(siteDir, { recursive: true });

  let written = 0;
  for (const entry of entries) {
    const ext = path.extname(entry.path).toLowerCase();
    const isText = TEXT_FILE_EXTENSIONS.has(ext);
    const isBinary = BINARY_FILE_EXTENSIONS.has(ext);
    if (!isText && !isBinary) continue; // same "anything else is silently skipped" rule as collectSiteFiles()

    const destPath = path.join(siteDir, entry.path);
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

  console.log(`[siteFiles] rehydrated ${written} file(s) into runs/${projectId}/html-site/`);
  return siteDir;
}
