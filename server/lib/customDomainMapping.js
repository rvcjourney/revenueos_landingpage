import fs from 'node:fs/promises';
import path from 'node:path';
import { logger } from './logger.js';

// Where vps-deploy-service already writes one Caddy snippet per project
// slug (CADDY_SITES_DIR/<slug>.caddy, see that service's caddyConfig.js) —
// same env var name as that service's own, since it's the same directory
// on the same VPS, just read by a different process here. Optional, same
// default as vps-deploy-service's own.
const CADDY_SITES_DIR = process.env.CADDY_SITES_DIR || '/etc/caddy/sites';

// Where the Host-named symlink farm lives — this IS the "mapping" the
// catch-all Caddy config (root * /var/www/custom-domains/{http.request.host})
// resolves through. Nothing Caddy-side ever needs to change when this
// directory's contents change; Caddy just follows whatever the symlink
// currently points to on each request.
const CUSTOM_DOMAINS_ROOT = process.env.CUSTOM_DOMAINS_ROOT || '/var/www/custom-domains';

const ROOT_LINE_RE = /^\s*root\s+\*\s+(\S+)\s*$/m;

// Reads the per-slug Caddy snippet vps-deploy-service already writes and
// extracts the exact directory it's already serving that project's
// <slug>.b2botix.ai subdomain from — the SAME resolved dist/public-or-dist
// directory detectServeDir() computed at build time (vps-deploy-service/
// distSnapshot.js). This is a pure READ of an artifact vps-deploy-service
// already produces as part of its normal deploy flow — nothing here
// modifies that service or its files, and nothing re-implements
// detectServeDir()'s own decision logic (dist/public vs. dist vs. a nested
// index.html) a second time; reusing the already-computed answer is both
// simpler and can never silently drift from it.
export async function getSlugServeDir(slug) {
  const snippetPath = path.join(CADDY_SITES_DIR, `${slug}.caddy`);
  let text;
  try {
    text = await fs.readFile(snippetPath, 'utf8');
  } catch (err) {
    logger.warn(`[domain:mapping] could not read ${snippetPath} for slug=${slug}: ${err.message}`);
    return null;
  }
  const match = ROOT_LINE_RE.exec(text);
  if (!match) {
    logger.warn(`[domain:mapping] no "root *" line found in ${snippetPath}`);
    return null;
  }
  return match[1];
}

// Creates/replaces the Host-named symlink the catch-all Caddy config
// resolves its file root through. No Caddy reload, no Caddy admin API call,
// no config change of any kind — Caddy just follows whatever the symlink
// points to on its next request, so this takes effect immediately, for
// exactly as many domains as exist, without Caddy ever needing to know a
// new one was added.
export async function updateDomainMapping(domain, slug) {
  const serveDir = await getSlugServeDir(slug);
  if (!serveDir) {
    const error = `Could not determine the serve directory for project "${slug}" — has it been deployed yet?`;
    logger.error(`[domain:mapping] cannot map domain=${domain}: ${error}`);
    return { ok: false, error };
  }

  await fs.mkdir(CUSTOM_DOMAINS_ROOT, { recursive: true });
  const linkPath = path.join(CUSTOM_DOMAINS_ROOT, domain);

  try {
    await fs.unlink(linkPath);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err; // anything other than "didn't exist yet" is a real problem, not routine
  }
  await fs.symlink(serveDir, linkPath, 'dir');

  logger.info(`[domain:mapping] mapped ${domain} -> ${serveDir}`);
  return { ok: true, serveDir };
}

// Removes a domain's symlink — idempotent, a no-op if it never existed
// (ENOENT is the expected outcome for a domain that was never fully
// activated, not an error).
export async function removeDomainMapping(domain) {
  const linkPath = path.join(CUSTOM_DOMAINS_ROOT, domain);
  try {
    await fs.unlink(linkPath);
    logger.info(`[domain:mapping] removed mapping for ${domain}`);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      logger.error(`[domain:mapping] failed to remove mapping for ${domain}: ${err.message}`);
      throw err;
    }
  }
}

// Rebuilds the ENTIRE on-disk mapping from the DB's own source of truth:
// every dns_verified/active domain gets its symlink (re)created, and any
// symlink under CUSTOM_DOMAINS_ROOT that doesn't correspond to one of them
// is removed (garbage collection — e.g. a domain that was deleted while
// this process happened to be down, or a manual mapping gone stale). Used
// by the admin-only POST /api/domains/reconcile-mappings (routes/domains.js)
// so the entire mapping can be rebuilt on demand if it's ever suspected to
// have drifted from the DB.
export async function reconcileAllMappings(supabase) {
  const { data: domains, error } = await supabase
    .from('lpb_custom_domains')
    .select('domain, project_id, status')
    .in('status', ['dns_verified', 'active']);
  if (error) {
    logger.error(`[domain:mapping] reconcile: Supabase select failed: ${error.message}`);
    return { ok: false, error: error.message };
  }

  await fs.mkdir(CUSTOM_DOMAINS_ROOT, { recursive: true });

  const results = [];
  const expectedNames = new Set();
  for (const row of domains || []) {
    expectedNames.add(row.domain);
    const result = await updateDomainMapping(row.domain, row.project_id);
    results.push({ domain: row.domain, ...result });
  }

  const removedStale = [];
  try {
    const existingLinks = await fs.readdir(CUSTOM_DOMAINS_ROOT);
    for (const name of existingLinks) {
      if (!expectedNames.has(name)) {
        await removeDomainMapping(name);
        removedStale.push(name);
      }
    }
  } catch (err) {
    logger.error(`[domain:mapping] reconcile: failed to list existing mappings for cleanup: ${err.message}`);
  }

  logger.info(`[domain:mapping] reconcile complete — mapped=${results.length} removedStale=${removedStale.length}`);
  return { ok: true, mapped: results, removedStale };
}
