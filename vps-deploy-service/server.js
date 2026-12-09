import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import express from 'express';
import rateLimit from 'express-rate-limit';
import { buildSiteConfig } from './caddyConfig.js';
import { pathExists, fileExists, detectServeDir, withDistSnapshot, withRescuedDist } from './distSnapshot.js';
import { writeSiteConfigAndReload as writeSiteConfigAndReloadImpl, reloadCaddy as reloadCaddyImpl } from './caddyReload.js';
import { stampPartials } from './stampPartials.js';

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
const DOMAIN_SUFFIX = process.env.DOMAIN_SUFFIX || 'forgegrowth.agency';
const ALLOWED_ORG = process.env.ALLOWED_GITHUB_ORG || 'motm-websites';
const MAX_CONCURRENT_BUILDS = Number(process.env.MAX_CONCURRENT_BUILDS) || 2;
const MIN_FREE_DISK_MB = Number(process.env.MIN_FREE_DISK_MB) || 1024;

// Matches makeProjectId()'s output in the main app: lowercase, digits,
// hyphens, starting with an alnum char.
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,60}$/;
// Restricted to the one org this service exists to deploy for — a leaked
// token shouldn't be usable to clone-and-serve an arbitrary unrelated repo.
const REPO_RE = new RegExp(`^${ALLOWED_ORG}/[\\w.-]+$`);
// Bare domain, no protocol/path — the main app is the only caller, so this
// is defense-in-depth against a malformed value reaching the Caddyfile, not
// the primary trust boundary.
const REDIRECT_DOMAIN_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

// '' (repo root, the default — backward-compatible with any repo shaped the
// simple way) or a relative path of safe-charset segments, no `.`/`..`
// segments and no leading/trailing slash. Rejects path traversal before
// appDir ever touches a filesystem path.
function isSafeAppDir(appDir) {
  if (appDir === '') return true;
  if (typeof appDir !== 'string' || appDir.startsWith('/') || appDir.endsWith('/')) return false;
  return appDir.split('/').every((seg) => seg.length > 0 && seg !== '.' && seg !== '..' && /^[a-zA-Z0-9_.-]+$/.test(seg));
}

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

// Checked at siteDir (repo root), never buildDir — a pnpm/yarn workspace
// marker only ever lives at the workspace root, regardless of which
// subdirectory the actual site lives in. Real case this exists for: the
// Replit Agent's pnpm monorepo workspace, whose app package.json uses
// pnpm's `catalog:` version protocol — something plain npm can't parse at
// all (EUNSUPPORTEDPROTOCOL), so npm install must never even run against
// this kind of repo.
async function detectPackageManager(siteDir) {
  if (
    (await fileExists(path.join(siteDir, 'pnpm-lock.yaml'))) ||
    (await fileExists(path.join(siteDir, 'pnpm-workspace.yaml')))
  ) {
    return 'pnpm';
  }
  if (await fileExists(path.join(siteDir, 'yarn.lock'))) {
    return 'yarn';
  }
  return 'npm';
}


// A real failure once stored as nothing but "Command failed" in the DB —
// stderr was empty (the actual diagnostic had gone to stdout instead, as
// pnpm does for some of its own warnings/errors) and the old code only ever
// looked at stderr, falling back to execFile's own generic err.message.
// Combine both streams so a future failure is never blind; capped since a
// failed build's full log can be huge and the END is what usually has the
// actual error, not the start.
const MAX_COMMAND_ERROR_LEN = 4000;
function formatCommandError(err, stdout, stderr) {
  const out = stdout?.toString().trim();
  const errText = stderr?.toString().trim();
  const parts = [errText, out].filter(Boolean);
  const combined = parts.length ? parts.join('\n---\n') : err.message;
  return combined.length > MAX_COMMAND_ERROR_LEN ? `…${combined.slice(-MAX_COMMAND_ERROR_LEN)}` : combined;
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { ...opts, maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(formatCommandError(err, stdout, stderr)));
      else resolve(stdout?.toString() || '');
    });
  });
}

// A global cap on simultaneous clone+install+build work, independent of the
// per-slug inFlight lock above (that only stops the SAME project's deploys
// from racing each other — nothing previously stopped twenty DIFFERENT
// projects from all building at once and starving the box's CPU/RAM).
// Requests beyond the cap simply wait for a slot rather than being rejected,
// consistent with /deploy already being a single synchronous call the main
// app awaits the full result of.
let activeBuilds = 0;
const buildQueue = [];

function acquireBuildSlot() {
  if (activeBuilds < MAX_CONCURRENT_BUILDS) {
    activeBuilds++;
    return Promise.resolve();
  }
  return new Promise((resolve) => buildQueue.push(resolve));
}

function releaseBuildSlot() {
  const next = buildQueue.shift();
  if (next) next(); // hand the slot directly to the next waiter — activeBuilds stays the same
  else activeBuilds--;
}

// `df -Pk` is portable/POSIX-standard output — one line per filesystem,
// columns: Filesystem 1024-blocks Used Available Capacity Mounted-on.
async function availableDiskMb(dirPath) {
  try {
    const output = await run('df', ['-Pk', dirPath]);
    const dataLine = output.trim().split('\n').pop();
    const availableKb = Number(dataLine.trim().split(/\s+/)[3]);
    return Number.isFinite(availableKb) ? Math.round(availableKb / 1024) : null;
  } catch {
    return null; // df itself failing shouldn't block deploys — treat as "unknown", not "no space"
  }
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
      // --depth 1: these are static sites redeployed on every generation —
      // full history has no use here and accumulates disk across hundreds
      // of sites' worth of redeploys for nothing.
      await run('git', [...authHeaderArgs(), 'clone', '--depth', '1', remote, siteDir]);
    });
  } else {
    await run('git', [...authHeaderArgs(), 'fetch', '--depth', '1', 'origin', 'main'], { cwd: siteDir });
    // FETCH_HEAD, not origin/main — the remote-tracking ref isn't reliably
    // updated the same way across repeated shallow fetches.
    await run('git', ['reset', '--hard', 'FETCH_HEAD'], { cwd: siteDir });
  }
}

// siteDir is the repo root; buildDir is where the app's own package.json
// lives — siteDir itself for a simple repo, or `<siteDir>/<appDir>` for a
// monorepo where the real Vite site lives in a subdirectory (see the appDir
// plumbing in /deploy below). For pnpm/yarn, install must run at siteDir —
// a workspace install run from a nested package directory can't see
// pnpm-workspace.yaml/the lockfile and fails outright — while the build
// itself is still scoped to buildDir so `dist/` lands in the right place.
// Plain npm has no such workspace-root requirement, so it keeps installing
// and building directly in buildDir, unchanged from before. Returns the
// directory that actually contains index.html (distDir itself, or a
// detected subdirectory like distDir/public) — see detectServeDir() — for
// the caller to point Caddy's root at.
async function buildSite(slug, siteDir, buildDir, distDir, distPrevDir) {
  const pm = await detectPackageManager(siteDir);
  const isWorkspace = pm !== 'npm';
  const rootDir = isWorkspace ? siteDir : buildDir;

  // No pnpm/yarn-availability pre-check here on purpose — a previous version
  // had one (a plain `<pm> --version` via execFile), and it produced a false
  // negative in production: it ran before the HOME override below existed,
  // so it inherited the deploy-svc process's own default HOME (the same
  // unwritable one behind the original EACCES bug), and corepack's pnpm
  // shim — which needs to resolve/cache the pinned pnpm version under HOME —
  // threw for a cache/permission reason unrelated to whether pnpm was
  // actually on PATH. The check swallowed that into a bare "not available".
  // Just running the real command below with the corrected env and letting
  // it fail with its own real error if pnpm/yarn truly isn't present is more
  // trustworthy than a pre-flight check that can disagree with reality.

  // Without an explicit HOME, these tools fall back to whatever HOME the
  // deploy-svc OS user resolves to — which is NOT guaranteed to be writable
  // (a real EACCES was hit here against this service's own install
  // directory, since that's what deploy-svc's HOME happened to be set to on
  // the box). Pointed instead at rootDir — the workspace root for pnpm/yarn,
  // or buildDir for plain npm — which is definitely writable by deploy-svc
  // (it lives under SITES_ROOT, chowned to it during setup — see README).
  // The Agent's generated vite.config.ts reads several Replit-injected env
  // vars at config-load time and throws if any is absent — Replit's own
  // runtime always sets these, this VPS build never did. Real builds failed
  // on PORT first, then BASE_PATH, one at a time. This is a static
  // `vite build` (not `vite serve`) — the actual values are irrelevant to
  // the output, they only need to exist so the config doesn't throw.
  // Defaulted, not forced (spread first), in case this host ever
  // legitimately sets any of these for some other reason. This is a
  // stopgap for whichever of these a given generated config happens to
  // read, not an exhaustive list — see the CREATE_PROMPT TODO in CLAUDE.md
  // §12 for the real fix (the generated config shouldn't hard-require these
  // at all); if a build ever throws for a var not covered here, the
  // improved error capture (see below) surfaces the exact missing-var name
  // in deploy_result.detail so it can be added here immediately.
  const buildEnvDefaults = { PORT: '5000', BASE_PATH: '/', VITE_BASE_PATH: '/', NODE_ENV: 'production', HOST: '0.0.0.0' };
  const env = { ...buildEnvDefaults, ...process.env, HOME: rootDir };
  const cleanupDirs = new Set([path.join(buildDir, 'node_modules'), path.join(rootDir, 'node_modules')]);

  let installArgs = ['install'];
  if (pm === 'pnpm') {
    // pnpm's store isn't guaranteed to follow HOME alone — set explicitly.
    const storeDir = path.join(rootDir, '.pnpm-store');
    // pnpm 10+ blocks dependency build/postinstall scripts by default and
    // exits non-zero (ERR_PNPM_IGNORED_BUILDS) unless each one is approved —
    // a real deploy hit this against esbuild specifically, whose postinstall
    // downloads/builds the native binary the site's build script actually
    // needs. Ignoring the non-zero exit would leave a half-functional
    // install (esbuild present but not built); allowing the builds is the
    // correct fix, not silencing the check, since the site's own build
    // depends on what those scripts produce.
    installArgs = ['install', '--store-dir', storeDir, '--config.dangerously-allow-all-builds=true'];
    cleanupDirs.add(storeDir);
  } else if (pm === 'yarn') {
    const cacheDir = path.join(rootDir, '.yarn-cache');
    installArgs = ['install', '--cache-folder', cacheDir];
    cleanupDirs.add(cacheDir);
  } else {
    const npmCacheDir = path.join(rootDir, '.npm-cache');
    env.npm_config_cache = npmCacheDir;
    cleanupDirs.add(npmCacheDir);
  }

  // Assigned inside the withDistSnapshot callback below; withDistSnapshot
  // itself doesn't propagate attempt()'s return value, so this closure
  // variable is how buildSite hands the detected serve directory back to
  // its caller (which needs it to point Caddy's root at the right place).
  let serveDir;

  await withDistSnapshot((message) => log(slug, message), distDir, distPrevDir, async () => {
    log(slug, `${pm} install starting (${isWorkspace ? 'workspace root' : 'app dir'}: ${rootDir})`);
    await run(pm, installArgs, { cwd: rootDir, env });
    log(slug, `${pm} install done`);
    log(slug, `${pm} build starting (${buildDir})`);
    await run(pm, ['run', 'build'], { cwd: buildDir, env });
    log(slug, `${pm} build done`);
    if (!(await pathExists(distDir))) throw new Error('build did not produce a dist/ directory');

    // Vite's default puts index.html at the outDir root, but some configs
    // (e.g. Replit's full-stack template, which sets build.outDir to
    // dist/public) nest it a level deeper — detect where it actually landed
    // rather than assuming dist/ itself is what Caddy should serve.
    serveDir = await detectServeDir(distDir);
    if (!serveDir) throw new Error(`build produced ${distDir} but no index.html was found anywhere under it`);
    log(slug, `serving from ${serveDir}${serveDir === distDir ? ' (dist root)' : ''}`);

    // Only dist/ is ever served — node_modules and the package-manager
    // cache/store have no reason to persist between deploys, and across
    // hundreds of sites they're the single biggest disk cost. A future
    // deploy just reinstalls. Some of these paths won't exist for a given
    // package manager/layout (e.g. buildDir === rootDir, or npm never
    // creates a .pnpm-store) — fs.rm with force:true no-ops on those.
    for (const dir of cleanupDirs) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
    log(slug, 'node_modules and package-manager cache/store removed post-build');
  });

  return serveDir;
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

// Defense in depth beyond isSafeAppDir() above — the resolved build
// directory must actually stay inside siteDir.
function buildDirFor(siteDir, appDir) {
  const buildDir = appDir ? path.join(siteDir, appDir) : siteDir;
  const resolvedSite = path.resolve(siteDir);
  const resolvedBuild = path.resolve(buildDir);
  if (resolvedBuild !== resolvedSite && !resolvedBuild.startsWith(resolvedSite + path.sep)) return null;
  return buildDir;
}

const app = express();
app.use(express.json());

// This service binds to 127.0.0.1 only (see app.listen below) and is
// fronted by a Caddy HTTPS vhost — see README's "Fronting this service with
// Caddy" section. A shared bearer token is still the only auth, so rate
// limiting is a floor against a leaked token being used to hammer the
// service, not the primary defense.
const writeLimiter = rateLimit({ windowMs: 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false });

// Checks the two things most likely to make a deploy fail even though the
// process itself is up: Caddy's admin API being reachable (deploys can't
// reload without it) and disk space (deploys can't build without it) — a
// static {ok:true} would miss both.
app.get('/health', async (req, res) => {
  let caddyAdminOk = false;
  try {
    // Origin header required, same as caddyReload.js's /load call: Node's
    // fetch sends Sec-Fetch-Mode, so Caddy's admin API enforces an origin
    // check and answers 403 "not allowed to access from origin ''" without
    // it — which made this report caddyAdmin:false while reloads worked.
    const r = await fetch(`${CADDY_ADMIN_URL}/config/`, {
      headers: { Origin: CADDY_ADMIN_URL },
      signal: AbortSignal.timeout(3000),
    });
    caddyAdminOk = r.ok;
  } catch {
    caddyAdminOk = false;
  }
  const diskFreeMb = await availableDiskMb(SITES_ROOT);
  const diskOk = diskFreeMb === null || diskFreeMb >= MIN_FREE_DISK_MB;
  const ok = caddyAdminOk && diskOk;
  res.status(ok ? 200 : 503).json({ ok, caddyAdmin: caddyAdminOk, diskFreeMb });
});

// One deploy (or rollback) at a time per slug — concurrent requests for the
// same project would otherwise race on the same working directory.
const inFlight = new Set();

app.post('/deploy', writeLimiter, async (req, res) => {
  if (!isAuthorized(req)) return res.status(401).json({ ok: false, error: 'unauthorized' });

  const { repo, slug, appDir: rawAppDir, static: rawStatic, redirectTo: rawRedirectTo, noindex: rawNoindex, customDomains: rawCustomDomains } = req.body || {};
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) {
    return res.status(400).json({ ok: false, error: 'invalid slug' });
  }
  if (typeof repo !== 'string' || !REPO_RE.test(repo)) {
    return res.status(400).json({ ok: false, error: 'invalid repo' });
  }
  // '' (repo root) if omitted — backward-compatible with any repo shaped
  // the simple way (no monorepo subdirectory).
  const appDir = rawAppDir || '';
  if (!isSafeAppDir(appDir)) {
    return res.status(400).json({ ok: false, error: 'invalid appDir' });
  }
  // Explicit boolean, not inferred from repo shape — same "don't guess,
  // require the caller to say so" convention the main app's own
  // runValidation({ static: true }) already established. Absent/anything
  // other than the literal `true` means the existing clone->build->serve
  // path, unchanged.
  const isStatic = rawStatic === true;
  const redirectTo = typeof rawRedirectTo === 'string' ? rawRedirectTo : null;
  if (redirectTo && !REDIRECT_DOMAIN_RE.test(redirectTo)) {
    return res.status(400).json({ ok: false, error: 'invalid redirectTo' });
  }
  const noindex = rawNoindex === true;
  // The client's own domains to serve this site on (see buildSiteConfig()).
  // Same bare-domain check as redirectTo, plus: never one of our own
  // platform hostnames (a bad value could otherwise claim another site's
  // <slug>.DOMAIN_SUFFIX address), and a small cap.
  const customDomains = rawCustomDomains === undefined ? [] : rawCustomDomains;
  if (
    !Array.isArray(customDomains) ||
    customDomains.length > 10 ||
    customDomains.some(
      (d) => typeof d !== 'string' || !REDIRECT_DOMAIN_RE.test(d) || d === DOMAIN_SUFFIX || d.endsWith(`.${DOMAIN_SUFFIX}`)
    ) ||
    new Set(customDomains).size !== customDomains.length
  ) {
    return res.status(400).json({ ok: false, error: 'invalid customDomains' });
  }

  const siteDir = siteDirFor(slug);
  if (!siteDir) return res.status(400).json({ ok: false, error: 'invalid slug path' });
  const buildDir = buildDirFor(siteDir, appDir);
  if (!buildDir) return res.status(400).json({ ok: false, error: 'invalid appDir path' });

  if (inFlight.has(slug)) {
    return res.status(409).json({ ok: false, error: `deploy already in progress for ${slug}` });
  }

  const freeMb = await availableDiskMb(SITES_ROOT);
  if (freeMb !== null && freeMb < MIN_FREE_DISK_MB) {
    return res.status(507).json({ ok: false, error: `insufficient disk space: ${freeMb}MB free, need at least ${MIN_FREE_DISK_MB}MB` });
  }

  inFlight.add(slug);
  log(slug, `deploy requested (repo=${repo}, appDir=${appDir || '(repo root)'}${isStatic ? ', static' : ''}${redirectTo ? `, redirectTo=${redirectTo}` : ''}${noindex ? ', noindex' : ''}${customDomains.length ? `, customDomains=${customDomains.join(',')}` : ''})`);

  // subdomain is always computed here from the validated slug — the request
  // body's own subdomain field (if any) is ignored entirely.
  const subdomain = `${slug}.${DOMAIN_SUFFIX}`;
  const distDir = path.join(buildDir, 'dist');
  const distPrevDir = path.join(buildDir, 'dist.prev');

  await acquireBuildSlot();
  log(slug, `build slot acquired (${activeBuilds}/${MAX_CONCURRENT_BUILDS} active)`);
  try {
    await fs.mkdir(SITES_ROOT, { recursive: true });
    log(slug, 'clone/pull starting');
    await cloneOrPull(slug, repo, siteDir, distDir, distPrevDir);
    log(slug, 'clone/pull done');

    let serveDir;
    if (isStatic) {
      // No install, no build — the pushed repo IS the static site (a flat
      // export with no package.json to build in the first place). buildDir
      // is siteDir itself whenever appDir is '' (repo root), which the HTML
      // pipeline always uses — see runValidation()'s own { static: true }
      // handling in the main app.
      if (!(await fileExists(path.join(buildDir, 'index.html')))) {
        throw new Error(`static deploy: no index.html found at ${buildDir}`);
      }
      serveDir = buildDir;
      log(slug, `static passthrough — serving directly from ${serveDir}, no build step`);

      // Local-preview tooling (client-tools/ in the main app's repo,
      // shipped as .lpb/preview.js) lives in the client repo for a
      // DEVELOPER's own machine to run — never meant to be served
      // publicly. Static passthrough serves the cloned repo
      // directly (serveDir IS the repo), so this is the one spot that
      // actually needs to strip it before Caddy is ever pointed at
      // serveDir. A repo with no .lpb/ at all (not yet migrated, or an
      // older site) is an unconditional no-op — fs.rm's force:true never
      // errors on a path that doesn't exist.
      await fs.rm(path.join(serveDir, '.lpb'), { recursive: true, force: true });
    } else {
      serveDir = await buildSite(slug, siteDir, buildDir, distDir, distPrevDir);
    }

    // Common-chrome Phase 1: re-fill each page's lpb-head/header/footer
    // marker region from partials/*.html in the just-cloned repo — static
    // deploys only (a built/bundled site has no raw per-page HTML left to
    // stamp). No-ops cleanly (old behavior, byte-identical) when the repo
    // has no partials/ directory at all. Never commits anything back to
    // git; runs strictly before the Caddy config write below, and never
    // touches redirectTo/noindex, which stay entirely in buildSiteConfig().
    if (isStatic) {
      const stampResult = await stampPartials(serveDir, (msg) => log(slug, msg));
      log(
        slug,
        stampResult.skipped
          ? `partials stamping skipped (${stampResult.reason})`
          : `partials stamping: ${stampResult.stamped}/${stampResult.pagesChecked} page(s) updated from partials/`
      );
    }

    await fs.mkdir(CADDY_SITES_DIR, { recursive: true });
    log(slug, 'writing caddy config and reloading');
    await writeSiteConfigAndReload(slug, buildSiteConfig({ slug, subdomain, distDir: serveDir, static: isStatic, redirectTo, noindex, customDomains }));
    log(slug, `deploy succeeded, live at https://${subdomain}`);

    res.json({ ok: true, liveUrl: `https://${subdomain}` });
  } catch (err) {
    console.error(`[deploy:${slug}] failed: ${err.message}`);
    res.status(500).json({ ok: false, error: err.message });
  } finally {
    releaseBuildSlot();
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

  const { slug, appDir: rawAppDir } = req.body || {};
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) {
    return res.status(400).json({ ok: false, error: 'invalid slug' });
  }
  // Must match whatever appDir the original /deploy for this slug used —
  // this service doesn't persist it itself (the main app is the source of
  // truth, storing it on landingpage_projects.app_dir), so the caller has to supply
  // it again here.
  const appDir = rawAppDir || '';
  if (!isSafeAppDir(appDir)) {
    return res.status(400).json({ ok: false, error: 'invalid appDir' });
  }

  const siteDir = siteDirFor(slug);
  if (!siteDir) return res.status(400).json({ ok: false, error: 'invalid slug path' });
  const buildDir = buildDirFor(siteDir, appDir);
  if (!buildDir) return res.status(400).json({ ok: false, error: 'invalid appDir path' });

  if (inFlight.has(slug)) {
    return res.status(409).json({ ok: false, error: `deploy already in progress for ${slug}` });
  }

  const distDir = path.join(buildDir, 'dist');
  const distPrevDir = path.join(buildDir, 'dist.prev');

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
