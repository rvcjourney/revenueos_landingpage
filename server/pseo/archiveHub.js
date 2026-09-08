import { relativeImportPath, findToken, buildChromeParts } from './renderPage.js';

const LOG = '[pseo:archive-hub]';

// The one escaping rule used everywhere a dynamic value is embedded into
// the generated TSX — same as renderPage.js's own jsExpr(): JSON.stringify
// produces a valid, fully-escaped JS string literal regardless of context.
function jsExpr(value) {
  return JSON.stringify(value ?? '');
}

function toAbsolute(appDir, relPath) {
  return appDir ? `${appDir}/${relPath}` : relPath;
}

// Mirrors renderPage.js's own (unexported) inferPagesDir() — duplicated
// rather than imported. It's a 10-line utility with no other reason to be
// shared, same small per-file-helper convention already used elsewhere in
// server/pseo/ (e.g. escapeRegExp/fetchFileText duplicated between
// readSite.js and publishPage.js rather than cross-imported).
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

// Prevents a literal </script> inside the JSON from closing the tag early —
// same standard escape renderPage.js's own safeJsonLd() uses.
function safeJsonLd(obj) {
  return JSON.stringify(obj).replace(/</g, '\\u003c');
}

// Only sets color/background from the site's own detected theme tokens —
// same "never invent a color the site doesn't have" principle as
// renderPage.js's buildContainerStyle()/buildScopedStyleBlock(), and a
// deliberately smaller subset of the same token set (this page has no
// headings hierarchy, FAQ accordion, or TOC to style).
function buildHubStyleBlock(siteProfile) {
  const props = siteProfile?.themeTokens?.customProperties || {};
  const primaryName = findToken(props, ['primary', 'accent', 'color-primary']);
  const foregroundName = findToken(props, ['foreground', 'text', 'color-text']);
  const mutedName = findToken(props, ['muted-foreground', 'secondary-foreground', 'color-muted', 'muted']);
  const cardBgName = findToken(props, ['card', 'color-card', 'muted']);
  const borderName = findToken(props, ['border', 'color-border']);

  const primaryVar = primaryName ? `var(--${primaryName}, var(--color-primary, #2563eb))` : 'var(--color-primary, #2563eb)';
  const foregroundVar = foregroundName ? `var(--${foregroundName}, inherit)` : 'inherit';
  const mutedVar = mutedName ? `var(--${mutedName}, inherit)` : 'inherit';
  const cardBgVar = cardBgName ? `var(--${cardBgName}, rgba(255,255,255,0.04))` : 'rgba(255,255,255,0.04)';
  const borderVar = borderName ? `var(--${borderName}, rgba(255,255,255,0.12))` : 'rgba(255,255,255,0.12)';

  return `.pseo-hub {
  max-width: 72rem;
  margin: 0 auto;
  padding: 7rem 1.5rem 4rem;
  color: ${foregroundVar};
}
.pseo-hub h1 {
  font-size: clamp(2rem, 4.5vw, 3rem);
  font-weight: 700;
  margin: 0 0 0.75rem;
}
.pseo-hub .pseo-hub-subhead {
  color: ${mutedVar};
  margin: 0 0 2.5rem;
  font-size: 1.0625rem;
}
.pseo-hub .pseo-hub-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: 1.25rem;
}
.pseo-hub .pseo-hub-card {
  display: block;
  padding: 1.5rem;
  border-radius: 0.75rem;
  border: 1px solid ${borderVar};
  background-color: ${cardBgVar};
  text-decoration: none;
  color: ${foregroundVar};
  transition: border-color 0.15s ease;
}
.pseo-hub .pseo-hub-card:hover {
  border-color: ${primaryVar};
}
.pseo-hub .pseo-hub-card h2 {
  font-size: 1.0625rem;
  font-weight: 600;
  margin: 0;
  color: ${primaryVar};
}
.pseo-hub .pseo-hub-empty {
  color: ${mutedVar};
}`;
}

// Deterministically builds the archive hub's .tsx — a lightweight,
// title-only card grid linking to every currently-published PSEO page for
// this project. NO Claude call, NO images (per the task: "title + link, no
// images — keep it clean and lightweight"), same "must always compile"
// discipline as renderPage.js: a fixed template + jsExpr()-escaped dynamic
// values only, never raw string interpolation of anything derived content.
//
// This page is generated and OWNED by the PSEO pipeline — it is
// deliberately never wired into the client site's own navbar/chrome by
// anything in this codebase; only the pages it links to, its own entry in
// sitemap.xml (see publishPage.js), and each published page's own "More
// resources" link back to it (also publishPage.js) make it discoverable.
//
// `pages` is [{ title, path }, ...] — the caller (publishPage.js) is
// responsible for deciding which pages are currently published (including,
// on the very publish that's creating/updating this hub, the page that
// publish is itself publishing, which won't be marked `published` in
// Supabase yet at the point this runs).
//
// `componentName`/`routePath` are passed in, not computed here — the
// caller resolves them once via the same collision-dedupe mechanism
// (resolveUniqueRoutePath) used for every other PSEO page, so this file
// never needs its own copy of that logic. Pure and synchronous — no I/O,
// nothing to retry/degrade, same contract as renderPage.js's
// renderPageTsx().
export function buildArchiveHubTsx({ siteProfile, companyName, pages, componentName, routePath }) {
  const pageList = Array.isArray(pages) ? pages : [];
  console.log(`${LOG} starting — componentName=${componentName} routePath=${routePath} pages=${pageList.length}`);

  const appDir = siteProfile?.appDir ?? '';
  const pagesDir = inferPagesDir(siteProfile);
  const filePath = toAbsolute(appDir, `${pagesDir}/${componentName}.tsx`);

  const { usesLayout, layoutImport, navbarImport, footerImport } = buildChromeParts(siteProfile, filePath);

  const sortedPages = [...pageList].sort((a, b) => (a.title || '').localeCompare(b.title || ''));

  const cardsTsx = sortedPages.length
    ? sortedPages
        .map((p) => `          <a href={${jsExpr(p.path)}} className="pseo-hub-card">\n            <h2>{${jsExpr(p.title)}}</h2>\n          </a>`)
        .join('\n')
    : `          <p className="pseo-hub-empty">{"More resources are on the way — check back soon."}</p>`;

  // ItemList JSON-LD gives search engines a structured, crawlable index of
  // every linked page, alongside the plain <a> tags already in the markup.
  const listSchema = sortedPages.length
    ? {
        '@context': 'https://schema.org',
        '@type': 'ItemList',
        itemListElement: sortedPages.map((p, i) => ({ '@type': 'ListItem', position: i + 1, name: p.title, url: p.path })),
      }
    : null;
  const scriptTag = listSchema
    ? `        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: ${jsExpr(safeJsonLd(listSchema))} }} />\n`
    : '';

  const subheadText = `Guides and articles${companyName ? ` from ${companyName}` : ''}.`;

  const mainTsx = `      <main className="pseo-hub">
        <h1>{"Resources"}</h1>
        <p className="pseo-hub-subhead">{${jsExpr(subheadText)}}</p>
        <div className="pseo-hub-grid">
${cardsTsx}
        </div>
      </main>`;

  // Same <Helmet>-ahead-of-<Layout> reasoning as renderPage.js: Helmet
  // works from anywhere in the tree, no need to couple its placement to
  // whichever chrome-wrapping strategy this site happens to use.
  const bodyTsx = usesLayout
    ? `      <Layout>\n${mainTsx}\n      </Layout>`
    : `${navbarImport ? '      <Navbar />\n' : ''}${mainTsx}\n${footerImport ? '      <Footer />' : ''}`;

  const tsxSource = `import { Helmet } from 'react-helmet-async';
${layoutImport ? `${layoutImport}\n` : ''}${navbarImport ? `${navbarImport}\n` : ''}${footerImport ? `${footerImport}\n` : ''}
// Generated by the PSEO archive-hub builder (CLAUDE.md §14's PSEO
// discovery work). Deterministic, no LLM call — a lightweight index page
// linking every currently-published PSEO page for this project. Regenerated
// on every PSEO publish so it always reflects the current set of published
// pages. Deliberately never added to the client site's own navbar/chrome by
// anything in this codebase.
export default function ${componentName}() {
  return (
    <>
      <Helmet>
        <title>{"Resources"}</title>
        <meta name="description" content={${jsExpr(subheadText)}} />
        <style dangerouslySetInnerHTML={{ __html: ${jsExpr(buildHubStyleBlock(siteProfile))} }} />
${scriptTag}      </Helmet>
${bodyTsx}
    </>
  );
}
`;

  console.log(`${LOG} done — filePath=${filePath} cards=${sortedPages.length}`);
  return { tsxSource, componentName, routePath, filePath };
}
