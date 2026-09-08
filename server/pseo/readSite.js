import path from 'node:path';
import { GITHUB_API, githubHeaders } from '../lib/githubSync.js';
import { scoreAppDirCandidates } from '../lib/validate.js';

const LOG = '[pseo:read-site]';

// A site's header component is at least as often named after what it
// contains (Nav/Navbar/Navigation/TopBar) as after its layout role (Header)
// — confirmed on a real profile (motm-demo2): its footer was found fine at
// src/components/layout/Footer.tsx, but the sibling header component wasn't
// literally named "Header", so a bare /header/i regex matched nothing.
// findComponentPath already searches every file under appDir regardless of
// folder, so broadening the name patterns (not the folder scoping) is the
// actual fix.
const HEADER_NAME_RE = /header|nav(bar)?|navigation|top-?bar/i;

// Confirmed on a real site (motm-demo2): pages don't import Navbar/Footer
// directly at all — every page is wrapped in a single <Layout> component
// (sibling to Header/Footer in the same folder, e.g.
// src/components/layout/Layout.tsx) that provides the header/footer/chrome
// itself. "layout" is distinctive enough as a substring match (unlike
// "head"/"meta" in META_COMPONENT_EXACT_NAMES below, it isn't a common
// English word fragment likely to false-positive against unrelated files).
const LAYOUT_NAME_RE = /layout/i;

// react-helmet-async checked first — it's the maintained, modern successor;
// plain react-helmet is effectively unmaintained but still common in older
// projects, so still worth detecting on its own.
const HELMET_PACKAGES = ['react-helmet-async', 'react-helmet'];

// "meta"/"seo" are common enough word fragments that a loose substring test
// would false-positive (e.g. a "Metadata.tsx" unrelated to head tags) — only
// "seo" is distinctive enough to substring-match; "head"/"meta" alone must
// match the WHOLE basename, so this never collides with e.g. "Header.tsx"
// (already handled by HEADER_NAME_RE as a layout component, not a meta one).
const META_COMPONENT_EXACT_NAMES = new Set(['seo', 'head', 'meta', 'metatags', 'seohead', 'headseo', 'pageseo', 'pagehead', 'documenthead']);
function isMetaComponentBasename(basename) {
  const lower = basename.toLowerCase();
  return META_COMPONENT_EXACT_NAMES.has(lower) || lower.includes('seo');
}

function reactMajorVersion(reactDepVersion) {
  if (typeof reactDepVersion !== 'string') return null;
  const match = reactDepVersion.match(/(\d+)/);
  return match ? parseInt(match[1], 10) : null;
}

// Same shape every time, whatever went wrong — a downstream caller never has
// to guard against a missing key, only against null/empty values within it.
function emptyProfile(errors) {
  return {
    appDir: null,
    framework: null,
    stylingApproach: null,
    themeTokens: null,
    headerComponentPath: null,
    headerExport: { style: 'unknown', name: null },
    footerComponentPath: null,
    footerExport: { style: 'unknown', name: null },
    layoutComponentPath: null,
    layoutExport: { style: 'unknown', name: null },
    chromeComposition: 'per-page',
    routingFile: null,
    existingPages: [],
    componentConventions: null,
    metaHandling: {
      approach: 'none-detected',
      componentPath: null,
      packageName: null,
      notes: 'Not detected — profile extraction failed before this could be checked.',
    },
    blogStructure: {
      detected: false,
      listingPagePath: null,
      postsArrayFilePath: null,
      postsArrayName: null,
      postFields: null,
      postTemplatePath: null,
      listingRoute: null,
      postRoutePattern: null,
      notes: 'Not detected — profile extraction failed before this could be checked.',
    },
    errors,
  };
}

// Exported for publishPage.js's sitemap.xml path detection (CLAUDE.md
// §14's PSEO discovery work) — same "fetch the repo tree" need, no reason
// to duplicate it a second time.
export async function fetchTree(org, repoName, ref) {
  try {
    const res = await fetch(`${GITHUB_API}/repos/${org}/${repoName}/git/trees/${ref}?recursive=1`, {
      headers: githubHeaders(),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return Array.isArray(data.tree) ? data.tree.map((t) => t.path) : null;
  } catch {
    return null;
  }
}

async function fetchFileText(org, repoName, ref, filePath) {
  try {
    const res = await fetch(`${GITHUB_API}/repos/${org}/${repoName}/contents/${filePath}?ref=${ref}`, {
      headers: githubHeaders(),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data.type !== 'file' || typeof data.content !== 'string') return null; // a directory listing, not a file
    return Buffer.from(data.content, 'base64').toString('utf8');
  } catch {
    return null;
  }
}

// paths -> paths relative to appDir. For appDir === '' (repo root) every path
// already qualifies and is returned unchanged — the same '' -> "whole repo"
// convention validate.js/deploy.js already use.
function toRelative(paths, appDir) {
  const prefix = appDir ? `${appDir}/` : '';
  return paths.filter((p) => p.startsWith(prefix)).map((p) => p.slice(prefix.length));
}

function toAbsolute(appDir, relPath) {
  return appDir ? `${appDir}/${relPath}` : relPath;
}

function basenameNoExt(p) {
  const base = p.slice(p.lastIndexOf('/') + 1);
  return base.replace(/\.[^.]+$/, '');
}

function pathDepth(p) {
  return p.split('/').length;
}

// Picks the shallowest matching file — same "closest to the top wins"
// tiebreaker convention as scoreAppDirCandidates' own depth tiebreaker.
function findShallowest(relPaths, predicate) {
  const matches = relPaths.filter(predicate);
  if (!matches.length) return null;
  return matches.sort((a, b) => pathDepth(a) - pathDepth(b))[0];
}

function findComponentPath(relPaths, nameRe) {
  return findShallowest(relPaths, (p) => /\.(jsx|tsx|js|ts)$/.test(p) && nameRe.test(basenameNoExt(p)));
}

// Detects how a component file exports its main component — renderPage.js
// previously just assumed every site's Navbar/Footer/Layout was a default
// export, which is false on a real site (motsb2b): its Navbar.tsx/Footer.tsx
// use `export function Navbar() {...}`/`export function Footer() {...}`,
// named exports only, no default at all. Checked in this order: a genuine
// `export default` wins first — matches the assumption already proven
// correct elsewhere (e.g. motm-demo2's `export default function Layout(...)`),
// the safest/most-tested path, so this never second-guesses a site where the
// original assumption already worked. Only if no default export exists does
// this look for a named export — `export function <Name>`/`export const
// <Name>`/`export class <Name>`, requiring the captured identifier to start
// with an uppercase letter (the universal React-component naming
// convention) so this doesn't false-positive on an unrelated named export
// in the same file (a hook, a constant, a type). The captured name is
// whatever the file actually exports — deliberately not required to match
// the file's own basename, so a component named e.g. `SiteHeader` inside
// `Header.tsx` is still detected correctly. Anything else (no export found,
// or a shape this doesn't recognize — an anonymous arrow assigned later,
// re-exports, etc.) is 'unknown', which renderPage.js treats the same as
// 'default' rather than guessing wrong.
function detectExportShape(fileText) {
  if (!fileText) return { style: 'unknown', name: null };
  if (/export\s+default\b/.test(fileText)) return { style: 'default', name: null };
  const namedRe = /export\s+(?:function|class)\s+([A-Z][A-Za-z0-9_$]*)\b|export\s+const\s+([A-Z][A-Za-z0-9_$]*)\s*[:=]/;
  const m = namedRe.exec(fileText);
  if (m) return { style: 'named', name: m[1] || m[2] };
  return { style: 'unknown', name: null };
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Parses every `import ... from '...'` statement in `fileText` into a list
// of { localName, exportedName, modulePath } entries — a plain regex scan,
// not a real parser (same "good enough" discipline as every other extractor
// in this file). `exportedName` is null for a default import (there's no
// fixed exported identifier to match against; only the local binding name
// is known). Shared by the routing-level-chrome detection and the
// imported-posts-array detection below — both need the same "does this file
// import X from module M, and what's it called locally" answer.
function parseImportStatements(fileText) {
  const entries = [];
  const namedRe = /import\s*\{([^}]+)\}\s*from\s*(['"])([^'"]+)\2/g;
  let m;
  while ((m = namedRe.exec(fileText))) {
    const modulePath = m[3];
    for (const raw of m[1].split(',')) {
      const part = raw.trim();
      if (!part) continue;
      const asMatch = part.match(/^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/);
      entries.push({
        localName: asMatch ? asMatch[2] : part,
        exportedName: asMatch ? asMatch[1] : part,
        modulePath,
      });
    }
  }
  const defaultRe = /import\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*from\s*(['"])([^'"]+)\2/g;
  while ((m = defaultRe.exec(fileText))) {
    entries.push({ localName: m[1], exportedName: null, modulePath: m[3] });
  }
  return entries;
}

// Resolves an import specifier (a '@/' alias — the universal src/-root alias
// every generated site's own vite.config/tsconfig sets up — or a relative
// './'/'../' path) to a real, appDir-relative file path with an extension,
// tried in the standard order. Returns null for a bare package specifier
// (nothing local to resolve) or a path that doesn't match any real file in
// `relPaths`. Not a real module resolver (no index-file fallback, no
// tsconfig paths beyond the one '@/' convention) — same "good enough, not a
// real parser" discipline as everything else in this file.
function resolveImportSpecifier(modulePath, fromRelPath, relPaths) {
  let baseNoExt;
  if (modulePath.startsWith('@/')) {
    baseNoExt = `src/${modulePath.slice(2)}`;
  } else if (modulePath.startsWith('.')) {
    baseNoExt = path.posix.normalize(path.posix.join(path.posix.dirname(fromRelPath), modulePath));
  } else {
    return null;
  }
  for (const ext of ['.ts', '.tsx', '.js', '.jsx']) {
    const candidate = `${baseNoExt}${ext}`;
    if (relPaths.includes(candidate)) return candidate;
  }
  return null;
}

// Finds the local name `fileText` imports `targetRelPath` as, if it imports
// it at all — resolves every import statement's specifier and compares
// against the target, rather than a fragile string-match on the raw
// specifier text.
function findLocalImportNameForFile(fileText, targetRelPath, fromRelPath, relPaths) {
  for (const entry of parseImportStatements(fileText)) {
    if (resolveImportSpecifier(entry.modulePath, fromRelPath, relPaths) === targetRelPath) {
      return entry.localName;
    }
  }
  return null;
}

// Detects whether the ROUTING FILE ITSELF renders a given chrome component
// (header or footer) directly — i.e. imports it and renders it as bare JSX
// (`<Navbar />`) — rather than delegating chrome to a separate <Layout>
// wrapper or leaving it to each individual page. Confirmed as a real, third
// pattern on motsb2b: no Layout component exists, but App.tsx itself
// imports and renders <Navbar />...<Switch>...<Footer /> directly, while
// every individual page (HomePage, AboutPage, ...) renders none of its own
// chrome — a pattern renderPage.js previously had no way to distinguish
// from the (never actually confirmed on any real site) "each page composes
// its own chrome" fallback, producing a duplicate Navbar/Footer when a PSEO
// page combined its own composed chrome with the site's routing-level one.
function detectsChromeInRoutingFile(routerText, targetRelPath, routingFileRel, relPaths) {
  if (!routerText || !targetRelPath || !routingFileRel) return false;
  const localName = findLocalImportNameForFile(routerText, targetRelPath, routingFileRel, relPaths);
  if (!localName) return false;
  return new RegExp(`<${escapeRegExp(localName)}\\b`).test(routerText);
}

// Best-effort brace-matched extraction of the object literal following a
// `key: {` match — good enough for a rough "here's the theme config" excerpt
// for a downstream agent to read; not a real JS/TS parser (none of this
// codebase's dependencies include one, and adding one is out of scope for a
// single best-effort field, see CLAUDE.md §10's minimal-dependency rule).
function extractBalancedBlock(text, startRe, maxLength = 2000) {
  const match = startRe.exec(text);
  if (!match) return null;
  const openIdx = text.indexOf('{', match.index);
  if (openIdx === -1) return null;
  let depth = 0;
  for (let i = openIdx; i < text.length && i < openIdx + maxLength; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') {
      depth--;
      if (depth === 0) return text.slice(match.index, i + 1);
    }
  }
  return null; // unbalanced within maxLength — not worth guessing further
}

function humanizeComponentName(name) {
  const stripped = name.replace(/(Page|Route|Screen)$/i, '') || name;
  return stripped.replace(/([a-z0-9])([A-Z])/g, '$1 $2').trim() || name;
}

// Matches react-router v6 JSX usage: <Route path="/about" element={<About />} />
// (or the reverse attribute order) — a regex scan, not a JSX parser, so this
// only catches the common inline-element form; anything more dynamic
// (route configs built from data, lazy() wrapping, etc.) just yields fewer
// entries rather than throwing.
function extractExistingPages(routerText) {
  if (!routerText) return [];
  const tags = routerText.match(/<Route\b[^>]*\/?>/gi) || [];
  const pages = [];
  for (const tag of tags) {
    const pathMatch = tag.match(/path=["']([^"']+)["']/);
    if (!pathMatch) continue;
    const compMatch = tag.match(/element=\{<\s*([A-Za-z0-9_]+)/) || tag.match(/component=\{?\s*([A-Za-z0-9_]+)/);
    pages.push({ path: pathMatch[1], title: compMatch ? humanizeComponentName(compMatch[1]) : pathMatch[1] });
  }
  return pages;
}

// Detects how the site currently sets <title>/meta description/head tags,
// so a generated PSEO page can match the same mechanism instead of
// introducing a second, inconsistent one. Checked in priority order: an
// installed Helmet package is the strongest, cheapest signal (already-parsed
// package.json deps, no extra fetch); then a custom SEO/Head/Meta wrapper
// component; then a direct document.title assignment; then React 19's
// native <title>/<meta> support, corroborated by an actual JSX literal, not
// just the React version alone. The document.title/native-react19 checks
// only scan `routerText` (already fetched for existingPages, see below) —
// not a full-repo scan — same minimal-extra-fetches philosophy as the rest
// of this file. Never throws; same shape regardless of what's found.
function detectMetaHandling({ deps, relPaths, routerText, appDir }) {
  const metaComponentMatcher = { test: (basename) => isMetaComponentBasename(basename) };
  const componentPathRel = findComponentPath(relPaths, metaComponentMatcher);
  const componentPath = componentPathRel ? toAbsolute(appDir, componentPathRel) : null;

  const helmetPackageName = HELMET_PACKAGES.find((pkg) => deps[pkg]) || null;
  if (helmetPackageName) {
    const importConfirmed =
      routerText && (routerText.includes(`from '${helmetPackageName}'`) || routerText.includes(`from "${helmetPackageName}"`));
    return {
      approach: helmetPackageName,
      componentPath,
      packageName: helmetPackageName,
      notes:
        `${helmetPackageName} found in package.json dependencies${importConfirmed ? ', confirmed via import in the routing file' : ''}.` +
        (componentPath ? ` A custom wrapper component was also found at ${componentPath}.` : ''),
    };
  }

  if (componentPath) {
    return {
      approach: 'custom-seo-component',
      componentPath,
      packageName: null,
      notes: `No helmet package found; a custom SEO/meta component was found at ${componentPath}.`,
    };
  }

  if (routerText && /document\.title\s*=/.test(routerText)) {
    return {
      approach: 'none-detected',
      componentPath: null,
      packageName: null,
      notes:
        'No helmet package or custom SEO component found; direct document.title assignment detected in the routing file — pages likely set the title imperatively.',
    };
  }

  const reactMajor = reactMajorVersion(deps.react);
  const hasNativeHeadTags = routerText && /<title[\s>]|<meta\s/.test(routerText);
  if (reactMajor >= 19 && hasNativeHeadTags) {
    return {
      approach: 'native-react19',
      componentPath: null,
      packageName: null,
      notes: `React ${reactMajor} detected with native <title>/<meta> JSX usage found in the routing file.`,
    };
  }

  return {
    approach: 'none-detected',
    componentPath: null,
    packageName: null,
    notes: 'No meta/head management approach (Helmet package, custom SEO component, document.title, or React 19 native tags) could be detected from the files scanned.',
  };
}

// ---- Blog/insights structure detection ----
// The PSEO pipeline needs to inject generated pages into a site's EXISTING
// blog/insights section, but every generated site's blog (if it even has
// one) was built independently by the Agent — there's no fixed structure to
// hardcode, so this has to be detected at runtime the same way
// theme/header/footer/routing already are above. Best-effort throughout,
// same discipline as the rest of this file: every step degrades to
// null/false + a note rather than throwing, and nothing here is a real
// JS/TS parser (see extractBalancedBlock's own caveat above) — regex/
// bracket-matching heuristics only.

// A "starts with" test, not an exact-basename match — confirmed on a real
// site (motm-demo2, Agent-generated): the listing page is named
// InsightsPage.tsx and its post template InsightsPostPage.tsx, neither of
// which is the bare keyword. Still anchored at the START of the basename
// (not a free substring test) to avoid the worst false-positive risk — a
// totally unrelated word that merely contains "blog"/"news" somewhere in
// the middle wouldn't match, same discipline as META_COMPONENT_EXACT_NAMES
// above, just loosened enough to catch the *Page/*Index/*List suffix
// conventions real generated code actually uses.
const BLOG_KEYWORD_RE = /^(insights|blog|articles|news)/i;

// A basename matching BLOG_KEYWORD_RE above is the SINGLE-POST template, not
// the listing page, if it also contains one of these markers — e.g.
// "InsightsPostPage" starts with "insights" AND contains "post". "article"
// is checked as singular only (a negative lookahead blocks a following "s")
// specifically so this never self-matches the "articles" listing keyword —
// "ArticlesPage" must NOT be flagged as a post template just because
// "Articles" contains the substring "Article".
const POST_TEMPLATE_MARKER_RE = /post|detail|single|article(?!s)/i;

// Mirrors extractBalancedBlock's brace-matching approach but for square
// brackets, starting from a known "[" index instead of searching for one.
// Exported for the (future) posts-array injector in publishPage.js — same
// bracket-matching need, and getting this subtly wrong (off-by-one on
// nesting depth) is exactly the kind of thing worth having only one
// implementation of, not two.
export function extractBalancedArrayFrom(text, fromIndex, maxLength = 8000) {
  if (text[fromIndex] !== '[') return null;
  let depth = 0;
  for (let i = fromIndex; i < text.length && i < fromIndex + maxLength; i++) {
    if (text[i] === '[') depth++;
    else if (text[i] === ']') {
      depth--;
      if (depth === 0) return text.slice(fromIndex, i + 1);
    }
  }
  return null; // unbalanced within maxLength — not worth guessing further
}

// Same brace-matching as extractBalancedBlock, but starting the search for
// the opening "{" from an arbitrary offset rather than a regex match — used
// here to find the FIRST object literal inside an already-extracted array.
function extractFirstBraceBlockFrom(text, fromIndex, maxLength = 3000) {
  const openIdx = text.indexOf('{', fromIndex);
  if (openIdx === -1) return null;
  let depth = 0;
  for (let i = openIdx; i < text.length && i < openIdx + maxLength; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') {
      depth--;
      if (depth === 0) return text.slice(openIdx, i + 1);
    }
  }
  return null;
}

// Best-effort top-level-ish key scan of an object literal's raw text — a key
// is only counted if immediately preceded by "{" or "," (ignoring
// whitespace), which filters out most non-key colons (ternaries, etc.)
// without a real parser. May still pick up a nested object's own keys since
// this isn't depth-aware beyond that one check — acceptable for a
// best-effort field list, same caveat as extractBalancedBlock.
function extractObjectFieldNames(objectText) {
  if (!objectText) return null;
  const re = /[{,]\s*['"]?([A-Za-z_$][A-Za-z0-9_$]*)['"]?\s*:/g;
  const fields = [];
  let m;
  while ((m = re.exec(objectText))) {
    if (!fields.includes(m[1])) fields.push(m[1]);
  }
  return fields.length ? fields : null;
}

// Finds a declared array whose variable name mentions "post" or "article"
// (posts, blogPosts, articles, newsArticles, ...) — matches the task's own
// examples without matching an unrelated array that just happens to live in
// the same file (nav items, feature lists, ...). Deliberately NOT a fallback
// to "the first array literal found" — that would false-positive constantly.
function detectInlinePostsArray(listingText) {
  if (!listingText) return { postsArrayName: null, postFields: null };
  // Optional "(?::[^=]+)?" covers a TS type annotation between the name and
  // "=" (e.g. "const posts: Post[] = [").
  const declRe = /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*\[/g;
  let match;
  let chosen = null;
  while ((match = declRe.exec(listingText))) {
    if (/post|article/i.test(match[1])) {
      chosen = match;
      break; // first matching declaration wins — same earliest-wins spirit as findShallowest
    }
  }
  if (!chosen) return { postsArrayName: null, postFields: null };

  const arrayStartIdx = chosen.index + chosen[0].length - 1; // index of the "["
  const arrayText = extractBalancedArrayFrom(listingText, arrayStartIdx);
  if (!arrayText) return { postsArrayName: chosen[1], postFields: null };

  const firstObjectText = extractFirstBraceBlockFrom(arrayText, 1); // 1 to skip the array's own leading "["
  return { postsArrayName: chosen[1], postFields: extractObjectFieldNames(firstObjectText) };
}

// If the listing page instead IMPORTS the array from another file (e.g.
// `import { posts } from "@/data/posts"`) rather than declaring it inline —
// confirmed as a real, common pattern on a real site (motsb2b) that
// detectInlinePostsArray alone can't handle, since the array's own
// `export const posts = [...]` lives in a completely separate file, not the
// listing page itself. Only named imports are followed (`import { X } from
// '...'`) — a default-exported array has no named declaration downstream's
// injectPostIntoPostsArray() (publishPage.js) could search for or replace
// by name, so there's nothing useful to resolve there, and the confirmed
// real case this was built for is a named import regardless. Checked
// against BOTH the imported symbol's real exported name and its local
// (possibly aliased) name, so `import { data as posts }` is still
// recognized even though the actual export is called "data" — but the
// TARGET FILE is always searched using the real exported name, never the
// local alias. Resolves the import specifier (the '@/' alias or a relative
// path) against the site's own file tree, tries the standard extensions,
// and — only for a genuinely resolved file — fetches it and looks for
// `export const <exportedName> = [...]` there. Returns the same shape as
// detectInlinePostsArray, plus the resolved file path, so the caller (and,
// downstream, the injector) knows WHICH file actually holds the array —
// never assumed to be the listing page itself.
async function detectImportedPostsArray({ listingText, listingRelPath, org, repoName, ref, appDir, relPaths }) {
  for (const entry of parseImportStatements(listingText)) {
    if (!entry.exportedName) continue; // a default import — nothing named to search for downstream
    if (!/post|article/i.test(entry.exportedName) && !/post|article/i.test(entry.localName)) continue;

    const targetRelPath = resolveImportSpecifier(entry.modulePath, listingRelPath, relPaths);
    if (!targetRelPath) continue;

    // targetRelPath is appDir-relative (matching relPaths' own convention) —
    // must be converted to a repo-absolute path before fetching, same as
    // every other fetchFileText() call in this file.
    const targetText = await fetchFileText(org, repoName, ref, toAbsolute(appDir, targetRelPath));
    if (!targetText) continue;

    const namedRe = new RegExp(`export\\s+const\\s+${escapeRegExp(entry.exportedName)}\\s*(?::[^=]+)?=\\s*\\[`);
    const m = namedRe.exec(targetText);
    if (!m) continue;

    const arrayStartIdx = m.index + m[0].length - 1;
    const arrayText = extractBalancedArrayFrom(targetText, arrayStartIdx);
    if (!arrayText) continue;

    const firstObjectText = extractFirstBraceBlockFrom(arrayText, 1);
    return {
      postsArrayName: entry.exportedName,
      postFields: extractObjectFieldNames(firstObjectText),
      postsArrayFilePath: targetRelPath,
    };
  }
  return { postsArrayName: null, postFields: null, postsArrayFilePath: null };
}

// Orchestrates both — tries the inline declaration first (cheap, no extra
// fetch, and preserves the exact behavior already proven correct on sites
// like motm-demo2), only falling back to resolving an IMPORTED array if
// nothing was found inline.
async function detectPostsArray({ listingText, listingRelPath, org, repoName, ref, appDir, relPaths }) {
  const inline = detectInlinePostsArray(listingText);
  if (inline.postsArrayName) {
    return { ...inline, postsArrayFilePath: listingRelPath };
  }
  return detectImportedPostsArray({ listingText, listingRelPath, org, repoName, ref, appDir, relPaths });
}

// Scans the routing file's <Route> tags for the listing route (matched to
// the listing page's own component name) and, from there, a sibling dynamic
// route ("/<base>/:something"-shaped) for the single-post template. Wouter
// and react-router v6 both use the same ":param" syntax and a similar
// `path="..." component={X}` / `element={<X />}` JSX shape, so one scan
// covers both — this codebase's actual generated sites use wouter (CLAUDE.md
// §14), but nothing here assumes it specifically.
function detectBlogRoutes(routerText, listingComponentName) {
  const result = { listingRoute: null, postRoutePattern: null, postComponentName: null };
  if (!routerText || !listingComponentName) return result;

  const tags = routerText.match(/<Route\b[^>]*\/?>/gi) || [];
  const routes = [];
  for (const tag of tags) {
    const pathMatch = tag.match(/path=["']([^"']+)["']/);
    if (!pathMatch) continue;
    const compMatch = tag.match(/element=\{<\s*([A-Za-z0-9_]+)/) || tag.match(/component=\{?\s*([A-Za-z0-9_]+)/);
    routes.push({ path: pathMatch[1], component: compMatch ? compMatch[1] : null });
  }

  const listingRouteEntry = routes.find((r) => r.component && r.component.toLowerCase() === listingComponentName.toLowerCase());
  if (!listingRouteEntry) return result;
  result.listingRoute = listingRouteEntry.path;

  const base = listingRouteEntry.path.replace(/\/$/, '');
  const postRouteEntry = routes.find((r) => r.path.startsWith(`${base}/`) && /:[A-Za-z0-9_]+/.test(r.path));
  if (postRouteEntry) {
    result.postRoutePattern = postRouteEntry.path;
    result.postComponentName = postRouteEntry.component;
  }
  return result;
}

// Standalone and never throws — always returns the same shape. Called once
// from readSiteProfile after the routing file has already been fetched
// (routerText, reused from the existingPages step rather than re-fetched),
// and only fetches the ONE additional file this detection genuinely needs:
// whichever listing-page candidate it's currently examining.
async function detectBlogStructure({ org, repoName, ref, appDir, relPaths, routerText }) {
  console.log(`${LOG} detecting blog structure`);

  // Every file that starts with a blog keyword, split into listing
  // candidates and post-template candidates by whether their basename also
  // carries a Post/Detail/Single/Article(singular) marker — see
  // POST_TEMPLATE_MARKER_RE above. A file can only be one or the other.
  const blogPageFiles = relPaths
    .filter((p) => /\.(jsx|tsx|js|ts)$/.test(p) && /^src\/pages\//i.test(p) && BLOG_KEYWORD_RE.test(basenameNoExt(p)))
    .sort((a, b) => pathDepth(a) - pathDepth(b));
  const listingCandidates = blogPageFiles.filter((p) => !POST_TEMPLATE_MARKER_RE.test(basenameNoExt(p)));
  const postTemplateCandidates = blogPageFiles.filter((p) => POST_TEMPLATE_MARKER_RE.test(basenameNoExt(p)));

  if (!blogPageFiles.length) {
    console.log(`${LOG} blog structure — no file under src/pages/ starting with Insights/Blog/Articles/News`);
    return {
      detected: false,
      listingPagePath: null,
      postsArrayFilePath: null,
      postsArrayName: null,
      postFields: null,
      postTemplatePath: null,
      listingRoute: null,
      postRoutePattern: null,
      notes: 'No page under src/pages/ starting with Insights, Blog, Articles, or News (case-insensitive) — this site likely has no blog/insights section.',
    };
  }
  if (!listingCandidates.length) {
    console.log(
      `${LOG} blog structure — found ${blogPageFiles.length} blog-keyword file(s) (${blogPageFiles.join(', ')}) but every one looks like a post template, not a listing page`
    );
    return {
      detected: false,
      listingPagePath: null,
      postsArrayFilePath: null,
      postsArrayName: null,
      postFields: null,
      postTemplatePath: null,
      listingRoute: null,
      postRoutePattern: null,
      notes: `Found ${blogPageFiles.length} blog-related file(s) (${blogPageFiles.join(', ')}), but every one looks like a single-post template (contains Post/Detail/Single/Article) — no listing page found.`,
    };
  }
  console.log(
    `${LOG} blog structure — ${listingCandidates.length} listing-page candidate(s): ${listingCandidates.join(', ')}` +
      (postTemplateCandidates.length ? `; ${postTemplateCandidates.length} post-template candidate(s): ${postTemplateCandidates.join(', ')}` : '')
  );

  for (const candidateRel of listingCandidates) {
    const text = await fetchFileText(org, repoName, ref, toAbsolute(appDir, candidateRel));
    if (!text) {
      console.log(`${LOG} blog structure — could not fetch ${candidateRel}, skipping`);
      continue;
    }

    const { postsArrayName, postFields, postsArrayFilePath } = await detectPostsArray({
      listingText: text,
      listingRelPath: candidateRel,
      org,
      repoName,
      ref,
      appDir,
      relPaths,
    });
    const hasMapOverList = /\.map\s*\(/.test(text);
    if (!postsArrayName && !hasMapOverList) {
      console.log(`${LOG} blog structure — ${candidateRel} has a matching filename but no posts array or .map() found, skipping`);
      continue;
    }
    console.log(
      `${LOG} blog structure — confirmed listing page ${candidateRel} (postsArrayName=${postsArrayName || 'none'}, ` +
        `arrayFile=${postsArrayFilePath || 'none'}, fields=${postFields ? postFields.join(',') : 'none'})`
    );

    const listingComponentName = basenameNoExt(candidateRel);
    const { listingRoute, postRoutePattern, postComponentName } = detectBlogRoutes(routerText, listingComponentName);

    // Route-based detection first (below) — it's corroborated by an actual
    // <Route>, not just a filename guess. Only if that doesn't resolve to a
    // real file (e.g. the routed component name doesn't match its own
    // file's basename) does this fall back to the filename-marker candidate
    // found above — preferring one that shares the listing's own keyword
    // prefix (e.g. both "insights"), in case a site somehow has more than
    // one blog-like section.
    let postTemplatePath = null;
    let postTemplateSource = null;
    if (postComponentName) {
      const templateRel = findShallowest(
        relPaths,
        (p) => /\.(jsx|tsx|js|ts)$/.test(p) && basenameNoExt(p).toLowerCase() === postComponentName.toLowerCase()
      );
      if (templateRel) {
        postTemplatePath = toAbsolute(appDir, templateRel);
        postTemplateSource = 'route';
      }
    }
    if (!postTemplatePath && postTemplateCandidates.length) {
      const listingKeyword = (listingComponentName.match(BLOG_KEYWORD_RE) || [])[0]?.toLowerCase();
      const fallbackRel =
        postTemplateCandidates.find((p) => listingKeyword && basenameNoExt(p).toLowerCase().startsWith(listingKeyword)) ||
        postTemplateCandidates[0];
      if (fallbackRel) {
        postTemplatePath = toAbsolute(appDir, fallbackRel);
        postTemplateSource = 'filename';
        console.log(`${LOG} blog structure — post template resolved via filename fallback: ${fallbackRel}`);
      }
    }

    // `detected` requires the two things an injector actually needs to act
    // (where to inject, and the array to append to) — the template/route
    // fields enrich the result but a missing one only downgrades `notes`,
    // not `detected` itself.
    const notesParts = [];
    if (!postsArrayName) notesParts.push('listing page found via .map() over a list, but no confidently-named posts/articles array could be identified');
    if (!listingRoute) notesParts.push('could not find a <Route> wired to the listing component in the routing file');
    if (listingRoute && !postRoutePattern) notesParts.push('found the listing route but no sibling dynamic (":slug"-style) route for individual posts');
    if (!postTemplatePath) {
      notesParts.push('could not identify a single-post template file (neither via the routing file nor a Post/Detail/Single/Article-named file)');
    } else if (postTemplateSource === 'filename') {
      notesParts.push(`post template resolved by filename (${postTemplatePath}), not confirmed via a <Route>`);
    }

    return {
      detected: Boolean(postsArrayName),
      listingPagePath: toAbsolute(appDir, candidateRel),
      postsArrayFilePath: postsArrayFilePath ? toAbsolute(appDir, postsArrayFilePath) : null,
      postsArrayName,
      postFields,
      postTemplatePath,
      listingRoute,
      postRoutePattern,
      notes: notesParts.length ? notesParts.join('; ') : 'Blog listing page, posts array, single-post template, and route pattern all detected.',
    };
  }

  console.log(`${LOG} blog structure — ${listingCandidates.length} listing candidate(s) found by name but none corroborated by a posts array or .map()`);
  return {
    detected: false,
    listingPagePath: null,
    postsArrayFilePath: null,
    postsArrayName: null,
    postFields: null,
    postTemplatePath: null,
    listingRoute: null,
    postRoutePattern: null,
    notes: `Found ${listingCandidates.length} candidate listing page(s) (${listingCandidates.join(', ')}), but none contained a recognizable posts/articles array or .map() over a list — likely not a real blog listing page.`,
  };
}

// Reads a project's deployed site repo (GitHub, same source of truth
// validate.js already uses — never Replit directly) and extracts a
// structured "site profile" downstream PSEO page-generation steps can use to
// match the site's existing design. Never throws — any failure along the way
// degrades to a partial profile with the problem recorded in `errors`,
// exactly like this codebase's other best-effort extraction steps
// (scrapeWebsite()'s warnings, image_generation's per-entry failures, §7).
export async function readSiteProfile(project) {
  const errors = [];
  console.log(`[pseo:read-site] starting — projectId=${project?.id}`);

  if (!project?.github_repo) {
    console.error(`${LOG} no github_repo stored for this project — has github_sync ever succeeded for it?`);
    return emptyProfile(['No github_repo stored for this project yet']);
  }

  const slashIdx = project.github_repo.indexOf('/');
  const org = project.github_repo.slice(0, slashIdx);
  const repoName = project.github_repo.slice(slashIdx + 1);
  const ref = project.last_pushed_commit || 'HEAD';
  console.log(`${LOG} repo=${project.github_repo} ref=${ref}`);

  const paths = await fetchTree(org, repoName, ref);
  if (!paths) {
    console.error(`${LOG} failed to fetch the repo tree`);
    return emptyProfile(['Failed to fetch the repo tree from GitHub']);
  }
  console.log(`${LOG} fetched tree — ${paths.length} paths`);

  // Reuse the stored detection — never re-run app-dir scoring unless this
  // project genuinely never had it detected (app_dir is null, not ''; ''
  // legitimately means "detected as repo root", see CLAUDE.md §9/§14).
  let appDir = project.app_dir;
  if (appDir == null) {
    console.log(`${LOG} no stored app_dir — falling back to scoreAppDirCandidates`);
    const detected = await scoreAppDirCandidates(paths, org, repoName, ref, project.id);
    appDir = detected.appDir;
    if (appDir == null) {
      console.error(`${LOG} scoreAppDirCandidates found no vite.config.* anywhere in the repo`);
      return emptyProfile(['Could not locate the app directory (no vite.config.* found in the repo)']);
    }
    console.log(`${LOG} scoreAppDirCandidates chose "${appDir || '(repo root)'}" (${detected.confidence})`);
  } else {
    console.log(`${LOG} using stored app_dir="${appDir || '(repo root)'}"`);
  }

  const relPaths = toRelative(paths, appDir);

  const packageJsonText = relPaths.includes('package.json')
    ? await fetchFileText(org, repoName, ref, toAbsolute(appDir, 'package.json'))
    : null;
  let deps = {};
  let framework = 'unknown';
  if (packageJsonText) {
    try {
      const pkg = JSON.parse(packageJsonText);
      deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      const parts = [];
      if (deps.react) parts.push('react');
      if (deps['react-router-dom']) parts.push('react-router');
      if (deps.vite) parts.push('vite');
      framework = parts.length ? parts.join(' + ') : 'unknown';
    } catch (err) {
      errors.push(`Failed to parse package.json: ${err.message}`);
    }
  } else {
    errors.push('package.json not found or unreadable in the app directory');
  }

  const tailwindConfigPath = findShallowest(relPaths, (p) => /^tailwind\.config\.(js|ts|cjs|mjs)$/.test(p));
  const globalCssPath = findShallowest(
    relPaths,
    (p) => p.endsWith('.css') && p.startsWith('src/') && /index|app|global/i.test(basenameNoExt(p))
  );

  let stylingApproach = 'unknown';
  if (tailwindConfigPath) stylingApproach = 'tailwind';
  else if (deps['styled-components']) stylingApproach = 'styled-components';
  else if (deps['@emotion/styled'] || deps['@emotion/react']) stylingApproach = 'emotion';
  else if (relPaths.some((p) => p.endsWith('.module.css'))) stylingApproach = 'css-modules';
  else if (globalCssPath) stylingApproach = 'plain-css';
  else errors.push('Could not determine a styling approach — no tailwind config, CSS modules, or global CSS found');

  let themeTokens = null;
  if (tailwindConfigPath) {
    const twText = await fetchFileText(org, repoName, ref, toAbsolute(appDir, tailwindConfigPath));
    if (twText) {
      themeTokens = {
        source: 'tailwind.config',
        colorsBlock: extractBalancedBlock(twText, /colors\s*:\s*\{/),
        hexColors: [...new Set(twText.match(/#[0-9a-fA-F]{3,8}\b/g) || [])],
      };
    } else {
      errors.push(`Found ${tailwindConfigPath} but could not fetch its contents`);
    }
  }
  if (!themeTokens && globalCssPath) {
    const cssText = await fetchFileText(org, repoName, ref, toAbsolute(appDir, globalCssPath));
    if (cssText) {
      const customProperties = {};
      const re = /--([\w-]+)\s*:\s*([^;]+);/g;
      let m;
      while ((m = re.exec(cssText))) customProperties[m[1]] = m[2].trim();
      if (Object.keys(customProperties).length) {
        themeTokens = { source: 'css-custom-properties', customProperties };
      }
    }
  }
  if (!themeTokens) errors.push('No theme tokens found (no tailwind config colors or CSS custom properties)');

  const headerComponentPath = findComponentPath(relPaths, HEADER_NAME_RE);
  const footerComponentPath = findComponentPath(relPaths, /footer/i);
  if (!headerComponentPath) errors.push('No header component found');
  if (!footerComponentPath) errors.push('No footer component found');

  // Checked independently of header/footer above — a site can have both a
  // Layout wrapper AND standalone Header/Footer files (Layout likely
  // composes them internally), so this isn't an either/or detection.
  const layoutComponentPath = findComponentPath(relPaths, LAYOUT_NAME_RE);
  if (!layoutComponentPath) {
    errors.push('No Layout component found — a generated page will fall back to raw Navbar/Footer composition');
  }

  // Export shape (default vs. named) for each component actually found —
  // one extra content fetch per found component, same "fetch content only
  // for what needs inspecting" cost profile as tailwindConfigPath/
  // globalCssPath above. See detectExportShape()'s own comment for why this
  // exists — renderPage.js can no longer assume every site's Navbar/Footer/
  // Layout is a default export.
  const headerExport = headerComponentPath
    ? detectExportShape(await fetchFileText(org, repoName, ref, toAbsolute(appDir, headerComponentPath)))
    : { style: 'unknown', name: null };
  const footerExport = footerComponentPath
    ? detectExportShape(await fetchFileText(org, repoName, ref, toAbsolute(appDir, footerComponentPath)))
    : { style: 'unknown', name: null };
  const layoutExport = layoutComponentPath
    ? detectExportShape(await fetchFileText(org, repoName, ref, toAbsolute(appDir, layoutComponentPath)))
    : { style: 'unknown', name: null };

  const routingFileRel =
    findShallowest(relPaths, (p) => /\.(jsx|tsx|js|ts)$/.test(p) && /^(routes?|router)$/i.test(basenameNoExt(p))) ||
    ['src/App.tsx', 'src/App.jsx'].find((p) => relPaths.includes(p)) ||
    null;
  let existingPages = [];
  let routerText = null;
  if (routingFileRel) {
    routerText = await fetchFileText(org, repoName, ref, toAbsolute(appDir, routingFileRel));
    if (routerText) {
      existingPages = extractExistingPages(routerText);
      if (!existingPages.length) errors.push(`Found routing file ${routingFileRel} but no <Route> entries were parseable from it`);
    } else {
      errors.push(`Found routing file ${routingFileRel} but could not fetch its contents`);
    }
  } else {
    errors.push('No routing file found (looked for routes.*/router.* and src/App.*)');
  }

  // Chrome composition — where Navbar/Footer actually get rendered from,
  // which renderPage.js needs in order to decide whether a generated page
  // should render its own Navbar/Footer at all. Three possibilities: a
  // detected <Layout> wrapper (existing signal, layoutComponentPath); the
  // routing file itself rendering Navbar/Footer directly around its
  // <Switch>/<Routes> — confirmed as a real, third pattern on motsb2b (no
  // Layout component, but App.tsx imports and renders <Navbar
  // />...<Footer /> itself, and no individual page renders its own); or,
  // only as a last resort with no real evidence for it on any site checked
  // so far, 'per-page' — the original assumed fallback, kept only so a
  // site where neither of the above can be confirmed doesn't lose the
  // (untested but previously working) behavior it had before this signal
  // existed.
  let chromeComposition = 'per-page';
  if (layoutComponentPath) {
    chromeComposition = 'layout-wrapper';
  } else if (headerComponentPath && footerComponentPath && routingFileRel) {
    const headerInRouting = detectsChromeInRoutingFile(routerText, headerComponentPath, routingFileRel, relPaths);
    const footerInRouting = detectsChromeInRoutingFile(routerText, footerComponentPath, routingFileRel, relPaths);
    if (headerInRouting && footerInRouting) {
      chromeComposition = 'routing-level';
    }
  }

  const componentsDir = ['src/components', 'src/Components'].find((d) => relPaths.some((p) => p.startsWith(`${d}/`))) || null;
  const componentConventions = {
    language: relPaths.some((p) => /\.(ts|tsx)$/.test(p)) ? 'typescript' : 'javascript',
    componentsDir,
    usesUiSubfolder: componentsDir ? relPaths.some((p) => p.startsWith(`${componentsDir}/ui/`)) : false,
  };

  const metaHandling = detectMetaHandling({ deps, relPaths, routerText, appDir });
  const blogStructure = await detectBlogStructure({ org, repoName, ref, appDir, relPaths, routerText });
  if (!blogStructure.detected) errors.push(`Blog structure not detected: ${blogStructure.notes}`);

  const routingFile = routingFileRel ? toAbsolute(appDir, routingFileRel) : null;
  const profile = {
    appDir,
    framework,
    stylingApproach,
    themeTokens,
    headerComponentPath: headerComponentPath ? toAbsolute(appDir, headerComponentPath) : null,
    headerExport,
    footerComponentPath: footerComponentPath ? toAbsolute(appDir, footerComponentPath) : null,
    footerExport,
    layoutComponentPath: layoutComponentPath ? toAbsolute(appDir, layoutComponentPath) : null,
    layoutExport,
    chromeComposition,
    routingFile,
    existingPages,
    metaHandling,
    blogStructure,
    componentConventions,
    errors,
  };

  console.log(
    `${LOG} profile built — framework=${profile.framework} styling=${profile.stylingApproach} ` +
      `header=${profile.headerComponentPath || 'none'}${profile.headerComponentPath ? ` [${profile.headerExport.style}]` : ''} ` +
      `footer=${profile.footerComponentPath || 'none'}${profile.footerComponentPath ? ` [${profile.footerExport.style}]` : ''} ` +
      `layout=${profile.layoutComponentPath || 'none'}${profile.layoutComponentPath ? ` [${profile.layoutExport.style}]` : ''} ` +
      `chromeComposition=${profile.chromeComposition} ` +
      `routingFile=${profile.routingFile || 'none'} pages=${profile.existingPages.length} ` +
      `metaHandling=${profile.metaHandling.approach} blog=${profile.blogStructure.detected ? 'detected' : 'none'} errors=${errors.length}`
  );
  return profile;
}
