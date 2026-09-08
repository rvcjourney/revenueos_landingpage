import path from 'node:path';

const LOG = '[pseo:render-page]';

// Repo/import paths are always forward-slash, regardless of the host OS this
// server happens to run on (dev is Windows per this project's environment,
// but GitHub paths and JS import specifiers are never backslash) — path.posix
// specifically, never the OS-dependent `path` methods, everywhere below.

function slugify(input) {
  return (input || 'untitled')
    .toString()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'untitled';
}

function toPascalCase(slug) {
  return slug
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join('');
}

// e.g. "lead-generation-for-manufacturing" -> "LeadGenerationForManufacturingPage"
function componentNameFromSlug(rawSlug) {
  const slug = slugify(rawSlug);
  let pascal = toPascalCase(slug) || 'Untitled';
  if (/^[0-9]/.test(pascal)) pascal = `Page${pascal}`; // a JS identifier can't start with a digit
  return /page$/i.test(pascal) ? pascal : `${pascal}Page`;
}

function toAbsolute(appDir, relPath) {
  return appDir ? `${appDir}/${relPath}` : relPath;
}

// "src/components" -> "src/pages"; "src/Components" -> "src/Pages" (matches
// the sibling folder's casing convention). siteProfile doesn't track an
// actually-observed pages directory (readSite.js never looked for one) —
// this is the best inference available from what it does track
// (componentConventions.componentsDir), falling back to the extremely
// common "src/pages" convention if that's not known either.
function inferPagesDir(siteProfile) {
  const componentsDir = siteProfile?.componentConventions?.componentsDir;
  if (componentsDir) {
    const idx = componentsDir.lastIndexOf('/');
    const base = idx === -1 ? '' : componentsDir.slice(0, idx);
    const leaf = idx === -1 ? componentsDir : componentsDir.slice(idx + 1);
    const pagesLeaf = leaf === leaf.toLowerCase() ? 'pages' : 'Pages';
    return base ? `${base}/${pagesLeaf}` : pagesLeaf;
  }
  return 'src/pages';
}

// Relative import specifier from one repo-root-relative file path to
// another, extension stripped (a real TS/JS import never includes it).
// Exported for the (temporary) Insights-hub demo endpoint in
// pseoRoutes.js — same repo-relative-path-to-import-specifier logic, no
// reason to reimplement it a second time.
export function relativeImportPath(fromFilePath, toFilePathWithExt) {
  const fromDir = path.posix.dirname(fromFilePath);
  const toNoExt = toFilePathWithExt.replace(/\.(tsx|ts|jsx|js)$/, '');
  let rel = path.posix.relative(fromDir, toNoExt);
  if (!rel.startsWith('.')) rel = `./${rel}`;
  return rel;
}

function stripHtml(html) {
  return (html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

// Prevents a literal `</script>` inside the JSON from closing the tag early
// — the standard escape for embedding JSON inside an HTML <script> element.
function safeJsonLd(obj) {
  return JSON.stringify(obj).replace(/</g, '\\u003c');
}

// The one escaping strategy used everywhere a dynamic value is embedded into
// the generated TSX, whether as a JSX expression child (`{jsExpr(x)}`) or a
// dangerouslySetInnerHTML value (`{{ __html: jsExpr(html) }}`) — JSON.stringify
// produces a valid, fully-escaped JS string literal either way, so there's
// exactly one rule to remember instead of a different escaping scheme per
// context.
function jsExpr(value) {
  return JSON.stringify(value ?? '');
}

function safeHeadingTag(level) {
  return level === 'h1' || level === 'h3' ? level : 'h2';
}

// "lead-generation" -> "Lead Generation" — same small humanizer publishPage.js
// uses for the posts-array `category` field, duplicated here rather than
// cross-imported (renderPage.js has no other reason to depend on
// publishPage.js, and this is a 4-line utility — same small
// per-file-helper convention already used elsewhere in server/pseo/).
function humanizeWords(str) {
  return String(str || '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

// Same ~200wpm estimate publishPage.js uses for the posts-array `readTime`
// field — this is what the article header's own meta row displays.
function estimateReadTimeMinutes(wordCount) {
  return Math.max(1, Math.round((wordCount || 0) / 200));
}

function formatDisplayDate(date) {
  return date.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
}

// Every real, known route on this site — "/" (the homepage) plus whatever
// siteProfile.existingPages lists. Mirrors contentWriter.js's own
// buildValidPathSet() exactly (duplicated, not imported/shared — same small
// per-file-helper convention already used elsewhere in server/pseo/, e.g.
// fetchTree()/fetchFileText() duplicated between validate.js and
// readSite.js).
function buildValidPathSet(siteProfile) {
  return new Set(['/', ...(Array.isArray(siteProfile?.existingPages) ? siteProfile.existingPages.map((p) => p.path) : [])]);
}

// A path-like substring starting with "/" followed by a word character —
// deliberately requires at least one word char after the slash, so a bare
// "/" (the homepage) never matches this on its own.
const EMBEDDED_PATH_RE = /\/[a-zA-Z0-9][a-zA-Z0-9\-/]*/;

// content.cta.primaryActionPath is often free text, not a clean route —
// confirmed on real generated pages, e.g. "Book a discovery call — /contact"
// — contentWriter.js's own normalization only catches an exact-match
// path/anchor, not a real route embedded in a longer sentence. Tries, in
// order: the value as-is if it's already a real route (never bare "/" — a
// CTA should never point to the homepage); a /-prefixed path extracted from
// within the string, if that extracted candidate is itself a real route;
// otherwise "/contact" (not "/"), regardless of whether that page is
// confirmed to exist — logged either way so a missing/wrong contact page is
// at least visible in the logs.
function resolveCtaPath(rawPath, validPaths) {
  if (typeof rawPath === 'string') {
    const trimmed = rawPath.trim();
    if (trimmed !== '/' && validPaths.has(trimmed)) return trimmed;

    const match = rawPath.match(EMBEDDED_PATH_RE);
    if (match && validPaths.has(match[0])) return match[0];
  }
  console.log(`${LOG} CTA primaryActionPath "${rawPath}" isn't a recognized route — falling back to "/contact"`);
  return '/contact';
}

// Every [STAT: ...] marker (left in place by contentWriter.js, step 4) is a
// literal "[STAT: ...]" bracket in the writer's text — confirmed on a real
// live page, it renders as raw, visibly-broken placeholder text since step 5
// (sourcing/replacing them with a real figure) hasn't been built yet. Strips
// it out of the VISIBLE html entirely rather than styling it in place —
// content.statMarkers (a separate field contentWriter.js already computes
// from the original text) still carries every occurrence for that future
// sourcing pass; this only touches what actually gets rendered. Also
// collapses the double space a removed marker typically leaves behind, and
// pulls in any leftover space before trailing punctuation/a closing
// parenthesis, so the surrounding "according to industry research"-style
// phrasing still reads as one clean sentence once the bracket text is gone.
function stripStatMarkers(html) {
  if (!html) return html;
  return html
    .replace(/\s*\[STAT:[^\]]*\]\s*/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+([.,;:!?)])/g, '$1')
    .replace(/\(\s*\)/g, '')
    .trim();
}

// Shared by buildContainerStyle/buildScopedStyleBlock below — finds which of
// a list of candidate custom-property names the site's own detected theme
// tokens actually has (never assumes one exists that wasn't detected).
// Exported for the (temporary) Insights-hub demo endpoint in pseoRoutes.js,
// so its own theme-token color picking follows the exact same
// never-invent-a-token rule as every real generated PSEO page.
export function findToken(props, names) {
  return names.find((n) => props[n]) || null;
}

// Only sets color/background if the site's actual detected tokens name a
// plausible candidate — never invents a color the site doesn't have. Font
// is deliberately left alone (readSiteProfile doesn't capture font tokens at
// all today, and the safest default regardless is to inherit whatever the
// site's own global CSS already sets on body/html, not guess one).
//
// CRITICAL fix: a 2rem top padding left the H1 rendering straight under (and
// partly behind) a fixed/sticky navbar — confirmed on the real site's own
// per-post template (InsightsPostPage.tsx), whose top-level wrapper uses
// `pt-32` (8rem) specifically to clear its own fixed header, and whose
// listing page uses `pt-36` (9rem) the same way. readSiteProfile doesn't
// track the navbar's actual rendered height (there's no reliable way to
// measure that from source alone), so this uses a fixed value in that same
// 7-9rem range rather than a detected one — generous top clearance is a safe
// default even on a site with a normal-flow (non-fixed) header, where it
// just reads as a bit more breathing room, not a bug.
function buildContainerStyle(siteProfile) {
  const props = siteProfile?.themeTokens?.customProperties || {};
  const style = { maxWidth: '72ch', margin: '0 auto', padding: '7rem 1rem 2rem', lineHeight: 1.6 };
  const candidates = {
    color: ['foreground', 'text', 'color-text'],
    backgroundColor: ['background', 'bg', 'color-background'],
  };
  for (const [cssProp, names] of Object.entries(candidates)) {
    const found = findToken(props, names);
    if (found) style[cssProp] = `var(--${found})`;
  }
  return style;
}

function styleObjectToTsx(styleObj) {
  const entries = Object.entries(styleObj).map(([k, v]) => `${k}: ${jsExpr(v)}`);
  return `{{ ${entries.join(', ')} }}`;
}

// The site's plain CSS stylesheet has no idea what .pseo-content/
// pseo-cta-button/pseo-faq-item are (this renderer invented those class
// names) — without this, injected content (via dangerouslySetInnerHTML) has
// no heading hierarchy at all, since the site's own global styles never
// reach it: h1/h2/h3/p all render identically. This block is what actually
// gives the page a designed look — scoped entirely under `.pseo-content`
// (the class on <main>, see mainTsx below) so it never leaks out and affects
// the rest of the site.
//
// Font sizes/weights/spacing are a fixed, sane prose scale — readSiteProfile
// doesn't track typography tokens today, so there's nothing to detect there
// and a hardcoded scale is the correct call (same reasoning buildContainerStyle
// already uses for maxWidth/padding/lineHeight). Colors are the one category
// that IS wired to the site's own detected tokens, same "never invent a
// color the site doesn't have" principle as buildContainerStyle: a matching
// custom property falls back through var(--color-primary, ...)-style chains
// exactly like the CTA button already did, and text colors that have no
// detected token fall back to `inherit` (whatever the page's own
// Layout/body already set), never a hardcoded guess — this is what makes the
// result actually match a dark theme instead of assuming a light one.
// `cardBgVar`/`borderVar` use the same rgba-on-dark fallback the (temporary)
// Insights-hub demo scaffold already uses for the same reason — this
// renderer targets sites the pipeline itself generates dark-themed by
// default (CLAUDE.md §6/§8's theme instructions), so a subtle white overlay
// reads as "a shade lighter than the page" on a dark background; a real
// detected card/border token always wins over that fallback when present.
function buildScopedStyleBlock(siteProfile) {
  const props = siteProfile?.themeTokens?.customProperties || {};
  const primaryName = findToken(props, ['primary', 'accent', 'color-primary']);
  const primaryFgName = findToken(props, ['primary-foreground', 'accent-foreground', 'color-primary-foreground']);
  const foregroundName = findToken(props, ['foreground', 'text', 'color-text']);
  const mutedName = findToken(props, ['muted-foreground', 'secondary-foreground', 'color-muted', 'muted']);
  const cardBgName = findToken(props, ['card', 'color-card', 'muted']);
  const borderName = findToken(props, ['border', 'color-border']);

  const primaryVar = primaryName ? `var(--${primaryName}, var(--color-primary, #2563eb))` : 'var(--color-primary, #2563eb)';
  const primaryFgVar = primaryFgName
    ? `var(--${primaryFgName}, var(--color-primary-foreground, #ffffff))`
    : 'var(--color-primary-foreground, #ffffff)';
  const foregroundVar = foregroundName ? `var(--${foregroundName}, inherit)` : 'inherit';
  const mutedVar = mutedName ? `var(--${mutedName}, inherit)` : 'inherit';
  const cardBgVar = cardBgName ? `var(--${cardBgName}, rgba(255,255,255,0.04))` : 'rgba(255,255,255,0.04)';
  const borderVar = borderName ? `var(--${borderName}, rgba(255,255,255,0.12))` : 'rgba(255,255,255,0.12)';

  return `.pseo-content {
  font-size: 1.0625rem;
}
.pseo-content h1 {
  font-size: clamp(2rem, 4.5vw, 3rem);
  font-weight: 700;
  line-height: 1.15;
  margin: 0 0 1rem;
  color: ${foregroundVar};
}
.pseo-content .pseo-hero {
  margin-bottom: 2.5rem;
}
.pseo-content .pseo-back-link {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  margin-bottom: 1.5rem;
  font-size: 0.75rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.1em;
  color: ${primaryVar};
  text-decoration: none;
}
.pseo-content .pseo-back-link:hover {
  opacity: 0.8;
}
.pseo-content .pseo-hero-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.75rem;
  margin-bottom: 1.25rem;
}
.pseo-content .pseo-category-pill {
  font-size: 0.75rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  padding: 0.3rem 0.9rem;
  border-radius: 9999px;
  background-color: ${cardBgVar};
  border: 1px solid ${borderVar};
  color: ${primaryVar};
}
.pseo-content .pseo-hero-metaitem {
  font-size: 0.75rem;
  font-weight: 500;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: ${mutedVar};
}
.pseo-content h2 {
  font-size: clamp(1.4rem, 3vw, 1.75rem);
  font-weight: 700;
  line-height: 1.25;
  margin: 3rem 0 1.25rem;
  padding-bottom: 0.6rem;
  border-bottom: 1px solid ${borderVar};
  color: ${foregroundVar};
}
.pseo-content h3 {
  font-size: clamp(1.1rem, 2vw, 1.3rem);
  font-weight: 600;
  line-height: 1.35;
  margin: 2.25rem 0 0.75rem;
  color: ${foregroundVar};
}
.pseo-content p {
  margin: 0 0 1.25rem;
  color: ${foregroundVar};
}
.pseo-content ul,
.pseo-content ol {
  margin: 0 0 1.25rem;
  padding-left: 1.5rem;
}
.pseo-content ul {
  list-style: disc;
}
.pseo-content ol {
  list-style: decimal;
}
.pseo-content li {
  margin-bottom: 0.5rem;
  color: ${foregroundVar};
}
.pseo-content li::marker {
  color: ${primaryVar};
}
.pseo-content a {
  color: ${primaryVar};
  text-decoration: underline;
  text-underline-offset: 2px;
}
.pseo-content a:hover {
  opacity: 0.85;
}
.pseo-content dl {
  margin: 0 0 1.25rem;
}
.pseo-content dt {
  font-weight: 600;
  margin-top: 1rem;
  color: ${foregroundVar};
}
.pseo-content dd {
  margin: 0.25rem 0 0;
  color: ${mutedVar};
}
.pseo-content .pseo-lead {
  font-size: clamp(1.05rem, 2vw, 1.25rem);
  font-style: italic;
  line-height: 1.6;
  margin-bottom: 0;
  padding-left: 1.25rem;
  border-left: 3px solid ${primaryVar};
  color: ${mutedVar};
}
.pseo-content .pseo-lead p:last-child {
  margin-bottom: 0;
}
.pseo-content .pseo-toc {
  margin: 0 0 2.5rem;
  padding: 1.25rem 1.5rem;
  border: 1px solid ${borderVar};
  border-radius: 0.75rem;
  background-color: ${cardBgVar};
}
.pseo-content .pseo-toc-title {
  margin: 0 0 0.75rem;
  font-size: 0.8125rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: ${mutedVar};
}
.pseo-content .pseo-toc ul {
  margin: 0;
  padding-left: 1.25rem;
}
.pseo-content .pseo-toc li {
  margin-bottom: 0.4rem;
}
.pseo-content .pseo-toc a {
  text-decoration: none;
}
.pseo-content .pseo-toc a:hover {
  text-decoration: underline;
}
.pseo-content .pseo-faq {
  margin-bottom: 1rem;
}
.pseo-content .pseo-faq-item {
  border: 1px solid ${borderVar};
  border-radius: 0.75rem;
  background-color: ${cardBgVar};
  margin-bottom: 1rem;
  overflow: hidden;
  transition: border-color 0.15s ease;
}
.pseo-content .pseo-faq-item:hover {
  border-color: ${primaryVar};
}
.pseo-content .pseo-faq-item summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding: 1.1rem 1.25rem;
  font-size: 1.0625rem;
  font-weight: 600;
  color: ${foregroundVar};
  cursor: pointer;
  list-style: none;
}
.pseo-content .pseo-faq-item summary::-webkit-details-marker {
  display: none;
}
.pseo-content .pseo-faq-item summary::after {
  content: "+";
  flex-shrink: 0;
  font-size: 1.25rem;
  font-weight: 400;
  line-height: 1;
  color: ${primaryVar};
}
.pseo-content .pseo-faq-item[open] summary::after {
  content: "\\2212";
}
.pseo-content .pseo-faq-item .pseo-faq-answer {
  padding: 0 1.25rem 1.25rem;
  color: ${mutedVar};
}
.pseo-content .pseo-faq-item .pseo-faq-answer p:last-child {
  margin-bottom: 0;
}
.pseo-content .pseo-cta {
  margin-top: 3rem;
  padding: 2.75rem 2rem;
  text-align: center;
  border: 1px solid ${borderVar};
  border-radius: 1.5rem;
  background-color: ${cardBgVar};
}
.pseo-content .pseo-cta h2 {
  margin-top: 0;
  padding-bottom: 0;
  border-bottom: none;
}
.pseo-content .pseo-cta-download {
  color: ${mutedVar};
  font-size: 0.9375rem;
  margin-top: 0.75rem;
  margin-bottom: 0;
}
.pseo-content .pseo-cta-button {
  display: inline-block;
  margin-top: 1rem;
  padding: 0.9rem 2.25rem;
  border-radius: 9999px;
  font-weight: 700;
  font-size: 0.9375rem;
  text-decoration: none;
  background-color: ${primaryVar};
  color: ${primaryFgVar};
  transition: transform 0.2s ease, opacity 0.2s ease;
}
.pseo-content .pseo-cta-button:hover {
  transform: scale(1.03);
  opacity: 0.95;
}`;
}

function buildFaqSchema(faq) {
  if (!Array.isArray(faq) || !faq.length) return null;
  return {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: faq.map((f) => ({
      '@type': 'Question',
      name: f?.question || '',
      acceptedAnswer: { '@type': 'Answer', text: stripHtml(f?.answerHtml) },
    })),
  };
}

// companyName/description/headline are the only real (non-invented) facts
// available here — datePublished is the actual render time, not a fabricated
// one. No mainEntityOfPage: that field expects a real absolute URL per
// schema.org, which isn't known at render time (siteProfile carries no live
// URL), so it's omitted rather than filled with a technically-invalid
// root-relative guess.
function buildArticleSchema({ content, companyName }) {
  const schema = {
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: content?.meta?.title || '',
    description: content?.meta?.description || '',
    datePublished: new Date().toISOString(),
  };
  if (companyName) {
    schema.author = { '@type': 'Organization', name: companyName };
    schema.publisher = { '@type': 'Organization', name: companyName };
  }
  return schema;
}

// Deterministically builds a real .tsx page component from the
// content-writer's structured output (step 4) — step 6 of the
// page-generation pipeline (CLAUDE.md §14). Deliberately NO Claude call
// anywhere in this file: the generated file must always compile, so the
// TSX is assembled from a fixed template + escaping helpers, never an LLM's
// free-form output. Pure and synchronous — no I/O, nothing to retry/degrade.
//
// `companyName` is an intentional addition beyond the plan's exact
// signature: without it, the Article JSON-LD's `author` has no real value
// to use and would otherwise have to be fabricated or omitted outright.
// Passed through from the caller (the project's real company_name), and
// simply omitted from the schema if not provided — never invented.
// Builds one component's import line, matching whatever export shape
// readSiteProfile actually detected for it (readSite.js's
// detectExportShape) instead of assuming every site's Navbar/Footer/
// Layout is a default export — confirmed false on a real site (motsb2b),
// whose Navbar.tsx/Footer.tsx use named exports only. 'named' imports as
// `{ <detectedName> as <localName> }` (no alias clause at all if the
// detected name already equals localName, which is the common case) so
// callers can keep using the hardcoded JSX tag (<Navbar />, <Footer />,
// <Layout>) completely untouched, regardless of what the component is
// actually exported — or even named — as on the real site (this also
// transparently handles a differently-named component, e.g. a
// `SiteHeader` living in Header.tsx). 'default' or 'unknown' (nothing
// detected) fall back to the original, already-proven assumption — e.g.
// motm-demo2's default-exported Layout.tsx — never a guess where none is
// warranted.
function buildComponentImport(filePath, localName, componentPath, exportInfo) {
  const importPath = relativeImportPath(filePath, componentPath);
  if (exportInfo?.style === 'named' && exportInfo.name) {
    const alias = exportInfo.name === localName ? '' : ` as ${localName}`;
    return `import { ${exportInfo.name}${alias} } from '${importPath}';`;
  }
  return `import ${localName} from '${importPath}';`;
}

// Resolves how a generated page (at `filePath`) should pull in the site's
// chrome (header/footer), matching readSite.js's own detected
// chromeComposition. Extracted out of renderPageTsx() below (identical
// logic, just parameterized on `filePath` instead of closing over it via
// buildComponentImport's own closure) so the archive-hub builder
// (archiveHub.js, CLAUDE.md §14's PSEO discovery work) can produce a page
// with the exact same chrome-composition rules as every other generated
// PSEO page, without a second, independently-maintained copy of this
// detection logic.
//
// Three ways a site can provide chrome (readSite.js's chromeComposition):
// 'layout-wrapper' — confirmed on a real site (motm-demo2) that pages
// don't import Navbar/Footer directly at all, every page is wrapped in
// one <Layout> component that provides the header/footer itself.
// 'routing-level' — confirmed on a real site (motsb2b) that the ROUTING
// FILE ITSELF renders <Navbar />...<Switch>...<Footer /> once, around
// every route, and no individual page (including a generated PSEO one)
// may render its own — doing so produces a duplicate Navbar/Footer,
// exactly the bug this exists to prevent. 'per-page' (the default when
// neither of the above is confirmed) falls back to composing
// Navbar/<main>/Footer directly inside the page — the original behavior,
// kept only because it was never actually disproven on any site, just
// never confirmed either.
export function buildChromeParts(siteProfile, filePath) {
  const usesLayout = Boolean(siteProfile?.layoutComponentPath);
  const chromeAtRoutingLevel = !usesLayout && siteProfile?.chromeComposition === 'routing-level';
  const layoutImport = usesLayout
    ? buildComponentImport(filePath, 'Layout', siteProfile.layoutComponentPath, siteProfile.layoutExport)
    : null;
  const navbarImport =
    !usesLayout && !chromeAtRoutingLevel && siteProfile?.headerComponentPath
      ? buildComponentImport(filePath, 'Navbar', siteProfile.headerComponentPath, siteProfile.headerExport)
      : null;
  const footerImport =
    !usesLayout && !chromeAtRoutingLevel && siteProfile?.footerComponentPath
      ? buildComponentImport(filePath, 'Footer', siteProfile.footerComponentPath, siteProfile.footerExport)
      : null;
  if (usesLayout) {
    console.log(`${LOG} using detected Layout component at ${siteProfile.layoutComponentPath}`);
  } else if (chromeAtRoutingLevel) {
    console.log(`${LOG} chrome is composed at the routing level (App.tsx wraps <Switch> in Navbar/Footer) — rendering content only, no Navbar/Footer in this page`);
  } else {
    console.log(`${LOG} no layoutComponentPath / routing-level chrome detected — falling back to raw Navbar/Footer composition`);
    if (!navbarImport) console.log(`${LOG} no headerComponentPath in siteProfile — Navbar will be omitted from the render`);
    if (!footerImport) console.log(`${LOG} no footerComponentPath in siteProfile — Footer will be omitted from the render`);
  }
  return { usesLayout, chromeAtRoutingLevel, layoutImport, navbarImport, footerImport };
}

export function renderPageTsx({ content, blueprint, siteProfile, entry, slug, companyName }) {
  console.log(`${LOG} starting — slug="${slug}" keyword="${entry?.keyword}"`);

  const componentName = componentNameFromSlug(slug);
  const routePath = `/${slugify(slug)}`;
  const appDir = siteProfile?.appDir ?? '';
  const pagesDir = inferPagesDir(siteProfile);
  const filePath = toAbsolute(appDir, `${pagesDir}/${componentName}.tsx`);

  const { usesLayout, layoutImport, navbarImport, footerImport } = buildChromeParts(siteProfile, filePath);

  const faqSchema = buildFaqSchema(content?.faq);
  const articleSchema = buildArticleSchema({ content, companyName });
  const scopedStyleTsx = `        <style dangerouslySetInnerHTML={{ __html: ${jsExpr(buildScopedStyleBlock(siteProfile))} }} />`;

  const containerStyleTsx = styleObjectToTsx(buildContainerStyle(siteProfile));

  // pseo-lead: slightly larger, distinct (muted) styling so this reads as an
  // intro summary sitting under the H1 in the hero — not just the first
  // paragraph of the same body text.
  const answerFirstTsx = content?.answerFirst
    ? `        <div className="pseo-lead" dangerouslySetInnerHTML={{ __html: ${jsExpr(stripStatMarkers(content.answerFirst))} }} />`
    : '';

  // Hero: mirrors the site's OWN per-post template's article-header design
  // (confirmed directly by reading blogStructure.postTemplatePath on a real
  // site, motm-demo2's InsightsPostPage.tsx) — a "back to listing" link, a
  // category pill + read-time/date meta row, the H1 (there was previously
  // no visible <h1> anywhere in the rendered body at all — content?.meta?.title
  // only ever reached <title>/JSON-LD), then the lead paragraph.
  const heroTitle = content?.meta?.title || entry?.keyword || componentName;

  // "← All Insights" on the real site — kept dynamic by deriving the label
  // from blogStructure.listingRoute itself (e.g. "/insights" -> "Insights",
  // "/blog" -> "Blog") rather than hardcoding any site's section name.
  // Omitted entirely if no listing route was detected (a standalone
  // root-level page — the fallback publish path — has no "back to X"
  // destination to point at).
  const listingRoute = siteProfile?.blogStructure?.listingRoute;
  const backLinkTsx = listingRoute
    ? `        <a href={${jsExpr(listingRoute)}} className="pseo-back-link">{${jsExpr(`← All ${humanizeWords(listingRoute.replace(/^\//, ''))}`)}}</a>\n`
    : '';

  const category = humanizeWords(entry?.page_type) || 'Insights';
  const readTimeText = `${estimateReadTimeMinutes(content?.wordCountEstimate)} min read`;
  const dateText = formatDisplayDate(new Date());
  const metaRowTsx = `        <div className="pseo-hero-meta">
          <span className="pseo-category-pill">{${jsExpr(category)}}</span>
          <span className="pseo-hero-metaitem">{${jsExpr(readTimeText)}}</span>
          <span className="pseo-hero-metaitem">{${jsExpr(dateText)}}</span>
        </div>`;

  const heroTsx = `      <header className="pseo-hero">
${backLinkTsx}${metaRowTsx}
        <h1>{${jsExpr(heroTitle)}}</h1>${answerFirstTsx ? `\n${answerFirstTsx}` : ''}
      </header>`;

  // The writer (step 4) sometimes emits its own "Frequently Asked Questions"
  // section inside content.sections[] in addition to the dedicated,
  // structured content.faq array — confirmed on real generated pages: both
  // rendered, producing a duplicate FAQ block. content.faq (which also feeds
  // the FAQPage JSON-LD above) is the single source of truth; any outline
  // section that looks like a redundant FAQ heading is dropped here rather
  // than rendered a second time.
  const FAQ_HEADING_RE = /frequently asked questions|^faqs?$/i;
  const allSections = Array.isArray(content?.sections) ? content.sections : [];
  const sections = allSections.filter((s) => !FAQ_HEADING_RE.test((s?.heading || '').trim()));
  if (sections.length < allSections.length) {
    console.log(`${LOG} dropped ${allSections.length - sections.length} FAQ-like section(s) from content.sections — content.faq is the single source of truth`);
  }

  // Anchor ids for every heading (h1/h2/h3 alike) — slugified from the
  // heading text, deduped within this one page (two sections with the same
  // heading text would otherwise collide). Only the H2-level ones feed the
  // "On this page" TOC below; H3s still get an id for direct linking/
  // accessibility even though the TOC itself only lists top-level sections.
  const usedHeadingIds = new Set();
  function makeHeadingId(text) {
    const base = slugify(text) || 'section';
    let id = base;
    let n = 2;
    while (usedHeadingIds.has(id)) {
      id = `${base}-${n}`;
      n += 1;
    }
    usedHeadingIds.add(id);
    return id;
  }

  const tocEntries = [];
  const sectionsTsx = sections
    .map((section) => {
      const tag = safeHeadingTag(section?.level);
      const headingText = section?.heading || '';
      const headingId = makeHeadingId(headingText);
      if (tag === 'h2') tocEntries.push({ id: headingId, text: headingText });
      return [
        `        <${tag} id={${jsExpr(headingId)}}>{${jsExpr(headingText)}}</${tag}>`,
        `        <div dangerouslySetInnerHTML={{ __html: ${jsExpr(stripStatMarkers(section?.bodyHtml))} }} />`,
      ].join('\n');
    })
    .join('\n\n');

  // "On this page" — only worth showing with more than one H2 section (a
  // one-entry TOC isn't useful navigation, just noise above the fold).
  const tocTsx =
    tocEntries.length > 1
      ? `        <nav className="pseo-toc" aria-label="On this page">
          <p className="pseo-toc-title">{"On this page"}</p>
          <ul>
${tocEntries.map((e) => `            <li><a href={${jsExpr(`#${e.id}`)}}>{${jsExpr(e.text)}}</a></li>`).join('\n')}
          </ul>
        </nav>`
      : '';

  // <details>/<summary> gives a real accordion with zero JS — the browser
  // handles the open/close state (and its own [open] attribute) natively.
  const faqItems = Array.isArray(content?.faq) ? content.faq : [];
  const faqTsx = faqItems.length
    ? `        <section aria-label="Frequently Asked Questions" className="pseo-faq">
          <h2>{"Frequently Asked Questions"}</h2>
${faqItems
  .map(
    (f) => `          <details className="pseo-faq-item">
            <summary>{${jsExpr(f?.question)}}</summary>
            <div className="pseo-faq-answer" dangerouslySetInnerHTML={{ __html: ${jsExpr(stripStatMarkers(f?.answerHtml))} }} />
          </details>`
  )
  .join('\n')}
        </section>`
    : '';

  const validPaths = buildValidPathSet(siteProfile);
  const cta = content?.cta || {};
  const primaryActionPath = resolveCtaPath(cta.primaryActionPath, validPaths);
  const ctaLabel = 'Get Started';
  const ctaBodyTsx = cta.bodyHtml
    ? `          <div dangerouslySetInnerHTML={{ __html: ${jsExpr(cta.bodyHtml)} }} />\n`
    : '';
  const ctaDownloadTsx = cta.downloadOffer
    ? `          <p className="pseo-cta-download">{${jsExpr(cta.downloadOffer)}}</p>\n`
    : '';
  // Bordered/filled card (.pseo-cta in the scoped stylesheet above) instead
  // of an inline style object — background/border both use the same
  // detected-token-with-fallback pattern as everything else in that block.
  const ctaTsx = `        <section className="pseo-cta" aria-label="Call to action">
          <h2>{${jsExpr(cta.headline || 'Ready to get started?')}}</h2>
${ctaBodyTsx}          <a href={${jsExpr(primaryActionPath)}} className="pseo-cta-button">{${jsExpr(ctaLabel)}}</a>
${ctaDownloadTsx}        </section>`;

  const scriptTags = [
    faqSchema ? `        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: ${jsExpr(safeJsonLd(faqSchema))} }} />` : null,
    `        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: ${jsExpr(safeJsonLd(articleSchema))} }} />`,
  ]
    .filter(Boolean)
    .join('\n');

  const mainTsx = `      <main className="pseo-content" style=${containerStyleTsx}>
${heroTsx}

${tocTsx}${tocTsx ? '\n\n' : ''}${sectionsTsx}${sectionsTsx ? '\n\n' : ''}${faqTsx}${faqTsx ? '\n\n' : ''}${ctaTsx}
      </main>`;

  // <Helmet> stays a sibling ahead of <Layout>, not nested inside it — since
  // HelmetProvider is already at the site's app root, Helmet works from
  // anywhere in the tree, so there's no reason to couple its placement to
  // whichever chrome-wrapping strategy (Layout vs. raw Navbar/Footer) this
  // particular site happens to use.
  const bodyTsx = usesLayout
    ? `      <Layout>\n${mainTsx}\n      </Layout>`
    : `${navbarImport ? '      <Navbar />\n' : ''}${mainTsx}\n${footerImport ? '      <Footer />' : ''}`;

  const tsxSource = `import { Helmet } from 'react-helmet-async';
${layoutImport ? `${layoutImport}\n` : ''}${navbarImport ? `${navbarImport}\n` : ''}${footerImport ? `${footerImport}\n` : ''}
// Generated by the PSEO page-generation pipeline (step 6 — CLAUDE.md §14).
// Deterministically assembled, no LLM involved in this file's own
// generation. Uses react-helmet-async for head tags (the meta approach
// detected for this site by step 1's readSiteProfile) — if a future site
// uses a different approach (custom SEO component, react-helmet,
// React 19 native tags), that branching is a later refinement. Chrome
// (header/footer) is handled per the site's own detected composition: a
// Layout wrapper if one was found, raw Navbar/Footer composition as a
// fallback, or neither at all if this site already renders Navbar/Footer
// once at the routing level (see readSite.js's chromeComposition).
export default function ${componentName}() {
  return (
    <>
      <Helmet>
        <title>{${jsExpr(content?.meta?.title || entry?.keyword || componentName)}}</title>
        <meta name="description" content={${jsExpr(content?.meta?.description || '')}} />
${scopedStyleTsx}
${scriptTags}
      </Helmet>
${bodyTsx}
    </>
  );
}
`;

  console.log(
    `${LOG} done — componentName=${componentName} routePath=${routePath} filePath=${filePath} sections=${sections.length} faq=${faqItems.length}`
  );

  return { tsxSource, routePath, componentName, filePath };
}
