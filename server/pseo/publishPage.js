import { supabase } from '../lib/supabase.js';
import { GITHUB_API, githubHeaders, runExclusiveForProject } from '../lib/githubSync.js';
import { deployViaVpsService, checkLive } from '../lib/deploy.js';

const LOG = '[pseo:publish]';
const BRANCH = 'main';
const DOMAIN_SUFFIX = 'b2botix.ai';

// Pushes files directly via the GitHub API — deliberately NOT the Replit
// Agent (githubSync.js's `agent` export provider). We're adding our own
// already-rendered files to an existing repo; there's no build/edit work
// for an Agent to do, so routing this through Replit would only spend
// Agent credits for no benefit.

// Exported for the (temporary) Insights-hub demo endpoint in pseoRoutes.js —
// same "fetch a file's text out of the repo" need, no reason to duplicate it.
export async function fetchFileText(org, repoName, ref, filePath) {
  const res = await fetch(`${GITHUB_API}/repos/${org}/${repoName}/contents/${filePath}?ref=${ref}`, {
    headers: githubHeaders(),
  });
  if (!res.ok) throw new Error(`Failed to fetch ${filePath}: HTTP ${res.status}`);
  const data = await res.json();
  if (data.type !== 'file' || typeof data.content !== 'string') throw new Error(`${filePath} is not a file`);
  return Buffer.from(data.content, 'base64').toString('utf8');
}

async function getBranchHeadSha(org, repoName, branch) {
  const res = await fetch(`${GITHUB_API}/repos/${org}/${repoName}/git/ref/heads/${branch}`, { headers: githubHeaders() });
  if (!res.ok) throw new Error(`Failed to fetch branch ref: HTTP ${res.status}`);
  const data = await res.json();
  return data.object.sha;
}

async function getCommitTreeSha(org, repoName, commitSha) {
  const res = await fetch(`${GITHUB_API}/repos/${org}/${repoName}/git/commits/${commitSha}`, { headers: githubHeaders() });
  if (!res.ok) throw new Error(`Failed to fetch commit ${commitSha}: HTTP ${res.status}`);
  const data = await res.json();
  return data.tree.sha;
}

async function createBlob(org, repoName, content) {
  const res = await fetch(`${GITHUB_API}/repos/${org}/${repoName}/git/blobs`, {
    method: 'POST',
    headers: githubHeaders(),
    body: JSON.stringify({ content, encoding: 'utf-8' }),
  });
  if (!res.ok) throw new Error(`Failed to create blob: HTTP ${res.status}`);
  const data = await res.json();
  return data.sha;
}

async function createTree(org, repoName, baseTreeSha, entries) {
  const res = await fetch(`${GITHUB_API}/repos/${org}/${repoName}/git/trees`, {
    method: 'POST',
    headers: githubHeaders(),
    body: JSON.stringify({ base_tree: baseTreeSha, tree: entries }),
  });
  if (!res.ok) throw new Error(`Failed to create tree: HTTP ${res.status}`);
  const data = await res.json();
  return data.sha;
}

async function createCommit(org, repoName, message, treeSha, parentSha) {
  const res = await fetch(`${GITHUB_API}/repos/${org}/${repoName}/git/commits`, {
    method: 'POST',
    headers: githubHeaders(),
    body: JSON.stringify({ message, tree: treeSha, parents: [parentSha] }),
  });
  if (!res.ok) throw new Error(`Failed to create commit: HTTP ${res.status}`);
  const data = await res.json();
  return data.sha;
}

// Deliberately no `force` — this should always be a clean fast-forward from
// the head sha read moments earlier in the same call. A non-fast-forward
// failure here (something else pushed to this repo in between) surfaces as
// a clear error rather than silently forcing/overwriting; retrying past a
// real conflict is out of scope for this single-page, manually-triggered
// step (see CLAUDE.md §14 — no scheduler/batch handling here yet).
async function updateBranchRef(org, repoName, branch, commitSha) {
  const res = await fetch(`${GITHUB_API}/repos/${org}/${repoName}/git/refs/heads/${branch}`, {
    method: 'PATCH',
    headers: githubHeaders(),
    body: JSON.stringify({ sha: commitSha }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Failed to update branch ref (possibly a non-fast-forward conflict): HTTP ${res.status} ${text}`);
  }
}

// Generic "write N files to a repo in one commit" primitive — head sha ->
// base tree -> one blob per file -> tree -> commit -> ref update. Pulled out
// of publishPage() below (which now just calls this with its own two files)
// specifically so the (temporary) Insights-hub demo endpoint in
// pseoRoutes.js can commit ITS two files (Insights.tsx + the same routing
// file) through the exact same GitHub Git Data API sequence, rather than a
// second hand-copied version of it — this sequence is the highest-risk part
// to get subtly wrong twice (get the tree/commit/ref order wrong and a repo
// can end up corrupted or with a lost push). Caller is responsible for
// serializing this via runExclusiveForProject if the repo could be mutated
// concurrently by something else — this function itself has no locking.
export async function commitFilesToRepo(org, repoName, branch, files, message) {
  const headSha = await getBranchHeadSha(org, repoName, branch);
  const baseTreeSha = await getCommitTreeSha(org, repoName, headSha);
  const treeEntries = [];
  for (const file of files) {
    const blobSha = await createBlob(org, repoName, file.content);
    treeEntries.push({ path: file.path, mode: '100644', type: 'blob', sha: blobSha });
  }
  const newTreeSha = await createTree(org, repoName, baseTreeSha, treeEntries);
  const newCommitSha = await createCommit(org, repoName, message, newTreeSha, headSha);
  await updateBranchRef(org, repoName, branch, newCommitSha);
  return newCommitSha;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Anchored to the last existing `import X from './pages/...'` line — inserts
// right after it, matching the task's exact placement instruction. Idempotent:
// if this exact import already exists (re-publishing the same entry), the
// file is returned unchanged rather than duplicating the line. Exported for
// the (temporary) Insights-hub demo endpoint in pseoRoutes.js — same
// route-file-editing need, reused rather than duplicated.
export function insertPageImport(appTsxText, componentName) {
  const importLine = `import ${componentName} from './pages/${componentName}';`;
  if (appTsxText.includes(importLine)) return appTsxText;

  // [ \t]* (not \s*) deliberately — \s matches newlines too, which would let
  // this greedily swallow a trailing blank line into the "match", pushing
  // the insertion point past it unpredictably depending on the file's own
  // formatting. Restricting to same-line whitespace keeps the insertion
  // point exactly at the end of the import line, every time.
  const importRe = /^import .+ from ['"]\.\/pages\/[^'"]+['"];?[ \t]*$/gm;
  let lastMatch = null;
  let match;
  while ((match = importRe.exec(appTsxText))) {
    lastMatch = match;
  }
  if (!lastMatch) {
    throw new Error("could not find an existing \"import X from './pages/...'\" line in App.tsx to anchor the new import after");
  }
  const insertAt = lastMatch.index + lastMatch[0].length;
  return `${appTsxText.slice(0, insertAt)}\n${importLine}${appTsxText.slice(insertAt)}`;
}

// Inserted immediately before the <Route component={NotFound} /> catch-all
// — routes must precede it in a wouter <Switch> or they never match. If a
// route for this exact path already exists (re-publishing the same entry,
// or replacing the /insights <ComingSoon /> stub with the real Insights hub
// page), it's replaced in place rather than duplicated. If the catch-all
// anchor isn't found at all, this throws rather than blindly appending — a
// route added after the catch-all would silently never match. Exported for
// the (temporary) Insights-hub demo endpoint in pseoRoutes.js — same
// route-file-editing need, reused rather than duplicated.
export function insertOrReplaceRoute(appTsxText, { routePath, componentName }) {
  const newRouteLine = `<Route path="${routePath}" component={${componentName}} />`;
  const existingRouteRe = new RegExp(`<Route\\s+path=["']${escapeRegExp(routePath)}["'][^>]*\\/>`);
  if (existingRouteRe.test(appTsxText)) {
    return appTsxText.replace(existingRouteRe, newRouteLine);
  }

  const notFoundRe = /<Route\s+component=\{NotFound\}\s*\/>/;
  const match = notFoundRe.exec(appTsxText);
  if (!match) {
    throw new Error('could not find the <Route component={NotFound} /> catch-all in App.tsx — refusing to blindly append a route that might never match');
  }
  const lineStart = appTsxText.lastIndexOf('\n', match.index) + 1;
  const indent = appTsxText.slice(lineStart, match.index); // match the anchor's own indentation
  return `${appTsxText.slice(0, lineStart)}${indent}${newRouteLine}\n${appTsxText.slice(lineStart)}`;
}

// Takes step 6's rendered .tsx output and gets it live: writes the new page
// file + the updated routing file to GitHub in one commit, triggers a
// redeploy via the existing VPS deploy service, live-checks the new page's
// own URL specifically (not just the site root), then marks the plan entry
// published. Step 7 of 7 — the last step in the page-generation pipeline
// (CLAUDE.md §14). Never degrades silently: every failure throws a clear,
// step-tagged error (never a generic one), since a partial publish (files
// committed but never deployed, or deployed but not live) is exactly the
// kind of state that must never look like quiet success.
//
// `siteProfile` is an intentional addition beyond the task's exact
// signature — step 1's routingFile path is the only way to know where
// App.tsx actually lives, and there's no way to reach it from
// project/rendered/entry alone.
export async function publishPage({ project, rendered, entry, siteProfile }) {
  console.log(`${LOG} starting — project=${project?.id} keyword="${entry?.keyword}" routePath=${rendered?.routePath}`);

  if (!project?.github_repo) {
    throw new Error('[fetch App.tsx] project has no github_repo — has github_sync ever succeeded for it?');
  }
  const routingFilePath = siteProfile?.routingFile;
  if (!routingFilePath) {
    throw new Error('[fetch App.tsx] siteProfile.routingFile is not set — cannot locate the routing file to modify');
  }

  const slashIdx = project.github_repo.indexOf('/');
  const org = project.github_repo.slice(0, slashIdx);
  const repoName = project.github_repo.slice(slashIdx + 1);

  console.log(`${LOG} fetching current routing file — ${routingFilePath}`);
  let currentAppTsx;
  try {
    currentAppTsx = await fetchFileText(org, repoName, BRANCH, routingFilePath);
  } catch (err) {
    throw new Error(`[fetch App.tsx] ${err.message}`);
  }
  console.log(`${LOG} fetched routing file — ${currentAppTsx.length} chars`);

  console.log(`${LOG} inserting import + route into routing file`);
  let updatedAppTsx;
  try {
    updatedAppTsx = insertPageImport(currentAppTsx, rendered.componentName);
    updatedAppTsx = insertOrReplaceRoute(updatedAppTsx, { routePath: rendered.routePath, componentName: rendered.componentName });
  } catch (err) {
    throw new Error(`[insert route] ${err.message}`);
  }
  console.log(`${LOG} routing file updated in memory — ${updatedAppTsx.length} chars`);

  // The whole git-mutating sequence (read head -> build tree -> commit ->
  // update ref) is serialized per project_id, same as githubSync.js's own
  // git_sync stage and for the exact same reason: this could otherwise race
  // a concurrent "make changes" push to the same repo and land on a stale
  // base.
  console.log(`${LOG} writing files via GitHub Git Data API — single commit`);
  let commitSha;
  try {
    commitSha = await runExclusiveForProject(project.id, () =>
      commitFilesToRepo(
        org,
        repoName,
        BRANCH,
        [
          { path: rendered.filePath, content: rendered.tsxSource },
          { path: routingFilePath, content: updatedAppTsx },
        ],
        `pseo: publish page for "${entry?.keyword}" (${rendered.routePath})`
      )
    );
  } catch (err) {
    throw new Error(`[write files] ${err.message}`);
  }
  console.log(`${LOG} commit pushed — sha=${commitSha}`);

  // A full site redeploy (the VPS service clones+builds fresh), not an
  // incremental page-only update — the new page comes along automatically
  // since App.tsx now routes to it. Same call shape as the main pipeline's
  // runDeployment() (server/lib/deploy.js).
  const slug = project.id;
  const subdomain = project.subdomain || `${slug}.${DOMAIN_SUFFIX}`;
  const appDir = project.app_dir || '';

  console.log(`${LOG} triggering deploy — repo=${project.github_repo} slug=${slug}`);
  let deployResult;
  try {
    deployResult = await deployViaVpsService({ repoFullName: project.github_repo, slug, subdomain, appDir });
  } catch (err) {
    throw new Error(`[deploy] ${err.message}`);
  }
  if (!deployResult.ok) {
    throw new Error(`[deploy] ${deployResult.detail || 'deploy failed'}`);
  }
  console.log(`${LOG} deploy reported success`);

  // Live-checks the NEW PAGE's own URL specifically, not just the site
  // root — a provider/redeploy reporting success only proves the site
  // itself came back up, not that this particular new route actually
  // resolves (same "don't trust a success report alone" principle as
  // checkLive()'s own role in the main pipeline, CLAUDE.md §7).
  const pageUrl = `https://${subdomain}${rendered.routePath}`;
  console.log(`${LOG} live-checking new page — ${pageUrl}`);
  const reachable = await checkLive(pageUrl);
  if (!reachable) {
    throw new Error(`[live-check] deployed but ${pageUrl} did not respond OK after retries`);
  }
  console.log(`${LOG} page confirmed live — ${pageUrl}`);

  const { error: updateError } = await supabase
    .from('lpb_pseo_entries')
    .update({ status: 'published', live_url: pageUrl, page_path: rendered.routePath })
    .eq('id', entry.id);
  if (updateError) {
    // The page IS genuinely live at this point — a Supabase write failure
    // here is a bookkeeping problem, not a publish failure, so this doesn't
    // throw (that would misreport a successful publish as failed). Logged
    // clearly so it's not silently lost either.
    console.error(`${LOG} Supabase update to lpb_pseo_entries failed:`, updateError);
  }

  console.log(`${LOG} done — routePath=${rendered.routePath} liveUrl=${pageUrl} commitSha=${commitSha}`);
  return { ok: true, liveUrl: pageUrl, commitSha, routePath: rendered.routePath };
}
