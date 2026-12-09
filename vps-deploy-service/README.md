# VPS Deploy Service

A small, standalone Express service that runs on the production VPS (alongside `replit-mcp-bridge`, see the main repo's `CLAUDE.md` §5) and does the actual work of taking a generated site's GitHub repo live: clone/pull, install + build (package manager auto-detected — see "Package manager detection" below), write a Caddy site config, hot-reload Caddy.

**This is not part of the `landing_page_builder` app.** The main app's `server/lib/deploy.js` (`vps_service` provider) is the only intended caller — it `POST`s to this service's `/deploy` endpoint, reached over HTTPS through a Caddy reverse-proxy vhost (see "Fronting this service with Caddy" below), never directly. This folder is deployed to the VPS on its own, separately from the main app.

## Prerequisites on the VPS

- Node.js 18+
- [Caddy](https://caddyserver.com/) already installed and running, with its **admin API** enabled and bound to `127.0.0.1:2019` (Caddy's default — no extra config needed unless you've already customized it, in which case make sure it stays loopback-only).
- A wildcard DNS record, `*.b2botix.ai` → this VPS's IP, set up with your DNS provider (one-time, outside this service's scope).
- A GitHub fine-grained personal access token, **scoped read-only (`Contents: read`) to the org's repos, and nothing else** — see "GitHub token" below.
- **`pnpm` available, via `sudo corepack enable`** (one-time, run as root/sudo) — required for any repo pushed as a pnpm workspace (see "Package manager detection" below). Corepack ships with Node 16.9+, so nothing extra to install; enabling it puts a real `pnpm` shim on `PATH`, exactly as if it were installed globally. Yarn workspaces are also detected and would need `yarn` on `PATH` the same way, but this hasn't come up in practice yet — corepack covers that too (`corepack enable` enables both `pnpm` and `yarn` shims by default).

## Fronting this service with Caddy (HTTPS)

This service binds to `127.0.0.1:4500` **only** (see `server.js`'s `app.listen` call) — it is never exposed directly, and port 4500 should never be reachable from outside the VPS. The main app reaches it over HTTPS through a Caddy reverse-proxy vhost, the same pattern used for `replit-mcp-bridge` (main repo `CLAUDE.md` §5).

Add to the main `/etc/caddy/Caddyfile` (**not** the per-site `sites/` directory — this is a one-time, manually-managed entry for the service itself, not something `server.js` ever writes):

```caddyfile
deploy.b2botix.ai {
    reverse_proxy 127.0.0.1:4500
}
```

Set `DEPLOY_SERVICE_URL=https://deploy.b2botix.ai` in the main app's **own** `server/.env` (not this service's `.env`). If a firewall (ufw/iptables) is in use on the VPS, explicitly confirm no rule opens port 4500 externally — binding to `127.0.0.1` already prevents this at the OS level regardless, but a second layer doesn't hurt.

## TLS: HTTP-01 today, wildcard DNS-01 later

**Today**, each `<slug>.b2botix.ai` gets its own certificate, issued automatically by Caddy via HTTP-01 the first time it's requested — no DNS plugin needed, works out of the box. This is what's in use because **Hostinger DNS (the current DNS provider for `b2botix.ai`) has no Caddy DNS plugin**, so DNS-01/wildcard issuance isn't available yet.

**The catch**: Let's Encrypt rate-limits HTTP-01 issuance to roughly **50 new certificates per registered domain per week**. Onboarding more than ~50 new client subdomains in the same week will start silently failing certificate issuance for the overflow — Caddy retries in the background, but new sites won't get HTTPS until the limit window rolls over. Watch for this as volume grows; it's the reason the TLS mechanism below is built to be swappable rather than hardcoded.

**First-request delay**: a brand-new subdomain's certificate is issued *on-demand*, on its first HTTPS request — not in advance, and not as part of this service's own `/deploy` response. That means the very first load of a new site (and the main app's own immediate live-check right after deploying) can see a few seconds' delay, or a transient TLS/connection error, while Caddy completes the ACME HTTP-01 round-trip. The main app's `runDeployment()` (`server/lib/deploy.js`) already accounts for this: it uses a wider retry budget (6 tries over ~60s, vs. the normal 3 tries/~30s) specifically for a project's first deploy, detected by checking whether `landingpage_projects.live_url` was already set before this deploy — a redeploy of an existing subdomain already has a valid cert, so it keeps the tighter budget. `vps-deploy-service`'s own `/rollback` reachability check (see "Rollback" below) doesn't need this widened budget at all, since rollback only ever targets a subdomain that was already live before.

**How this is generated**: `caddyConfig.js` is the single seam that knows how a site's Caddy config (and therefore its TLS mechanism) is shaped. `server.js` never generates Caddy config text itself — it only calls `buildSiteConfig({ slug, subdomain, distDir })` and writes whatever comes back. Today, with `CADDY_TLS_MODE=http01` (the default), that's a standalone site block per subdomain:

```caddyfile
acme-corp-x7f2.b2botix.ai {
	root * /var/www/sites/acme-corp-x7f2/dist
	file_server
	encode gzip
}
```

### ⚠️ Production TLS migration: HTTP-01 → wildcard DNS-01

Do this before onboarding volume gets anywhere near the ~50/week HTTP-01 ceiling above.

1. Move `b2botix.ai`'s DNS to a provider Caddy has a plugin for — **Cloudflare** is the most common choice and the one referenced below; swap for whichever you actually pick.
2. Rebuild Caddy with that provider's DNS plugin: `xcaddy build --with github.com/caddy-dns/cloudflare`, replacing the system's `caddy` binary.
3. Create a scoped API token (Cloudflare: Zone → DNS → Edit, restricted to the `b2botix.ai` zone only — nothing broader) and make it available to the `caddy` systemd service's environment, e.g. `CF_API_TOKEN=...`.
4. Restructure the main Caddyfile from N independent site blocks to **one** wildcard block wrapping all of them:
   ```caddyfile
   {
       admin 127.0.0.1:2019
   }

   *.b2botix.ai {
       tls {
           dns cloudflare {env.CF_API_TOKEN}
       }
       import /etc/caddy/sites/*.caddy
   }
   ```
5. Implement `wildcardSiteConfig()` in `caddyConfig.js` — it currently throws `not implemented`. It needs to return an `@<slug> host <subdomain>` matcher + `handle` fragment (meant to be imported *inside* the wildcard block above), not a standalone site block like the `http01` generator returns today.
6. Set `CADDY_TLS_MODE=wildcard` in this service's `.env`, restart Caddy, restart this service, then trigger one deploy to confirm the new shape reloads cleanly.

**Nothing else changes.** The deploy trigger, build pipeline, rollback, health check, and every other part of `server.js` are unaware of which TLS mode is active — that's the entire point of isolating this behind `caddyConfig.js`.

## Folder structure on the VPS

```
/opt/vps-deploy-service/        # this folder, deployed here
├── package.json
├── server.js
├── caddyConfig.js              # the TLS seam — see above
├── caddyReload.js              # writing a per-site snippet + reloading Caddy, with restore-on-failure — see "Atomic config commits" below
├── distSnapshot.js             # dist/dist.prev snapshot, restore-on-build-failure, crash-recovery helpers, and detectServeDir() — see "Rollback", "Idempotent deploys", and "Package manager detection" below
├── .env                        # real credentials, not committed — see below
└── vps-deploy-service.service  # copy to /etc/systemd/system/

/var/www/sites/<slug>/          # each generated site's full repo, cloned here (git operations always target this level)
├── dist/                       # the raw build output — directly here for a simple repo, or nested at <appDir>/dist for a monorepo (see the API section's `appDir`). Caddy actually serves whichever directory detectServeDir() finds index.html in: dist/ itself, or dist/public/ for Replit's full-stack template default — see "Package manager detection" below
└── dist.prev/                  # snapshot of the last build before the most recent one, same location as dist/ — see "Rollback" below

/etc/caddy/
├── Caddyfile                   # the main config — must `import` the line below
└── sites/
    └── <slug>.caddy            # one snippet per site, written by this service via caddyConfig.js
```

## Caddy setup (per-site config)

Your main `/etc/caddy/Caddyfile` needs an `import` line pointing at the per-site directory (this is in addition to, and separate from, the `deploy.b2botix.ai` reverse-proxy vhost above):

```caddyfile
{
    admin 127.0.0.1:2019
}

import /etc/caddy/sites/*.caddy
```

Every deploy writes/overwrites `/etc/caddy/sites/<slug>.caddy` via `caddyConfig.js`, then reloads by `POST`ing the *entire* main Caddyfile's current contents to `http://127.0.0.1:2019/load` with `Content-Type: text/caddyfile`. Caddy re-adapts the whole file (imports included) and hot-swaps to it — no `systemctl reload`, no sudo, no root.

**Why the admin API instead of `systemctl reload caddy`:** a deploy service that never needs root or sudo has a fundamentally smaller blast radius than one with a `NOPASSWD` sudo rule, even a narrowly-scoped one. This is the default and recommended approach.

**Sudoers fallback (not implemented by default)** — if you'd rather not rely on the admin API for some reason, the alternative is a dedicated sudoers rule:
```
deploy-svc ALL=(root) NOPASSWD: /usr/bin/systemctl reload caddy
```
in a file under `/etc/sudoers.d/`, plus changing `reloadCaddy()` in `server.js` to shell out to `sudo systemctl reload caddy` instead of calling the admin API. This is documented here as an option, not built — the code as shipped uses the admin API.

## Custom domains as explicit blocks (`customDomains`)

`POST /deploy` accepts an optional `customDomains` array of bare domains (max 10; a `DOMAIN_SUFFIX` host is rejected). They are written into the same `<slug>.caddy` snippet as explicit site blocks serving the site's files, so Caddy obtains their certificates through normal automatic HTTPS — no on-demand `ask` and no catch-all needed. A `www.<x>` entry whose `<x>` is also listed becomes a redirect to `<x>`. Omitting the field produces exactly the same snippet as before. This is how the RevenueOS instance serves custom domains; the on-demand setup described below remains the old builder's.

## Custom domains (Part 2 of 4 — see the main repo's CLAUDE.md §15)

**This is a one-time, manually-managed addition to the main Caddyfile — nothing in this service writes or reloads these files.** Two new snippet files live alongside this README (`custom-domains-global.caddy`, `custom-domains.caddy`) — copy them to the VPS and wire them in as follows, then validate before reloading:

1. Copy both files to `/etc/caddy/`:
   ```sh
   cp custom-domains-global.caddy /etc/caddy/custom-domains-global.caddy
   cp custom-domains.caddy /etc/caddy/custom-domains.caddy
   ```
2. Add ONE line inside your **existing** global options block (do not add a second `{ ... }` block — Caddy allows exactly one):
   ```caddyfile
   {
       admin 127.0.0.1:2019
       import /etc/caddy/custom-domains-global.caddy
   }
   ```
3. Add ONE line at the Caddyfile's top level, alongside the existing per-site import:
   ```caddyfile
   import /etc/caddy/sites/*.caddy
   import /etc/caddy/custom-domains.caddy
   ```
4. Create the symlink-mapping directory (owned by whichever OS user the main `landing_page_builder` app's own Node process runs as — that process is what creates/removes symlinks here, not this deploy service):
   ```sh
   mkdir -p /var/www/custom-domains
   ```
5. **Validate before reloading** — this changes production TLS/routing for every existing site, so confirm the merged config actually parses first:
   ```sh
   caddy validate --config /etc/caddy/Caddyfile
   ```
6. Only then reload (`systemctl reload caddy`, or `POST` the file to the admin API's `/load` exactly as `reloadCaddy()` above already does) — this is the **one and only** reload this whole feature ever needs. Every custom domain added, verified, activated, or removed after this point needs **zero** further Caddy config changes or reloads — see `custom-domains.caddy`'s own comments for exactly why (on-demand TLS handles new certificates automatically; the file-serving root re-resolves a Host-named symlink on every request, which the main app's `server/lib/customDomainMapping.js` creates/removes directly on disk).

See CLAUDE.md §15 for the full design (why this mechanism, how the mapping updates without a reload, and how it's scoped to never affect `*.b2botix.ai`, `deploy.b2botix.ai`, or this app's own studio vhost).

## Dedicated non-root user

Run this service as its own OS user, scoped to exactly the two directories it needs to write:

```bash
useradd --system --home /opt/vps-deploy-service --shell /usr/sbin/nologin deploy-svc

mkdir -p /var/www/sites /etc/caddy/sites /opt/vps-deploy-service
chown -R deploy-svc:deploy-svc /var/www/sites /etc/caddy/sites /opt/vps-deploy-service
```

Nothing else on the box should be writable by `deploy-svc`, and it should have no sudo rights (see above).

## GitHub token

`VPS_GITHUB_TOKEN` **must be a fine-grained personal access token scoped to `Contents: read` only, on the specific org/repos this service needs to clone — never a token with write/push access.** This is deliberately a *different* token from the main app's `GITHUB_TOKEN` (which needs push access, to create/push repos) — the box that only ever clones should never hold a token that could push or modify anything. If this token leaks, the blast radius is "someone can read private repos," not "someone can push to them."

The token is never written to disk: `server.js` authenticates each `git clone`/`fetch` via a per-invocation `-c http.extraheader="AUTHORIZATION: basic <base64>"` override, not a tokenized remote URL — so it never ends up sitting in a working directory's `.git/config` at rest.

## Environment variables

Copy `.env.example` to `.env` in this folder and fill in:

| Variable | Purpose | Required? |
|---|---|---|
| `PORT` | Port this service listens on (loopback only, see above) | no — defaults to `4500` |
| `DEPLOY_SERVICE_TOKEN` | Bearer token the main app must send (`Authorization: Bearer <token>`). Generate with `openssl rand -hex 32`. Must match `DEPLOY_SERVICE_TOKEN` in the main app's `server/.env` | yes |
| `VPS_GITHUB_TOKEN` | Read-only GitHub token, see above | yes |
| `SITES_ROOT` | Where sites are cloned/built | no — defaults to `/var/www/sites` |
| `CADDY_SITES_DIR` | Where per-site Caddy snippets are written | no — defaults to `/etc/caddy/sites` |
| `CADDY_MAIN_CONFIG` | The actual Caddyfile Caddy was started with | no — defaults to `/etc/caddy/Caddyfile` |
| `CADDY_ADMIN_URL` | Caddy's admin API — must stay loopback-only, never expose externally | no — defaults to `http://127.0.0.1:2019` |
| `DOMAIN_SUFFIX` | Subdomains are always `<slug>.<DOMAIN_SUFFIX>`, computed server-side | no — defaults to `b2botix.ai` |
| `ALLOWED_GITHUB_ORG` | Only `<this>/<repo>` can be deployed — rejects anything else before touching the filesystem | no — defaults to `motm-websites` |
| `CADDY_TLS_MODE` | `http01` (default, implemented) or `wildcard` (not implemented yet — throws). See "TLS" above | no — defaults to `http01` |
| `MAX_CONCURRENT_BUILDS` | Caps simultaneous clone+install+build work across all projects. See "Reliability at scale" below | no — defaults to `2` |
| `MIN_FREE_DISK_MB` | `/deploy` refuses cleanly (`507`) below this much free space on `SITES_ROOT`, rather than starting a build likely to fail partway | no — defaults to `1024` (1GB) |

## Reliability at scale

Three things a single-VPS deploy service hits well before "hundreds of client sites" becomes thousands:

- **Build concurrency is capped globally, not just per-project.** The per-slug `inFlight` lock (see the API section below) only stops the *same* project's deploys from racing each other — nothing else previously stopped twenty *different* projects from all running `npm install`/`npm run build` at once and starving the box's CPU/RAM. `MAX_CONCURRENT_BUILDS` (default 2) caps this globally; requests beyond the cap simply wait for a free slot (logged as `build slot acquired (N/M active)`) rather than being rejected, consistent with `/deploy` already being a single synchronous call the main app awaits.
- **Clones are shallow (`--depth 1`) and `node_modules`/the package-manager cache or store is removed after every successful build.** Only `dist/` is ever served — full git history and a persisted `node_modules` per site were pure disk cost across hundreds of sites' worth of repeated redeploys, for zero benefit. A future deploy just reinstalls; every supported package manager's install is itself idempotent, so this costs nothing beyond the reinstall time.
- **A disk-space check runs before every deploy starts** (`df -Pk` against `SITES_ROOT`, portable/POSIX-standard — no new dependency). Below `MIN_FREE_DISK_MB`, `/deploy` returns `507` immediately rather than starting a clone/build likely to fail (or corrupt something) partway through from running out of room. If `df` itself fails for some reason, the check is skipped (treated as "unknown," not "no space") rather than blocking every deploy on a monitoring tool's own failure.

## Package manager detection

`detectPackageManager()` checks the **repo root** (never the app subdirectory) for `pnpm-lock.yaml`/`pnpm-workspace.yaml` → `pnpm`, else `yarn.lock` → `yarn`, else defaults to `npm`. This isn't cosmetic: a real deploy hit `npm error code EUNSUPPORTEDPROTOCOL` / `Unsupported URL Type "catalog:"` because the Replit Agent's pnpm-workspace repos use pnpm's `catalog:` version protocol in the app's `package.json`, which plain `npm install` cannot parse at all — it has to never run against that kind of repo in the first place.

- **pnpm/yarn workspaces install at the repo root, not the app directory.** A workspace install run from a nested package directory can't see `pnpm-workspace.yaml`/the root lockfile and fails outright — `pnpm install`/`yarn install` run with `cwd` at `siteDir` (the cloned repo root). The build itself (`<pm> run build`) still runs with `cwd` at `buildDir` (the app's own directory, from `appDir`), same as npm always has, so `dist/` lands in the expected place either way.
- **Plain npm is unaffected** — no repo has needed npm to install at the workspace root, so that path is exactly what it was before this change: install and build both run directly in `buildDir`.
- **pnpm needs `pnpm` on `PATH`** (see "Prerequisites" above — `sudo corepack enable`, one-time). **Deliberately no pre-flight "is it installed" check** — an earlier version had one (a plain `<pm> --version` via `execFile`), and it produced a false negative in production: it ran before the `HOME` override below was constructed, so it inherited the deploy-svc process's own default (unwritable) `HOME`, and corepack's `pnpm` shim — which needs to resolve/cache the pinned pnpm version under `HOME` — threw for a cache/permission reason unrelated to whether `pnpm` was actually on `PATH`. If pnpm/yarn truly isn't available, the real install command now just fails with its own real error (surfaced as-is in the `500` response) instead of a pre-check that can disagree with reality.
- **Isolation carries over per package manager**: `HOME` is pointed at wherever the install actually runs (the workspace root for pnpm/yarn, `buildDir` for npm) for the same EACCES-avoidance reason described below; pnpm additionally gets an explicit `--store-dir` (its store path isn't guaranteed to follow `HOME` alone) and yarn gets `--cache-folder`, both scoped under the same directory and removed in the post-build cleanup alongside `node_modules`.
- **pnpm's install runs with `--config.dangerously-allow-all-builds=true`.** pnpm 10+ blocks dependency build/postinstall scripts by default and exits non-zero (`ERR_PNPM_IGNORED_BUILDS`) unless each one is explicitly approved — a real deploy hit this against `esbuild` specifically, whose postinstall script downloads/builds the native binary Vite's own build actually needs. Ignoring the non-zero exit instead of allowing the builds would have left a half-functional install (esbuild present on disk but never built), so this allows the builds rather than silencing the check.

Command failures (from any package manager, or `git`) capture **both** stdout and stderr (`formatCommandError()`), not stderr alone — a real failure once surfaced as nothing but a bare "Command failed" in the DB because the actual diagnostic (pnpm's `ERR_PNPM_IGNORED_BUILDS` detail) had gone to stdout, which the old wrapper never looked at. Capped at 4000 characters, keeping the *end* of the combined output (where the actual error/summary usually is for these tools, not the start).

**A fixed set of Replit-injected env vars are always defaulted in the build env, for every package manager**: `PORT=5000`, `BASE_PATH=/`, `VITE_BASE_PATH=/`, `NODE_ENV=production`, `HOST=0.0.0.0`. The Agent's generated `vite.config.ts` reads several of these at config-load time and throws if any is absent — Replit's own runtime always sets them, this VPS build never did (real builds failed on `PORT` first, then `BASE_PATH`, one at a time). This is a static `vite build`, not `vite serve` — the actual values are irrelevant to the output, they only need to exist so the config doesn't throw. Defaults, not forces (`process.env` is spread *after* these, so a legitimately-set value on the host still wins) — and necessarily an incomplete list, since it can only cover vars already seen failing in practice. If a build throws for one not covered here, the improved error capture above surfaces the exact missing-var name in `deploy_result.detail`, so it's a one-line addition here rather than a guessing game. The real, durable fix is `CREATE_PROMPT` itself not hard-requiring these (see the main repo's `CLAUDE.md` §12 TODO) — this list is a stopgap for sites already generated before that's addressed.

## Serve directory detection

Caddy's root is **not** always `dist/` itself — `detectServeDir()` (`distSnapshot.js`, exported alongside `pathExists`/`fileExists` for the same testability reason, see below) finds wherever `index.html` actually landed inside the raw build output, after `buildSite()` finishes. This exists because a real deploy built successfully (`dist/` was produced) but 404'd everywhere: the Agent's `vite.config.ts` had `build.outDir` set to `dist/public` — Replit's full-stack project template default, since its own server serves static assets from there — leaving `dist/` itself with only a `public/` subfolder and no `index.html`, while Caddy's root was still pointed at plain `dist/`.

Checked in order: `dist/public/index.html` first (the specific case above), then `dist/index.html` (Vite's plain default), then a bounded breadth-first scan under `dist/` for the shallowest `index.html` anywhere else — deliberately not hardcoded to the name `public`, since some other, not-yet-seen build config could nest it under a different subdirectory entirely. If no `index.html` is found anywhere, the build fails loudly with a clear message rather than pointing Caddy at a directory that would just 404. `buildSite()` returns the detected directory; the caller passes it (not the raw `dist/`) to `buildSiteConfig()`. `/rollback` needs no equivalent logic — it swaps the *entire* `dist/`/`dist.prev/` tree (including whichever subfolder shape it has) back in and reuses the existing Caddy config as-is, which stays valid since the restored snapshot has the same shape the config was originally written for.

Five scenarios (plain `dist/` root, Replit's `dist/public/`, a generic non-`public` nested case, no `index.html` anywhere, and both `dist/index.html` and `dist/public/index.html` existing at once) are unit-verified directly against `detectServeDir()` — see the main repo's development history for the test script; not checked into this repo, consistent with `distSnapshot.js`'s other tests.

## Install and run under systemd

```bash
cd /opt/vps-deploy-service
npm install --omit=dev
cp vps-deploy-service.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable vps-deploy-service
systemctl start vps-deploy-service
systemctl status vps-deploy-service
journalctl -u vps-deploy-service -f
```

`curl http://127.0.0.1:4500/health` → `{"ok":true,"caddyAdmin":true,"diskFreeMb":48213}` when healthy, `503` with `ok:false` if either check fails. Unlike a static `{ok:true}`, this actually confirms the two things most likely to make the *next* deploy fail even though the process itself is up: Caddy's admin API being reachable (deploys can't reload without it) and free disk space (deploys can't build without it). This endpoint is public (no auth), matching the same convention as `replit-mcp-bridge`'s own `/api/health` — but it's still only reachable on loopback/through the `deploy.b2botix.ai` vhost, same as everything else this service serves.

Every deploy/rollback logs `[deploy:<slug>] ...` lines to stdout, captured by journald, at request start, before/after each major step (clone/pull, install, build, writing the Caddy config — the install/build log lines name the detected package manager and the directory each ran in), and on success or failure — filter with `journalctl -u vps-deploy-service | grep '\[deploy:<slug>\]'` to follow one project's full history.

`MemoryMax`/`CPUQuota` are set in `vps-deploy-service.service` as a floor against one runaway build (a bad script, a huge bundle) starving the whole box, including Caddy itself and every other site's uptime — the shipped values (`2G`/`200%`) are starting defaults, not tuned to any particular VPS's actual specs; adjust them to the real box before relying on them.

## API

**`POST /deploy`** — `Authorization: Bearer <DEPLOY_SERVICE_TOKEN>`, JSON body `{ "repo": "<org>/<repo>", "slug": "<project-id>", "appDir": "<optional relative path>" }`. (A `subdomain` field, if sent, is ignored — always recomputed server-side from `slug`.) Rate-limited to 10 requests/minute.

`appDir` defaults to `""` (repo root) if omitted — fully backward-compatible with a repo shaped the simple way. Set it when the repo is a monorepo and the real Vite site lives in a subdirectory (e.g. `"artifacts/acme-corp"` — the main app detects this structurally, see `CLAUDE.md` §7, and passes it along automatically). Only `npm install`/`npm run build`/`dist` serving move into that subdirectory — `git clone`/`fetch`/`reset` still always operate on the whole repo. Validated strictly (`isSafeAppDir()`): no leading/trailing slash, no `.`/`..` segments, safe charset only — rejected with `400 { "ok": false, "error": "invalid appDir" }` before touching any filesystem path.

- `200 { "ok": true, "liveUrl": "https://<slug>.b2botix.ai" }`
- `400 { "ok": false, "error": "invalid slug" }` / `"invalid repo"` / `"invalid appDir"` / `"invalid appDir path"` / `"invalid request"` — malformed input, rejected before touching the filesystem or any command.
- `401 { "ok": false, "error": "unauthorized" }` — missing/wrong bearer token.
- `409 { "ok": false, "error": "deploy already in progress for <slug>" }` — a deploy (or rollback) for this same project is already running; concurrent requests for the same project would otherwise race on the same working directory.
- `429` — rate limit exceeded.
- `500 { "ok": false, "error": "<message>" }` — something in the clone/build/config/reload chain failed; the message names the failing step. If the failure happened during the build itself, the previously-live `dist/` is automatically restored first — a failed build never leaves the site broken or missing, see "Rollback" below.
- `507 { "ok": false, "error": "insufficient disk space: ..." }` — less than `MIN_FREE_DISK_MB` free on `SITES_ROOT`; rejected before touching git/npm at all. See "Reliability at scale" above.

A request that passes validation but has to wait for a free build slot (see `MAX_CONCURRENT_BUILDS`, "Reliability at scale" above) simply takes longer to respond — it isn't rejected or queued as a separate status.

**`POST /rollback`** — same auth, JSON body `{ "slug": "<project-id>", "appDir": "<optional, must match the original /deploy>" }`. Restores whatever was in `dist.prev/` back into `dist/`, reloads Caddy, and — unlike `/deploy` — verifies the result is actually reachable itself before reporting success (see "Rollback verifies itself" below). Same rate limit as `/deploy`.

This service doesn't persist `appDir` itself (the main app is the source of truth, storing it on `landingpage_projects.app_dir`) — a caller rolling back a monorepo-shaped deploy must resupply the same `appDir` it used originally, or `/rollback` will look for `dist`/`dist.prev` in the wrong place.

- `200 { "ok": true, "liveUrl": "https://<slug>.b2botix.ai" }`
- `400`/`401`/`409`/`429` — same meanings as `/deploy`.
- `404 { "ok": false, "error": "no previous build found for <slug>" }` — no `dist.prev/` exists yet (e.g. this project has never had a second deploy).
- `500 { "ok": false, "error": "rolled back but <url> did not respond OK after retries" }` — the file swap and Caddy reload both succeeded, but the restored `dist.prev/` content still didn't serve correctly. `dist/` has already been swapped back to the previous build at this point regardless of this response — only the *verification* failed, not the restore itself.

### Rollback / build-failure safety

Before every build, if the project already has a `dist/` from a previous deploy, it's snapshotted to `dist.prev/` (`distSnapshot.js`'s `withDistSnapshot()`). Two things follow from that:

- **A build that fails (or produces no `dist/`) automatically restores `dist.prev/` back over `dist/`** before returning its error — the currently-live site is never left broken or missing just because a new build failed partway through (this matters because most build tools, including Vite's default config, empty the output directory at the *start* of a build, before anything new is written). Verified directly: a standalone test simulates a build that empties `dist/` and then throws, and confirms the pre-build content is restored byte-for-byte afterward.
- **A build that succeeds and goes live, but turns out to be functionally broken**, can be manually reverted with `POST /rollback` at any time afterward — it swaps `dist.prev/` back in, independent of whether the most recent deploy technically "succeeded."

Only one level of history is kept (`dist.prev/`, not a full release log) — this is a safety net for "the last deploy broke something," not a general-purpose release-history/rollback-to-any-version system (see "Known limitations" below).

### Rollback verifies itself

`/deploy`'s success is double-checked externally, by the main app's own `checkLive()` immediately after a successful response (`server/lib/deploy.js`). `/rollback` has no such external caller checking its work, so it does the equivalent check internally, right before responding: after swapping the files and reloading Caddy, it `fetch`es the resulting `liveUrl` (3 tries, 5s apart) and only returns `ok: true` if that succeeds. This uses a fixed, modest budget rather than the wider first-deploy-aware one described above — a rollback's subdomain was already live before, so its certificate already exists and there's no HTTP-01 provisioning delay to tolerate.

### Idempotent deploys — recovering from a crash mid-deploy

If a previous deploy for a project died partway through (process crash, VPS restart), a later deploy for the same `slug` must not trip over whatever state that left behind. `cloneOrPull()` handles this: before deciding whether to `fetch`+`reset` an existing clone, it runs a cheap `git status` health check. If that fails (or `.git` doesn't exist at all — e.g. a dead deploy that never got past `mkdir`), the whole working directory is wiped and re-cloned from scratch via `distSnapshot.js`'s `withRescuedDist()`, which temporarily relocates `dist/`/`dist.prev/` out of the way first and always restores them afterward — **including if the re-clone itself fails** (bad credentials, network error), so a failed recovery attempt can't strand those directories outside the project's folder and leave the live site with nothing. This was caught by testing the failure path directly rather than assuming it, not by inspection — the first version of this function only restored `dist/`/`dist.prev/` on the success path, which a standalone test surfaced immediately. A partially-completed `npm install` from a dead deploy isn't specially handled — npm's own install process is idempotent/resumable, so simply re-running it (which every subsequent deploy attempt does anyway) reconciles that on its own.

### Atomic config commits

Writing a new per-site Caddy snippet and reloading (`caddyReload.js`'s `writeSiteConfigAndReload()`) backs up whatever snippet previously existed (if any) before overwriting it. Caddy's own config load is atomic — an invalid new config is rejected and the previously-running config keeps serving untouched — but the snippet *file* this service just wrote would still be sitting on disk either way, and the next *unrelated* site's deploy sends the entire merged Caddyfile on its own reload, which would pick up and retry this orphaned/invalid snippet too. So on a reload failure, the previous snippet content is restored (or the file is removed entirely, if this was a first-time deploy that never had one) — the on-disk config set is kept consistent with what Caddy is actually running, never left one reload behind and poisoned for the next site.

## Security notes

- **Bearer token comparison uses `crypto.timingSafeEqual`**, not `===`, to avoid a timing side-channel. The token is never logged.
- **`repo` and `slug` are strictly validated by regex before use in any filesystem path or shell command**, and every subprocess (`git`, `npm`) runs via `execFile` with an argument array — never a shell string built from request input. There is no command-injection surface.
- **`repo` is restricted to the `ALLOWED_GITHUB_ORG` org** (default `motm-websites`) — a leaked token can't be used to make this box clone-and-serve an arbitrary unrelated repo, only ones under the org it exists to serve.
- **`subdomain` is always computed server-side from the validated `slug`**, never taken from the request body, closing a subdomain-injection path even though the main app is the only intended caller.
- **The GitHub token is read-only and separate from the main app's**, and is never persisted to disk (see "GitHub token" above).
- **This service never runs as root and never uses sudo** — Caddy reloads go through its local admin API, not a privileged shell-out (see "Caddy setup" above).
- **Bound to `127.0.0.1` only**, fronted by a Caddy HTTPS vhost — see "Fronting this service with Caddy" above. The bearer token never crosses the network in cleartext.
- **Rate limited** (`express-rate-limit`, 10 req/min on `/deploy` and `/rollback`) — a floor against a leaked token being used to hammer the service; not the primary defense, which is still the bearer token and the network-level restriction above.
- **Malformed request bodies never leak a stack trace** — a dedicated error-handling middleware catches JSON parse errors (and anything else passed to `next(err)`) and always responds with the same `{ ok: false, error }` shape. `NODE_ENV=production` is also set in the systemd unit.

### ⚠️ Known security limitation: builds run untrusted, unsandboxed code

`npm install && npm run build` executes arbitrary lifecycle scripts from the generated site's `package.json` and its entire dependency tree, **directly on this VPS host**, as the `deploy-svc` user. This is inherent to automatically building AI-generated (and Agent-modified) sites without a human reviewing the code first, and this service does **not** sandbox or containerize that build step — it only limits the blast radius by running as a non-root user with write access to exactly `/var/www/sites` and `/etc/caddy/sites`, nothing else.

**This is an accepted, not solved, risk.** As this scales to many client sites on one box, whoever is on call should know: a malicious or buggy `package.json` (a compromised dependency, a bad prompt-injected build script, etc.) executes with `deploy-svc`'s filesystem access. If that's ever unacceptable, the real fix is running the build step inside a throwaway container/VM per deploy — out of scope for this pass, but worth knowing about before this handles real client traffic.

## Known limitations / future hardening

Documented here deliberately rather than fixed silently — none of these are implemented, and none should be assumed to be:

- **The build-concurrency queue is in-memory only and does not survive a service restart.** Anything queued (not yet running) when the process restarts is simply gone — the caller's HTTP request fails rather than resuming. A persistent queue (e.g. backed by a DB row or a disk-based job file) is future work, not built here.
- **No automatic pruning of `/var/www/sites/<slug>` for deleted/retired projects.** A project removed from the main app's `landingpage_projects` table today leaves its clone, `node_modules` (if not yet cleaned up post-build), `dist/`, and `dist.prev/` on disk forever, along with its now-orphaned Caddy snippet. A future `POST /prune` (or similar) endpoint, invoked when a project is actually deleted upstream, is the right shape for this — not built here.
- **`dist.prev/` supports exactly one rollback level, not multi-level history.** Rolling back twice in a row doesn't reach two deploys ago — the second rollback has nothing new to restore from (its `dist.prev/` is whatever the first rollback already put there). A real release-history mechanism (numbered/timestamped releases, symlink-based "current" pointer) would be needed for anything beyond "undo the last deploy."
- **No per-project deploy history or audit log in the database.** Every deploy/rollback is logged to stdout (`[deploy:<slug>] ...`, captured by journald) but nothing is persisted to a queryable store — there's no "show me every deploy for project X, when, and what happened" view. The main app's `landingpage_generations` table tracks its own pipeline stages, but this service's own deploy/rollback actions aren't recorded there or anywhere else durable. Likely wanted once this is managing meaningfully many client sites, not built here.

**Explicitly out of scope, not just deferred** — these were considered and deliberately not pursued in this pass, distinct from the items above which are plausible near-term follow-ups:
- **Containerized build sandboxing** — see the "Known security limitation" section above; this is an accepted risk, not a gap awaiting a fix.
- **Multi-VPS / load balancing** — this service assumes one instance on one box; the in-memory concurrency queue and per-slug lock don't coordinate across instances and would need to if this ever changed.
- **Blue-green deployments** — `dist.prev/`-based single-level rollback (above) is the deliberately minimal alternative to a full zero-downtime release strategy.
