import { supabase } from '../lib/supabase.js';
import { GITHUB_API, githubHeaders, runExclusiveForProject } from '../lib/githubSync.js';
import { deployViaVpsService, checkLive } from '../lib/deploy.js';
import { extractBalancedArrayFrom } from './readSite.js';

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

// ==== Posts-array injection ====
// Appends (or idempotently replaces) a PSEO page's METADATA into a site's
// ALREADY-DETECTED posts/articles listing array (readSite.js's
// blogStructure — CLAUDE.md §14). Every site-specific value (which file,
// which array name, which fields) comes from that detection, never a
// literal — this must work identically whether the site's section is
// called "Insights", "Blog", or "Resources". Body/content injection is a
// separate, not-yet-built concern (see the note on publishPage() below) —
// this only ever touches the metadata array on the LISTING page.

// Splits the raw text between an array's "[" and "]" into its top-level
// items — depth-aware across {}/[]/() so a comma inside an object field
// (at depth 1+) is never mistaken for an item separator, but NOT
// string-aware (a literal "}"/"]"/")" inside a string value would confuse
// it) — same "not a real parser, good enough for a rough extraction"
// caveat as every other bracket-matcher in this codebase (see
// extractBalancedArrayFrom/extractBalancedBlock in readSite.js). Returns
// each item trimmed, with no trailing comma.
function splitTopLevelArrayItems(innerText) {
  const items = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < innerText.length; i++) {
    const ch = innerText[i];
    if (ch === '{' || ch === '[' || ch === '(') depth++;
    else if (ch === '}' || ch === ']' || ch === ')') depth--;
    else if (ch === ',' && depth === 0) {
      items.push(innerText.slice(start, i));
      start = i + 1;
    }
  }
  const tail = innerText.slice(start);
  if (tail.trim()) items.push(tail);
  return items.map((s) => s.trim()).filter(Boolean);
}

// Detects the array's own indentation/quote conventions from its raw text
// (including the surrounding "[ ]") so a newly-built entry matches the
// existing formatting instead of introducing a visibly different style.
// Falls back to sane defaults (2-space item indent, 4-space field indent,
// single quotes) if the array is empty or unusually formatted.
function detectArrayFormatting(arrayText) {
  const afterBracket = arrayText.slice(1);
  const itemIndent = (afterBracket.match(/\n([ \t]*)\{/) || [])[1] ?? '  ';
  const fieldIndent = (afterBracket.match(/\{\s*\n([ \t]*)\S/) || [])[1] ?? `${itemIndent}  `;
  const quote = (afterBracket.match(/:\s*(['"`])/) || [])[1] ?? "'";
  const closingIndent = (arrayText.match(/\n([ \t]*)\]$/) || [])[1] ?? '';
  return { itemIndent, fieldIndent, quote, closingIndent };
}

// Wraps text in the detected quote style, escaping backslashes and that
// quote character — the one place a new string VALUE gets built; bare
// identifiers (component references) never go through this.
function quoteString(text, quoteChar) {
  const escaped = String(text ?? '').replace(/\\/g, '\\\\').split(quoteChar).join(`\\${quoteChar}`);
  return `${quoteChar}${escaped}${quoteChar}`;
}

function unquoteString(raw) {
  if (!raw) return '';
  const q = raw[0];
  if (q === "'" || q === '"' || q === '`') {
    return raw
      .slice(1, -1)
      .split(`\\${q}`)
      .join(q)
      .replace(/\\\\/g, '\\');
  }
  return raw;
}

// Extracts the RAW token (quotes included, for a string) that a given
// field's value is written as, from one item's text — a quoted string
// (single/double/backtick), a bare identifier OR dotted member-access chain
// (a component or data reference, e.g. an imported Lucide icon `Factory`,
// or a registry lookup like `images.insightLeadGen`), or a bare number. `s`
// flag so a value that wraps onto its own line (prettier commonly does this
// for a long string, confirmed on a real site) is still matched across the
// newline.
//
// The bare-identifier alternative previously stopped at the FIRST
// identifier only (`[A-Za-z_$][A-Za-z0-9_$]*`, no trailing `.member`) —
// confirmed as a real bug via a live dry run: copying an `image:
// images.insightLeadGen` field verbatim (the fallback path for any field
// this function doesn't specifically map, buildFieldValues() below)
// produced `image: images` — silently dropping `.insightLeadGen` and
// leaving a bare object reference where a real image URL was expected.
// Extended to capture a full dotted chain (`images.insightLeadGen`,
// `images.foo.bar`, ...) so a member-access value is never truncated.
function extractFieldRaw(itemText, fieldName) {
  if (!itemText) return null;
  const re = new RegExp(
    `\\b${escapeRegExp(fieldName)}\\s*:\\s*(` +
      `'(?:[^'\\\\]|\\\\.)*'` +
      `|"(?:[^"\\\\]|\\\\.)*"` +
      '|`(?:[^`\\\\]|\\\\.)*`' +
      `|[A-Za-z_$][A-Za-z0-9_$]*(?:\\.[A-Za-z_$][A-Za-z0-9_$]*)*` +
      `|[0-9.]+` +
      `)`,
    's'
  );
  const m = re.exec(itemText);
  return m ? m[1] : null;
}

// A bare identifier value (no quotes) — never a string literal, a number,
// or one of the JS literal keywords — is a React component reference (e.g.
// a Lucide icon assigned to an `Icon` field). This is the generic version
// of the task's own "Icon" example: it applies to whatever field actually
// holds a component reference, not just one literally named "Icon".
function isComponentReference(raw) {
  return Boolean(raw) && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(raw) && !['true', 'false', 'null', 'undefined'].includes(raw);
}

function humanizeWords(str) {
  return String(str || '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

// Builds one new array-item object literal's text — starting directly at
// "{" with NO leading indentation, matching the shape splitTopLevelArrayItems
// produces for EXISTING items (its outer trim() strips their leading
// indentation too, but never their internal lines, so an existing item's own
// closing "}" is already correctly indented — only the opening "{" isn't).
// The caller prefixes itemIndent uniformly for every item, new or existing,
// at reassembly time, so the two shapes line up. Uses the SAME field order/
// indentation/quote style already detected from the site's own array.
function buildEntryText({ postFields, values, itemIndent, fieldIndent }) {
  const lines = postFields.map((field) => `${fieldIndent}${field}: ${values[field]},`);
  return `{\n${lines.join('\n')}\n${itemIndent}}`;
}

// The actual metadata mapping: our content -> the site's own detected
// field set, populating ONLY fields that exist in postFields (never adding
// fields the site's own array doesn't have). Every recognized field name is
// matched case-insensitively / by substring where that's the natural
// convention (e.g. "readTime" vs "read_time"); anything this function
// doesn't specifically recognize — including any component-typed field like
// "Icon" — falls back to copying the FIRST existing entry's value for that
// same field VERBATIM, exactly as instructed: "if unsure, copy verbatim."
// That fallback is also what guarantees a component reference is never
// replaced with a string (its import already exists in the file, since the
// reference entry using it already compiled).
function buildFieldValues({ postFields, referenceItemText, slugValue, entry, content, quote }) {
  const values = {};
  const fallbackFields = [];
  const wordCount = content?.wordCountEstimate || 0;
  const estimatedMinutes = Math.max(1, Math.round(wordCount / 200));

  for (const field of postFields) {
    const lower = field.toLowerCase();
    const refRaw = extractFieldRaw(referenceItemText, field);

    if (lower === 'slug') {
      values[field] = quoteString(slugValue, quote);
    } else if (lower === 'title') {
      values[field] = quoteString(entry?.keyword || content?.meta?.title || slugValue, quote);
    } else if (lower.includes('excerpt') || lower.includes('summary')) {
      const desc = content?.meta?.description || '';
      const truncated = desc.length > 200 ? `${desc.slice(0, 197).replace(/\s+\S*$/, '')}…` : desc;
      values[field] = quoteString(truncated, quote);
    } else if (lower === 'date' || lower.endsWith('date')) {
      // ISO (yyyy-mm-dd) is what every site confirmed so far actually uses
      // — matched here, and used as the fallback even when the reference
      // value doesn't look like it, logged so that mismatch is visible
      // rather than silently guessed at.
      const refInner = unquoteString(refRaw);
      if (refRaw && !/^\d{4}-\d{2}-\d{2}$/.test(refInner)) {
        console.log(`${LOG} posts-array — "${field}" reference value "${refInner}" isn't ISO (yyyy-mm-dd); using ISO for the new entry anyway`);
      }
      values[field] = quoteString(new Date().toISOString().slice(0, 10), quote);
    } else if (lower.includes('categ')) {
      values[field] = quoteString(humanizeWords(entry?.page_type) || 'Insights', quote);
    } else if (lower.replace(/[^a-z]/g, '').includes('readtime')) {
      const refInner = unquoteString(refRaw);
      const suffixMatch = refInner.match(/^\d+\s*(.*)$/);
      const suffix = suffixMatch && suffixMatch[1] ? suffixMatch[1] : 'min read';
      values[field] = quoteString(`${estimatedMinutes} ${suffix}`.trim(), quote);
    } else if (isComponentReference(refRaw)) {
      values[field] = refRaw; // never quoted — a component reference, not a string
      fallbackFields.push(field);
    } else if (refRaw != null) {
      values[field] = refRaw; // copied verbatim, quotes and all
      fallbackFields.push(field);
    } else {
      values[field] = quoteString('', quote);
      fallbackFields.push(field);
    }
  }

  if (fallbackFields.length) {
    console.log(`${LOG} posts-array — no specific mapping (or no reference value) for: ${fallbackFields.join(', ')} — copied verbatim from the first existing entry`);
  }
  return values;
}

// The single source of truth for this page's "slug" — used both as the
// posts-array entry's `slug` field (injectPostIntoPostsArray below) and as
// the dynamic segment substituted into blogStructure.postRoutePattern to
// decide where OUR rendered page actually gets registered (publishPage()
// below). These two must always agree — computing it in one place rather
// than twice is what guarantees that; a mismatch would silently break the
// whole point of this (the listing card's link landing on our page).
function computeEntrySlug(rendered, entry) {
  return (rendered?.routePath || '').replace(/^\//, '') || entry?.keyword || '';
}

// Fetches the file that ACTUALLY holds blogStructure.postsArrayName's array
// literal — postsArrayFilePath if readSite.js resolved the array to a
// separate imported file (e.g. `import { posts } from "@/data/posts"`,
// confirmed as a real pattern on motsb2b), falling back to listingPagePath
// for the inline-declaration case (the array lives in the listing page
// itself, e.g. motm-demo2) or for an older/partial blogStructure that never
// set postsArrayFilePath. Locates the array by NAME (not a fuzzy post/
// article guess — readSite.js already confirmed the exact name), and
// returns the file's FULL updated text with this page's entry appended (or,
// if an entry with this slug already exists, replaced in place) —
// idempotent re-publishing, same convention as insertOrReplaceRoute above.
// Does no I/O beyond the one fetch; the caller commits the result to
// whichever file this actually read from — see publishPage()'s own
// arrayFilePath below, computed the same way. `slugValue` is passed in (not
// recomputed here) so it's always identical to whatever route publishPage()
// actually registers this page's component at — see computeEntrySlug()
// above.
async function injectPostIntoPostsArray({ org, repoName, ref, blogStructure, entry, content, slugValue }) {
  const { listingPagePath, postsArrayFilePath, postsArrayName, postFields } = blogStructure;
  const arrayFilePath = postsArrayFilePath || listingPagePath;
  console.log(`${LOG} posts-array — fetching posts-array file ${arrayFilePath}`);
  const arrayFileText = await fetchFileText(org, repoName, ref, arrayFilePath);

  const declRe = new RegExp(`\\b(?:const|let|var)\\s+${escapeRegExp(postsArrayName)}\\s*(?::[^=]+)?=\\s*\\[`);
  const declMatch = declRe.exec(arrayFileText);
  if (!declMatch) throw new Error(`could not find a "${postsArrayName}" array declaration in ${arrayFilePath}`);

  const arrayStartIdx = declMatch.index + declMatch[0].length - 1; // index of the "["
  const arrayText = extractBalancedArrayFrom(arrayFileText, arrayStartIdx);
  if (!arrayText) throw new Error(`could not bracket-match the "${postsArrayName}" array in ${arrayFilePath}`);
  const arrayEndIdx = arrayStartIdx + arrayText.length;

  const items = splitTopLevelArrayItems(arrayText.slice(1, -1));
  const { itemIndent, fieldIndent, quote, closingIndent } = detectArrayFormatting(arrayText);

  const slugField = postFields.find((f) => f.toLowerCase() === 'slug') || 'slug';

  const referenceItemText = items[0] || null;
  const values = buildFieldValues({ postFields, referenceItemText, slugValue, entry, content, quote });
  const newEntryText = buildEntryText({ postFields, values, itemIndent, fieldIndent });

  const existingIdx = items.findIndex((itemText) => unquoteString(extractFieldRaw(itemText, slugField)) === slugValue);
  let newItems;
  if (existingIdx !== -1) {
    newItems = [...items];
    newItems[existingIdx] = newEntryText;
    console.log(`${LOG} posts-array — replacing existing entry for slug "${slugValue}" (was item ${existingIdx})`);
  } else {
    // New entries go in first — matches the real detected site's own
    // newest-first ordering (dates descending top to bottom); harmless even
    // for a site that doesn't sort by date, since nothing else in this
    // codebase depends on array order.
    newItems = [newEntryText, ...items];
    console.log(`${LOG} posts-array — inserting new entry for slug "${slugValue}"`);
  }

  const rebuiltArrayText = `[\n${newItems.map((t) => `${itemIndent}${t},`).join('\n')}\n${closingIndent}]`;
  return arrayFileText.slice(0, arrayStartIdx) + rebuiltArrayText + arrayFileText.slice(arrayEndIdx);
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

// Takes step 6's rendered .tsx output and gets it live. Two paths, chosen by
// siteProfile.blogStructure.detected (readSite.js, CLAUDE.md §14) — NEVER a
// hardcoded site name, only the detected values, so this behaves identically
// whether the site's section is called "Insights", "Blog", or "Resources":
//
//   - detected: appends this page's metadata to the site's OWN posts/
//     articles array on its existing listing page (injectPostIntoPostsArray
//     above) AND commits/registers OUR OWN rendered page (the full article
//     body renderPage.js produced) — no longer metadata-only. The listing
//     card's link is made to land on OUR page rather than the site's own
//     per-post template (which has no body for our slug and would
//     otherwise redirect back to the listing): our page is registered at
//     blogStructure.postRoutePattern with the dynamic segment substituted
//     for this page's slug (e.g. "/insights/:slug" -> "/insights/my-slug"),
//     inserted BEFORE that pattern's own <Route> in the JSX so wouter's
//     <Switch> matches our exact path first (see insertOrReplaceRoute's
//     `beforePath`) — this is Option 2 from the task that added this (link
//     the card to our own page) rather than Option 1 (write a real article
//     body into the site's separate per-post template/content map). This is
//     now a FULL publish: our page's own URL is live-checked and
//     lpb_pseo_entries is marked `published` with the real `live_url`.
//   - not detected: the original standalone-route path — writes rendered's
//     own page file, wires it into the routing file at its own root-level
//     route, live-checks that page's own URL, and marks the entry
//     published. This is the safety net for a site with no detected blog
//     section at all.
//
// Either way: one commit via the GitHub Git Data API, one redeploy, one
// live-check. Never degrades silently — every failure throws a clear,
// step-tagged error, since a partial publish (files committed but never
// deployed, or deployed but not live) must never look like quiet success.
//
// `siteProfile`/`content` are intentional additions beyond the task's exact
// signature — `siteProfile` is the only way to reach `routingFile`/
// `blogStructure`, and `content` (step 4's output) is what the posts-array
// path maps into the site's own metadata fields (meta description, an
// estimated read time from wordCountEstimate, ...).
export async function publishPage({ project, rendered, entry, siteProfile, content }) {
  console.log(`${LOG} starting — project=${project?.id} keyword="${entry?.keyword}" routePath=${rendered?.routePath}`);

  if (!project?.github_repo) {
    throw new Error('[fetch repo files] project has no github_repo — has github_sync ever succeeded for it?');
  }

  const slashIdx = project.github_repo.indexOf('/');
  const org = project.github_repo.slice(0, slashIdx);
  const repoName = project.github_repo.slice(slashIdx + 1);

  const blogStructure = siteProfile?.blogStructure;
  const usesBlogSection = Boolean(blogStructure?.detected);

  let filesToCommit;
  let commitMessage;
  let targetRoutePath;

  if (usesBlogSection) {
    console.log(
      `${LOG} blogStructure detected (listing=${blogStructure.listingPagePath}, array=${blogStructure.postsArrayName}) — appending to the site's existing posts array AND publishing our own rendered page for the body`
    );

    const routingFilePath = siteProfile?.routingFile;
    if (!routingFilePath) {
      throw new Error('[fetch App.tsx] siteProfile.routingFile is not set — cannot locate the routing file to modify');
    }

    const slugValue = computeEntrySlug(rendered, entry);

    // OPTION 2 (chosen over rewriting the listing's own card-link JSX): the
    // listing's card links via the site's own per-post route pattern
    // (blogStructure.postRoutePattern, e.g. "/insights/:slug") — confirmed
    // directly on a real site (motm-demo2), whose <PostCard> builds its href
    // as exactly `${listingRoute}/${post.slug}`, i.e. that same pattern with
    // the dynamic segment filled in. Rather than regex-parse the listing
    // page's own <Link>/href JSX (fragile — that markup shape varies far
    // more across sites than a declared route does), this reuses
    // postRoutePattern itself: it comes from an ACTUAL <Route> declaration
    // readSite.js found, not a guess, so registering OUR page at that same
    // resolved path is guaranteed to be exactly where the card already
    // points — no listing-page JSX edits needed at all. Falls back to
    // listingRoute + slug if no per-post pattern was detected, then to
    // rendered's own root-level route as a last resort (logged — in that
    // last case the card's link likely won't reach this page).
    let overrideRoutePath;
    if (blogStructure.postRoutePattern) {
      overrideRoutePath = blogStructure.postRoutePattern.replace(/:[A-Za-z0-9_]+/, slugValue);
    } else if (blogStructure.listingRoute) {
      overrideRoutePath = `${blogStructure.listingRoute.replace(/\/$/, '')}/${slugValue}`;
      console.log(`${LOG} no postRoutePattern detected — deriving our page's route from listingRoute instead: ${overrideRoutePath}`);
    } else {
      overrideRoutePath = rendered.routePath;
      console.log(
        `${LOG} neither postRoutePattern nor listingRoute detected — using ${overrideRoutePath} as-is; the listing card's link may not actually reach this page`
      );
    }

    let updatedListingText;
    try {
      updatedListingText = await injectPostIntoPostsArray({ org, repoName, ref: BRANCH, blogStructure, entry, content, slugValue });
    } catch (err) {
      throw new Error(`[posts-array] ${err.message}`);
    }

    console.log(`${LOG} fetching current routing file — ${routingFilePath}`);
    let currentAppTsx;
    try {
      currentAppTsx = await fetchFileText(org, repoName, BRANCH, routingFilePath);
    } catch (err) {
      throw new Error(`[fetch App.tsx] ${err.message}`);
    }

    console.log(
      `${LOG} inserting import + route (${overrideRoutePath}) into routing file` +
        (blogStructure.postRoutePattern ? `, anchored before the site's own ${blogStructure.postRoutePattern} route so ours wins` : '')
    );
    let updatedAppTsx;
    try {
      updatedAppTsx = insertPageImport(currentAppTsx, rendered.componentName);
      updatedAppTsx = insertOrReplaceRoute(updatedAppTsx, {
        routePath: overrideRoutePath,
        componentName: rendered.componentName,
        beforePath: blogStructure.postRoutePattern || undefined,
      });
    } catch (err) {
      throw new Error(`[insert route] ${err.message}`);
    }

    filesToCommit = [
      // The array may live in a separate imported file (e.g. data/posts.ts,
      // confirmed on motsb2b) rather than the listing page itself — commit
      // to wherever injectPostIntoPostsArray() actually read the array
      // from, computed the exact same way it does.
      { path: blogStructure.postsArrayFilePath || blogStructure.listingPagePath, content: updatedListingText },
      { path: rendered.filePath, content: rendered.tsxSource },
      { path: routingFilePath, content: updatedAppTsx },
    ];
    commitMessage = `pseo: publish "${entry?.keyword}" — add to ${blogStructure.postsArrayName} and register its page (${overrideRoutePath})`;
    targetRoutePath = overrideRoutePath;
  } else {
    console.log(`${LOG} no detected blog section — falling back to the standalone-route publish path`);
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

    console.log(`${LOG} inserting import + route into routing file`);
    let updatedAppTsx;
    try {
      updatedAppTsx = insertPageImport(currentAppTsx, rendered.componentName);
      updatedAppTsx = insertOrReplaceRoute(updatedAppTsx, { routePath: rendered.routePath, componentName: rendered.componentName });
    } catch (err) {
      throw new Error(`[insert route] ${err.message}`);
    }
    console.log(`${LOG} routing file updated in memory — ${updatedAppTsx.length} chars`);

    filesToCommit = [
      { path: rendered.filePath, content: rendered.tsxSource },
      { path: routingFilePath, content: updatedAppTsx },
    ];
    commitMessage = `pseo: publish page for "${entry?.keyword}" (${rendered.routePath})`;
    targetRoutePath = rendered.routePath;
  }

  // The whole git-mutating sequence (read head -> build tree -> commit ->
  // update ref) is serialized per project_id, same as githubSync.js's own
  // git_sync stage and for the exact same reason: this could otherwise race
  // a concurrent "make changes" push to the same repo and land on a stale
  // base.
  console.log(`${LOG} writing files via GitHub Git Data API — single commit`);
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

  // Live-checks the target URL specifically, not just the site root — a
  // provider/redeploy reporting success only proves the site itself came
  // back up, not that this particular route actually resolves (same "don't
  // trust a success report alone" principle as checkLive()'s own role in
  // the main pipeline, CLAUDE.md §7).
  const pageUrl = `https://${subdomain}${targetRoutePath}`;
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
