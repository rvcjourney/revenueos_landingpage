// One-off check for caddyConfig.js's new BLOCKED_FILES_SNIPPET — run with
// `node test-caddyConfig.js`. Confirms the snippet is present, sits BEFORE
// try_files/file_server (so it actually short-circuits them), and that the
// redirect config (the one shape this fix must never touch) is unaffected.
import { buildSiteConfig } from './caddyConfig.js';

function assert(cond, label) {
  console.log(`${cond ? 'PASS' : 'FAIL'} — ${label}`);
  if (!cond) process.exitCode = 1;
}

// (a) SPA (non-static) serving config
{
  const cfg = buildSiteConfig({ slug: 'foo', subdomain: 'foo.b2botix.ai', distDir: '/var/www/sites/foo' });
  assert(cfg.includes('@blocked_files'), 'SPA config: contains the @blocked_files matcher');
  assert(cfg.includes('respond @blocked_files 404'), 'SPA config: responds 404 for blocked files');
  assert(cfg.includes('*.docx'), 'SPA config: blocks .docx (a leading * already matches any depth, no ** form exists)');
  assert(!cfg.includes('**'), 'SPA config: never emits a ** pattern — Caddy has no such wildcard');
  assert(!/\.pdf|\.jpg|\.png|\.jpeg|\.webp|\.svg/.test(cfg), 'SPA config: does NOT block PDFs or images');
  assert(cfg.indexOf('respond @blocked_files 404') < cfg.indexOf('try_files'), 'SPA config: block check comes before try_files');
  assert(cfg.indexOf('respond @blocked_files 404') < cfg.indexOf('file_server'), 'SPA config: block check comes before file_server');
}

// (b) static multi-page serving config
{
  const cfg = buildSiteConfig({ slug: 'foo', subdomain: 'foo.b2botix.ai', distDir: '/var/www/sites/foo', static: true });
  assert(cfg.includes('@blocked_files') && cfg.includes('respond @blocked_files 404'), 'static config: contains the block');
  assert(cfg.indexOf('respond @blocked_files 404') < cfg.indexOf('try_files'), 'static config: block check comes before try_files');
}

// (c) redirect config — must be byte-for-byte untouched by this fix.
{
  const cfg = buildSiteConfig({ slug: 'foo', subdomain: 'foo.b2botix.ai', distDir: '/var/www/sites/foo', redirectTo: 'example.com' });
  assert(cfg === 'foo.b2botix.ai {\n\tredir https://example.com{uri} permanent\n}\n', 'redirect config: unchanged, no blocked-files snippet added');
}

// (d) custom domains — explicit blocks serving the same files; www.<apex>
// redirects to the apex; the subdomain only redirects when redirectTo is set.
{
  const cfg = buildSiteConfig({ slug: 'foo', subdomain: 'foo.sites.example', distDir: '/srv/foo', static: true, noindex: true, customDomains: ['acme.com', 'www.acme.com'] });
  assert(cfg.startsWith('foo.sites.example {\n\troot * /srv/foo\n\theader X-Robots-Tag "noindex"\n'), 'custom domains, no redirectTo: subdomain still serves (noindex)');
  assert(cfg.includes('\nacme.com {\n\troot * /srv/foo\n\t@blocked_files'), 'custom domains: apex served from the same files, without noindex');
  assert(cfg.includes('\nwww.acme.com {\n\tredir https://acme.com{uri} permanent\n}\n'), 'custom domains: www redirects to the apex');
  const red = buildSiteConfig({ slug: 'foo', subdomain: 'foo.sites.example', distDir: '/srv/foo', static: true, redirectTo: 'acme.com', customDomains: ['acme.com'] });
  assert(red.startsWith('foo.sites.example {\n\tredir https://acme.com{uri} permanent\n}\n'), 'with redirectTo: subdomain redirects');
  assert(red.includes('\nacme.com {\n\troot * /srv/foo\n'), 'with redirectTo: the custom domain still serves the files');
  const two = buildSiteConfig({ slug: 'foo', subdomain: 'foo.sites.example', distDir: '/srv/foo', customDomains: ['a.com', 'shop.b.com'] });
  assert(two.includes('\na.com, shop.b.com {\n'), 'unrelated domains share one served block');
}

console.log(process.exitCode ? '\nSome checks FAILED.' : '\nAll checks passed.');
