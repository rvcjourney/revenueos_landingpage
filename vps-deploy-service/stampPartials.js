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
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathExists } from './distSnapshot.js';

const CHROME_MARKER = {
  head: { start: '<!-- lpb-head:start — edit partials/head.html, not this block -->', end: '<!-- lpb-head:end -->' },
  header: { start: '<!-- lpb-header:start — edit partials/header.html, not this block -->', end: '<!-- lpb-header:end -->' },
  footer: { start: '<!-- lpb-footer:start — edit partials/footer.html, not this block -->', end: '<!-- lpb-footer:end -->' },
};

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function markerRegex(marker) {
  return new RegExp(`${escapeRegExp(marker.start)}[\\s\\S]*?${escapeRegExp(marker.end)}`, 'i');
}

async function readPartial(partialsDir, fileName) {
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

// Re-fills each page's lpb-head/lpb-header/lpb-footer marker region from
// partials/*.html, in place, on disk. A page with no markers at all (an
// older, un-migrated page, or a repo with no partials/ to draw from) is
// left completely untouched — this never invents a marker that wasn't
// already there, and never commits anything back to git. `log` is the
// caller's own per-slug deploy logger; never throws — a single bad file is
// logged and skipped, this optional polish step must never block a deploy.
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

      if (headContent !== null && markerRegex(CHROME_MARKER.head).test(updated)) {
        updated = updated.replace(markerRegex(CHROME_MARKER.head), `${CHROME_MARKER.head.start}\n${headContent.trim()}\n${CHROME_MARKER.head.end}`);
      }
      if (headerContent !== null && markerRegex(CHROME_MARKER.header).test(updated)) {
        updated = updated.replace(markerRegex(CHROME_MARKER.header), `${CHROME_MARKER.header.start}\n${headerContent.trim()}\n${CHROME_MARKER.header.end}`);
      }
      if (footerContent !== null && markerRegex(CHROME_MARKER.footer).test(updated)) {
        updated = updated.replace(markerRegex(CHROME_MARKER.footer), `${CHROME_MARKER.footer.start}\n${footerContent.trim()}\n${CHROME_MARKER.footer.end}`);
      }

      if (updated !== original) {
        await fs.writeFile(filePath, updated, 'utf8');
        stamped++;
      }
    } catch (err) {
      log(`stampPartials: failed on ${filePath}: ${err.message}`);
    }
  }

  log(`stampPartials: stamped ${stamped}/${htmlFiles.length} page(s) from partials/`);
  return { skipped: false, stamped, pagesChecked: htmlFiles.length };
}
