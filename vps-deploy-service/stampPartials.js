// Deploy-time chrome/head stamping for STATIC HTML-gen sites only (Phase 1
// of the common-chrome fix). A static deploy's serveDir IS the just-cloned
// repo itself (server.js's own isStatic branch — no build step), so this
// runs directly against the real pushed files, right before the Caddy
// config write — never committed back to git, never affecting
// redirectTo/noindex (buildSiteConfig()/writeSiteConfigAndReload() are
// untouched by this file).
//
// Marker strings are duplicated from server/gen/htmlAgent.js's
// CHROME_MARKER — a deliberate cross-SERVICE duplication (this is a
// separate deployed process with its own package.json, nothing here can
// import from the main app), same convention as DOMAIN_SUFFIX being its
// own copy in lib/deploy.js/pseo/publishPage.js/routes/webhooks.js in that
// app. If either copy ever needs to change, change both.
//
// Phase 1b: a repo with partials/ can also receive pages from OUTSIDE this
// app's own pipeline — e.g. a PSEO tool pushing a plain .html file directly
// into a client repo, with no lpb markers at all. Those pages are handled
// below rather than silently skipped: see applyHead()/applyHeaderOrFooter().
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathExists } from './distSnapshot.js';

// Exported so client-tools/preview-src.js (the local preview server) can
// pass the exact same marker objects into applyHeaderOrFooter() — no
// second copy of this text to drift out of sync (see CHROME_MARKER's own
// sibling in server/gen/htmlAgent.js for why that already matters once).
export const CHROME_MARKER = {
  head: { start: '<!-- lpb-head:start — edit partials/head.html, not this block -->', end: '<!-- lpb-head:end -->' },
  header: { start: '<!-- lpb-header:start — edit partials/header.html, not this block -->', end: '<!-- lpb-header:end -->' },
  footer: { start: '<!-- lpb-footer:start — edit partials/footer.html, not this block -->', end: '<!-- lpb-footer:end -->' },
};

function wrapBlock(marker, content) {
  return `${marker.start}\n${content.trim()}\n${marker.end}`;
}

// Matches an lpb-<type> marker block by the TAG alone (lpb-head:start /
// lpb-head:end, etc.), tolerant of ANY trailing comment text after the
// tag — NOT the exact current CHROME_MARKER.start/.end strings. This is
// the fix for a real production bug: when CHROME_MARKER's wording last
// changed, this used to match the exact old string, so a page with the
// now-stale wording was no longer recognized as "already marked" and got
// a SECOND block auto-inserted alongside the first, unrecognized one
// (duplicate header/footer live). Matching by tag only means a wording
// change can never again break detection of an existing marker, no matter
// how its trailing text is worded.
//
// Global, so a page that already carries more than one block of the same
// type (from that exact bug, already live on some sites) has EVERY
// occurrence found — see extractAndStripMarkerBlocks() below, which
// strips them all and lets the caller reinsert exactly one fresh block,
// collapsing any duplicate set back down to one.
function markerRegex(type) {
  return new RegExp(`<!--\\s*lpb-${type}:start\\b[^>]*-->[\\s\\S]*?<!--\\s*lpb-${type}:end\\b[^>]*-->`, 'gi');
}

// Finds every lpb-<type> marker block in pageHtml and strips them all,
// reporting where the FIRST one started — so the caller can reinsert
// exactly one fresh block at that same position regardless of how many
// (1, or more from the duplication bug) were actually found. Returns null
// if the page has no marker of this type at all (the normal "needs
// auto-insert" case).
function extractAndStripMarkerBlocks(pageHtml, type) {
  const re = markerRegex(type);
  const matches = [...pageHtml.matchAll(re)];
  if (!matches.length) return null;
  return { stripped: pageHtml.replace(re, ''), firstIndex: matches[0].index };
}

// Exported so client-tools/preview-src.js (the local preview server) reads
// partials/*.html the exact same way this file does — no second copy of
// this (trivial, but still a real behavior: missing-is-null, not an
// error) logic to drift out of sync.
export async function readPartial(partialsDir, fileName) {
  try {
    return await fs.readFile(path.join(partialsDir, fileName), 'utf8');
  } catch {
    // Missing partial — that marker type is simply left untouched on every
    // page below, not an error (a project might only ever populate
    // header.html/footer.html and never touch head.html, for instance).
    return null;
  }
}

async function listHtmlFiles(dir, acc = []) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (entry.name === 'partials') continue; // never stamp the source files themselves
      await listHtmlFiles(path.join(dir, entry.name), acc);
    } else if (entry.name.toLowerCase().endsWith('.html')) {
      acc.push(path.join(dir, entry.name));
    }
  }
  return acc;
}

// ---- dedup signatures (head only) ----
// Deliberately narrow — exactly the two kinds the task calls out (a GA
// measurement id, a Google Search Console verification meta tag), not a
// general "every possible pixel" scanner. Anything else an outside tool's
// page carries in <head> is left as-is; only an EXACT, already-present-in-
// the-partial duplicate is ever removed.
function extractGaIds(text) {
  const ids = new Set();
  for (const m of text.matchAll(/googletagmanager\.com\/gtag\/js\?id=(G-[A-Z0-9]+)/gi)) ids.add(m[1]);
  for (const m of text.matchAll(/gtag\(\s*['"]config['"]\s*,\s*['"](G-[A-Z0-9]+)['"]/gi)) ids.add(m[1]);
  return ids;
}

function extractGscVerifications(text) {
  const values = new Set();
  const metaTagRe = /<meta\b[^>]*>/gi;
  for (const m of text.matchAll(metaTagRe)) {
    const tag = m[0];
    if (!/google-site-verification/i.test(tag)) continue;
    const content = tag.match(/content=["']([^"']+)["']/i);
    if (content) values.add(content[1]);
  }
  return values;
}

// Removes a <script> block from the page's OWN <head> whose text contains
// one of the partial's GA ids, and a <meta name="google-site-verification">
// tag whose content matches one of the partial's values — both scoped
// strictly to the <head>...</head> region, never touching <body>. A page
// with nothing matching is returned completely unchanged.
function dedupeOwnHeadContent(pageHtml, headPartialContent) {
  const gaIds = extractGaIds(headPartialContent);
  const gscValues = extractGscVerifications(headPartialContent);
  if (!gaIds.size && !gscValues.size) return { html: pageHtml, removedCount: 0 };

  const openMatch = pageHtml.match(/<head[^>]*>/i);
  const closeIdx = pageHtml.search(/<\/head>/i);
  if (!openMatch || closeIdx === -1) return { html: pageHtml, removedCount: 0 };
  const contentStart = openMatch.index + openMatch[0].length;
  if (closeIdx < contentStart) return { html: pageHtml, removedCount: 0 };

  let headInner = pageHtml.slice(contentStart, closeIdx);
  let removedCount = 0;

  if (gaIds.size) {
    headInner = headInner.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, (block) => {
      for (const id of gaIds) {
        if (block.includes(id)) {
          removedCount++;
          return '';
        }
      }
      return block;
    });
  }
  if (gscValues.size) {
    headInner = headInner.replace(/<meta\b[^>]*>/gi, (tag) => {
      if (!/google-site-verification/i.test(tag)) return tag;
      for (const value of gscValues) {
        if (tag.includes(value)) {
          removedCount++;
          return '';
        }
      }
      return tag;
    });
  }

  if (!removedCount) return { html: pageHtml, removedCount: 0 };
  return { html: pageHtml.slice(0, contentStart) + headInner + pageHtml.slice(closeIdx), removedCount };
}

// Within the <head>...</head> region (if any), finds <meta charset> and
// <base>, returning the absolute index right after whichever of the two
// appears LAST in the markup — a charset declaration must stay within the
// first 1024 bytes of the document per spec, and <base> must precede any
// relative URL it's meant to apply to, so neither should ever end up
// pushed down by head.html's own content getting inserted ahead of it.
// Returns null if there's no <head ...> tag at all (caller prepends to the
// whole document, same as before); returns the index right after
// <head ...> itself if neither tag is present (the ORIGINAL, unconditional
// insertion point — unchanged for that case).
function findHeadInsertionPoint(pageHtml) {
  const headOpen = pageHtml.match(/<head[^>]*>/i);
  if (!headOpen) return null;
  const afterHeadTag = headOpen.index + headOpen[0].length;
  const headCloseIdx = pageHtml.search(/<\/head>/i);
  const headInner = pageHtml.slice(afterHeadTag, headCloseIdx === -1 ? pageHtml.length : headCloseIdx);

  let lastEnd = -1;
  for (const re of [/<meta\b[^>]*\bcharset\s*=\s*[^>]*>/gi, /<base\b[^>]*>/gi]) {
    let m;
    while ((m = re.exec(headInner))) {
      const end = m.index + m[0].length;
      if (end > lastEnd) lastEnd = end;
    }
  }

  return lastEnd === -1 ? afterHeadTag : afterHeadTag + lastEnd;
}

// head.html is inserted after <meta charset>/<base> (whichever comes
// last), or right after <head ...> if neither is present (same anchor
// server/gen/htmlAgent.js's own injectAnalyticsSnippet() uses) — dedup
// first, so an outside tool's own duplicate GA/GSC tag never ends up
// sitting alongside the partial's copy. Exported for test-stampPartials.js
// — a pure function, no filesystem I/O, so it's tested directly rather
// than through a temp-directory stampPartials() round trip.
export function applyHead(pageHtml, headContent) {
  if (headContent === null) return { html: pageHtml, action: null };
  const existing = extractAndStripMarkerBlocks(pageHtml, 'head');
  if (existing) {
    const block = wrapBlock(CHROME_MARKER.head, headContent);
    const html = existing.stripped.slice(0, existing.firstIndex) + block + existing.stripped.slice(existing.firstIndex);
    return { html, action: 'head: stamped' };
  }
  const { html: deduped, removedCount } = dedupeOwnHeadContent(pageHtml, headContent);
  const block = wrapBlock(CHROME_MARKER.head, headContent);
  const insertAt = findHeadInsertionPoint(deduped);
  const inserted = insertAt === null ? `${block}\n${deduped}` : `${deduped.slice(0, insertAt)}\n${block}\n${deduped.slice(insertAt)}`;
  return {
    html: inserted,
    action: removedCount ? `head: auto-inserted (removed ${removedCount} duplicate GA/GSC tag(s))` : 'head: auto-inserted',
  };
}

// header/footer share the same shape, parameterized by which tag names
// count as "the page's own chrome" and which edge of <body> they anchor to.
// Position-anchored, same safety principle as server/gen/htmlAgent.js's own
// stripInjectedChrome()/extractCurrentChromeFragments() comments: only an
// element sitting DIRECTLY after <body> (for header) or DIRECTLY before
// </body> (for footer) is ever touched — never a <header>/<nav>/<footer>
// nested deeper in the page's own content, which stays untouched along
// with everything else in <body>.
export function applyHeaderOrFooter(pageHtml, content, { marker, type, tagNames, position }) {
  if (content === null) return { html: pageHtml, action: null };
  const existing = extractAndStripMarkerBlocks(pageHtml, type);
  if (existing) {
    const block = wrapBlock(marker, content);
    const html = existing.stripped.slice(0, existing.firstIndex) + block + existing.stripped.slice(existing.firstIndex);
    return { html, action: `${position}: stamped` };
  }

  const tagAlt = tagNames.join('|');
  const block = wrapBlock(marker, content);

  if (position === 'header') {
    const ownRe = new RegExp(`(<body[^>]*>)(\\s*)(<(${tagAlt})\\b[^>]*>[\\s\\S]*?<\\/\\4>)`, 'i');
    const m = pageHtml.match(ownRe);
    if (m) {
      const replacement = `${m[1]}\n${block}\n`;
      const html = pageHtml.slice(0, m.index) + replacement + pageHtml.slice(m.index + m[0].length);
      return { html, action: `header: replaced the page's own <${m[4]}> with the partial` };
    }
    const hasBodyOpen = /<body([^>]*)>/i.test(pageHtml);
    const html = hasBodyOpen ? pageHtml.replace(/<body([^>]*)>/i, (m2) => `${m2}\n${block}\n`) : `${block}\n${pageHtml}`;
    return { html, action: 'header: auto-inserted (no existing header/nav found)' };
  }

  // footer
  const ownRe = new RegExp(`(<(${tagAlt})\\b[^>]*>[\\s\\S]*?<\\/\\2>)(\\s*)(<\\/body>)`, 'i');
  const m = pageHtml.match(ownRe);
  if (m) {
    const replacement = `\n${block}\n${m[4]}`;
    const html = pageHtml.slice(0, m.index) + replacement + pageHtml.slice(m.index + m[0].length);
    return { html, action: `footer: replaced the page's own <${m[2]}> with the partial` };
  }
  const hasBodyClose = /<\/body>/i.test(pageHtml);
  const html = hasBodyClose ? pageHtml.replace(/<\/body>/i, `${block}\n</body>`) : `${pageHtml}\n${block}`;
  return { html, action: 'footer: auto-inserted (no existing footer found)' };
}

// Re-fills each page's lpb-head/lpb-header/lpb-footer marker region from
// partials/*.html, in place, on disk. A page that already carries the
// markers is a normal re-stamp (idempotent). A page with NO markers at all
// — e.g. one pushed by an outside tool, not this app's own pipeline — gets
// the partial auto-inserted: head is deduped against the page's own
// GA id/GSC meta first, header/footer replace the page's own top-level
// <header>/<nav>/<footer> if one exists, or are inserted fresh if not.
// Either way, every OTHER page a repo has (already migrated or already
// stamped) ends up with exactly one header, one footer, one head block —
// and <body>'s own content, beyond that one header/footer element, is
// never touched. `log` is the caller's own per-slug deploy logger; never
// throws — a single bad file is logged and skipped, this optional polish
// step must never block a deploy.
export async function stampPartials(serveDir, log = () => {}) {
  const partialsDir = path.join(serveDir, 'partials');
  if (!(await pathExists(partialsDir))) {
    return { skipped: true, reason: 'no partials/ directory', stamped: 0, pagesChecked: 0 };
  }

  const [headContent, headerContent, footerContent] = await Promise.all([
    readPartial(partialsDir, 'head.html'),
    readPartial(partialsDir, 'header.html'),
    readPartial(partialsDir, 'footer.html'),
  ]);

  let htmlFiles;
  try {
    htmlFiles = await listHtmlFiles(serveDir);
  } catch (err) {
    log(`stampPartials: failed to list HTML files: ${err.message}`);
    return { skipped: true, reason: `could not list html files: ${err.message}`, stamped: 0, pagesChecked: 0 };
  }

  let stamped = 0;
  for (const filePath of htmlFiles) {
    try {
      const original = await fs.readFile(filePath, 'utf8');
      let updated = original;
      const actions = [];

      const headResult = applyHead(updated, headContent);
      updated = headResult.html;
      if (headResult.action) actions.push(headResult.action);

      const headerResult = applyHeaderOrFooter(updated, headerContent, { marker: CHROME_MARKER.header, type: 'header', tagNames: ['header', 'nav'], position: 'header' });
      updated = headerResult.html;
      if (headerResult.action) actions.push(headerResult.action);

      const footerResult = applyHeaderOrFooter(updated, footerContent, { marker: CHROME_MARKER.footer, type: 'footer', tagNames: ['footer'], position: 'footer' });
      updated = footerResult.html;
      if (footerResult.action) actions.push(footerResult.action);

      if (updated !== original) {
        await fs.writeFile(filePath, updated, 'utf8');
        stamped++;
        log(`stampPartials: ${path.relative(serveDir, filePath)} — ${actions.join('; ')}`);
      }
    } catch (err) {
      log(`stampPartials: failed on ${filePath}: ${err.message}`);
    }
  }

  log(`stampPartials: stamped ${stamped}/${htmlFiles.length} page(s) from partials/`);
  return { skipped: false, stamped, pagesChecked: htmlFiles.length };
}
