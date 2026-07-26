import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import express from 'express';
import rateLimit from 'express-rate-limit';
import { buildSiteConfig } from './caddyConfig.js';
import { pathExists, withDistSnapshot, withRescuedDist } from './distSnapshot.js';
import { writeSiteConfigAndReload as writeSiteConfigAndReloadImpl, reloadCaddy as reloadCaddyImpl } from './caddyReload.js';

dotenv.config({ path: path.join(path.dirname(fileURLToPath(import.meta.url)), '.env') });

const REQUIRED_ENV_VARS = ['DEPLOY_SERVICE_TOKEN', 'VPS_GITHUB_TOKEN'];
const missing = REQUIRED_ENV_VARS.filter((key) => !process.env[key]);
if (missing.length) {
  console.error(`Missing required environment variable(s): ${missing.join(', ')}\nCopy .env.example to .env and fill them in.`);
  process.exit(1);
}

const PORT = process.env.PORT || 4500;
const SITES_ROOT = process.env.SITES_ROOT || '/var/www/sites';
const CADDY_SITES_DIR = process.env.CADDY_SITES_DIR || '/etc/caddy/sites';
const CADDY_MAIN_CONFIG = process.env.CADDY_MAIN_CONFIG || '/etc/caddy/Caddyfile';
const CADDY_ADMIN_URL = process.env.CADDY_ADMIN_URL || 'http://127.0.0.1:2019';
const DOMAIN_SUFFIX = process.env.DOMAIN_SUFFIX || 'b2botix.ai';
const ALLOWED_ORG = process.env.ALLOWED_GITHUB_ORG || 'motm-websites';

// Matches makeProjectId()'s output in the main app: lowercase, digits,
// hyphens, starting with an alnum char.
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,60}$/;
// Restricted to the one org this service exists to deploy for — a leaked
// token shouldn't be usable to clone-and-serve an arbitrary unrelated repo.
const REPO_RE = new RegExp(`^${ALLOWED_ORG}/[\\w.-]+$`);

function log(slug, message) {
  console.log(`[deploy:${slug}] ${message}`);
}

function isAuthorized(req) {
  const match = (req.headers.authorization || '').match(/^Bearer (.+)$/);
  if (!match) return false;
  const provided = Buffer.from(match[1]);
  const expected = Buffer.from(process.env.DEPLOY_SERVICE_TOKEN);
  // Buffers of different length would throw in timingSafeEqual — check
  // length first (this leaks length, not the token itself, same tradeoff
  // every timing-safe token comparison makes).
  if (provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(provided, expected);
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { ...opts, maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr?.toString().trim() || err.message));
      else resolve(stdout?.toString() || '');
    });
  });
}

// Git auth via a per-invocation header override, not a tokenized remote URL
// — the token never touches disk (not even transiently in .git/config),
// unlike the main app's agent export provider, which runs in a throwaway
// Replit sandbox rather than on persistent VPS disk. See README's security
// notes.
function authHeaderArgs() {
  const basic = Buffer.from(`x-access-token:${process.env.VPS_GITHUB_TOKEN}`).toString('base64');
  return ['-c', `http.extraheader=AUTHORIZATION: basic ${basic}`];
}

// Idempotent / crash-recoverable: if a previous deploy for this slug died
// mid-clone or left a corrupt .git behind, this detects it and re-clones
// from scratch instead of tripping over the leftover state — while
// preserving dist/dist.prev (a previous crash there is unrelated to this
// project's build output being fine). A partial npm install from a dead
// deploy isn't specially handled — npm install is itself idempotent/
// resumable, re-running it reconciles that on its own.
async function cloneOrPull(slug, repo, siteDir, distDir, distPrevDir) {
  const remote = `https://github.com/${repo}.git`;
  const gitDir = path.join(siteDir, '.git');

  let needsFreshClone = !(await pathExists(gitDir));
  if (!needsFreshClone) {
    const healthy = await run('git', ['status'], { cwd: siteDir })
      .then(() => true)
      .catch(() => false);
    if (!healthy) {
      log(slug, 'existing working directory looks unhealthy — recovering and re-cloning');
      needsFreshClone = true;
    }
  }

  if (needsFreshClone) {
    await withRescuedDist(siteDir, distDir, distPrevDir, async () => {
      await fs.rm(siteDir, { recursive: true, force: true });
      await run('git', [...authHeaderArgs(), 'clone', remote, siteDir]);
    });
  } else {
    await run('git', [...authHeaderArgs(), 'fetch', 'origin', 'main'], { cwd: siteDir });
    await run('git', ['reset', '--hard', 'origin/main'], { cwd: siteDir });
  }
}

async function buildSite(slug, siteDir, distDir, distPrevDir) {
  await withDistSnapshot((message) => log(slug, message), distDir, distPrevDir, async () => {
    await run('npm', ['install'], { cwd: siteDir });
    log(slug, 'npm install done');
    await run('npm', ['run', 'build'], { cwd: siteDir });
    log(slug, 'npm run build done');
    if (!(await pathExists(distDir))) throw new Error('build did not produce a dist/ directory');
  });
}

function caddySnippetPath(slug) {
  return path.join(CADDY_SITES_DIR, `${slug}.caddy`);
}

// Thin wrappers binding the extracted, testable implementations (see
// caddyReload.js) to this service's env-configured Caddy admin URL/config
// path and log() helper.
function reloadCaddy() {
  return reloadCaddyImpl(CADDY_ADMIN_URL, CADDY_MAIN_CONFIG);
}

function writeSiteConfigAndReload(slug, configText) {
  return writeSiteConfigAndReloadImpl((message) => log(slug, message), caddySnippetPath(slug), configText, CADDY_ADMIN_URL, CADDY_MAIN_CONFIG);
}

// A modest, fixed budget — used only by /rollback, which always targets a
// subdomain that was already live before (its TLS cert already exists, so
// none of the first-issuance delay the main app's own checkLive() has to
// tolerate for a brand-new subdomain applies here).
async function checkLive(url, retries = 3, delayMs = 5000) {
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(5000) });
      if (res.ok) return true;
    } catch {
      // not reachable yet — fall through to retry
    }
    if (attempt < retries - 1) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return false;
}

function siteDirFor(slug) {
  const siteDir = path.join(SITES_ROOT, slug);
  // Defense in depth beyond SLUG_RE above — siteDir must actually resolve
  // inside SITES_ROOT.
  if (!path.resolve(siteDir).startsWith(path.resolve(SITES_ROOT) + path.sep)) return null;
  return siteDir;
}

const app = express();
app.use(express.json());

// This service binds to 127.0.0.1 only (see app.listen below) and is
// fronted by a Caddy HTTPS vhost — see README's "Fronting this service with
// Caddy" section. A shared bearer token is still the only auth, so rate
// limiting is a floor against a leaked token being used to hammer the
// service, not the primary defense.
const writeLimiter = rateLimit({ windowMs: 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false });

app.get('/health', (req, res) => res.json({ ok: true }));

// One deploy (or rollback) at a time per slug — concurrent requests for the
// same project would otherwise race on the same working directory.
const inFlight = new Set();

app.post('/deploy', writeLimiter, async (req, res) => {
  if (!isAuthorized(req)) return res.status(401).json({ ok: false, error: 'unauthorized' });

  const { repo, slug } = req.body || {};
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) {
    return res.status(400).json({ ok: false, error: 'invalid slug' });
  }
  if (typeof repo !== 'string' || !REPO_RE.test(repo)) {
    return res.status(400).json({ ok: false, error: 'invalid repo' });
  }

  const siteDir = siteDirFor(slug);
  if (!siteDir) return res.status(400).json({ ok: false, error: 'invalid slug path' });

  if (inFlight.has(slug)) {
    return res.status(409).json({ ok: false, error: `deploy already in progress for ${slug}` });
  }
  inFlight.add(slug);

  // subdomain is always computed here from the validated slug — the request
  // body's own subdomain field (if any) is ignored entirely.
  const subdomain = `${slug}.${DOMAIN_SUFFIX}`;
  const distDir = path.join(siteDir, 'dist');
  const distPrevDir = path.join(siteDir, 'dist.prev');

  log(slug, `deploy requested (repo=${repo})`);

  try {
    await fs.mkdir(SITES_ROOT, { recursive: true });
    await cloneOrPull(slug, repo, siteDir, distDir, distPrevDir);
    log(slug, 'clone/pull done');

    await buildSite(slug, siteDir, distDir, distPrevDir);

    await fs.mkdir(CADDY_SITES_DIR, { recursive: true });
    await writeSiteConfigAndReload(slug, buildSiteConfig({ slug, subdomain, distDir }));
    log(slug, `deploy succeeded, live at https://${subdomain}`);

    res.json({ ok: true, liveUrl: `https://${subdomain}` });
  } catch (err) {
    console.error(`[deploy:${slug}] failed: ${err.message}`);
    res.status(500).json({ ok: false, error: err.message });
  } finally {
    inFlight.delete(slug);
  }
});

// Restores the last snapshot taken before the most recent build (see
// buildSite() above), reloads Caddy, and — unlike /deploy, which relies on
// the main app's own live-check afterward — verifies the result is actually
// reachable itself before reporting success, since nothing else checks a
// rollback's result. For when a deploy "succeeds" — builds and goes live
// cleanly — but the result turns out to be broken.
app.post('/rollback', writeLimiter, async (req, res) => {
  if (!isAuthorized(req)) return res.status(401).json({ ok: false, error: 'unauthorized' });

  const { slug } = req.body || {};
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) {
    return res.status(400).json({ ok: false, error: 'invalid slug' });
  }

  const siteDir = siteDirFor(slug);
  if (!siteDir) return res.status(400).json({ ok: false, error: 'invalid slug path' });

  if (inFlight.has(slug)) {
    return res.status(409).json({ ok: false, error: `deploy already in progress for ${slug}` });
  }

  const distDir = path.join(siteDir, 'dist');
  const distPrevDir = path.join(siteDir, 'dist.prev');

  if (!(await pathExists(distPrevDir))) {
    return res.status(404).json({ ok: false, error: `no previous build found for ${slug}` });
  }

  inFlight.add(slug);
  log(slug, 'rollback requested');
  const liveUrl = `https://${slug}.${DOMAIN_SUFFIX}`;
  try {
    await fs.rm(distDir, { recursive: true, force: true });
    await fs.cp(distPrevDir, distDir, { recursive: true });
    await reloadCaddy();

    const reachable = await checkLive(liveUrl);
    if (!reachable) {
      log(slug, 'rollback applied but site did not respond OK after retries');
      return res.status(500).json({ ok: false, error: `rolled back but ${liveUrl} did not respond OK after retries` });
    }

    log(slug, 'rollback complete and verified live');
    res.json({ ok: true, liveUrl });
  } catch (err) {
    console.error(`[deploy:${slug}] rollback failed: ${err.message}`);
    res.status(500).json({ ok: false, error: err.message });
  } finally {
    inFlight.delete(slug);
  }
});

// Catches malformed JSON bodies (express.json() calls next(err) for these)
// and anything else passed to next(err) — always responds with our own
// clean shape, never Express's default HTML/stack-trace error page.
app.use((err, req, res, next) => {
  console.error('Request error:', err.message);
  res.status(400).json({ ok: false, error: 'invalid request' });
});

// Bound to loopback only — this service is never exposed directly, see
// README's "Fronting this service with Caddy" section.
app.listen(PORT, '127.0.0.1', () => console.log(`vps-deploy-service listening on 127.0.0.1:${PORT}`));
