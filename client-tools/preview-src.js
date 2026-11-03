#!/usr/bin/env node
// Local preview server for a generated HTML-gen site's partials/*.html —
// the SOURCE this file is bundled FROM (see build.js) into the single,
// zero-npm-dependency file every site repo gets at .lpb/preview.js.
//
// Imports the REAL vps-deploy-service/stampPartials.js — the exact same
// stamping logic the deploy service runs, bundled in by esbuild rather
// than hand-copied, so this can never drift from what actually goes live
// (the whole marker-matching bug this feature was built right after was
// exactly that kind of drift, between two hand-maintained copies).
//
// Usage, from the site's repo root: node .lpb/preview.js
// Serves the site at http://localhost:5500 (or the next free port) and
// NEVER writes to disk — every .html request re-reads the page file AND
// partials/*.html fresh from disk and stamps in memory, so editing either
// one and refreshing the browser shows the change immediately.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { applyHead, applyHeaderOrFooter, readPartial, CHROME_MARKER } from '../vps-deploy-service/stampPartials.js';
import { pathExists } from '../vps-deploy-service/distSnapshot.js';

const START_PORT = 5500;
const MAX_PORT_ATTEMPTS = 50;

// Small, local — no npm `mime` package. Unknown extensions fall back to
// application/octet-stream, which every browser handles fine for a file
// it doesn't need to specially render.
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

const serveDir = process.cwd();

// Resolves a request URL's path to an absolute file path under serveDir,
// never escaping it (blocks a ../ traversal attempt) — this is a local
// dev tool serving the developer's own repo on localhost, but still never
// trusts the URL blindly. path.join/path.normalize/path.resolve are all
// Node's own cross-platform path handling, so a Windows path with spaces
// in it (e.g. "C:\Users\Jane Doe\sites\client-foo") works the same as any
// other path — nothing here ever shells out or hand-parses a path string.
function resolveRequestPath(rawUrl) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawUrl.split('?')[0].split('#')[0]);
  } catch {
    return null;
  }
  if (decoded === '/' || decoded === '') decoded = '/index.html';
  const normalized = path.normalize(decoded).replace(/^(\.\.[/\\])+/, '');
  const filePath = path.resolve(serveDir, `.${normalized}`);
  const relative = path.relative(serveDir, filePath);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return null; // traversal attempt
  return filePath;
}

// Exact path first; then <path>.html as a clean-URL convenience (e.g.
// /about -> about.html) — matches how these flat multi-page sites are
// actually named (CLAUDE.md: index.html, about.html, ... at the repo
// root or appDir).
async function findExistingFile(filePath) {
  for (const candidate of [filePath, `${filePath}.html`]) {
    try {
      const stat = await fs.stat(candidate);
      if (stat.isFile()) return candidate;
    } catch {
      // try the next candidate
    }
  }
  return null;
}

// Stamps ONE page's content against the CURRENT contents of partials/ —
// read fresh on every call, never cached, so an edit to partials/*.html
// shows up on the very next request without restarting this server.
// Mirrors stampPartials()'s own per-file sequence (head, then header,
// then footer) and log-line shape exactly.
async function stampPage(pageHtml, partialsDir) {
  const [headContent, headerContent, footerContent] = await Promise.all([
    readPartial(partialsDir, 'head.html'),
    readPartial(partialsDir, 'header.html'),
    readPartial(partialsDir, 'footer.html'),
  ]);

  const actions = [];
  let html = pageHtml;

  const headResult = applyHead(html, headContent);
  html = headResult.html;
  if (headResult.action) actions.push(headResult.action);

  const headerResult = applyHeaderOrFooter(html, headerContent, { marker: CHROME_MARKER.header, type: 'header', tagNames: ['header', 'nav'], position: 'header' });
  html = headerResult.html;
  if (headerResult.action) actions.push(headerResult.action);

  const footerResult = applyHeaderOrFooter(html, footerContent, { marker: CHROME_MARKER.footer, type: 'footer', tagNames: ['footer'], position: 'footer' });
  html = footerResult.html;
  if (footerResult.action) actions.push(footerResult.action);

  return { html, actions };
}

async function handleRequest(req, res) {
  const filePath = resolveRequestPath(req.url || '/');
  if (!filePath) {
    res.writeHead(400).end('Bad request');
    return;
  }

  const found = await findExistingFile(filePath);
  if (!found) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
    return;
  }

  const ext = path.extname(found).toLowerCase();
  if (ext !== '.html') {
    // Static asset — served as-is, never stamped, never written anywhere.
    const data = await fs.readFile(found);
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' }).end(data);
    return;
  }

  const original = await fs.readFile(found, 'utf8');
  const partialsDir = path.join(serveDir, 'partials');
  const hasPartials = await pathExists(partialsDir);

  // No partials/ directory at all — same no-op this app's own deploy-time
  // stamp already gives this case (stampPartials()'s own top-level gate):
  // serve the page completely unchanged, never guess.
  const { html, actions } = hasPartials ? await stampPage(original, partialsDir) : { html: original, actions: [] };

  const relPath = path.relative(serveDir, found) || path.basename(found);
  // Same line shape stampPartials() itself logs on a real deploy, so a
  // developer sees exactly the kind of output they'd see in deploy logs —
  // printed on EVERY request (not just when something changed), since
  // there's no "already on disk" baseline to diff against here.
  console.log(`stampPartials: ${relPath} — ${actions.length ? actions.join('; ') : 'no partials/ directory, served as-is'}`);

  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
}

function startServer(port, attemptsLeft) {
  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      console.error(`lpb-preview: request for ${req.url} failed: ${err.message}`);
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Internal error');
    });
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE' && attemptsLeft > 0) {
      startServer(port + 1, attemptsLeft - 1);
      return;
    }
    console.error(`lpb-preview: could not start the server: ${err.message}`);
    process.exitCode = 1;
  });

  server.listen(port, () => {
    console.log(`lpb-preview: serving ${serveDir}`);
    console.log(`lpb-preview: open http://localhost:${port}`);
  });
}

startServer(START_PORT, MAX_PORT_ATTEMPTS);
