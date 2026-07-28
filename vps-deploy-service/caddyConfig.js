// The TLS seam. This is the ONLY place in this service that knows how a
// site's Caddy config is shaped and how its certificate gets obtained.
// Swapping CADDY_TLS_MODE (and filling in wildcardSiteConfig() below) is the
// entire migration to wildcard DNS-01 TLS — nothing in server.js changes.
// See README.md's "Production TLS migration" section before flipping this.

const TLS_MODE = process.env.CADDY_TLS_MODE || 'http01';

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
function http01SiteConfig({ subdomain, distDir }) {
  return `${subdomain} {\n\troot * ${distDir}\n\ttry_files {path} /index.html\n\tfile_server\n\tencode gzip\n}\n`;
}

// Not implemented — the migration target. Once b2botix.ai's DNS moves to a
// provider Caddy has a plugin for and the main Caddyfile wraps everything in
// one `*.b2botix.ai { tls { dns ... } }` block (see README), this should
// return an `@<slug> host <subdomain>` matcher + `handle` fragment meant to
// be imported *inside* that block — NOT a standalone site block like above.
function wildcardSiteConfig() {
  throw new Error(
    'CADDY_TLS_MODE=wildcard is not implemented yet — see the "Production TLS migration" section in README.md'
  );
}

const GENERATORS = { http01: http01SiteConfig, wildcard: wildcardSiteConfig };

// { slug, subdomain, distDir } -> the exact text to write to
// CADDY_SITES_DIR/<slug>.caddy. Callers never need to know which mode is
// active — that's the point of the seam.
export function buildSiteConfig({ slug, subdomain, distDir }) {
  const generator = GENERATORS[TLS_MODE];
  if (!generator) throw new Error(`Unknown CADDY_TLS_MODE: ${TLS_MODE}`);
  return generator({ slug, subdomain, distDir });
}
