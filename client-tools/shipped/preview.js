#!/usr/bin/env node
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));

// preview-src.js
var import_node_http = __toESM(require("node:http"), 1);
var import_promises3 = __toESM(require("node:fs/promises"), 1);
var import_node_path2 = __toESM(require("node:path"), 1);

// ../vps-deploy-service/stampPartials.js
var import_promises2 = __toESM(require("node:fs/promises"), 1);
var import_node_path = __toESM(require("node:path"), 1);

// ../vps-deploy-service/distSnapshot.js
var import_promises = __toESM(require("node:fs/promises"), 1);
async function pathExists(p) {
  return import_promises.default.stat(p).then((s) => s.isDirectory()).catch(() => false);
}

// ../vps-deploy-service/stampPartials.js
var CHROME_MARKER = {
  head: { start: "<!-- lpb-head:start \u2014 edit partials/head.html, not this block -->", end: "<!-- lpb-head:end -->" },
  header: { start: "<!-- lpb-header:start \u2014 edit partials/header.html, not this block -->", end: "<!-- lpb-header:end -->" },
  footer: { start: "<!-- lpb-footer:start \u2014 edit partials/footer.html, not this block -->", end: "<!-- lpb-footer:end -->" }
};
function wrapBlock(marker, content) {
  return `${marker.start}
${content.trim()}
${marker.end}`;
}
function markerRegex(type) {
  return new RegExp(`<!--\\s*lpb-${type}:start\\b[^>]*-->[\\s\\S]*?<!--\\s*lpb-${type}:end\\b[^>]*-->`, "gi");
}
function extractAndStripMarkerBlocks(pageHtml, type) {
  const re = markerRegex(type);
  const matches = [...pageHtml.matchAll(re)];
  if (!matches.length) return null;
  return { stripped: pageHtml.replace(re, ""), firstIndex: matches[0].index };
}
async function readPartial(partialsDir, fileName) {
  try {
    return await import_promises2.default.readFile(import_node_path.default.join(partialsDir, fileName), "utf8");
  } catch {
    return null;
  }
}
function extractGaIds(text) {
  const ids = /* @__PURE__ */ new Set();
  for (const m of text.matchAll(/googletagmanager\.com\/gtag\/js\?id=(G-[A-Z0-9]+)/gi)) ids.add(m[1]);
  for (const m of text.matchAll(/gtag\(\s*['"]config['"]\s*,\s*['"](G-[A-Z0-9]+)['"]/gi)) ids.add(m[1]);
  return ids;
}
function extractGscVerifications(text) {
  const values = /* @__PURE__ */ new Set();
  const metaTagRe = /<meta\b[^>]*>/gi;
  for (const m of text.matchAll(metaTagRe)) {
    const tag = m[0];
    if (!/google-site-verification/i.test(tag)) continue;
    const content = tag.match(/content=["']([^"']+)["']/i);
    if (content) values.add(content[1]);
  }
  return values;
}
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
          return "";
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
          return "";
        }
      }
      return tag;
    });
  }
  if (!removedCount) return { html: pageHtml, removedCount: 0 };
  return { html: pageHtml.slice(0, contentStart) + headInner + pageHtml.slice(closeIdx), removedCount };
}
function findHeadInsertionPoint(pageHtml) {
  const headOpen = pageHtml.match(/<head[^>]*>/i);
  if (!headOpen) return null;
  const afterHeadTag = headOpen.index + headOpen[0].length;
  const headCloseIdx = pageHtml.search(/<\/head>/i);
  const headInner = pageHtml.slice(afterHeadTag, headCloseIdx === -1 ? pageHtml.length : headCloseIdx);
  let lastEnd = -1;
  for (const re of [/<meta\b[^>]*\bcharset\s*=\s*[^>]*>/gi, /<base\b[^>]*>/gi]) {
    let m;
    while (m = re.exec(headInner)) {
      const end = m.index + m[0].length;
      if (end > lastEnd) lastEnd = end;
    }
  }
  return lastEnd === -1 ? afterHeadTag : afterHeadTag + lastEnd;
}
function applyHead(pageHtml, headContent) {
  if (headContent === null) return { html: pageHtml, action: null };
  const existing = extractAndStripMarkerBlocks(pageHtml, "head");
  if (existing) {
    const block2 = wrapBlock(CHROME_MARKER.head, headContent);
    const html = existing.stripped.slice(0, existing.firstIndex) + block2 + existing.stripped.slice(existing.firstIndex);
    return { html, action: "head: stamped" };
  }
  const { html: deduped, removedCount } = dedupeOwnHeadContent(pageHtml, headContent);
  const block = wrapBlock(CHROME_MARKER.head, headContent);
  const insertAt = findHeadInsertionPoint(deduped);
  const inserted = insertAt === null ? `${block}
${deduped}` : `${deduped.slice(0, insertAt)}
${block}
${deduped.slice(insertAt)}`;
  return {
    html: inserted,
    action: removedCount ? `head: auto-inserted (removed ${removedCount} duplicate GA/GSC tag(s))` : "head: auto-inserted"
  };
}
function applyHeaderOrFooter(pageHtml, content, { marker, type, tagNames, position }) {
  if (content === null) return { html: pageHtml, action: null };
  const existing = extractAndStripMarkerBlocks(pageHtml, type);
  if (existing) {
    const block2 = wrapBlock(marker, content);
    const html2 = existing.stripped.slice(0, existing.firstIndex) + block2 + existing.stripped.slice(existing.firstIndex);
    return { html: html2, action: `${position}: stamped` };
  }
  const tagAlt = tagNames.join("|");
  const block = wrapBlock(marker, content);
  if (position === "header") {
    const ownRe2 = new RegExp(`(<body[^>]*>)(\\s*)(<(${tagAlt})\\b[^>]*>[\\s\\S]*?<\\/\\4>)`, "i");
    const m2 = pageHtml.match(ownRe2);
    if (m2) {
      const replacement = `${m2[1]}
${block}
`;
      const html3 = pageHtml.slice(0, m2.index) + replacement + pageHtml.slice(m2.index + m2[0].length);
      return { html: html3, action: `header: replaced the page's own <${m2[4]}> with the partial` };
    }
    const hasBodyOpen = /<body([^>]*)>/i.test(pageHtml);
    const html2 = hasBodyOpen ? pageHtml.replace(/<body([^>]*)>/i, (m22) => `${m22}
${block}
`) : `${block}
${pageHtml}`;
    return { html: html2, action: "header: auto-inserted (no existing header/nav found)" };
  }
  const ownRe = new RegExp(`(<(${tagAlt})\\b[^>]*>[\\s\\S]*?<\\/\\2>)(\\s*)(<\\/body>)`, "i");
  const m = pageHtml.match(ownRe);
  if (m) {
    const replacement = `
${block}
${m[4]}`;
    const html2 = pageHtml.slice(0, m.index) + replacement + pageHtml.slice(m.index + m[0].length);
    return { html: html2, action: `footer: replaced the page's own <${m[2]}> with the partial` };
  }
  const hasBodyClose = /<\/body>/i.test(pageHtml);
  const html = hasBodyClose ? pageHtml.replace(/<\/body>/i, `${block}
</body>`) : `${pageHtml}
${block}`;
  return { html, action: "footer: auto-inserted (no existing footer found)" };
}

// preview-src.js
var START_PORT = 5500;
var MAX_PORT_ATTEMPTS = 50;
var MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".webmanifest": "application/manifest+json"
};
var serveDir = process.cwd();
function resolveRequestPath(rawUrl) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawUrl.split("?")[0].split("#")[0]);
  } catch {
    return null;
  }
  if (decoded === "/" || decoded === "") decoded = "/index.html";
  const normalized = import_node_path2.default.normalize(decoded).replace(/^(\.\.[/\\])+/, "");
  const filePath = import_node_path2.default.resolve(serveDir, `.${normalized}`);
  const relative = import_node_path2.default.relative(serveDir, filePath);
  if (relative.startsWith("..") || import_node_path2.default.isAbsolute(relative)) return null;
  return filePath;
}
async function findExistingFile(filePath) {
  for (const candidate of [filePath, `${filePath}.html`]) {
    try {
      const stat = await import_promises3.default.stat(candidate);
      if (stat.isFile()) return candidate;
    } catch {
    }
  }
  return null;
}
async function stampPage(pageHtml, partialsDir) {
  const [headContent, headerContent, footerContent] = await Promise.all([
    readPartial(partialsDir, "head.html"),
    readPartial(partialsDir, "header.html"),
    readPartial(partialsDir, "footer.html")
  ]);
  const actions = [];
  let html = pageHtml;
  const headResult = applyHead(html, headContent);
  html = headResult.html;
  if (headResult.action) actions.push(headResult.action);
  const headerResult = applyHeaderOrFooter(html, headerContent, { marker: CHROME_MARKER.header, type: "header", tagNames: ["header", "nav"], position: "header" });
  html = headerResult.html;
  if (headerResult.action) actions.push(headerResult.action);
  const footerResult = applyHeaderOrFooter(html, footerContent, { marker: CHROME_MARKER.footer, type: "footer", tagNames: ["footer"], position: "footer" });
  html = footerResult.html;
  if (footerResult.action) actions.push(footerResult.action);
  return { html, actions };
}
async function handleRequest(req, res) {
  const filePath = resolveRequestPath(req.url || "/");
  if (!filePath) {
    res.writeHead(400).end("Bad request");
    return;
  }
  const found = await findExistingFile(filePath);
  if (!found) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("Not found");
    return;
  }
  const ext = import_node_path2.default.extname(found).toLowerCase();
  if (ext !== ".html") {
    const data = await import_promises3.default.readFile(found);
    res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" }).end(data);
    return;
  }
  const original = await import_promises3.default.readFile(found, "utf8");
  const partialsDir = import_node_path2.default.join(serveDir, "partials");
  const hasPartials = await pathExists(partialsDir);
  const { html, actions } = hasPartials ? await stampPage(original, partialsDir) : { html: original, actions: [] };
  const relPath = import_node_path2.default.relative(serveDir, found) || import_node_path2.default.basename(found);
  console.log(`stampPartials: ${relPath} \u2014 ${actions.length ? actions.join("; ") : "no partials/ directory, served as-is"}`);
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
}
function startServer(port, attemptsLeft) {
  const server = import_node_http.default.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      console.error(`lpb-preview: request for ${req.url} failed: ${err.message}`);
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" }).end("Internal error");
    });
  });
  server.on("error", (err) => {
    if (err.code === "EADDRINUSE" && attemptsLeft > 0) {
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
