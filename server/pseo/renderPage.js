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
function relativeImportPath(fromFilePath, toFilePathWithExt) {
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

// Every [STAT: ...] marker (left in place by contentWriter.js, step 4) gets
// wrapped so a later sourcing pass (step 5, not yet built) can find and
// style them — the marker text itself is untouched.
function wrapStatMarkers(html) {
  if (!html) return html;
  return html.replace(/\[STAT:[^\]]*\]/g, (match) => `<span class="pseo-stat-pending">${match}</span>`);
}

// Only sets color/background if the site's actual detected tokens name a
// plausible candidate — never invents a color the site doesn't have. Font
// is deliberately left alone (readSiteProfile doesn't capture font tokens at
// all today, and the safest default regardless is to inherit whatever the
// site's own global CSS already sets on body/html, not guess one).
function buildContainerStyle(siteProfile) {
  const props = siteProfile?.themeTokens?.customProperties || {};
  const style = { maxWidth: '72ch', margin: '0 auto', padding: '2rem 1rem', lineHeight: 1.6 };
  const candidates = {
    color: ['foreground', 'text', 'color-text'],
    backgroundColor: ['background', 'bg', 'color-background'],
  };
  for (const [cssProp, names] of Object.entries(candidates)) {
    const found = names.find((n) => props[n]);
    if (found) style[cssProp] = `var(--${found})`;
  }
  return style;
}

function styleObjectToTsx(styleObj) {
  const entries = Object.entries(styleObj).map(([k, v]) => `${k}: ${jsExpr(v)}`);
  return `{{ ${entries.join(', ')} }}`;
}

// The site's plain CSS stylesheet has no idea what pseo-cta-button/
// pseo-faq-item/pseo-stat-pending are (this renderer invented those class
// names) — without this, they're unstyled. Prefers a real detected
// primary/accent custom property if readSiteProfile found one, falling back
// to the same var(--color-primary)/var(--color-primary-foreground) names
// the task itself names as the example, then a hardcoded color as the final
// fallback — never assumes a token exists that wasn't actually detected.
function buildScopedStyleBlock(siteProfile) {
  const props = siteProfile?.themeTokens?.customProperties || {};
  const primaryName = ['primary', 'accent', 'color-primary'].find((n) => props[n]);
  const primaryFgName = ['primary-foreground', 'accent-foreground', 'color-primary-foreground'].find((n) => props[n]);
  const primaryVar = primaryName ? `var(--${primaryName}, var(--color-primary, #2563eb))` : 'var(--color-primary, #2563eb)';
  const primaryFgVar = primaryFgName
    ? `var(--${primaryFgName}, var(--color-primary-foreground, #ffffff))`
    : 'var(--color-primary-foreground, #ffffff)';

  return `.pseo-cta-button {
  display: inline-block;
  margin-top: 1rem;
  padding: 0.75rem 1.5rem;
  border-radius: 0.375rem;
  font-weight: 600;
  text-decoration: none;
  background-color: ${primaryVar};
  color: ${primaryFgVar};
}
.pseo-faq-item {
  margin-bottom: 1.5rem;
}
.pseo-faq-item h3 {
  margin-bottom: 0.5rem;
  font-weight: 600;
}
.pseo-stat-pending {
  font-style: italic;
  opacity: 0.75;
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
export function renderPageTsx({ content, blueprint, siteProfile, entry, slug, companyName }) {
  console.log(`${LOG} starting — slug="${slug}" keyword="${entry?.keyword}"`);

  const componentName = componentNameFromSlug(slug);
  const routePath = `/${slugify(slug)}`;
  const appDir = siteProfile?.appDir ?? '';
  const pagesDir = inferPagesDir(siteProfile);
  const filePath = toAbsolute(appDir, `${pagesDir}/${componentName}.tsx`);

  // Assumes each is a default export — a reasonable assumption specific to
  // this pipeline (the target site was itself generated by this same app's
  // CREATE_PROMPT, which produces one-default-export-per-component files),
  // not a blind guess about arbitrary third-party code. If that assumption
  // ever breaks for a real site, that's a later refinement, same as the
  // plain-<a>-vs-react-router-<Link> note below.
  const navbarImport = siteProfile?.headerComponentPath
    ? `import Navbar from '${relativeImportPath(filePath, siteProfile.headerComponentPath)}';`
    : null;
  const footerImport = siteProfile?.footerComponentPath
    ? `import Footer from '${relativeImportPath(filePath, siteProfile.footerComponentPath)}';`
    : null;
  if (!navbarImport) console.log(`${LOG} no headerComponentPath in siteProfile — Navbar will be omitted from the render`);
  if (!footerImport) console.log(`${LOG} no footerComponentPath in siteProfile — Footer will be omitted from the render`);

  const faqSchema = buildFaqSchema(content?.faq);
  const articleSchema = buildArticleSchema({ content, companyName });
  const scopedStyleTsx = `        <style dangerouslySetInnerHTML={{ __html: ${jsExpr(buildScopedStyleBlock(siteProfile))} }} />`;

  const containerStyleTsx = styleObjectToTsx(buildContainerStyle(siteProfile));

  const answerFirstTsx = content?.answerFirst
    ? `        <div dangerouslySetInnerHTML={{ __html: ${jsExpr(wrapStatMarkers(content.answerFirst))} }} />`
    : '';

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
  const sectionsTsx = sections
    .map((section) => {
      const tag = safeHeadingTag(section?.level);
      return [
        `        <${tag}>{${jsExpr(section?.heading)}}</${tag}>`,
        `        <div dangerouslySetInnerHTML={{ __html: ${jsExpr(wrapStatMarkers(section?.bodyHtml))} }} />`,
      ].join('\n');
    })
    .join('\n\n');

  const faqItems = Array.isArray(content?.faq) ? content.faq : [];
  const faqTsx = faqItems.length
    ? `        <section aria-label="Frequently Asked Questions">
          <h2>{"Frequently Asked Questions"}</h2>
${faqItems
  .map(
    (f) => `          <div className="pseo-faq-item">
            <h3>{${jsExpr(f?.question)}}</h3>
            <div dangerouslySetInnerHTML={{ __html: ${jsExpr(wrapStatMarkers(f?.answerHtml))} }} />
          </div>`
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
  const ctaDownloadTsx = cta.downloadOffer ? `          <p>{${jsExpr(cta.downloadOffer)}}</p>\n` : '';
  const ctaStyleTsx = styleObjectToTsx({ marginTop: '3rem', padding: '2rem', textAlign: 'center' });
  const ctaTsx = `        <section className="pseo-cta" style=${ctaStyleTsx}>
          <h2>{${jsExpr(cta.headline || 'Ready to get started?')}}</h2>
${ctaBodyTsx}          <a href={${jsExpr(primaryActionPath)}} className="pseo-cta-button">{${jsExpr(ctaLabel)}}</a>
${ctaDownloadTsx}        </section>`;

  const scriptTags = [
    faqSchema ? `        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: ${jsExpr(safeJsonLd(faqSchema))} }} />` : null,
    `        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: ${jsExpr(safeJsonLd(articleSchema))} }} />`,
  ]
    .filter(Boolean)
    .join('\n');

  const tsxSource = `import { Helmet } from 'react-helmet-async';
${navbarImport ? `${navbarImport}\n` : ''}${footerImport ? `${footerImport}\n` : ''}
// Generated by the PSEO page-generation pipeline (step 6 — CLAUDE.md §14).
// Deterministically assembled, no LLM involved in this file's own
// generation. Uses react-helmet-async for head tags (the meta approach
// detected for this site by step 1's readSiteProfile) — if a future site
// uses a different approach (custom SEO component, react-helmet,
// React 19 native tags), that branching is a later refinement.
export default function ${componentName}() {
  return (
    <>
      <Helmet>
        <title>{${jsExpr(content?.meta?.title || entry?.keyword || componentName)}}</title>
        <meta name="description" content={${jsExpr(content?.meta?.description || '')}} />
${scopedStyleTsx}
${scriptTags}
      </Helmet>
${navbarImport ? '      <Navbar />\n' : ''}      <main style=${containerStyleTsx}>
${answerFirstTsx}${answerFirstTsx ? '\n\n' : ''}${sectionsTsx}${sectionsTsx ? '\n\n' : ''}${faqTsx}${faqTsx ? '\n\n' : ''}${ctaTsx}
      </main>
${footerImport ? '      <Footer />\n' : ''}    </>
  );
}
`;

  console.log(
    `${LOG} done — componentName=${componentName} routePath=${routePath} filePath=${filePath} sections=${sections.length} faq=${faqItems.length}`
  );

  return { tsxSource, routePath, componentName, filePath };
}
