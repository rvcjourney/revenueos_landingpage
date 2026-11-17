// One-off check for lib/customDomainMapping.js's new disk-first serve-dir
// resolution — run with `node test-domain-mapping.js`. This is the
// regression test for the real production bug: once a project's own
// subdomain Caddy snippet becomes redirect-only (no `root *` line at
// all — vps-deploy-service/caddyConfig.js's redirectSiteConfig()), the
// OLD code could never resolve a serve dir for it again, so every NEW
// custom domain on an already-redirecting project failed silently.
//
// Points SITES_ROOT/CADDY_SITES_DIR/CUSTOM_DOMAINS_ROOT at throwaway temp
// directories BEFORE importing the module (dynamic import, not static —
// those env vars are read at module-load time) so this never touches the
// real VPS paths. Still loads env.js/hits real Supabase for one harmless
// read (a nonexistent project id's app_dir — always comes back null,
// never throws) — same convention as this codebase's other test-*.js
// files.
import './env.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const sitesRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lpb-test-sites-'));
const caddySitesDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lpb-test-caddy-'));
const customDomainsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lpb-test-domains-'));
process.env.SITES_ROOT = sitesRoot;
process.env.CADDY_SITES_DIR = caddySitesDir;
process.env.CUSTOM_DOMAINS_ROOT = customDomainsRoot;

const { getSlugServeDir, isMappingHealthy, updateDomainMapping } = await import('./lib/customDomainMapping.js');

function assert(cond, label) {
  console.log(`${cond ? 'PASS' : 'FAIL'} — ${label}`);
  if (!cond) process.exitCode = 1;
}

async function makeSite(slug) {
  const dir = path.join(sitesRoot, slug);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'index.html'), '<html>hi</html>');
  return dir;
}

async function main() {
  // (a) primary: real files on disk, no DB row (nonexistent project id) —
  // must resolve from SITES_ROOT directly.
  const dirA = await makeSite('no-such-project-primary');
  assert((await getSlugServeDir('no-such-project-primary')) === dirA, 'primary resolution: resolves straight from SITES_ROOT/<slug>');

  // (b) THE REGRESSION CASE: a project whose subdomain Caddy snippet is
  // redirect-only (no "root *" line at all, exactly what
  // deployViaVpsService/triggerCaddyRegen writes once a custom domain goes
  // live) — must still resolve, from disk, ignoring the snippet entirely.
  const dirB = await makeSite('redirect-only-project');
  await fs.writeFile(path.join(caddySitesDir, 'redirect-only-project.caddy'), 'redirect-only-project.b2botix.ai {\n\tredir https://example.com{uri} permanent\n}\n');
  assert((await getSlugServeDir('redirect-only-project')) === dirB, 'regression: resolves even when the .caddy snippet is redirect-only (no root * line)');

  // (c) fallback: nothing at the primary path, but a real "root *" line in
  // the .caddy snippet pointing somewhere else that DOES have index.html.
  const fallbackTarget = await makeSite('fallback-target-dir');
  await fs.writeFile(path.join(caddySitesDir, 'uses-fallback.caddy'), `uses-fallback.b2botix.ai {\n\troot * ${fallbackTarget}\n\tfile_server\n}\n`);
  assert((await getSlugServeDir('uses-fallback')) === fallbackTarget, 'fallback: resolves via the .caddy root * line when the primary path has no index.html');

  // (d) neither exists — null, never throws.
  assert((await getSlugServeDir('totally-nonexistent-project')) === null, 'neither primary nor fallback exist: returns null, does not throw');

  // isMappingHealthy() / updateDomainMapping() — both create real symlinks,
  // which need elevated privileges / Developer Mode on Windows (not on the
  // Linux VPS this actually runs on — same documented limitation as
  // CLAUDE.md's custom-domains symlink-farm work). Skipped gracefully here
  // rather than failing the whole run over a dev-box-only restriction; the
  // serve-dir resolution checks above (the actual regression this fixes)
  // already ran for real.
  let canSymlink = true;
  try {
    const probe = path.join(customDomainsRoot, '.symlink-probe');
    await fs.symlink(dirA, probe, 'dir');
    await fs.unlink(probe);
  } catch (err) {
    if (err.code === 'EPERM') canSymlink = false;
    else throw err;
  }

  if (!canSymlink) {
    console.log('SKIP — isMappingHealthy()/updateDomainMapping() symlink checks (EPERM: no symlink privilege on this machine)');
  } else {
    await fs.symlink(dirA, path.join(customDomainsRoot, 'healthy.example.com'), 'dir');
    assert((await isMappingHealthy('healthy.example.com')) === true, 'isMappingHealthy: true for a symlink resolving to a dir with index.html');
    assert((await isMappingHealthy('never-mapped.example.com')) === false, 'isMappingHealthy: false when no symlink exists at all');
    const emptyDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lpb-test-empty-'));
    await fs.symlink(emptyDir, path.join(customDomainsRoot, 'broken.example.com'), 'dir');
    assert((await isMappingHealthy('broken.example.com')) === false, 'isMappingHealthy: false for a symlink resolving to a dir with no index.html');

    const okResult = await updateDomainMapping('endtoend.example.com', 'no-such-project-primary');
    assert(okResult.ok === true, 'updateDomainMapping: succeeds end-to-end for a resolvable slug');
    assert((await isMappingHealthy('endtoend.example.com')) === true, 'updateDomainMapping: the mapping it created is actually healthy');

    const failResult = await updateDomainMapping('shouldfail.example.com', 'totally-nonexistent-project');
    assert(failResult.ok === false && typeof failResult.error === 'string', 'updateDomainMapping: fails cleanly (ok:false + error) for an unresolvable slug, never throws');
  }

  console.log(process.exitCode ? '\nSome checks FAILED.' : '\nAll checks passed.');
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await Promise.all(
      [sitesRoot, caddySitesDir, customDomainsRoot].map((d) => fs.rm(d, { recursive: true, force: true }).catch(() => {}))
    );
  });
