import fs from 'node:fs/promises';
import path from 'node:path';
import { logger } from './logger.js';
import { supabase } from './supabase.js';

// Where vps-deploy-service already writes one Caddy snippet per project
// slug (CADDY_SITES_DIR/<slug>.caddy, see that service's caddyConfig.js) —
// same env var name as that service's own, since it's the same directory
// on the same VPS, just read by a different process here. Optional, same
// default as vps-deploy-service's own. Read only as a FALLBACK now — see
// getSlugServeDir()'s own comment below for why.
const CADDY_SITES_DIR = process.env.CADDY_SITES_DIR || '/etc/caddy/sites';

// Where vps-deploy-service clones/builds each project (SITES_ROOT/<slug>,
// same env var name/default as that service's own — same directory on the
// same VPS). This is now the PRIMARY source of truth for a slug's serve
// directory — see getSlugServeDir() below.
const SITES_ROOT = process.env.SITES_ROOT || '/var/www/sites';

// Where the Host-named symlink farm lives — this IS the "mapping" the
// catch-all Caddy config (root * /var/www/custom-domains/{http.request.host})
// resolves through. Nothing Caddy-side ever needs to change when this
// directory's contents change; Caddy just follows whatever the symlink
// currently points to on each request.
const CUSTOM_DOMAINS_ROOT = process.env.CUSTOM_DOMAINS_ROOT || '/var/www/custom-domains';

const ROOT_LINE_RE = /^\s*root\s+\*\s+(\S+)\s*$/m;

// The actual "this is a real, servable site" check — a directory existing
// isn't enough (could be empty/mid-deploy); it must contain index.html.
async function hasIndexHtml(dir) {
  try {
    return (await fs.stat(path.join(dir, 'index.html'))).isFile();
  } catch {
    return false;
  }
}

// Resolves the directory a project's files actually live in on disk.
//
// PRIMARY: SITES_ROOT/<slug>[/<appDir>] — the project's own deploy
// directory, read directly from landingpage_projects.app_dir. This is correct
// independent of whatever that project's OWN subdomain Caddy snippet
// currently says, which is the actual bug this replaces: once a custom
// domain goes live, deployViaVpsService/triggerCaddyRegen (server/lib/
// deploy.js) rewrites <slug>.caddy to a pure `redir` with NO `root *`
// line at all (vps-deploy-service/caddyConfig.js's redirectSiteConfig()) —
// the previous version of this function depended entirely on that line,
// so every custom domain activated AFTER the project's own subdomain
// already redirected could never be mapped at all (confirmed root cause,
// growthtorque.com/motm-technologies, fixed by hand before this patch).
// The files themselves never move just because Caddy stopped pointing at
// them, so reading them directly here is both simpler and immune to that
// class of bug recurring under a future wording/behavior change elsewhere.
//
// FALLBACK: the old Caddy-snippet `root *` parse — still correct for a
// project whose snippet is genuinely still serving (not yet redirected),
// and the only place that already knows a BUILT (non-static) site's
// detectServeDir()-resolved subdirectory (e.g. dist/ or dist/public/),
// which this function deliberately does not re-implement a second copy of.
export async function getSlugServeDir(slug) {
  const { data: project, error: projectError } = await supabase.from('landingpage_projects').select('app_dir').eq('id', slug).maybeSingle();
  if (projectError) logger.warn(`[domain:mapping] could not read landingpage_projects.app_dir for slug=${slug}: ${projectError.message}`);

  const primary = path.join(SITES_ROOT, slug, project?.app_dir || '');
  if (await hasIndexHtml(primary)) {
    logger.info(`[domain:mapping] slug=${slug} serve dir resolved from disk (primary): ${primary}`);
    return primary;
  }

  const snippetPath = path.join(CADDY_SITES_DIR, `${slug}.caddy`);
  try {
    const text = await fs.readFile(snippetPath, 'utf8');
    const match = ROOT_LINE_RE.exec(text);
    if (match && (await hasIndexHtml(match[1]))) {
      logger.info(`[domain:mapping] slug=${slug} serve dir resolved from Caddy snippet (fallback): ${match[1]}`);
      return match[1];
    }
    if (!match) logger.warn(`[domain:mapping] no "root *" line found in ${snippetPath} (likely redirect-only)`);
  } catch (err) {
    logger.warn(`[domain:mapping] could not read ${snippetPath} for slug=${slug}: ${err.message}`);
  }

  logger.error(`[domain:mapping] could not determine a serve dir for slug=${slug} — checked ${primary} (no index.html) and ${snippetPath}`);
  return null;
}

// Confirms CUSTOM_DOMAINS_ROOT/<domain> exists and resolves to a directory
// that actually contains index.html — fs.stat follows the symlink chain
// itself, so this is a true end-to-end check of exactly what Caddy would
// resolve on a real request, not just "the symlink() call didn't throw."
// Reused by updateDomainMapping() right after creating a mapping (the
// "did this actually work" gate) and by domainVerifyJob.js's self-heal
// sweep (the "has this gone stale since" check).
export async function isMappingHealthy(domain) {
  return hasIndexHtml(path.join(CUSTOM_DOMAINS_ROOT, domain));
}

// Saves (or clears, with value=null) landingpage_custom_domains.last_error for one
// row — a STANDALONE update, deliberately never combined with any other
// field in the same payload: supabase/schema.sql's `last_error` column
// must exist before this code is deployed in order, but the two aren't
// guaranteed to land in lockstep (a VPS code deploy and a manual SQL-editor
// paste are two separate, human-triggered steps) — if the column is
// missing, Postgres rejects the WHOLE update statement for referencing an
// unknown column. Keeping this in its own call means that failure can
// never also block a DIFFERENT, more important write (e.g. the dns_verified
// -> active status flip) that happens to be caught in the same net. Never
// throws — every caller treats a last_error save as best-effort.
export async function saveLastError(id, value) {
  const { error } = await supabase.from('landingpage_custom_domains').update({ last_error: value }).eq('id', id);
  if (error) logger.warn(`[domain:mapping] could not save last_error for id=${id} (column missing? schema.sql not yet applied?): ${error.message}`);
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

  // Atomic swap, not unlink-then-symlink — an already-active domain's
  // existing, working symlink must never be REMOVED without a replacement
  // already in hand (the self-heal sweep, domainVerifyJob.js, calls this
  // unconditionally for an already-healthy `active` domain on a renewal
  // ask too). fs.rename() atomically replaces whatever's currently at
  // linkPath (file, symlink, or nothing) in one step — there is no instant
  // where linkPath exists but points nowhere, even if this process crashes
  // mid-call. The old unlink()-then-symlink() sequence had a real gap: if
  // symlink() failed right after a successful unlink() (disk full, a
  // permissions hiccup), a previously-WORKING domain would be left with NO
  // mapping at all until the next repair attempt.
  const tmpLinkPath = `${linkPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    await fs.symlink(serveDir, tmpLinkPath, 'dir');
    await fs.rename(tmpLinkPath, linkPath);
  } catch (err) {
    await fs.unlink(tmpLinkPath).catch(() => {}); // best-effort cleanup if symlink succeeded but rename didn't
    throw err;
  }

  // Final check, not just "the symlink() call didn't throw" — confirms the
  // mapping actually resolves to real content, the same way a real browser
  // request through Caddy would. A mapping that fails this must never be
  // reported ok (callers gate status flips / redirect triggers on it).
  if (!(await isMappingHealthy(domain))) {
    const error = `Symlink created but does not resolve to a directory with index.html (domain=${domain} -> ${serveDir})`;
    logger.error(`[domain:mapping] ${error}`);
    return { ok: false, error };
  }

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
    .from('landingpage_custom_domains')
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
