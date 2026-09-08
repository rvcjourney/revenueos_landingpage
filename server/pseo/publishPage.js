import { supabase } from '../lib/supabase.js';
import { GITHUB_API, githubHeaders, runExclusiveForProject } from '../lib/githubSync.js';
import { deployViaVpsService, checkLive } from '../lib/deploy.js';
import { fetchTree } from './readSite.js';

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

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// A few tries is enough to clear the race and cheap enough not to matter for
// the normal (already-populated-repo, first-try-succeeds) case.
const HEAD_SHA_RETRY_ATTEMPTS = 4;
const HEAD_SHA_RETRY_DELAY_MS = 1500;

// Returns `null` — not a throw — for a brand-new, zero-commit repo: GitHub
// returns 409 ("Git Repository is empty.") for this exact ref lookup against
// an empty repo (confirmed against a real client-<slug> repo just created by
// ensureRepo(), generation da02ef82), and would return a plain 404 for an
// ordinary missing-ref case on a non-empty repo — both mean the same thing
// to commitFilesToRepo() below: there is no existing branch to build on top
// of, so it must construct an initial (parentless) commit instead. Any OTHER
// non-ok status is still a real error and still throws, unchanged.
//
// Retries a few times (with a short delay) on a 404/409 before giving up —
// GitHub creates a repo's `auto_init` seed commit/branch asynchronously
// (see ensureRepo({ autoInit: true }), githubSync.js), so the very next
// request after ensureRepo() returns can still race that seed and see a
// transient 404/409 even though the repo won't really stay empty. An
// already-populated repo (the normal PSEO case, or a second+ commit to an
// existing HTML-gen repo) always succeeds on the first attempt, so this adds
// no latency there. A genuinely empty repo (auto_init not requested, or the
// seed somehow never landed) still correctly returns null after exhausting
// retries, taking the existing initial-commit fallback path in
// commitFilesToRepo() below unchanged — this retry only closes the race, it
// doesn't change what happens when there's truly nothing to find.
async function getBranchHeadSha(org, repoName, branch) {
  for (let attempt = 1; attempt <= HEAD_SHA_RETRY_ATTEMPTS; attempt++) {
    const res = await fetch(`${GITHUB_API}/repos/${org}/${repoName}/git/ref/heads/${branch}`, { headers: githubHeaders() });
    if (res.status === 404 || res.status === 409) {
      if (attempt < HEAD_SHA_RETRY_ATTEMPTS) {
        await delay(HEAD_SHA_RETRY_DELAY_MS);
        continue;
      }
      return null;
    }
    if (!res.ok) throw new Error(`Failed to fetch branch ref: HTTP ${res.status}`);
    const data = await res.json();
    return data.object.sha;
  }
  return null;
}

async function getCommitTreeSha(org, repoName, commitSha) {
  const res = await fetch(`${GITHUB_API}/repos/${org}/${repoName}/git/commits/${commitSha}`, { headers: githubHeaders() });
  if (!res.ok) throw new Error(`Failed to fetch commit ${commitSha}: HTTP ${res.status}`);
  const data = await res.json();
  return data.tree.sha;
}

// `encoding` defaults to 'utf-8' — every existing caller (publishPage()
// below, pseoRoutes.js's demo endpoint) passes plain text and never sets it,
// so this default keeps them byte-for-byte unchanged. 'base64' is for the
// HTML-pipeline branch (server/routes/generate.js, USE_HTML_GEN) pushing
// binary image assets — `content` must already be the base64-encoded
// STRING in that case (a raw Buffer can't be JSON.stringify'd as base64
// automatically), see commitFilesToRepo()'s own comment below.
async function createBlob(org, repoName, content, encoding = 'utf-8') {
  const res = await fetch(`${GITHUB_API}/repos/${org}/${repoName}/git/blobs`, {
    method: 'POST',
    headers: githubHeaders(),
    body: JSON.stringify({ content, encoding }),
  });
  if (!res.ok) throw new Error(`Failed to create blob: HTTP ${res.status}`);
  const data = await res.json();
  return data.sha;
}

// `baseTreeSha` is `null` for a repo's very first commit (nothing to base a
// delta on yet) — the `base_tree` KEY must be entirely ABSENT from the
// request body in that case, not present with a null/empty-string value;
// GitHub rejects a literal null there. Omitting the key entirely is also
// exactly what GitHub's own docs specify for building a tree from scratch.
async function createTree(org, repoName, baseTreeSha, entries) {
  const body = { tree: entries };
  if (baseTreeSha) body.base_tree = baseTreeSha;
  const res = await fetch(`${GITHUB_API}/repos/${org}/${repoName}/git/trees`, {
    method: 'POST',
    headers: githubHeaders(),
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Failed to create tree: HTTP ${res.status}`);
  const data = await res.json();
  return data.sha;
}

// `parents` is now an explicit ARRAY the caller builds — [] for a repo's
// very first (root) commit, [headSha] for every normal commit — rather than
// this function wrapping a single sha internally. GitHub's "create a commit"
// API accepts an empty array for parents to mean "root commit", so unlike
// createTree()'s base_tree, this key is always safe to include as-is; only
// its VALUE changes between the two cases.
async function createCommit(org, repoName, message, treeSha, parents) {
  const res = await fetch(`${GITHUB_API}/repos/${org}/${repoName}/git/commits`, {
    method: 'POST',
    headers: githubHeaders(),
    body: JSON.stringify({ message, tree: treeSha, parents }),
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

// Creates a brand-new ref — used ONLY for a repo's very first commit, where
// refs/heads/<branch> doesn't exist at all yet. PATCHing a nonexistent ref
// (updateBranchRef() above) 404s/422s; this is the correct primitive for
// that case (POST /git/refs, not PATCH /git/refs/heads/<branch>).
async function createBranchRef(org, repoName, branch, commitSha) {
  const res = await fetch(`${GITHUB_API}/repos/${org}/${repoName}/git/refs`, {
    method: 'POST',
    headers: githubHeaders(),
    body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: commitSha }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Failed to create branch ref (initial commit): HTTP ${res.status} ${text}`);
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
// `files` entries are { path, content, encoding? } — encoding is an
// explicit per-file HINT the caller must set (never guessed here from the
// path/extension), matching this codebase's own "explicit flag, not
// inferred from shape" convention (see runValidation()'s options.static).
// Omitted (every pre-existing caller) defaults to 'utf-8' in createBlob()
// above — unchanged behavior for them.
export async function commitFilesToRepo(org, repoName, branch, files, message) {
  const headSha = await getBranchHeadSha(org, repoName, branch);
  // Empty repo (headSha === null, see getBranchHeadSha()'s own comment):
  // nothing to base a tree on, no parent commit — the block below builds a
  // genuine root commit instead. Every existing (non-empty-repo) caller,
  // including PSEO's own publishPage()/pseoRoutes.js call sites, always gets
  // a real headSha back here — for them, everything from this line down is
  // byte-for-byte the same sequence of GitHub API calls as before this fix.
  const baseTreeSha = headSha ? await getCommitTreeSha(org, repoName, headSha) : null;
  const treeEntries = [];
  for (const file of files) {
    const blobSha = await createBlob(org, repoName, file.content, file.encoding);
    treeEntries.push({ path: file.path, mode: '100644', type: 'blob', sha: blobSha });
  }
  const newTreeSha = await createTree(org, repoName, baseTreeSha, treeEntries);
  const newCommitSha = await createCommit(org, repoName, message, newTreeSha, headSha ? [headSha] : []);
  if (headSha) {
    await updateBranchRef(org, repoName, branch, newCommitSha);
  } else {
    await createBranchRef(org, repoName, branch, newCommitSha);
  }
  return newCommitSha;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Anchored to the last existing page import — inserts right after it.
// Convention-agnostic on purpose: confirmed directly that different real
// sites use different import prefixes for the exact same "./pages/" folder —
// motm-demo2 (built under the older prompt) uses relative `./pages/Foo`,
// motsb2b (built under the design-freedom prompt) uses the alias `@/pages/Foo`
// throughout, and neither CREATE_PROMPT version has ever prescribed either
// convention. A hardcoded './pages/' anchor threw outright against the
// second site (zero matches), turning a working publish into a hard
// failure. [ \t]* (not \s*) in both regexes below is deliberate — \s matches
// newlines too, which would let a match greedily swallow a trailing blank
// line, pushing the insertion point past it unpredictably depending on the
// file's own formatting; restricting to same-line whitespace keeps the
// insertion point exactly at the end of the anchor line, every time.
// Idempotent: if this exact import (prefix included) already exists
// (re-publishing the same entry), the file is returned unchanged rather than
// duplicating the line. Exported for the (temporary) Insights-hub demo
// endpoint in pseoRoutes.js — same route-file-editing need, reused rather
// than duplicated.
export function insertPageImport(appTsxText, componentName) {
  // Group 1: the quote character, re-used via \1 so the closing quote must
  // match (never matching a line that opens with ' and closes with "').
  // Group 2: the exact prefix up to and including "pages/" — './pages/',
  // '@/pages/', '../../shared/pages/', whatever the site actually uses —
  // captured so the new line can reuse it verbatim instead of guessing.
  const pagesImportRe = /^import .+ from (['"])((?:[^'"]*?\/)?pages\/)[^'"]+\1;?[ \t]*$/gm;
  let lastPagesMatch = null;
  let match;
  while ((match = pagesImportRe.exec(appTsxText))) {
    lastPagesMatch = match;
  }

  let importPrefix;
  let anchorEnd;
  if (lastPagesMatch) {
    importPrefix = lastPagesMatch[2];
    anchorEnd = lastPagesMatch.index + lastPagesMatch[0].length;
  } else {
    // Safety net: no "pages/" import found in ANY convention (an unusual
    // site, or one with no other page imports yet) — rather than hard-fail
    // the whole publish, anchor after the LAST import statement in the file
    // at all, and default to the relative './pages/' convention for the new
    // line's own prefix since there's no existing pages/-folder import to
    // mirror. Landing after every other import instead of neatly grouped
    // among the other page imports is a cosmetic ordering difference, not a
    // functional one — a successful, slightly less tidy publish beats a
    // hard throw.
    importPrefix = './pages/';
    const anyImportRe = /^import .+ from ['"][^'"]+['"];?[ \t]*$/gm;
    let lastAnyMatch = null;
    let anyMatch;
    while ((anyMatch = anyImportRe.exec(appTsxText))) {
      lastAnyMatch = anyMatch;
    }
    if (!lastAnyMatch) {
      throw new Error('could not find any import statement in App.tsx to anchor the new import after');
    }
    anchorEnd = lastAnyMatch.index + lastAnyMatch[0].length;
  }

  const importLine = `import ${componentName} from '${importPrefix}${componentName}';`;
  if (appTsxText.includes(importLine)) return appTsxText;

  return `${appTsxText.slice(0, anchorEnd)}\n${importLine}${appTsxText.slice(anchorEnd)}`;
}

// Inserted immediately before the <Route component={NotFound} /> catch-all
// by default — routes must precede it in a wouter <Switch> or they never
// match. If a route for this exact path already exists (re-publishing the
// same entry, or replacing the /insights <ComingSoon /> stub with the real
// Insights hub page), it's replaced in place rather than duplicated. If the
// catch-all anchor isn't found at all, this throws rather than blindly
// appending — a route added after the catch-all would silently never match.
// Exported for the (temporary) Insights-hub demo endpoint in pseoRoutes.js —
// same route-file-editing need, reused rather than duplicated.
//
// `beforePath` (optional): anchor on another route's own `path` instead of
// the NotFound catch-all — needed when this new route must win over an
// EXISTING dynamic route rather than just any-old-route-before-NotFound.
// Wouter/react-router `<Switch>` matches whichever `<Route>` appears FIRST
// in the JSX; a site's own generic per-post route (e.g.
// blogStructure.postRoutePattern, "/insights/:slug") would otherwise shadow
// a more specific literal path inserted after it. If `beforePath` is given
// but that route can't be found, this throws rather than silently falling
// back to the NotFound anchor — a silent fallback here would put the new
// route in the wrong position without any visible sign of it.
export function insertOrReplaceRoute(appTsxText, { routePath, componentName, beforePath }) {
  const newRouteLine = `<Route path="${routePath}" component={${componentName}} />`;
  const existingRouteRe = new RegExp(`<Route\\s+path=["']${escapeRegExp(routePath)}["'][^>]*\\/>`);
  if (existingRouteRe.test(appTsxText)) {
    return appTsxText.replace(existingRouteRe, newRouteLine);
  }

  if (beforePath) {
    const anchorRe = new RegExp(`<Route\\s+path=["']${escapeRegExp(beforePath)}["'][^>]*\\/>`);
    const anchorMatch = anchorRe.exec(appTsxText);
    if (!anchorMatch) {
      throw new Error(`could not find the anchor route path="${beforePath}" in App.tsx to insert the new route before it`);
    }
    const lineStart = appTsxText.lastIndexOf('\n', anchorMatch.index) + 1;
    const indent = appTsxText.slice(lineStart, anchorMatch.index);
    return `${appTsxText.slice(0, lineStart)}${indent}${newRouteLine}\n${appTsxText.slice(lineStart)}`;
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

// Returns the component name currently registered at `routePath` in the
// routing file, or null if that path isn't registered at all — same regex-
// over-JSX approach (not a real parser) as insertOrReplaceRoute() itself,
// which this deliberately mirrors so the two never disagree about what
// counts as "this path exists." If a route for the path exists but its
// component reference doesn't match the usual `component={Name}` shape,
// the raw matched tag text is returned instead — still truthy (a real
// occupant), just not comparable to a componentName, so the caller
// correctly treats it as "taken by something else."
function routeComponentAt(appTsxText, routePath) {
  const re = new RegExp(`<Route\\s+path=["']${escapeRegExp(routePath)}["'][^>]*\\/>`);
  const match = re.exec(appTsxText);
  if (!match) return null;
  const compMatch = match[0].match(/component=\{?\s*([A-Za-z0-9_$]+)/);
  return compMatch ? compMatch[1] : match[0];
}

// Slug-collision safety net for the standalone publish path (publishPage()
// below). `desiredPath` (renderPage.js's own slug-derived route, e.g.
// "/lead-generation-for-manufacturing") might already be registered in the
// routing file — a pre-existing nav page whose route happens to match, or
// an earlier, unrelated publish — in which case this appends a numeric
// suffix (-2, -3, ...) until it finds a path that's genuinely free, and
// returns that instead. A route already registered to THIS SAME component
// (matched by name) is left alone and reused as-is: that's a normal
// idempotent re-publish of the same entry, not a collision, mirroring
// insertOrReplaceRoute()'s own existing idempotent-replace behavior.
// Never returns a path that would cause insertOrReplaceRoute() to overwrite
// a different page's route.
function resolveUniqueRoutePath(appTsxText, desiredPath, componentName) {
  const owner = routeComponentAt(appTsxText, desiredPath);
  if (!owner || owner === componentName) return desiredPath;

  let suffix = 2;
  let candidate = `${desiredPath}-${suffix}`;
  let candidateOwner = routeComponentAt(appTsxText, candidate);
  while (candidateOwner && candidateOwner !== componentName) {
    suffix += 1;
    candidate = `${desiredPath}-${suffix}`;
    candidateOwner = routeComponentAt(appTsxText, candidate);
  }
  return candidate;
}

// ==== Sitemap update (Commit B1) ====
// Every function below is best-effort: buildSitemapUpdate() (the only one
// the rest of this file calls) never throws, and its call site in
// publishPage() wraps it in a try/catch anyway as defense-in-depth — a
// missing/malformed sitemap.xml must never fail a publish. "Reliability
// over completeness," per the task that added this.

// Detects the site's own sitemap.xml path within its app directory, rather
// than assuming public/sitemap.xml (CREATE_PROMPT's own documented
// location, masterPrompt.js) — "detect, don't assume": an Agent build could
// plausibly deviate, and this pipeline's own investigation notes the file
// is frozen at initial build time, never independently verified to stay at
// a fixed path across every real site. Fetches the repo tree (readSite.js's
// fetchTree(), exported and reused here rather than duplicated) and looks
// for a file basename "sitemap.xml" (case-insensitive) under appDir —
// preferring the documented public/sitemap.xml path if it exists there,
// otherwise the shallowest match found anywhere else under appDir. Returns
// null if the tree fetch fails or nothing is found — never throws
// (fetchTree() itself already never throws; the array scan below can't
// throw for a real array).
async function detectSitemapPath(org, repoName, ref, appDir) {
  const paths = await fetchTree(org, repoName, ref);
  if (!paths) return null;

  const prefix = appDir ? `${appDir}/` : '';
  const preferred = `${prefix}public/sitemap.xml`;
  if (paths.includes(preferred)) return preferred;

  const candidates = paths
    .filter((p) => {
      if (!p.startsWith(prefix)) return false;
      const rest = p.slice(prefix.length).toLowerCase();
      return rest === 'sitemap.xml' || rest.endsWith('/sitemap.xml');
    })
    .sort((a, b) => a.split('/').length - b.split('/').length);
  return candidates[0] || null;
}

// Builds one <url> block. <lastmod> is included on every entry this
// function writes (even for a sitemap whose existing entries never had
// one) — a harmless, standard-compliant addition, not a change to any
// existing field's format.
function buildSitemapUrlBlock(loc, lastmod) {
  return `  <url>\n    <loc>${loc}</loc>\n    <lastmod>${lastmod}</lastmod>\n  </url>`;
}

// Idempotent add/replace of one <url> entry, matched by exact <loc> text —
// regex-based, not a real XML parser, same "not a real parser, good enough"
// discipline as every other text-surgery helper in this file (sitemap.xml
// is a simple, flat, machine-generated format, same reasoning that already
// justifies this approach for the .tsx routing-file edits above). Existing
// entries are never dropped: either matched-and-replaced in place (keeps
// <lastmod> fresh on a re-publish), or left untouched while a new block is
// appended immediately before </urlset>. Returns null (never throws) if no
// </urlset> closing tag is found — the caller treats that the same as an
// unparseable/missing sitemap.
function upsertSitemapUrl(sitemapText, loc, lastmod) {
  const escapedLoc = escapeRegExp(loc);
  const existingBlockRe = new RegExp(`[ \\t]*<url>\\s*<loc>${escapedLoc}<\\/loc>[\\s\\S]*?<\\/url>\\s*\\n?`, 'i');
  const newBlock = `${buildSitemapUrlBlock(loc, lastmod)}\n`;

  if (existingBlockRe.test(sitemapText)) {
    return sitemapText.replace(existingBlockRe, newBlock);
  }

  const closeTagRe = /<\/urlset>/i;
  const match = closeTagRe.exec(sitemapText);
  if (!match) return null;

  return `${sitemapText.slice(0, match.index)}${newBlock}${sitemapText.slice(match.index)}`;
}

// Orchestrates the three helpers above into one { path, content } ready for
// commitFilesToRepo(), or null if anything along the way didn't pan out.
// Never throws — every step is individually guarded and logged as a
// warning, matching "log a warning and continue, page still publishes."
// `appDir` should be siteProfile.appDir when available (the freshly-
// resolved value); falls back to whatever the caller passes otherwise.
async function buildSitemapUpdate({ org, repoName, appDir, pageUrl }) {
  let sitemapPath;
  try {
    sitemapPath = await detectSitemapPath(org, repoName, BRANCH, appDir);
  } catch (err) {
    console.warn(`${LOG} sitemap — could not search the repo tree for sitemap.xml, skipping: ${err.message}`);
    return null;
  }
  if (!sitemapPath) {
    console.warn(`${LOG} sitemap — no sitemap.xml found under ${appDir || '(repo root)'}, skipping sitemap update`);
    return null;
  }

  let sitemapText;
  try {
    sitemapText = await fetchFileText(org, repoName, BRANCH, sitemapPath);
  } catch (err) {
    console.warn(`${LOG} sitemap — found ${sitemapPath} but could not fetch it, skipping: ${err.message}`);
    return null;
  }

  if (!/<urlset[\s>]/i.test(sitemapText) || !/<\/urlset>/i.test(sitemapText)) {
    console.warn(`${LOG} sitemap — ${sitemapPath} doesn't look like a valid <urlset> sitemap, skipping sitemap update`);
    return null;
  }

  const lastmod = new Date().toISOString().slice(0, 10);
  const updatedText = upsertSitemapUrl(sitemapText, pageUrl, lastmod);
  if (!updatedText) {
    console.warn(`${LOG} sitemap — ${sitemapPath} has no </urlset> closing tag, skipping sitemap update`);
    return null;
  }

  console.log(`${LOG} sitemap — ${sitemapPath} will be updated with <loc>${pageUrl}</loc>`);
  return { path: sitemapPath, content: updatedText };
}

// Takes step 6's rendered .tsx output and gets it live. Always publishes as
// a clean, standalone top-level route (rendered.routePath, or a numeric-
// suffixed variant of it if that exact path collides with an existing
// route — see resolveUniqueRoutePath() above): writes the page file and
// registers it in the routing file, immediately before the
// <Route component={NotFound} /> catch-all.
//
// This used to branch on siteProfile.blogStructure.detected (readSite.js,
// CLAUDE.md §14): when true, it appended this page's metadata into the
// site's own posts/articles array AND registered the page at the site's
// own per-post route pattern (e.g. "/insights/:slug") instead of a
// standalone route. That branch — and the injectPostIntoPostsArray() helper
// (plus its whole supporting mini-parser: splitTopLevelArrayItems,
// detectArrayFormatting, quoteString/unquoteString, extractFieldRaw,
// isComponentReference, buildEntryText, buildFieldValues, computeEntrySlug)
// — has been removed entirely. Every PSEO page is now standalone, always,
// with no posts-array injection of any kind.
//
// blogStructure DETECTION itself (readSite.js's detectBlogStructure() /
// readSiteProfile()) is untouched and still runs on every read-site pass —
// other siteProfile consumers still read the rest of that profile — but
// publishPage() no longer acts on `.detected` for placement at all; it's
// now-inert here, logged below rather than deleted, since a later commit
// (sitemap / internal-linking) may still want it. Do NOT remove
// detectBlogStructure()/readSiteProfile() without a separate, explicit
// instruction to do so.
//
// One commit via the GitHub Git Data API (page file + routing file), one
// redeploy, one live-check. Never degrades silently — every failure throws
// a clear, step-tagged error, since a partial publish (files committed but
// never deployed, or deployed but not live) must never look like quiet
// success.
//
// `siteProfile`/`content` are intentional additions beyond the task's exact
// signature — `siteProfile` is the only way to reach `routingFile` (and,
// harmlessly, `blogStructure` for the now-inert log line below), and
// `content` is accepted for call-site compatibility with every existing
// caller (publishEntry.js, pseoRoutes.js) even though the standalone path
// no longer reads it directly itself.
export async function publishPage({ project, rendered, entry, siteProfile, content }) {
  console.log(`${LOG} starting — project=${project?.id} keyword="${entry?.keyword}" routePath=${rendered?.routePath}`);

  if (!project?.github_repo) {
    throw new Error('[fetch repo files] project has no github_repo — has github_sync ever succeeded for it?');
  }

  const slashIdx = project.github_repo.indexOf('/');
  const org = project.github_repo.slice(0, slashIdx);
  const repoName = project.github_repo.slice(slashIdx + 1);

  // Now-inert (see the block comment above): blogStructure is still
  // detected by readSiteProfile() on every read-site pass, but no longer
  // acted on here for placement. Logged only, so it's easy to find again if
  // a later commit (sitemap / internal-linking) needs it.
  if (siteProfile?.blogStructure?.detected) {
    console.log(
      `${LOG} blogStructure was detected (listing=${siteProfile.blogStructure.listingPagePath}) but is no longer used for placement — publishing "${entry?.keyword}" as a standalone page`
    );
  }

  const routingFilePath = siteProfile?.routingFile;
  if (!routingFilePath) {
    throw new Error('[fetch App.tsx] siteProfile.routingFile is not set — cannot locate the routing file to modify');
  }

  console.log(`${LOG} fetching current routing file — ${routingFilePath}`);
  let currentAppTsx;
  try {
    currentAppTsx = await fetchFileText(org, repoName, BRANCH, routingFilePath);
  } catch (err) {
    throw new Error(`[fetch App.tsx] ${err.message}`);
  }
  console.log(`${LOG} fetched routing file — ${currentAppTsx.length} chars`);

  // Collision safety net — see resolveUniqueRoutePath()'s own comment above.
  const targetRoutePath = resolveUniqueRoutePath(currentAppTsx, rendered.routePath, rendered.componentName);
  if (targetRoutePath !== rendered.routePath) {
    console.log(`${LOG} route collision — "${rendered.routePath}" is already registered to a different page; using "${targetRoutePath}" instead`);
  }

  console.log(`${LOG} inserting import + route (${targetRoutePath}) into routing file`);
  let updatedAppTsx;
  try {
    updatedAppTsx = insertPageImport(currentAppTsx, rendered.componentName);
    updatedAppTsx = insertOrReplaceRoute(updatedAppTsx, { routePath: targetRoutePath, componentName: rendered.componentName });
  } catch (err) {
    throw new Error(`[insert route] ${err.message}`);
  }
  console.log(`${LOG} routing file updated in memory — ${updatedAppTsx.length} chars`);

  // Moved up from just before the deploy step (values unchanged) so
  // pageUrl/appDir are available here for the sitemap-update step below,
  // which needs the final published URL to build/update the <loc> entry
  // before this publish's own commit happens.
  const slug = project.id;
  const subdomain = project.subdomain || `${slug}.${DOMAIN_SUFFIX}`;
  const appDir = project.app_dir || '';
  const pageUrl = `https://${subdomain}${targetRoutePath}`;

  // Best-effort sitemap.xml update (Commit B1) — see buildSitemapUpdate()'s
  // own comment above this function. Wrapped in try/catch here too, on top
  // of buildSitemapUpdate() already never throwing internally, purely as
  // defense-in-depth: this must never fail the publish. A null result just
  // means this publish's commit has 2 files instead of 3 (already logged).
  // siteProfile.appDir (the freshly-resolved value) is preferred over the
  // `appDir` above when available, falling back to it otherwise — deploy's
  // own `appDir` is left completely untouched by this.
  let sitemapUpdate = null;
  try {
    sitemapUpdate = await buildSitemapUpdate({ org, repoName, appDir: siteProfile?.appDir ?? appDir, pageUrl });
  } catch (err) {
    console.warn(`${LOG} sitemap — unexpected error building the sitemap update, skipping: ${err.message}`);
  }

  const filesToCommit = [
    { path: rendered.filePath, content: rendered.tsxSource },
    { path: routingFilePath, content: updatedAppTsx },
    ...(sitemapUpdate ? [sitemapUpdate] : []),
  ];
  const commitMessage = sitemapUpdate
    ? `pseo: publish page for "${entry?.keyword}" (${targetRoutePath}) + sitemap`
    : `pseo: publish page for "${entry?.keyword}" (${targetRoutePath})`;

  // The whole git-mutating sequence (read head -> build tree -> commit ->
  // update ref) is serialized per project_id, same as githubSync.js's own
  // git_sync stage and for the exact same reason: this could otherwise race
  // a concurrent "make changes" push to the same repo and land on a stale
  // base.
  console.log(`${LOG} writing files via GitHub Git Data API — single commit (${filesToCommit.length} files)`);
  let commitSha;
  try {
    commitSha = await runExclusiveForProject(project.id, () => commitFilesToRepo(org, repoName, BRANCH, filesToCommit, commitMessage));
  } catch (err) {
    throw new Error(`[write files] ${err.message}`);
  }
  console.log(`${LOG} commit pushed — sha=${commitSha}`);

  // A full site redeploy (the VPS service clones+builds fresh), not an
  // incremental page-only update — the new page/entry comes along
  // automatically. Same call shape as the main pipeline's runDeployment()
  // (server/lib/deploy.js).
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

  // Live-checks the target URL specifically, not just the site root — a
  // provider/redeploy reporting success only proves the site itself came
  // back up, not that this particular route actually resolves (same "don't
  // trust a success report alone" principle as checkLive()'s own role in
  // the main pipeline, CLAUDE.md §7).
  console.log(`${LOG} live-checking — ${pageUrl}`);
  const reachable = await checkLive(pageUrl);
  if (!reachable) {
    throw new Error(`[live-check] deployed but ${pageUrl} did not respond OK after retries`);
  }
  console.log(`${LOG} confirmed live — ${pageUrl}`);

  const { error: updateError } = await supabase
    .from('lpb_pseo_entries')
    .update({ status: 'published', live_url: pageUrl, page_path: targetRoutePath, published_at: new Date().toISOString() })
    .eq('id', entry.id);
  if (updateError) {
    // The page IS genuinely live at this point — a Supabase write failure
    // here is a bookkeeping problem, not a publish failure, so this doesn't
    // throw (that would misreport a successful publish as failed). Logged
    // clearly so it's not silently lost either.
    console.error(`${LOG} Supabase update to lpb_pseo_entries failed:`, updateError);
  }

  console.log(`${LOG} done — routePath=${targetRoutePath} liveUrl=${pageUrl} commitSha=${commitSha}`);
  return { ok: true, liveUrl: pageUrl, commitSha, routePath: targetRoutePath };
}
