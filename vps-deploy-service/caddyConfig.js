// The TLS seam. This is the ONLY place in this service that knows how a
// site's Caddy config is shaped and how its certificate gets obtained.
// Swapping CADDY_TLS_MODE (and filling in wildcardSiteConfig() below) is the
// entire migration to wildcard DNS-01 TLS — nothing in server.js changes.
// See README.md's "Production TLS migration" section before flipping this.

const TLS_MODE = process.env.CADDY_TLS_MODE || 'http01';

// Blocks direct access to non-site files that happen to be sitting in a
// site's served directory — company source documents (a real incident:
// https://allureswimmingpools.in/Allure_Swimming_Pools_SEO_PSEO_Landing_
// Page_Content.docx downloaded directly), this app's own tooling files
// (README.md, README-PREVIEW.md, package.json/package-lock.json — see
// client-tools/, CLAUDE.md's local-preview section), and dotfiles/VCS/
// dependency directories if a repo ever carries one. Caddy's file_server
// has no concept of "this file isn't part of the site" — it serves
// anything readable under `root`, so this has to be an explicit deny.
// PDFs and images are deliberately NOT in this list — a site may
// legitimately link a real brochure/PDF or image asset.
// Caddy's path matcher has only one wildcard, `*` — there is no separate
// `**` form, and a leading `*` already matches across `/` (it's a true
// suffix match, any depth), so `*.docx` alone catches both a root-level
// file and a nested one; no need to list each glob twice.
// One shared constant so this snippet can never drift between the
// per-slug subdomain configs below and the custom-domains catch-all
// (vps-deploy-service/custom-domains.caddy, a plain text file this
// module can't import into — if either copy ever changes, change both,
// same cross-file-boundary convention as DOMAIN_SUFFIX/CHROME_MARKER
// elsewhere in this codebase).
const BLOCKED_FILES_SNIPPET =
  '\t@blocked_files {\n' +
  '\t\tpath *.docx *.doc *.md *.lock *.log *.bak *package.json *package-lock.json *.env* *.git/* *node_modules/*\n' +
  '\t}\n' +
  '\trespond @blocked_files 404\n';

// Current default. Each site is its own standalone Caddy site block; Caddy
// automatically issues + renews an individual certificate per hostname via
// HTTP-01 the first time it's requested — no DNS plugin needed. This is
// what's usable today (Hostinger DNS has no Caddy DNS plugin), but it's
// subject to Let's Encrypt's ~50-certificates-per-registered-domain-per-week
// limit, which WILL be hit once dozens of new client sites are onboarded in
// the same week. Migrate to wildcardSiteConfig() before that happens.
//
// Every generated site is a wouter/react-router SPA — every route beyond `/`
// is client-side only, so a direct/hard load of any deep link (e.g.
// /services, or a PSEO page) has no matching file on disk and must still
// serve index.html for the JS router to take over; without this, Caddy 404s
// anything that isn't `/` itself. `try_files {path} /index.html` handles
// both cases correctly: a real static asset (JS/CSS/an image that DOES
// exist) matches {path} first and is served as-is, and only a path with no
// matching file on disk falls through to index.html. Must come before
// file_server — try_files is what may rewrite the request URI, and
// file_server then serves whatever URI it was left with.
// Subdomain-only sites with no custom domain connected shouldn't get
// indexed by Google in their own right (they're previews, not the client's
// real URL) — see CLAUDE.md's custom-domains section. Once a domain
// connects, redirectSiteConfig() below takes over instead.
function noindexHeader(noindex) {
  return noindex ? '\theader X-Robots-Tag "noindex"\n' : '';
}

function http01SiteConfig({ subdomain, distDir, noindex }) {
  return `${subdomain} {\n\troot * ${distDir}\n${noindexHeader(noindex)}${BLOCKED_FILES_SNIPPET}\ttry_files {path} /index.html\n\tfile_server\n\tencode gzip\n}\n`;
}

// Static multi-page HTML sites (server/gen's HTML pipeline, USE_HTML_GEN) —
// deliberately NOT the SPA fallback above. This pipeline's pages are real,
// separate files (index.html, services.html, ...) cross-linked via plain
// relative <a href="services.html"> hrefs (SKILL.md's own native,
// file://-openable format — see CLAUDE.md's server/gen section), never
// client-side-routed. Falling back to the ROOT index.html for every
// unmatched path (the SPA config's whole point) would be actively wrong
// here — it would silently serve the home page for a request meant for a
// different real page, not surface a 404. `try_files {path} {path}.html` is
// a defensive nicety on top of a bare file_server: it lets a visitor who
// types/bookmarks a clean URL like /services (without the .html a real link
// on the site never omits) still resolve correctly; neither matching falls
// through to a plain 404, never to an unrelated page.
function staticHttp01SiteConfig({ subdomain, distDir, noindex }) {
  return `${subdomain} {\n\troot * ${distDir}\n${noindexHeader(noindex)}${BLOCKED_FILES_SNIPPET}\ttry_files {path} {path}.html\n\tfile_server\n\tencode gzip\n}\n`;
}

// A project whose custom domain is active/dns_verified: the subdomain stops
// serving files and just forwards instead, path + query preserved via
// {uri}. Regenerated on every deploy (not a one-off manual Caddy edit), so a
// redeploy/republish/edit can never silently undo it — see CLAUDE.md.
function redirectSiteConfig({ subdomain, redirectTo }) {
  return `${subdomain} {\n\tredir https://${redirectTo}{uri} permanent\n}\n`;
}

// Not implemented — the migration target. Once the platform domain's (now
// forgegrowth.agency — see server/lib/platformDomain.js) DNS moves to a
// provider Caddy has a plugin for and the main Caddyfile wraps everything in
// one `*.forgegrowth.agency { tls { dns ... } }` block (see README), this should
// return an `@<slug> host <subdomain>` matcher + `handle` fragment meant to
// be imported *inside* that block — NOT a standalone site block like above.
function wildcardSiteConfig() {
  throw new Error(
    'CADDY_TLS_MODE=wildcard is not implemented yet — see the "Production TLS migration" section in README.md'
  );
}

const GENERATORS = { http01: http01SiteConfig, wildcard: wildcardSiteConfig };
// Same TLS-mode seam, orthogonal "static vs SPA" dimension — wildcard mode
// isn't implemented either way yet, so it reuses the same not-implemented
// stub regardless of `static`.
const STATIC_GENERATORS = { http01: staticHttp01SiteConfig, wildcard: wildcardSiteConfig };

// { slug, subdomain, distDir, static, redirectTo, noindex } -> the exact
// text to write to CADDY_SITES_DIR/<slug>.caddy. Callers never need to know
// which TLS mode is active — that's the point of the seam. `static`/
// `redirectTo`/`noindex` are all optional (default falsy/absent — every
// pre-existing caller passes none of them, so behavior is byte-for-byte
// unchanged for them). `redirectTo`, if present, wins outright — distDir/
// static/noindex are irrelevant for a pure redirect block.
//
// `customDomains` (optional, default [] — every pre-existing caller passes
// none, so their output is byte-for-byte unchanged): the client's own
// domains (e.g. ['acme.com', 'www.acme.com']) to serve this site's files
// on, as explicit Caddy site blocks in this same snippet. Because the
// hostname is written out explicitly, Caddy obtains its certificate through
// normal automatic HTTPS the moment the config loads — no on_demand_tls
// "ask" endpoint and no catch-all block involved, and an explicit hostname
// always takes priority over any catch-all elsewhere in the Caddyfile.
// A `www.<x>` entry whose `<x>` is also in the list redirects to `<x>`
// instead of serving a second copy of the site. Custom domains are never
// noindex — they're the client's real address.
export function buildSiteConfig({ slug, subdomain, distDir, static: isStatic, redirectTo, noindex, customDomains = [] }) {
  const generator = (isStatic ? STATIC_GENERATORS : GENERATORS)[TLS_MODE];
  if (!generator) throw new Error(`Unknown CADDY_TLS_MODE: ${TLS_MODE}`);
  const subdomainBlock = redirectTo
    ? redirectSiteConfig({ subdomain, redirectTo })
    : generator({ slug, subdomain, distDir, noindex });
  if (!customDomains.length) return subdomainBlock;

  const listed = new Set(customDomains);
  const wwwRedirects = customDomains.filter((d) => d.startsWith('www.') && listed.has(d.slice(4)));
  const served = customDomains.filter((d) => !wwwRedirects.includes(d));
  let text = subdomainBlock;
  if (served.length) text += generator({ slug, subdomain: served.join(', '), distDir, noindex: false });
  for (const d of wwwRedirects) text += redirectSiteConfig({ subdomain: d, redirectTo: d.slice(4) });
  return text;
}
