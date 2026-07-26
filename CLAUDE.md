# CLAUDE.md

This file is written so a brand-new session (or a developer with zero prior context) can pick up this project immediately. Read this whole file before making changes.

## 1. Project purpose

**Landing Page Builder** is an internal tool with one job: take a plain-language description of a company and turn it into a real, deployed React website, without anyone hand-writing code.

It does this by using the Anthropic API (Claude) to turn a short description into a very detailed build instruction, then handing that instruction to a **Replit MCP bridge** — a separate service that actually creates/updates a live app on Replit. This repo is the middle layer: a small UI to collect inputs, a backend that builds the right prompt and talks to Claude and the bridge, and a Supabase database that logs what happened.

**End-to-end flow:**

1. User opens the UI and chooses **New Project** or **Update Existing Project**.
2. **New Project:** user enters a company name, a prompt describing the site they want, optional free-text company data, an optional company website URL, a theme choice (Dark / Warm / Light / Default), and optional media links (video/image/logo URLs).
3. **Update Existing Project:** user picks a project from a dropdown (populated from Supabase) and enters a prompt describing the change.
4. The frontend `POST`s all of this to `POST /api/generate` as `multipart/form-data`.
5. **New-project backend logic:** if a website URL was given, the backend scrapes it server-side for context. It then asks Claude to compile everything (prompt + free-text company data + scraped text) into one structured `COMPANY_DATA` fact block, builds a `USER_PREFERENCES` instruction from the theme choice, and fills both into the `CREATE_PROMPT` template (see §8). If media links were provided, a block of `curl` download commands is appended to the end of that instruction.
6. **Update-mode backend logic:** the backend asks Claude to turn the prompt + company data into one plain-language change instruction — no scraping, no theme, no media, no template filling. Much simpler than new-project mode by design.
7. The backend sends the instruction to the Replit MCP bridge: `create_app_from_prompt` for new projects, `update_app_using_prompt` for updates. **This is the step that actually builds or changes the live app.**
8. If a new project was just created **and** media links were supplied **and** step 7 succeeded, the backend immediately makes a second bridge call — `update_app_using_prompt` again, this time with the `MEDIA_PROMPT` template — telling the freshly-created app to wire the downloaded media files into the design.
9. The backend logs the project (new mode only) and a full record of the generation to Supabase, and responds to the UI with the result: success/error status, the project's Replit ID and URL, the media-wiring outcome, any warnings (e.g. a failed scrape), and any Supabase write errors.
10. The UI renders all of that, plus a "show raw response" toggle for debugging.

That's the whole system. There is no other functionality yet — no auth, no saved-history browsing UI, no file uploads (see §11 and §12).

## 2. Tech stack and why

**Backend** — `server/`, Node.js + Express, ES modules (`"type": "module"` in `server/package.json`).
- **Express** — minimal HTTP framework; this API only has two routes, so nothing heavier is justified.
- **`@anthropic-ai/sdk`** — official Claude SDK. Used for every Claude call: compiling `COMPANY_DATA`, and building the plain update instruction.
- **`@supabase/supabase-js`** — official Supabase client, used for all reads/writes to the two tables described in §9, and for the `lpb-images` Storage bucket (§7).
- **`@google/genai`** — official Google GenAI SDK, used only by `lib/imagePipeline.js` (§7) to call Gemini for image generation.
- **`sharp`** — the standard Node image-processing library; resizes each generated image to the manifest's exact dimensions and converts it to WebP. Same tier as `cheerio` — a well-established standard library, not a custom abstraction.
- **`cheerio`** — server-side, jQuery-like HTML parsing. Used only by the website scraper — much lighter than running a real headless browser just to pull text out of a page.
- **`multer`** — parses the `multipart/form-data` request body. Still required even though there's currently no active file upload, because the request format wasn't changed when uploads were disabled (see §12) and other simple fields still arrive as form fields.
- **`cors`** — allows the Vite dev server's origin to call this API directly during development.
- **`dotenv`** — loads `server/.env`. See §4.

**Frontend** — `client/`, React + Vite + Tailwind.
- **React 18** — the UI library for *this tool's own* interface. (Note: the *websites this tool generates* also happen to use React — that is a separate, unrelated fact baked into `CREATE_PROMPT`, §8. Don't confuse the two.)
- **Vite** — dev server + build tool; proxies `/api/*` to the Express backend in dev (`client/vite.config.js`).
- **Tailwind CSS** (+ PostCSS + Autoprefixer) — utility-class styling for this tool's own, deliberately plain, functional UI.

**Root** — `concurrently` is the only root dependency; `npm run dev` from the repo root uses it to start both the backend and frontend dev servers with one command.

## 3. Full project structure

`node_modules/` (under `server/`, `client/`, and root) is auto-generated by `npm install` from each directory's `package.json` — never hand-edit or commit it (it's git-ignored). The `package-lock.json` files next to each `package.json` are also auto-generated/maintained by npm; don't hand-edit those either. This is a real git repo (`git init` was run during a cleanup pass) — `.git/` isn't listed below since it's not project content.

```
landing_page_builder/
├── .env.example              # template for server/.env — copy it, don't fill in values here
├── .gitignore                # ignores node_modules/, .env, dist/, *.log, .vscode/, .idea/
├── package.json               # root: `npm run dev` runs server+client together via concurrently
├── package-lock.json          # auto-generated
├── CLAUDE.md                  # this file
├── docs/
│   ├── SETUP.md                # zero-to-running guide for a new developer
│   ├── API.md                  # endpoint reference for all routes (generate, projects, replit-apps, generations)
│   └── PROMPTS.md               # deep dive on the CREATE_PROMPT/MEDIA_PROMPT/fill() system — read before editing prompts
├── supabase/
│   └── schema.sql               # full schema, idempotent — see §9 for how to run it
├── server/
│   ├── package.json             # backend dependencies + `npm run dev` (node --watch index.js)
│   ├── package-lock.json        # auto-generated
│   ├── .env                     # REAL CREDENTIALS — never delete or modify, see §4
│   ├── env.js                   # loads server/.env, validates required vars, exits with a clear error if any are missing
│   ├── index.js                 # express app setup + listen (imports env.js first, before anything else — see the comment in that file)
│   ├── lib/
│   │   ├── supabase.js           # Supabase client — shared by every route file
│   │   ├── mcpBridge.js          # callBridgeTool()/findReplId()/fetchImageManifest() — shared by generate.js, replitApps.js, buildPoller.js
│   │   ├── slug.js                # makeProjectId() — shared by generate.js and replitApps.js
│   │   ├── stages.js              # STAGES list + setStage() — shared by generate.js, buildPoller.js, generations.js (see §7)
│   │   ├── buildPoller.js         # startBuildPoll()/cancelBuildPoll()/resumeInterruptedPolls()/storeImageManifest() — see §7
│   │   ├── imagePipeline.js       # generateAndInjectImages() — Gemini + sharp + Supabase Storage; one caller (buildPoller.js), split out anyway, see §10
│   │   ├── githubSync.js          # runGithubSync() — creates/pushes the GitHub repo via a swappable export provider; shared by imagePipeline.js and buildPoller.js, see §7
│   │   ├── validate.js            # runValidation() — validates the pushed repo from GitHub; one caller (githubSync.js), split out anyway, see §10
│   │   └── deploy.js              # runDeployment() — deploys the validated repo via a swappable provider, verifies it's actually reachable; one caller (validate.js), split out anyway, see §10
│   ├── prompts/
│   │   └── masterPrompt.js       # exports CREATE_PROMPT, MEDIA_PROMPT, fill() — see §8 and docs/PROMPTS.md
│   └── routes/
│       ├── projects.js           # GET /api/projects — lists projects for the update-mode dropdown
│       ├── generate.js           # POST /api/generate — the entire generation pipeline (see §6, §7)
│       ├── replitApps.js         # GET /api/replit-apps + POST /api/replit-apps/import — sync/import apps from Replit (see §6)
│       └── generations.js        # GET /api/generations(/:id) + POST /api/generations/:id/complete — stage progress + manual override (see §7)
├── client/
    ├── package.json              # frontend dependencies + `npm run dev` / `build` / `preview`
    ├── package-lock.json         # auto-generated
    ├── vite.config.js            # dev server config + /api proxy to the backend
    ├── tailwind.config.js
    ├── postcss.config.js
    ├── index.html                 # Vite entry HTML
    └── src/
        ├── main.jsx                # React root render, nothing else
        ├── App.jsx                 # the entire UI in one file: mode toggle, "Sync from Replit" (update mode), form (new-mode-only website URL / theme / media links section), result panel, build-progress panel (polls every 5s, "Mark as complete" fallback, expandable image-manifest list, generated-image count + thumbnails, GitHub repo link, validation pass/fail with failed checks, prominent live URL once deployed), and the fetch() helpers (no separate api.js — they're only used here)
        └── index.css                # Tailwind directives only
└── vps-deploy-service/              # standalone service, NOT part of this app's runtime — deployed separately onto the VPS, see §7 and its own README.md
    ├── package.json
    ├── server.js
    ├── caddyConfig.js               # the TLS seam
    ├── caddyReload.js               # per-site config write + Caddy reload, with restore-on-failure — testable in isolation
    ├── distSnapshot.js              # dist/dist.prev snapshot, build-failure restore, and crash-recovery helpers — testable in isolation
    ├── .env.example
    ├── vps-deploy-service.service   # systemd unit
    └── README.md
```

## 4. Environment variables

All of these live in **`server/.env`** (not the repo root). `server/env.js` loads that file by its absolute path — so it works no matter what directory the process is started from — and checks every required var is present, exiting with a clear message naming exactly which ones are missing if not.

| Variable | Purpose | Required? |
|---|---|---|
| `ANTHROPIC_API_KEY` | Claude API key, used by every `callClaude()` call | yes |
| `MCP_BRIDGE_URL` | Base URL of the MCP bridge — `https://replit-bridge.b2botix.ai` in production (no path — `server/routes/generate.js` appends `/api/tools/call` itself) | yes |
| `MCP_BRIDGE_TOKEN` | Bearer token sent in the bridge's `Authorization` header — matches `BRIDGE_API_KEY` on the VPS side (see §5) | yes |
| `SUPABASE_URL` | Supabase project URL | yes |
| `SUPABASE_KEY` | Supabase API key — **the service_role key**, not the anon key (see §9) | yes |
| `GITHUB_TOKEN` | Fine-grained GitHub personal access token, scoped to the `motm-websites` org only (repo create + push access; nothing broader). Used by `lib/githubSync.js` for repo creation, the push instruction's tokenized remote URL, and the commit-polling check | yes — required, not graceful-skip like Gemini below: a build that finishes without reaching GitHub isn't a degraded success, it's a broken handoff, so the server refuses to boot rather than let a generation strand in Replit at the `github_sync` stage |
| `GITHUB_ORG` | The GitHub org repos are created under (`motm-websites`) | yes |
| `PORT` | Port the Express server listens on | no — defaults to `3001` |
| `BUILD_POLL_INTERVAL_MS` | How often the build-completion poller calls `ask_question` (see §7) | no — defaults to `30000` (30s) |
| `BUILD_POLL_TIMEOUT_MS` | How long the poller keeps trying before marking a build `failed` (see §7) | no — defaults to `1200000` (20 min) |
| `GEMINI_API_KEY` | Google Gemini API key, used by the image-generation pipeline (§7) | **no** — deliberately not required; if unset, `image_generation`/`image_injection` are skipped (marked `failed` with a clear message) instead of crashing anything |
| `GEMINI_IMAGE_MODEL` | Gemini model used for image generation | no — defaults to `gemini-2.5-flash-image`; read in exactly one place (`lib/imagePipeline.js`), never hardcoded elsewhere |
| `GITHUB_SYNC_POLL_INTERVAL_MS` | How often `github_sync` checks `GET /repos/{org}/{repo}/commits` for the push to land (see §7) | no — defaults to `30000` (30s) |
| `GITHUB_SYNC_POLL_TIMEOUT_MS` | How long that poll keeps trying before marking `github_sync` `failed` | no — defaults to `600000` (10 min) |
| `GITHUB_EXPORT_PROVIDER` | Which export mechanism `github_sync` uses to actually land code on GitHub — `agent` or `replit_native` (see §7) | no — defaults to `agent`; an unrecognized value fails the stage loudly rather than silently falling back |
| `DEPLOY_PROVIDER` | Which mechanism `deployment` uses to actually deploy the validated repo — `vps_service` or `ssh` (see §7) | no — defaults to `vps_service`; an unrecognized value fails the stage loudly, same convention as `GITHUB_EXPORT_PROVIDER` |
| `DEPLOY_SERVICE_URL` | Base URL of the standalone `vps-deploy-service` (see its own README) — `lib/deploy.js` appends `/deploy` itself | **conditionally required**: only when `DEPLOY_PROVIDER` is `vps_service` (its default) — `env.js` checks this with a small conditional block alongside the flat required-vars list, not by adding it there unconditionally, since a future `ssh`-provider deployment shouldn't need it |
| `DEPLOY_SERVICE_TOKEN` | Bearer token sent to `vps-deploy-service`'s `Authorization` header — must match that service's own `DEPLOY_SERVICE_TOKEN` | conditionally required, same rule as `DEPLOY_SERVICE_URL` above |

`.env.example` (repo root) is the template — `cp .env.example server/.env` and fill it in.

> ### 🚫 RULE: never delete or modify `server/.env`
> It holds real, working credentials. It is git-ignored and not part of the tracked repo, so if it's ever lost it cannot be recovered from git history — only from wherever the user originally got those credentials. If a task requires a temporary/dummy `.env` (e.g. to check the server boots), create it somewhere outside this repo, or make absolutely sure any file you create at `server/.env` for that purpose is removed again immediately afterward and never overwrites a pre-existing one. This is also recorded in §13 (Working rules) — it applies everywhere, not just here.

## 5. MCP bridge

The bridge is a separate service that receives instructions from this backend and actually creates/edits the generated app on Replit. **This repo only ever calls it over HTTP — it is external infrastructure, not code owned by this project. Never rebuild, redeploy, or modify it from here.**

**Where it runs:** `https://replit-bridge.b2botix.ai` — a Hostinger VPS, served over HTTPS via Caddy, running permanently under the systemd service `replit-mcp-bridge`. It auto-restarts on crash and after a VPS reboot, so **it is always on — there is no sleep/wake concern anymore** (this used to run on a free Replit instance that slept when idle; that is no longer true, see §11/§12 history).

**What it does:** proxies requests through to Replit Remote MCP at `https://replit-mcp.com/server/mcp` (server name `replit-app-mcp-server`), which is what actually creates/edits the generated app.

**Auth to Replit is already done:** the bridge completed OAuth with Replit once; the resulting tokens persist in `.bridge-tokens.json` on the VPS, so no re-authorization is needed across restarts or reboots.

**Bridge's own repo** (not this repo): `motmautomation2026/replit-mcp-bridge-production`, deployed at `/root/replit-mcp-bridge-production` on the VPS.

**Bridge endpoints:**
- Public: `GET /api/health`
- Protected (needs the bearer token below): `GET /api/tools`, `POST /api/tools/call`, `GET /api/auth/status`, `GET /api/auth/start`, `POST /api/auth/revoke`

This repo only ever calls `POST /api/tools/call` — the rest exist for the bridge's own operation, auth, and health-checking and aren't used from this codebase.

**Endpoint this repo calls:** `POST {MCP_BRIDGE_URL}/api/tools/call`
**Headers:** `Authorization: Bearer {MCP_BRIDGE_TOKEN}`, `Content-Type: application/json`
**Body shape:** `{ "name": "<tool>", "arguments": { ... } }`

The bearer key (`BRIDGE_API_KEY` on the VPS side, `MCP_BRIDGE_TOKEN` in `server/.env` on ours) lives only in those two `.env` files — never hardcoded in code, never committed.

All of this is implemented in `callBridgeTool()` in **`server/lib/mcpBridge.js`** (shared by `routes/generate.js` and `routes/replitApps.js` — see §10 for why it's a shared `lib/` file rather than living in one route). It's wrapped in try/catch and never throws — a network failure comes back as `{ ok: false, data: { error: "<message>" } }`, same shape as any other failure, so callers don't need a separate code path for "the request itself failed" vs. "the bridge said no."

**Tools this codebase calls, all confirmed via `GET /api/tools`:**

- **`create_app_from_prompt`** — creates a brand-new project.
  ```json
  { "appDescription": "<the filled CREATE_PROMPT, plus the media curl block if any>", "app_stack": "react_website", "userSpecifiedAppName": "<company name>" }
  ```
  `app_stack` is always hardcoded to `"react_website"`. `userSpecifiedAppName` is the company name entered in the UI, sent so the Replit app gets a readable title instead of a generated one. Two more optional fields exist on this tool (`userQuotes`, `attachmentSummary`) that this codebase doesn't currently send — skipped for now, not because they don't work.

- **`update_app_using_prompt`** — used in **two different situations** with the same shape:
  ```json
  { "replId": "<id>", "changeDescription": "<instruction>" }
  ```
  1. Update-mode: `replId` is the existing project's stored Repl ID, `changeDescription` is the plain Claude-generated update instruction.
  2. The media follow-up after a successful new-project create: `replId` is the ID of the project *just* created in this same request, `changeDescription` is `fill(MEDIA_PROMPT, {})`.

- **`list_apps`** — lists apps known to the bridge/Replit account. Used by `GET /api/replit-apps` (see "Syncing apps from Replit" in §6).
  ```json
  // arguments
  { "query": "<optional search string>", "limit": 20 }
  ```
  Response (under `structuredContent`, same convention as everything else here): `structuredContent.apps` — an array of `{ replId, title, replUrl, timeUpdated }`. See "Syncing apps from Replit" in §6 for how this is used.

- **`resolve_app_by_name`** — looks up a single app by name. **Not currently called anywhere in this codebase** — documented here because it's confirmed and available for future use (e.g. resolving a name typed by a user instead of picking from a list).
  ```json
  // arguments
  { "name": "<app name>" }
  ```
  Response (under `structuredContent`): `{ found: boolean, replId, replUrl, title }`.

- **`ask_question`** — asks a question about/against an existing app. **Used two ways** (§7): by the build-completion poller, to check whether an async build has finished; and by `fetchImageManifest()`, to retrieve the contents of `image-manifest.json` right after the build finishes.
  ```json
  // arguments
  { "replId": "<id>", "question": "<text>" }
  ```
  Response (under `structuredContent`): `{ response: "<answer text>" }`.

**⚠️ `replit_widget_*` tools are internal to the bridge/Replit and must not be called from this codebase.** They showed up in the `GET /api/tools` listing alongside the tools above, but are not part of this integration's contract — treat them as off-limits.

**Confirmed response shape** (for `create_app_from_prompt` — the useful data lives under `structuredContent`):
- `structuredContent.replId` — extracted server-side by `findReplId()` in `generate.js`, stored in `lpb_projects.repl_id`.
- `structuredContent.replUrl` — a link to the live app; read directly out of `bridgeResponse` on the client, never persisted to Supabase.
- `structuredContent.phase` — the bridge's own internal status field. **Not currently used anywhere** — our own `status: "success"/"error"` is computed independently (see the `isError` gotcha below), so don't wire anything to `phase` without checking it's actually reliable first.

The full raw response — whatever its shape — is always stored in `lpb_generations.bridge_response`, regardless of success or failure.

**Gotcha — `isError: true` can hide inside an HTTP 200.** The bridge sometimes returns HTTP 200 with `"isError": true` in the JSON body to signal that the operation actually failed. Reading HTTP status alone would incorrectly report success. `callBridgeTool()` accounts for this with a single flag: `ok: res.ok && data?.isError !== true`. Everything downstream — the `status` field in the API response, whether a new project gets inserted into `lpb_projects` — derives from that one `ok` flag. **Don't read HTTP status alone anywhere else in this flow; always go through `callBridgeTool()`'s `ok`.**

**Troubleshooting bridge failures.** If a generation comes back with `status: "error"` and `bridge_response` doesn't look like a normal bridge payload (e.g. it's a raw connection error), check these in order:
1. `GET https://replit-bridge.b2botix.ai/api/health` — public, no auth needed. Confirms the bridge process is up at all.
2. On the VPS: `systemctl status replit-mcp-bridge` — confirms the systemd service is actually running.
3. On the VPS: `journalctl -u replit-mcp-bridge -f` — tail the service's live logs to see the real error.

## 6. Generation flow in detail (`server/routes/generate.js`)

`callBridgeTool()` and `findReplId()` live in `server/lib/mcpBridge.js`, and `makeProjectId()` lives in `server/lib/slug.js` — both were pulled out of `generate.js` into shared files once `routes/replitApps.js` also needed them (see §10 for the "own file only if shared" rule). Everything else below is still a plain function inline in `generate.js`, since it's only used there.

**New-project pipeline** (`mode !== 'update'`):

1. **`scrapeWebsite(url)`** — only runs if `websiteUrl` was provided. Plain `fetch` with a 10-second timeout (`AbortController`), then `cheerio.load()` on the HTML. Strips `script`, `style`, `nav`, `noscript`, `svg`, `iframe`, then pulls `<title>`, `meta[name=description]`, all `h1`/`h2`/`h3` text, and all `p` text into one text blob. **On any failure** (bad URL, timeout, non-2xx, parse error), the error is caught, a message is pushed into the response's `warnings` array, and the pipeline continues with `scrapedText = ''` — a scrape failure never fails the whole request.
2. **`buildCompanyDataPrompt()` + `callClaude()`** — asks Claude to compile `prompt` + `companyData` + `scrapedText` into one `COMPANY_DATA` fact block (company name, positioning, services, target customers, pain points, differentiators, stats, clients, industries, contact details, CTA wording, tone — using only provided facts, never inventing). This compile instruction is inline in `generate.js`, not one of the user-edited templates in `masterPrompt.js`, because the user never needs to edit it.
3. **`buildUserPreferences(theme)`** — a plain lookup table (`THEME_INSTRUCTIONS`) mapping `dark`/`warm`/`light` to an instruction sentence; anything else (including `default` or an omitted value) falls back to an instruction telling Claude to derive the color palette and mood from `COMPANY_DATA` instead of using a preset.
4. **`fill(CREATE_PROMPT, { COMPANY, COMPANY_DATA, USER_PREFERENCES })`** — see §8.
5. **`buildMediaDownloadInstructions(mediaLinks)`** — if `mediaLinks` is non-empty, this builds a `curl -L "<url>" -o <dest>` block and appends it to the end of the filled `CREATE_PROMPT` text. Destinations: videos → `public/hero-1.mp4, hero-2.mp4…` in array order, images → `public/images/image-1.<ext>…`, logos → `public/logos/logo-1.<ext>…`; extension is sniffed from the URL (query string stripped), falling back to `mp4` for video / `png` for anything else.
6. **`callBridgeTool('create_app_from_prompt', { appDescription, app_stack: 'react_website', userSpecifiedAppName: companyName })`** — the actual create call. `userSpecifiedAppName` gives the Replit app a readable title matching what the user typed, instead of an auto-generated one.
7. If that succeeded: **`findReplId()`** pulls the new Repl ID out of the response, and a row is inserted into `lpb_projects`. If that insert fails, `project` doesn't become `null` — it falls back to an in-memory object built from the client-generated `id` and the bridge's `replId`, so the ID/URL still reach the UI even though the DB write was lost.
8. If step 6 succeeded **and** `mediaLinks` is non-empty: a second `callBridgeTool('update_app_using_prompt', { replId, changeDescription: fill(MEDIA_PROMPT, {}) })` call fires immediately. Its failure is pushed into `warnings`, not treated as a hard error, since the app itself was already created successfully. Its raw response comes back to the client as `mediaBridgeResponse` (kept separate from `bridgeResponse`, which always means "the create call").
9. A row is inserted into `lpb_generations` unconditionally — every call, success or failure, gets logged.
10. Response returned to the client (see `docs/API.md` for the exact shape).

**Update-mode pipeline** (`mode === 'update'`) — deliberately much simpler:

1. Fetch the existing project from `lpb_projects` by `projectId` — 404 if not found.
2. **`buildUpdateInstructionPrompt({ prompt, companyData })` + `callClaude()`** — one call, turning the raw prompt + company data into a plain change instruction. No scraping, no theme, no `CREATE_PROMPT`/`MEDIA_PROMPT`, no media links.
3. **`callBridgeTool('update_app_using_prompt', { replId: existingProject.repl_id, changeDescription: instruction })`**.
4. Insert into `lpb_generations`.
5. Respond.

**Syncing apps from Replit** (`server/routes/replitApps.js`, mounted at `/api/replit-apps`) — fixes projects that exist on Replit but not in `lpb_projects` (created outside this tool, or lost from the DB):

- **`GET /api/replit-apps`** — calls the bridge's `list_apps` tool (optionally forwarding `?query=` / `?limit=` query params) and returns `{ apps: [...] }` straight from `structuredContent.apps`. If the bridge call fails, responds `502` with the bridge's raw response attached for debugging.
- **`POST /api/replit-apps/import`** — body `{ replId, title }`. Looks up `lpb_projects` by `repl_id` first (`.maybeSingle()`, so "not found" isn't treated as an error); if a row already exists it's returned as-is with `alreadyExists: true` rather than creating a duplicate. Otherwise builds an id via `makeProjectId(title)` and inserts a new row (`company_name: title`), same insert pattern as the rest of the codebase (logs + surfaces Supabase errors, never swallows them).
- **UI:** the "Sync from Replit" button in `App.jsx` (update mode only) calls the `GET` endpoint, filters out any app whose `replId` already matches a known project, and shows an "Import" button per remaining app that calls the `POST` endpoint and adds the result into the projects dropdown (auto-selecting it).

## 7. Pipeline stages and build-completion polling

A generation isn't really "done" the moment the create/update bridge call returns — that call just kicks off an async build on Replit's side. This section covers the deeper progress tracking layered on top of §6: which stage a generation is in, and how the system finds out when the actual build finishes.

**Stages** (`STAGES` in `server/lib/stages.js`), in pipeline order:
```
scraping, prompt_compilation, replit_building, image_manifest,
image_generation, image_injection, github_sync, validation, deployment, live
```
**Every stage in the list is implemented today** — `deployment`/`live` (§7 below) were the last two reserved names, filled in this pass. The media-wiring follow-up call (§6) is deliberately **not** stage-tracked — it doesn't map cleanly onto `image_generation`/`image_injection` and is the older, curl-based mechanism these two stages now supersede for anything the manifest covers.

**`lpb_generations` columns for this:** `stage` (text), `stage_status` (text: `running` / `done` / `failed`), `error_message` (text), `updated_at` (timestamptz). No CHECK constraint on `stage_status`'s values — consistent with `status`, which is likewise only documented in prose, not enforced in the schema. `default now()` only applies at insert; every update that touches this row also explicitly sets `updated_at` in code, since there's no trigger to do it automatically.

**`setStage(generationId, stage, status, errorMessage)`** (`server/lib/stages.js`) does one `update` by id and no-ops silently if `generationId` is falsy — callers never need to guard the call themselves.

**This changed the shape of `generate.js`'s Supabase writes.** Previously there was a single `lpb_generations` insert at the very end of the request. Now:
1. A row is inserted **early** — right after the update-mode existing-project lookup, before any Claude/scrape/bridge work — to get a `generationId` for `setStage()` to attach to. If this insert itself fails, `generationId` stays `null` and the generation proceeds anyway (every `setStage()` call becomes a no-op); the request degrades the same way every other Supabase failure in this codebase already does.
2. `setStage()` is called at the start and end of `scraping` (new-project mode, only if `websiteUrl` was given) and `prompt_compilation` (both modes), and at the start of `replit_building` (right before the bridge call).
3. The row is **updated, not re-inserted**, at the end with `final_instruction`/`bridge_response`/`status`/etc. — so a generation that fails partway (e.g. the Anthropic call throws) still has its row, correctly marked `failed` at whichever stage it died on, instead of being lost. That's the point: a failed generation can be inspected — and later retried from that exact stage — rather than needing to be regenerated from scratch.

**`replit_building` is deliberately left `running`** after a successful bridge call — the build itself hasn't finished, so nothing here can honestly call it `done` yet. It only flips via one of:

**The poller** (`server/lib/buildPoller.js`, `startBuildPoll(generationId, replId)` / `cancelBuildPoll(generationId)`) — an in-memory `Map` of `setInterval` handles, started right after a successful bridge call, **not awaited**. This is what makes "`POST /api/generate` returns immediately" true: `startBuildPoll()` just registers an interval and returns synchronously; the HTTP response is sent right after, and the interval fires independently afterward.
- Every tick, calls the bridge's `ask_question` tool: `{ replId, question: 'Is the build finished and the app running? Answer only DONE or IN PROGRESS.' }`. A transient bridge failure just skips that tick (retried next interval) rather than failing the stage.
- The answer is matched with `answer.trim().toUpperCase().startsWith('DONE')`, not a plain substring check — `.includes('DONE')` would false-positive on a reply like "not done yet".
- On a `DONE` answer: `setStage(..., 'replit_building', 'done')`.
- On timeout: `setStage(..., 'replit_building', 'failed', 'Timed out waiting for build completion after N minutes…')`.
- **`ask_question` spends Agent credits on every call** — the poll interval defaults to 30s, not tighter, specifically to control that spend. Interval and timeout are both env-overridable and optional (not in `env.js`'s required-vars list): `BUILD_POLL_INTERVAL_MS` (default `30000`), `BUILD_POLL_TIMEOUT_MS` (default `1200000`, 20 minutes).

**Restart recovery** (`resumeInterruptedPolls()`, called once from `index.js` on boot, not awaited before `app.listen`): the poll registry above is in-memory, so a server restart mid-poll would otherwise silently drop it and leave the row `running` forever. On boot, this queries `lpb_generations` for rows where `stage = 'replit_building'` and `stage_status = 'running'`. For each: if the row has no `replId` (pulled from its stored `bridge_response.structuredContent.replId`) or its original timeout deadline (`updated_at` + `BUILD_POLL_TIMEOUT_MS`) has already passed, it's marked `failed` with `error_message: 'poll lost on restart'`; otherwise polling resumes with the *original* deadline (not a fresh 20-minute window).

**Retrieving the image manifest** (`image_manifest` stage) — triggered automatically the moment `replit_building` reaches `done`, from **both** places that can happen:
- Inside the poller's `tick()`, right after it detects `DONE` and marks `replit_building` done — awaited there, since polling for this generation has already stopped (`cancelBuildPoll()` already ran), so there's no risk of overlapping with another tick.
- Inside `POST /api/generations/:id/complete` (the manual override) — **not awaited** there, deliberately: this route needs an extra `select` first to look up `replId` (it doesn't otherwise have it in scope), and the manifest fetch can take 30s+ if it needs its retry, which shouldn't delay the button's HTTP response. Errors are caught and logged, never surfaced to the caller.

Both call **`storeImageManifest(generationId, replId)`** (`server/lib/buildPoller.js`): `setStage(..., 'image_manifest', 'running')` → **`fetchImageManifest(replId)`** (`server/lib/mcpBridge.js`, alongside `callBridgeTool`/`findReplId` — the same "interpret a bridge response" layer, not a new file) → on failure, **one retry after a 30-second delay** (the Agent may still be writing `image-manifest.json` right after it reports `DONE`) → still failing after the retry, `setStage(..., 'image_manifest', 'failed', <message>)`; otherwise the parsed manifest is written to `lpb_generations.image_manifest` and the stage is marked `done`.

`fetchImageManifest()` itself: calls `ask_question` asking the Agent to output `image-manifest.json`'s contents "verbatim, as raw JSON only"; strips a leading/trailing ` ```` ` or ` ```json ` code fence if the answer came wrapped in one; `JSON.parse`s the result; and additionally checks the parsed value is actually an array (not just any valid JSON) — a parse failure, a non-array result, or the `ask_question` call itself failing are all treated as one uniform failure case that the 30s retry above covers.

**Generating and injecting the images** (`image_generation`/`image_injection` stages, `server/lib/imagePipeline.js`) — triggered right after `storeImageManifest()` writes the manifest and marks `image_manifest` `done`: `generateAndInjectImages(generationId, replId, manifest)` owns a per-generation temp directory (`os.tmpdir()/lpb-images/<generationId>`) end to end — created before, always removed after (`finally`), regardless of outcome.

- **`image_generation`**: if `GEMINI_API_KEY` isn't set, the stage is immediately marked `failed` with a clear message and nothing else runs — this is deliberate, not a required var (§4), so a missing key degrades gracefully instead of crashing anything. Otherwise, **sequentially** (not in parallel, to respect rate limits, with a small fixed delay between entries) for each manifest entry: call Gemini (`GEMINI_IMAGE_MODEL`, default `gemini-2.5-flash-image`) with the entry's `prompt`, hinting `aspect` via the SDK's `imageConfig.aspectRatio` — Gemini doesn't reliably take exact pixel dimensions, so `width`/`height` are instead *guaranteed* by `sharp`'s `.resize(width, height, { fit: 'cover' })` afterward, regardless of what Gemini actually returns. On failure, one retry after the same small delay; still failing, that entry is recorded `{ id, path, storage_url: null, status: 'failed' }` and skipped — it never fails the rest of the loop. On success: `sharp` resize + `.webp({ quality: 82 })`, written to the temp dir as `<id>.webp`, recorded `{ id, path: <manifest path with .webp>, storage_url: null, status: 'generated' }`. `lpb_generations.generated_images` is updated after every entry (so the UI can show partial progress mid-run). `stage_status` stays `done` even with some per-entry failures — **but `error_message` still gets a summary** (e.g. `"3 of 12 images failed to generate"`) so that's visible without opening the `generated_images` JSON. This is a deliberate, narrow exception to the "`error_message` only set alongside a `failed` `stage_status`" convention documented in §9 — only `image_generation` does this.
- **`image_injection`**: uploads every `status: 'generated'` entry's temp `.webp` file to Supabase Storage, bucket `lpb-images` (public — see §9 for how it's created), object key `<generationId>/<id>.webp`. Per entry: success → `storage_url` = the public URL, `status` → `uploaded`; failure → `status` → `upload_failed`. `generated_images` is updated again with the upload results. If at least one image made it to `uploaded`, one `update_app_using_prompt` bridge call is made — `changeDescription` lists every uploaded image as a `curl -L "<storage_url>" -o <path>` line (same style as the existing media-curl instruction in §6, but data-driven per generation, not a static `masterPrompt.js` template) and instructs the Agent to also update `src/data/images.ts` and remove the fallback panel for any slot that now has a real image. That call's own success/failure becomes the stage's `done`/`failed`.

**Why `imagePipeline.js` is a separate file from `buildPoller.js` despite having only one caller** — see the exception noted in §10's code style rules.

**Syncing to GitHub** (`github_sync` stage, `server/lib/githubSync.js`) — this is the pipeline's handoff to a permanent source of truth, not an optional extra like the image stages, so `GITHUB_TOKEN`/`GITHUB_ORG` are **required** env vars (§4): the server refuses to boot without them rather than let a generation strand at this stage after 15+ minutes of build/image work. `runGithubSync(generationId, replId)` is called from **two places**, matching the "or" in this stage's trigger condition:
- At the end of `generateAndInjectImages()` (`imagePipeline.js`), after its `try/catch/finally` — runs unconditionally, whether image generation/injection succeeded, partially failed, or had nothing to do.
- Inside `storeImageManifest()` (`buildPoller.js`), if `fetchImageManifest` fails even after its retry — in that case `generateAndInjectImages()` is never called at all, so this is the only place `github_sync` gets triggered for that generation.

Only `generationId`/`replId` are in scope at both call sites, so `runGithubSync()` starts by looking up `project_id` from the `lpb_generations` row itself.

**The stage is split into two layers, specifically so the export mechanism can be swapped without touching orchestration, the DB, or the UI** — we're not fully confident the Replit Agent can reliably run `git push` itself, so this needs to be a one-line env var change if that turns out to be true, not a refactor:

**Orchestration** (`runGithubSync()`, mechanism-agnostic — never changes when the export provider is swapped):
1. `setStage(..., 'github_sync', 'running')`.
2. **Repo creation**: plain `fetch` (no SDK, no `octokit`) — `POST https://api.github.com/orgs/{GITHUB_ORG}/repos` with `{ name: "client-<project_id>", private: true, auto_init: false }` (`client-<project_id>` reuses the same slug `makeProjectId()` already produces, so it's stable across every generation for that project). A `422` response means the repo already exists — that's the normal **update** path (every generation after the first for a given project), treated as success, not an error. Any other non-2xx is a hard `github_sync` failure. This step is not part of the provider abstraction below — repo creation is orchestration, not "export."
3. **Selects the export provider** from `GITHUB_EXPORT_PROVIDER` (env, optional, default `agent`; see §4) and calls it as `provider({ replId, repoUrl, tokenizedUrl, generationId })`, wrapped in a try/catch. An unrecognized provider name fails the stage immediately with `"Unknown GITHUB_EXPORT_PROVIDER: <value>"` — a typo'd env var should fail loudly, not silently keep using a different provider than intended. A thrown error and a returned `{ ok: false, detail }` are both normalized to the same failure path: `setStage(..., 'github_sync', 'failed', detail)`.
4. **Poll for a commit to land, regardless of what the provider reported**: `GET /repos/{org}/{repo}/commits` in a plain `await`-based loop (not a second `setInterval` registry like the build poller above — `runGithubSync()` is already running deep inside a fire-and-forget chain by the time it gets here, so blocking this one function for up to several minutes doesn't hold up any HTTP response or block anything else). Checks every `GITHUB_SYNC_POLL_INTERVAL_MS` (default 30s) until at least one commit exists or `GITHUB_SYNC_POLL_TIMEOUT_MS` (default 10 min) elapses; a transient fetch error just retries on the next tick. **This is deliberately the sole arbiter of success, independent of the provider** — a provider returning `ok: true` only gets this far, it never skips the poll. If the Agent claims it pushed but didn't, the stage still correctly times out and fails; this is the safety net for the currently-untested `agent` provider. A provider returning `ok: false` skips straight to failure without polling — there's no point waiting for a push that already didn't happen.
5. On a commit found: `lpb_projects.github_repo` (`"<org>/<repo>"`) and `last_pushed_commit` (the newest commit's SHA) are updated — idempotently overwritten on every sync, new project or update, so `last_pushed_commit` always reflects the latest push — then `setStage(..., 'github_sync', 'done')`, and `runValidation()` (below) is called immediately, in the same function, with the `org`/`repoName`/`sha` already in scope. On timeout: `setStage(..., 'github_sync', 'failed', "Timed out waiting for push after N minutes")` — `validation` never runs without a confirmed sync.

**Export providers** (the swappable part — both live in `githubSync.js`, not split into separate files, since they're internal to this one concern): each is a function `({ replId, repoUrl, tokenizedUrl, generationId }) => { ok, detail }` (or it throws — orchestration treats that the same as `ok: false`). `repoUrl` is the clean `https://github.com/<org>/<repo>` URL; `tokenizedUrl` is the same URL with `x-access-token:<GITHUB_TOKEN>@` embedded — only a shell-git-based provider needs the latter, which is why both are passed even though today's provider only uses one.
- **`agent`** (current, default) — one `update_app_using_prompt` bridge call instructing the Agent to: `git init` if needed, point `origin` at `tokenizedUrl`, `git add -A && git commit -m "automated build <generationId>"`, then push with a single fallback command: `git push --force-with-lease origin main || git push -u origin main` — the instruction is explicit that the Agent must run this as one shell line where the second push only fires if the first fails, never both. Deliberately **no `repoExisted`/`isUpdate` flag in the provider signature** — the provider doesn't need to know whether the repo pre-existed, the `||` fallback lands on `main` either way, and threading that orchestration detail into the export layer would be state leaking across a boundary for no benefit. The instruction also explicitly tells the Agent never to print, log, save, or commit the remote URL/token anywhere in the project. **The instruction (and the token it contains) is never persisted anywhere in this codebase** — no DB column, no log line — same treatment as the media follow-up call's response (§6), which also isn't stored.
- **`replit_native`** — a stub only: `throw new Error('not implemented — Replit native GitHub integration provider is a fallback, see CLAUDE.md')`. Not built out. **How to switch to it**: set `GITHUB_EXPORT_PROVIDER=replit_native` in `server/.env` and restart — no other change needed anywhere (pipeline, DB, UI) until this stub is actually filled in with a real implementation, at which point it just needs to return the same `{ ok, detail }` shape.

**Validating the pushed repo** (`validation` stage, `server/lib/validate.js`) — `runValidation(generationId, projectId, org, repoName, sha)`, called only from inside `runGithubSync()` right after it marks `github_sync` `done` (§10 notes this as the same single-caller readability exception as `imagePipeline.js`; it imports `GITHUB_API`/`githubHeaders()` back from `githubSync.js` rather than duplicating them — a small circular import between the two files that resolves fine since both are only referenced inside function bodies, never at module top-level). Validates **from GitHub, not from Replit** — the repo is now the source of truth, so every check is a plain `fetch` against the GitHub API using the same token. Four checks, all run (nothing short-circuits early except where noted):
1. **`commit_confirmed`** — re-fetches `lpb_projects.last_pushed_commit` and compares it to `sha` (guards against a race since `github_sync` last wrote it), *and* independently confirms `GET /repos/{org}/{repo}/commits/{sha}` returns `200`. Both must hold.
2. **`required_files`** — one `GET /repos/{org}/{repo}/git/trees/{sha}?recursive=1` (this same tree listing is reused by check 4 below — one fetch, not two). Checks for `package.json`, `index.html`, a `vite.config.(js|ts|mjs|cts)`, and any path starting with `src/`. On failure, `detail` lists exactly which of the four are missing.
3. **`build_script`** — skipped with `detail: 'skipped — package.json missing'` if check 2 didn't find `package.json` (no point double-failing). Otherwise fetches `package.json`'s content via the contents API (`?ref={sha}`), base64-decodes, `JSON.parse`s, and checks `scripts.build` is truthy.
4. **`no_leaked_secrets`** — lightweight, **path-based only** (not a content scan) against the same tree listing from check 2: fails if any path is (or ends in) `.git/config`, any path is (or ends in) `.env`, or any path string contains `x-access-token` or the literal `GITHUB_TOKEN` value. Guards against the obvious accidental-commit mistakes, not an exhaustive secret scanner.

If the tree fetch itself fails, checks 2–4 are all recorded as failed with a `"tree unavailable"`-style detail rather than being silently skipped — a fetch failure should never quietly read as "nothing to report."

**Result storage**: `{ checks: [{ name, pass, detail? }, ...], passed: boolean }` is written to `lpb_generations.validation_result` (jsonb) on every run, pass or fail. `stage_status` → `done` only if every check passes; otherwise `failed`, with `error_message` built from the failed checks' `name`+`detail` joined together — readable without opening the JSON, same convention as `image_generation`'s partial-failure summary (§7 above).

**Deploying the validated repo** (`deployment`/`live` stages, `server/lib/deploy.js`, one caller — `validate.js`, same single-caller readability exception as `imagePipeline.js`/`validate.js` itself, see §10) — `runDeployment(generationId, projectId, repoFullName)`, called from the exact spot `validate.js` previously only had a comment marking: right after `setStage(..., 'validation', 'done')`, in the same function. Same two-layer, provider-swappable shape as `github_sync`:

**Orchestration** (`runDeployment()`, mechanism-agnostic):
1. **The gate is enforced in code, not just by where the call happens to live**: re-reads the row's current `stage`/`stage_status` and no-ops unless they're exactly `('validation', 'done')`. Today there's only the one call site, but this way the gate holds even if `runDeployment()` is ever called from somewhere else later — belt-and-suspenders over relying on caller discipline alone.
2. `setStage(..., 'deployment', 'running')`.
3. Selects the provider from `DEPLOY_PROVIDER` (env, optional, default `vps_service`; see §4); an unrecognized name fails the stage loudly, same convention as `GITHUB_EXPORT_PROVIDER`.
4. `slug` is just `projectId` (already filesystem-safe); `subdomain` is computed here as `` `${slug}.b2botix.ai` `` — never something a provider invents or the request trusts blindly (mirrored again on the VPS service side, see below).
5. Calls `provider({ repoFullName, slug, subdomain })`, try/catch-normalized to `{ ok, detail }` the same way the export providers are. `deploy_result` (`{ provider, ok, liveUrl?, detail? }`) is written to `lpb_generations` every run, pass or fail.
6. On provider failure: `setStage(..., 'deployment', 'failed', detail)` — `live` is never touched.
7. On provider success: `setStage(..., 'deployment', 'done')` first, **then** `checkLive(liveUrl, retries)` — a plain `fetch`, retrying on both a non-OK response and a network error. **This runs regardless of which provider ran, same principle as `waitForPush()` in `github_sync`**: a provider reporting `ok: true` only proves its own mechanism finished (e.g., Caddy reloaded), not that the site actually serves anything — DNS could be wrong, the build could have produced an empty `dist/`, Caddy could be returning a 502. `live` is the one stage a human is likely to trust without double-checking, so it's the stage with the least room for a false positive. Only once `checkLive()` succeeds are `lpb_projects.live_url`/`subdomain` written and `setStage(..., 'live', 'done')` called; otherwise `setStage(..., 'live', 'failed', "Deployed but <url> did not respond OK after retries")` — note `deployment` can be `done` while `live` is `failed`, a legitimate combination unique to this stage pair.
   - **The retry budget depends on whether this is the project's first-ever deploy**: a brand-new `<slug>.b2botix.ai` subdomain gets its TLS certificate on-demand, on its first HTTPS request (see `vps-deploy-service/README.md`'s TLS section) — that provisioning round-trip can occasionally outrun the normal budget. `runDeployment()` checks whether `lpb_projects.live_url` was already set *before* this deploy to decide: unset (first deploy) → `FIRST_DEPLOY_LIVE_CHECK_RETRIES` (6 tries, ~60s); already set (redeploy of an existing, already-certificated subdomain) → the normal `LIVE_CHECK_RETRIES` (3 tries, ~30s).

**Deploy providers** (both in `deploy.js`, not split into separate files): each is `({ repoFullName, slug, subdomain }) => { ok, liveUrl?, detail? }` (or throws).
- **`vps_service`** (default) — `POST {DEPLOY_SERVICE_URL}/deploy`, `Authorization: Bearer {DEPLOY_SERVICE_TOKEN}`, body `{ repo: repoFullName, slug, subdomain }`. That service is a wholly separate, standalone app — see `vps-deploy-service/README.md` for everything about it (clone/build/Caddy mechanics, systemd setup, every security decision made there).
- **`ssh`** — a stub only: `throw new Error('not implemented — SSH deploy provider, see CLAUDE.md')`. **How to switch to it**: `DEPLOY_PROVIDER=ssh` in `server/.env` and restart — same one-line-env-var swap pattern as `GITHUB_EXPORT_PROVIDER=replit_native`.

**Endpoints** (`server/routes/generations.js`, mounted at `/api/generations` — see `docs/API.md` for exact request/response shapes):
- **`GET /api/generations`** — list, newest first, `?limit=` (default 20): `id`, `project_id`, `stage`, `stage_status`, `created_at`. For the debug/history view (§12) — not used by the main form yet.
- **`GET /api/generations/:id`** — the single-row snapshot the UI polls: `stage`, `stage_status`, `error`, `replId`, `replUrl`, `imageManifest`, `generatedImages`, `githubRepo`, `validationResult`, `liveUrl`. `replId`/`replUrl` aren't separate columns — pulled straight out of the already-stored `bridge_response.structuredContent` on that row, same convention as everywhere else that data is needed. `imageManifest`/`generatedImages`/`validationResult` are `image_manifest`/`generated_images`/`validation_result` (null until their respective stage has produced something). `githubRepo`/`liveUrl` aren't columns on this table at all — one `lpb_projects` select keyed off the row's `project_id` returns both (`github_repo`, null until `github_sync` first succeeds; `live_url`, null until `live` reaches `done`).
- **`POST /api/generations/:id/complete`** — the manual fallback: `cancelBuildPoll(id)`, `setStage(id, 'replit_building', 'done')`, then (if a `replId` can be found for this row) fires `storeImageManifest()` per above — which, on success, chains into the image pipeline too, same as the automatic path. Doesn't check the row exists first (`setStage` no-ops safely either way).

**UI (`App.jsx`):** after a successful `POST /api/generate`, if the response includes a `generationId`, a `setInterval` polls `GET /api/generations/:id` every 5s, stopping once `stage_status` is `done` or `failed`. The endpoint only reports the single *current* stage — the UI reconstructs the full progress list by comparing each of the 10 hardcoded stage names' position against the current one (before → done, at → the real `stage_status`, after → pending), rather than the backend returning a full per-stage array. A **"Mark as complete"** button appears whenever `stage === 'replit_building' && stage_status === 'running'`, calling the `POST /complete` endpoint — the fallback for whenever polling can't reliably detect completion itself. The error/summary line renders whenever `error` is present at all now (not just on `failed`), since `image_generation`'s partial-failure summary can co-exist with `stage_status: 'done'` (amber instead of red for that case). Once `imageManifest` is a non-empty array, the panel shows an entry count and a show/hide toggle (same pattern as the existing "raw response" toggle) revealing each entry's `id`/`prompt`. Once `generatedImages` has any entry with a `storage_url`, the panel also shows a "Generated images: N/M" count and a thumbnail grid of everything with a URL, regardless of whether the final injection bridge call itself succeeded — the images are real and browsable either way. Once `githubRepo` is set, the panel shows a `github.com/<org>/<repo>` link. Once `validationResult` is present, the panel shows a pass/fail line (green/red) and, only when failed, a bulleted list of the specific failed checks (`name` + `detail`). Once `liveUrl` is set, the panel shows it as a prominent clickable button/link, styled distinctly from the other, more informational rows — this is meant to be the one thing a non-technical user can't miss once a generation finishes end to end.

## 8. Prompt system (`server/prompts/masterPrompt.js`)

Full breakdown: **`docs/PROMPTS.md`** — read it before touching anything in this file.

**⚠️ Don't edit `CREATE_PROMPT` or `MEDIA_PROMPT` casually.** They are large, carefully-written templates pasted in verbatim by the project owner, encoding an entire design system and build spec. A small careless edit (breaking a `{{PLACEHOLDER}}` token, or removing a section) changes what every future generated site looks like. Edit the text between the `==== CREATE_PROMPT ====` / `==== MEDIA_PROMPT ====` comment markers directly if asked to, and always keep the placeholder tokens intact unless the change is specifically about removing that data source.

The short version:
- `masterPrompt.js` exports **`CREATE_PROMPT`** (used for `create_app_from_prompt`), **`MEDIA_PROMPT`** (used for the media follow-up `update_app_using_prompt` call), and **`fill(template, values)`** — a generic `{{KEY}}` replacer that substitutes any placeholder it has a value for and **leaves anything else untouched** (not blanked), so a partially-filled template stays valid.
- `CREATE_PROMPT` has three placeholders: `{{COMPANY_DATA}}`, `{{USER_PREFERENCES}}`, `{{COMPANY}}`.
- **None of those values are produced in `masterPrompt.js`** — the template only *consumes* them. They're all built in `server/routes/generate.js` (§6): `{{COMPANY}}` is just the form's `companyName`; `{{COMPANY_DATA}}` comes from a Claude call compiling prompt+companyData+scraped text; `{{USER_PREFERENCES}}` comes from the theme lookup table.
- `MEDIA_PROMPT` currently has no placeholders — it's used as-is.
- **`CREATE_PROMPT` forbids Replit from generating, sourcing, or hotlinking any images** — every image slot (hero poster, service/industry/proof/insight cards, og-image; client logos are excluded, handled separately) must use the existing themed fallback panel if no local file exists for it, so the site is fully working with zero real images. Its mandatory final step is writing `image-manifest.json` at the project root — one entry per missing slot, each a specific (not generic/stock) photographic-tone Gemini prompt with an explicit no-text/no-logo/no-watermark requirement. Full schema and how it's retrieved: `docs/PROMPTS.md` and §7.

## 9. Supabase

**Table names are `lpb_projects` and `lpb_generations`** — prefixed, not `projects`/`generations`. This prefix exists because of a real production bug: the code once referenced the unprefixed names against a database where the tables actually existed with the `lpb_` prefix, and every write silently no-opped (Supabase doesn't error loudly on a `.from()` call against a nonexistent table in the way you'd expect — the error just comes back in the `error` field, and it was going unchecked). **If inserts ever go missing again, check the table name first.**

**⚠️ `SUPABASE_KEY` must be the service_role key, not the anon key.** Every insert/update in this codebase (and every Storage upload, §7) works with zero RLS/storage-policy setup documented anywhere — that only works because it's the service_role key, which bypasses RLS entirely. If it's ever swapped for the anon key, writes will start silently failing (or erroring) depending on what policies exist at the time — don't "clean up" this key without setting up equivalent policies first.

**`lpb_projects`**
| Column | Type | Notes |
|---|---|---|
| `id` | `text`, primary key | Readable slug: `company-name-x7f2` (company name + random suffix), built by `makeProjectId()` |
| `repl_id` | `text` | The bridge's Repl ID for this project |
| `company_name` | `text`, not null | |
| `github_repo` | `text` | `"<org>/client-<id>"` — set (and idempotently re-set on every generation) once `github_sync` (§7) first succeeds for this project; null before that |
| `last_pushed_commit` | `text` | The SHA of the newest commit found on the repo — overwritten on every successful `github_sync`, so it always reflects the latest push, not just the first. Also doubles as "last deployed commit" (§7's roadmap-item-#9 config storage) — deployment always runs on the exact commit that was just synced/validated in the same chain, so there's no separate column for it |
| `live_url` | `text` | `https://<slug>.b2botix.ai` — only set once `checkLive()` (§7) actually confirms the site responds, not just once the deploy provider reports success |
| `subdomain` | `text` | `<slug>.b2botix.ai` — set alongside `live_url`, same timing |
| `created_at` | `timestamptz`, not null | Defaults to `now()` |

**`lpb_generations`** — one row per `POST /api/generate` call, success or failure:
| Column | Type | Notes |
|---|---|---|
| `id` | `uuid`, primary key | `gen_random_uuid()` |
| `project_id` | `text`, references `lpb_projects(id)` | Null if the project insert also failed |
| `user_prompt` | `text`, not null | The raw `prompt` field |
| `company_data` | `text` | The raw `companyData` field, null if empty |
| `final_instruction` | `text` | The actual instruction sent to the create/update bridge call |
| `bridge_response` | `jsonb` | Raw response from that same call |
| `status` | `text`, not null, default `'pending'` | `"success"` / `"error"`, derived from `callBridgeTool()`'s `ok` |
| `scraped_text` | `text` | Raw scrape output; null if no `websiteUrl` or the scrape failed |
| `theme` | `text` | The raw theme select value; null for update mode |
| `media_links` | `jsonb` | Array of `{type, url}`; null if empty |
| `media_instruction` | `text` | The filled `MEDIA_PROMPT` text; null unless the media follow-up call ran |
| `stage` | `text` | Current pipeline stage name (see §7's `STAGES` list); set by `setStage()` |
| `stage_status` | `text` | `running` / `done` / `failed` for `stage`, above; no CHECK constraint, same as `status` |
| `error_message` | `text` | Set alongside a `failed` `stage_status`; null otherwise |
| `updated_at` | `timestamptz` | `default now()` (insert-time only); explicitly re-set by `setStage()` and the pipeline's own final update — Postgres doesn't auto-refresh this without a trigger, which this project isn't using |
| `image_manifest` | `jsonb` | The parsed `image-manifest.json` array retrieved by `fetchImageManifest()`/`storeImageManifest()` (§7); null until the `image_manifest` stage completes |
| `generated_images` | `jsonb` | Array of `{ id, path, storage_url, status }`, one per manifest entry — `status` is `'failed'` (generation failed), `'generated'` (made + optimized, not yet uploaded), `'uploaded'` (has a real `storage_url`), or `'upload_failed'`. Written incrementally by `lib/imagePipeline.js` (§7); null until `image_generation` starts |
| `validation_result` | `jsonb` | `{ checks: [{ name, pass, detail? }, ...], passed }` from `lib/validate.js` (§7); null until the `validation` stage runs |
| `deploy_result` | `jsonb` | `{ provider, ok, liveUrl?, detail? }` from `lib/deploy.js` (§7); null until the `deployment` stage runs |
| `created_at` | `timestamptz`, not null | Defaults to `now()` |

There is **no column for the media follow-up call's own response** — only its instruction is persisted. The response is only surfaced transiently as `mediaBridgeResponse` in the API's JSON response (see `docs/API.md`); add a column for it if that's ever needed for auditing.

**How to run a schema change:** edit `supabase/schema.sql`, then paste the *whole file* into the Supabase SQL editor and run it. Every statement in that file is idempotent (`create table if not exists`, `alter table ... add column if not exists`), so re-running the entire file against a database that already has some or all of these tables/columns is always safe — you never need to hand-pick which lines are "new."

**Storage bucket `lpb-images`** (public — holds the Gemini-generated images, §7): also provisioned by `schema.sql` (`insert into storage.buckets ... on conflict (id) do nothing` — idempotent, same as everything else in that file), or via the dashboard: Storage → New bucket → name `lpb-images` → Public bucket: on → Create. Public so the bridge's `curl` commands can fetch each image without auth.

## 10. Code style rules

- **Compact, minimal code.** Standard libraries and official SDKs only (`express`, `@supabase/supabase-js`, `@anthropic-ai/sdk`, `@google/genai`, `sharp`, `multer`, `cheerio`, `cors`, `dotenv` on the backend; `react`, `vite`, `tailwindcss` on the frontend). No ORMs, no state-management libraries, no unnecessary abstractions.
- **No speculative generality.** Don't add config, error handling, or flexibility for scenarios that can't currently happen.
- **A helper only gets its own file if it's shared across multiple files, or the runtime requires it** (e.g. `env.js` has to be its own file and the *first* import in `index.js`, because of how ES module import evaluation order works — see the comment at the top of that file). Otherwise, a helper lives inline in the one file that uses it. This is why `server/routes/generate.js` still has several plain functions inline instead of a `lib/` per concern, and why `client/src/App.jsx` contains its own `fetch()` helpers instead of a separate `api.js`. It's also why `callBridgeTool()`/`findReplId()` (`lib/mcpBridge.js`) and `makeProjectId()` (`lib/slug.js`) *did* get pulled out of `generate.js` — the moment `routes/replitApps.js` needed them too, "shared across multiple files" became true. Same reasoning produced `lib/stages.js` and `lib/buildPoller.js` (§7): both are used from `generate.js`, and `buildPoller.js`'s poll-cancellation is also needed from `routes/generations.js`.
- **Keep the file count as low as possible.** Before adding a new file, check whether the thing genuinely needs to be separate.
- **Deliberate exception: `server/lib/imagePipeline.js`, `validate.js`, and `deploy.js` (§7) each have exactly one caller** (`buildPoller.js`, `githubSync.js`, and `validate.js` respectively) and were still split into their own files, breaking the rule above on purpose. Each is a genuinely distinct concern (image generation, GitHub-side content validation, deployment) that only happens to share a single caller with whatever precedes it in the pipeline — bundling any of them back into their caller would mix unrelated responsibilities in one file for no benefit. Readability for whoever reads this next won out over strict rule-following here; don't treat this as license to split files pre-emptively elsewhere — it's still the exception, not the new default.

## 11. Current status

**Built and verified working:**
- Full new-project pipeline: scrape → compile `COMPANY_DATA` → theme → fill `CREATE_PROMPT` → append media curl block → create call → media follow-up call. Implemented in `server/routes/generate.js`.
- Update-mode pipeline: implemented, deliberately simple.
- `env.js` startup validation — confirmed to correctly detect and report missing vars, and to boot cleanly with a full set.
- `isError: true` / HTTP-200 gotcha — handled in `callBridgeTool()`.
- Supabase table names fixed to the `lpb_` prefix; every write's `error` is checked, logged to the terminal, and surfaced to the API response (`supabaseError`) rather than swallowed.
- Frontend (`App.jsx`): mode toggle, new-mode-only website URL / theme / media links fields (add/remove rows), result panel showing status, Repl link, media-wiring status, warnings (amber), and Supabase errors. Verified by actually driving a real Vite build in a headless browser: field visibility per mode, media-link add/remove, zero console errors.
- `fill()`'s placeholder substitution and `buildMediaDownloadInstructions()`'s curl-line generation — both unit-verified directly (not just read over).
- Cleanup pass: repo audited file-by-file for dead code and unused dependencies. The old commented-out PDF/image extraction function was deleted (it's no longer needed — file upload UI was already removed) and `pdf-parse` dropped from `server/package.json` as its only remaining reference. `git init` + an initial commit were done first specifically so that deletion had a real safety net.
- **The MCP bridge moved to permanent production infrastructure** (a Hostinger VPS, always-on under systemd — see §5 for the full detail). It no longer sleeps; the old "must be manually woken before generating" limitation is gone.
- **Bridge tool schemas confirmed via `GET /api/tools`**: `create_app_from_prompt` now also sends `userSpecifiedAppName` (the UI's company name field) so Replit apps get a readable title; `list_apps` and `ask_question` are both wired up (sync feature below, and the build poller in §7, respectively); `resolve_app_by_name` is documented in §5 but not yet called anywhere; `replit_widget_*` tools are confirmed off-limits.
- **"Sync from Replit" feature** (`GET`/`POST /api/replit-apps`, `server/routes/replitApps.js`, UI button in `App.jsx`'s update mode) — lets an app that exists on Replit but not in `lpb_projects` (created outside this tool, or a lost DB row) be found via `list_apps` and imported. Duplicate-import protection (lookup by `repl_id` before inserting) implemented; `callBridgeTool`/`findReplId`/`makeProjectId` were pulled out of `generate.js` into `lib/mcpBridge.js`/`lib/slug.js` specifically so this new route could share them.
- **Pipeline stage tracking + build-completion polling** (§7, full detail there): `generate.js` restructured to insert its `lpb_generations` row early and update it throughout instead of one insert at the end; `scraping`/`prompt_compilation`/`replit_building` stages tracked via `setStage()`; background poller (`ask_question`, 30s/20min defaults, both env-overridable) flips `replit_building` to `done` without blocking the HTTP response; restart recovery resumes or fails-out any poll that was running when the server went down; `GET /api/generations` (list) + `GET /api/generations/:id` (single-row progress) + `POST /api/generations/:id/complete` (manual fallback) all added; UI polls every 5s and renders a stage list plus the manual-complete button.
- **`CREATE_PROMPT` image-manifest requirement + automatic retrieval** (§7, §8): the template now forbids Replit from generating/sourcing/hotlinking any images and mandates writing `image-manifest.json` (Gemini-ready prompts, one per missing image slot — including new slots added to industry/proof/insight cards) as its final step. `fetchImageManifest()` (`lib/mcpBridge.js`) retrieves and parses it via `ask_question`, with fence-stripping and an array-shape check; `storeImageManifest()` (`lib/buildPoller.js`) wraps that in the `image_manifest` stage, retrying once after a 30s delay on failure, and is triggered automatically from both the poller's `DONE` detection and the manual "Mark as complete" override. `GET /api/generations/:id` surfaces the parsed manifest; the UI shows an entry count and expandable id/prompt list once it's available.
- **Gemini image generation + Supabase Storage injection** (§7, `lib/imagePipeline.js`, a new file split out from `buildPoller.js` on purpose — see §10's noted exception): `image_generation` calls Gemini (`GEMINI_IMAGE_MODEL`, default `gemini-2.5-flash-image`) per manifest entry sequentially with a fixed small delay, one retry on failure then skip-and-record — never fails the whole loop; `sharp` resizes to the manifest's exact `width`/`height` and converts to WebP (quality 82); results land in `generated_images` incrementally. `image_injection` uploads every successfully-generated image to the new public `lpb-images` Storage bucket, then one `update_app_using_prompt` bridge call tells the Agent to curl each public URL in, update `src/data/images.ts`, and drop the fallback panels. **`GEMINI_API_KEY` is deliberately optional** (§4) — if unset, both stages are marked `failed` with a clear message instead of anything crashing. `GET /api/generations/:id` surfaces `generatedImages`; the UI shows a count and thumbnail grid once any entry has a `storage_url`.
- **GitHub sync** (§7, `lib/githubSync.js`): `github_sync` creates (or reuses, on a `422`) a private repo per project under `GITHUB_ORG`, then hands off to a **swappable export provider** (`GITHUB_EXPORT_PROVIDER`, default `agent`) to actually land the code, and polls the GitHub commits API until a commit shows up — that poll is the sole arbiter of success regardless of what the provider reported, so an unreliable provider still fails cleanly on timeout rather than falsely reporting `done`. The `agent` provider sends one `update_app_using_prompt` bridge call instructing the Agent to push via a tokenized remote URL; the `replit_native` provider is a documented stub only (throws clearly, not implemented), there specifically so switching mechanisms is a one-line env var change if the agent push proves unreliable. Triggered both after `generateAndInjectImages()` settles and directly from `storeImageManifest()` if the manifest fetch itself fails — covers the "images ran" and "no images to run" cases alike. Unlike Gemini, **`GITHUB_TOKEN`/`GITHUB_ORG` are required env vars** (§4) — a build that never reaches GitHub is a broken handoff, not a degraded success, so the server refuses to boot without them. `lpb_projects.github_repo`/`last_pushed_commit` are updated on every successful sync; `GET /api/generations/:id` surfaces `githubRepo`; the UI shows a repo link once set.
- **Repo validation** (§7, `lib/validate.js`, a new file split out from `githubSync.js` on purpose — same §10 exception as `imagePipeline.js`): `validation` runs only after a confirmed `github_sync`, and checks everything from GitHub itself, not Replit — commit SHA re-confirmed against `lpb_projects.last_pushed_commit` and against the GitHub API directly, required files (`package.json`, `index.html`, a Vite config, `src/`) via one recursive tree fetch, `package.json`'s `scripts.build` via the contents API, and a lightweight path-based scan for an accidentally-committed `.git/config`, `.env`, or a path containing the token. Results land in `lpb_generations.validation_result` jsonb (`{ checks, passed }`) every run; `error_message` on failure lists exactly which checks failed. `GET /api/generations/:id` surfaces `validationResult`; the UI shows a pass/fail line and, on failure, the specific failed checks. On success, the all-passed branch calls straight into `runDeployment()` (below) — the gate is now real code, not just a marker comment.
- **Deployment + live** (§7, `lib/deploy.js`, a new file split out from `validate.js` on purpose — same single-caller exception): `deployment` mirrors `github_sync`'s provider-swappable shape exactly — `DEPLOY_PROVIDER` (default `vps_service`) selects a function returning `{ ok, liveUrl?, detail? }`; the gate ("only runs if validation is `done`") is checked *inside* `runDeployment()` itself, not just by where it's called from. The `vps_service` provider `POST`s to a wholly separate standalone service (`vps-deploy-service/`, its own README, not part of this app's runtime) that clones/builds the repo and points Caddy at it. `live` is **never** marked `done` just because the provider reported success — `checkLive()` independently `fetch`es the resulting URL (up to 3 tries over ~30s) first, so a provider that thinks it succeeded but actually deployed a dead site still fails cleanly instead of falsely reporting `live`. `lpb_projects.live_url`/`subdomain` are only written once that check passes. The `ssh` provider is a documented stub only, same one-line-env-var-swap pattern as `github_sync`'s `replit_native`. New columns: `lpb_projects.live_url`/`subdomain`, `lpb_generations.deploy_result`. `GET /api/generations/:id` surfaces `liveUrl`; the UI shows it as a prominent clickable link once set. **Every stage in `STAGES` is now implemented** — this closes out the pipeline described in §7.

**Not yet tested against the real external services** (only unit/logic-level checks and dummy-credential boot checks have been run in this repo so far):
- A real end-to-end generation against the actual Anthropic API and the production MCP bridge.
- `update_app_using_prompt`'s response shape — only `create_app_from_prompt`'s response shape (`structuredContent.replId/replUrl/phase`) has been confirmed against a real bridge response. The update-mode and media-follow-up calls are assumed to return something compatible but this hasn't been independently confirmed.
- `list_apps`'s response shape is documented from the `GET /api/tools` schema, but `GET /api/replit-apps` and the "Sync from Replit" UI flow (including the import path) haven't been exercised against a real bridge response yet — only syntax/logic-checked.
- `scrapeWebsite()` against a range of real, messy websites — the `cheerio` extraction logic is simple and was written carefully, but hasn't been run against real-world pages with unusual markup.
- The whole build-poller/`ask_question` loop, its `DONE` vs `IN PROGRESS` parsing, and restart recovery — implemented and smoke-tested against an unreachable bridge/Supabase (confirms it fails gracefully, doesn't crash the server), but never yet run against a real in-progress Replit build.
- `fetchImageManifest()`/`storeImageManifest()` — the JSON parsing/fence-stripping/array-check logic is directly unit-verified (plain array, fenced with/without a `json` tag, non-array, unparseable garbage all produce the expected `ok`/`error`), and the 30s-retry path was smoke-tested against an unreachable bridge (confirms it degrades gracefully), but never yet run against a real `image-manifest.json` a Replit build actually wrote.
- `lib/imagePipeline.js` — the missing-`GEMINI_API_KEY` skip path is directly verified (completes in milliseconds, marks both stages `failed` correctly, no crash even with Supabase also unreachable); `sharp`'s resize+WebP conversion is directly verified end to end (produces a real WebP buffer); the injection instruction's curl-line format is directly verified. **Never yet run against the real Gemini API or a real Supabase Storage upload** — no key was available to test against.
- `lib/githubSync.js` — the `env.js` required-var refusal for a missing `GITHUB_TOKEN`/`GITHUB_ORG` is directly verified (mirrored check run against a scratch `.env`, real `server/.env` never touched). **The repo-creation call, the `422`-means-exists branch, the `agent` provider's push instruction, and the commit-polling loop have never been run against the real GitHub API** — no token was available to test against in this pass. This is exactly why the provider abstraction (§7) exists: the `agent` provider (Replit Agent running `git push` itself) is the untested piece, and `waitForPush()` — not the provider's own reported `ok` — is what actually gates `github_sync`'s `done` status, specifically so an unreliable agent push fails the stage cleanly instead of falsely reporting success. The `replit_native` stub is intentionally not implemented yet.
- `lib/validate.js` — syntax-checked and boot-verified only (including the circular import with `githubSync.js`, confirmed to resolve cleanly since both cross-references are only used inside function bodies). **None of the four checks have been run against a real GitHub repo** — no token was available to test against in this pass, so the tree-fetch/required-files/build-script/leaked-secrets logic is unverified against real API responses.
- `lib/deploy.js` — the `env.js` conditional requirement for `DEPLOY_SERVICE_URL`/`DEPLOY_SERVICE_TOKEN` (only when `DEPLOY_PROVIDER=vps_service`, the default) was verified **against the real `server/.env`**: booting with no changes to that file correctly refused with `"Missing required environment variable(s) for DEPLOY_PROVIDER=vps_service: ..."`, since those two vars are new and weren't present yet — confirming the check fires for real, not just in a mirrored script. A full regression boot (confirming no other breakage) was then done by shell-exporting dummy values for just those two vars, never writing to `server/.env` itself. **Neither the `vps_service` provider call, `checkLive()`, nor `runDeployment()`'s validation-done gate have been exercised against a real deploy** — no reachable `vps-deploy-service` instance existed to test against in this pass.
- `vps-deploy-service/server.js` — exercised locally end to end except for the parts that need real infrastructure: `GET /health`, the bearer-auth 401/unauthorized paths, and `slug`/`repo` input-validation 400s are all directly verified against a running instance; a real (intentionally invalid) clone attempt was run and confirmed to fail gracefully with a `500` and no server crash, and confirmed the auth-header approach never leaks the token into the error output. **Never run against a real GitHub repo, a real `npm install`/`npm run build`, or a real Caddy instance** — the clone/build/Caddy-reload chain past the auth step, and the per-slug concurrency lock's `409` path, are unverified against real infrastructure.

**Known limitations:**
- **No authentication** on this tool's own UI/API — anyone with network access can trigger generations or updates.
- **No file storage for user-supplied media yet** — media links must be publicly reachable URLs the bridge's `curl` calls can hit directly; there's no way to upload a file through this tool and have it hosted somewhere (the new `lpb-images` bucket above is for Gemini-generated images specifically, not user-supplied media — see the Roadmap item below about reusing it). (An earlier PDF/image text-extraction feature existed for a different, now-removed purpose — feeding extracted text/base64 into a prompt — see git history if it's ever needed again.)
- **Media via URLs only** — no drag-and-drop upload for hero videos/images/logos.
- **No history or preview page yet** — `GET /api/generations` (list) exists specifically to back one later, but nothing in the UI calls it yet; the only past-generation visibility today is the live per-generation progress panel right after submitting, plus the "Open app" link.

## 12. Roadmap / next steps

- **Media file storage via Supabase Storage** — let users upload files directly in this tool instead of pasting URLs; the backend would upload to Supabase Storage and pass its public URL to the existing `curl`-download flow. Could reuse the `lpb-images` bucket (§9) and the upload logic already written in `lib/imagePipeline.js`, or use a separate bucket — not decided yet.
- **Auth** — protect the UI and `/api/*` so this isn't open to anyone who can reach the server.
- **History page** — a UI to browse `lpb_generations`/`lpb_projects` using the already-built `GET /api/generations` list endpoint, instead of only ever seeing the most recent result.
- **Site preview** — embed/iframe the deployed site inside this tool instead of only linking out to `liveUrl`.
- **The `ssh` deploy provider and `replit_native` export provider** — both are stubs only (§7), there so switching mechanisms is a one-line env var change; neither is built out.
- **`vps-deploy-service` build isolation** — the standalone deploy service runs `npm install`/`npm run build` directly on the VPS host as a non-root user, with no sandboxing beyond that (see its own README's "Known security limitation" section). Containerizing that build step is the real fix if this ever needs to be hardened further, and is explicitly out of scope for now.

## 13. Working rules

- **Update this file and `docs/` after every significant change.** If you change the generation flow, a prompt template, the schema, or the UI, the relevant section here (and in `docs/`) needs to change in the same pass — not "later."
- **Ask before assuming.** If a request is ambiguous or could be implemented multiple reasonable ways, ask rather than picking one silently.
- **Never delete or modify `server/.env`.** See §4 — this is repeated here because it is the single most important rule in this file.
