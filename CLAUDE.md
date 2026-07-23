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
5. **New-project backend logic:** if a website URL was given, the backend scrapes it server-side for context. It then asks Claude to compile everything (prompt + free-text company data + scraped text) into one structured `COMPANY_DATA` fact block, builds a `USER_PREFERENCES` instruction from the theme choice, and fills both into the `CREATE_PROMPT` template (see §7). If media links were provided, a block of `curl` download commands is appended to the end of that instruction.
6. **Update-mode backend logic:** the backend asks Claude to turn the prompt + company data into one plain-language change instruction — no scraping, no theme, no media, no template filling. Much simpler than new-project mode by design.
7. The backend sends the instruction to the Replit MCP bridge: `create_app_from_prompt` for new projects, `update_app_using_prompt` for updates. **This is the step that actually builds or changes the live app.**
8. If a new project was just created **and** media links were supplied **and** step 7 succeeded, the backend immediately makes a second bridge call — `update_app_using_prompt` again, this time with the `MEDIA_PROMPT` template — telling the freshly-created app to wire the downloaded media files into the design.
9. The backend logs the project (new mode only) and a full record of the generation to Supabase, and responds to the UI with the result: success/error status, the project's Replit ID and URL, the media-wiring outcome, any warnings (e.g. a failed scrape), and any Supabase write errors.
10. The UI renders all of that, plus a "show raw response" toggle for debugging.

That's the whole system. There is no other functionality yet — no auth, no saved-history browsing UI, no file uploads (see §10 and §11).

## 2. Tech stack and why

**Backend** — `server/`, Node.js + Express, ES modules (`"type": "module"` in `server/package.json`).
- **Express** — minimal HTTP framework; this API only has two routes, so nothing heavier is justified.
- **`@anthropic-ai/sdk`** — official Claude SDK. Used for every Claude call: compiling `COMPANY_DATA`, and building the plain update instruction.
- **`@supabase/supabase-js`** — official Supabase client, used for all reads/writes to the two tables described in §8.
- **`cheerio`** — server-side, jQuery-like HTML parsing. Used only by the website scraper — much lighter than running a real headless browser just to pull text out of a page.
- **`multer`** — parses the `multipart/form-data` request body. Still required even though there's currently no active file upload, because the request format wasn't changed when uploads were disabled (see §11) and other simple fields still arrive as form fields.
- **`pdf-parse`** — PDF text extraction. Currently unused (see §11) but kept as a dependency since the extraction code is commented out, not deleted.
- **`cors`** — allows the Vite dev server's origin to call this API directly during development.
- **`dotenv`** — loads `server/.env`. See §4.

**Frontend** — `client/`, React + Vite + Tailwind.
- **React 18** — the UI library for *this tool's own* interface. (Note: the *websites this tool generates* also happen to use React — that is a separate, unrelated fact baked into `CREATE_PROMPT`, §7. Don't confuse the two.)
- **Vite** — dev server + build tool; proxies `/api/*` to the Express backend in dev (`client/vite.config.js`).
- **Tailwind CSS** (+ PostCSS + Autoprefixer) — utility-class styling for this tool's own, deliberately plain, functional UI.

**Root** — `concurrently` is the only root dependency; `npm run dev` from the repo root uses it to start both the backend and frontend dev servers with one command.

## 3. Full project structure

`node_modules/` (under `server/`, `client/`, and root) is auto-generated by `npm install` from each directory's `package.json` — never hand-edit or commit it (it's git-ignored). The `package-lock.json` files next to each `package.json` are also auto-generated/maintained by npm; don't hand-edit those either.

```
landing_page_builder/
├── .env.example              # template for server/.env — copy it, don't fill in values here
├── .gitignore                # ignores node_modules/, .env, dist/, *.log
├── package.json               # root: `npm run dev` runs server+client together via concurrently
├── package-lock.json          # auto-generated
├── CLAUDE.md                  # this file
├── docs/
│   ├── SETUP.md                # zero-to-running guide for a new developer
│   ├── API.md                  # endpoint reference for POST /api/generate and GET /api/projects
│   └── PROMPTS.md               # deep dive on the CREATE_PROMPT/MEDIA_PROMPT/fill() system — read before editing prompts
├── supabase/
│   └── schema.sql               # full schema, idempotent — see §8 for how to run it
├── server/
│   ├── package.json             # backend dependencies + `npm run dev` (node --watch index.js)
│   ├── package-lock.json        # auto-generated
│   ├── .env                     # REAL CREDENTIALS — never delete or modify, see §4
│   ├── env.js                   # loads server/.env, validates required vars, exits with a clear error if any are missing
│   ├── index.js                 # express app setup + listen (imports env.js first, before anything else — see the comment in that file)
│   ├── lib/
│   │   └── supabase.js           # Supabase client — its own file because it's shared by both route files
│   ├── prompts/
│   │   └── masterPrompt.js       # exports CREATE_PROMPT, MEDIA_PROMPT, fill() — see §7 and docs/PROMPTS.md
│   └── routes/
│       ├── projects.js           # GET /api/projects — lists projects for the update-mode dropdown
│       └── generate.js           # POST /api/generate — the entire generation pipeline; every helper function it uses lives in this one file (see §6)
└── client/
    ├── package.json              # frontend dependencies + `npm run dev` / `build` / `preview`
    ├── package-lock.json         # auto-generated
    ├── vite.config.js            # dev server config + /api proxy to the backend
    ├── tailwind.config.js
    ├── postcss.config.js
    ├── index.html                 # Vite entry HTML
    └── src/
        ├── main.jsx                # React root render, nothing else
        ├── App.jsx                 # the entire UI in one file: mode toggle, form (new-mode-only website URL / theme / media links section), result panel, and the two fetch() helpers (no separate api.js — they're only used here)
        └── index.css                # Tailwind directives only
```

## 4. Environment variables

All of these live in **`server/.env`** (not the repo root). `server/env.js` loads that file by its absolute path — so it works no matter what directory the process is started from — and checks every required var is present, exiting with a clear message naming exactly which ones are missing if not.

| Variable | Purpose | Required? |
|---|---|---|
| `ANTHROPIC_API_KEY` | Claude API key, used by every `callClaude()` call | yes |
| `MCP_BRIDGE_URL` | Base URL of the Replit MCP bridge (no path — `server/routes/generate.js` appends `/api/tools/call` itself) | yes |
| `MCP_BRIDGE_TOKEN` | Bearer token sent in the bridge's `Authorization` header | yes |
| `SUPABASE_URL` | Supabase project URL | yes |
| `SUPABASE_KEY` | Supabase API key | yes |
| `PORT` | Port the Express server listens on | no — defaults to `3001` |

`.env.example` (repo root) is the template — `cp .env.example server/.env` and fill it in.

> ### 🚫 RULE: never delete or modify `server/.env`
> It holds real, working credentials. It is git-ignored and not part of the tracked repo, so if it's ever lost it cannot be recovered from git history — only from wherever the user originally got those credentials. If a task requires a temporary/dummy `.env` (e.g. to check the server boots), create it somewhere outside this repo, or make absolutely sure any file you create at `server/.env` for that purpose is removed again immediately afterward and never overwrites a pre-existing one. This is also recorded in §12 (Working rules) — it applies everywhere, not just here.

## 5. Replit MCP bridge

The bridge is a separate service (running on Replit) that receives instructions from this backend and actually creates/edits the generated app. This repo only ever calls it — the bridge's own implementation is out of scope for this repo.

**Endpoint:** `POST {MCP_BRIDGE_URL}/api/tools/call`
**Headers:** `Authorization: Bearer {MCP_BRIDGE_TOKEN}`, `Content-Type: application/json`
**Body shape:** `{ "name": "<tool>", "arguments": { ... } }`

All of this is implemented in `callBridgeTool()` in `server/routes/generate.js`. It's wrapped in try/catch and never throws — a network failure comes back as `{ ok: false, data: { error: "<message>" } }`, same shape as any other failure, so callers don't need a separate code path for "the request itself failed" vs. "the bridge said no."

**Two tools, both with confirmed argument shapes:**

- **`create_app_from_prompt`** — creates a brand-new project.
  ```json
  { "appDescription": "<the filled CREATE_PROMPT, plus the media curl block if any>", "app_stack": "react_website" }
  ```
  `app_stack` is always hardcoded to `"react_website"`.

- **`update_app_using_prompt`** — used in **two different situations** with the same shape:
  ```json
  { "replId": "<id>", "changeDescription": "<instruction>" }
  ```
  1. Update-mode: `replId` is the existing project's stored Repl ID, `changeDescription` is the plain Claude-generated update instruction.
  2. The media follow-up after a successful new-project create: `replId` is the ID of the project *just* created in this same request, `changeDescription` is `fill(MEDIA_PROMPT, {})`.

**Confirmed response shape** (for `create_app_from_prompt` — the useful data lives under `structuredContent`):
- `structuredContent.replId` — extracted server-side by `findReplId()` in `generate.js`, stored in `lpb_projects.repl_id`.
- `structuredContent.replUrl` — a link to the live app; read directly out of `bridgeResponse` on the client, never persisted to Supabase.
- `structuredContent.phase` — the bridge's own internal status field. **Not currently used anywhere** — our own `status: "success"/"error"` is computed independently (see the `isError` gotcha below), so don't wire anything to `phase` without checking it's actually reliable first.

The full raw response — whatever its shape — is always stored in `lpb_generations.bridge_response`, regardless of success or failure.

**Gotcha #1 — `isError: true` can hide inside an HTTP 200.** The bridge sometimes returns HTTP 200 with `"isError": true` in the JSON body to signal that the operation actually failed. Reading HTTP status alone would incorrectly report success. `callBridgeTool()` accounts for this with a single flag: `ok: res.ok && data?.isError !== true`. Everything downstream — the `status` field in the API response, whether a new project gets inserted into `lpb_projects` — derives from that one `ok` flag. **Don't read HTTP status alone anywhere else in this flow; always go through `callBridgeTool()`'s `ok`.**

**Gotcha #2 — the bridge Repl sleeps.** The Replit project hosting the MCP bridge is not always-on — if it's been idle, it goes to sleep, and the very next call to it will fail (connection refused / timeout) until someone manually opens and runs it again. **There is no automatic wake-up or retry in this codebase.** If a generation request comes back with `status: "error"` and the `bridge_response` looks like a raw network error rather than a real bridge response, this is almost always the cause — check the bridge Repl is actually running before debugging anything else. See §11 (roadmap) for the plan to fix this with a paid always-on deployment.

## 6. Generation flow in detail (`server/routes/generate.js`)

Every helper below lives in this one file as a plain function — none are split into separate `lib/` files because each is only used here (see §9 for the reasoning behind that convention).

**New-project pipeline** (`mode !== 'update'`):

1. **`scrapeWebsite(url)`** — only runs if `websiteUrl` was provided. Plain `fetch` with a 10-second timeout (`AbortController`), then `cheerio.load()` on the HTML. Strips `script`, `style`, `nav`, `noscript`, `svg`, `iframe`, then pulls `<title>`, `meta[name=description]`, all `h1`/`h2`/`h3` text, and all `p` text into one text blob. **On any failure** (bad URL, timeout, non-2xx, parse error), the error is caught, a message is pushed into the response's `warnings` array, and the pipeline continues with `scrapedText = ''` — a scrape failure never fails the whole request.
2. **`buildCompanyDataPrompt()` + `callClaude()`** — asks Claude to compile `prompt` + `companyData` + `scrapedText` into one `COMPANY_DATA` fact block (company name, positioning, services, target customers, pain points, differentiators, stats, clients, industries, contact details, CTA wording, tone — using only provided facts, never inventing). This compile instruction is inline in `generate.js`, not one of the user-edited templates in `masterPrompt.js`, because the user never needs to edit it.
3. **`buildUserPreferences(theme)`** — a plain lookup table (`THEME_INSTRUCTIONS`) mapping `dark`/`warm`/`light` to an instruction sentence; anything else (including `default` or an omitted value) falls back to an instruction telling Claude to derive the color palette and mood from `COMPANY_DATA` instead of using a preset.
4. **`fill(CREATE_PROMPT, { COMPANY, COMPANY_DATA, USER_PREFERENCES })`** — see §7.
5. **`buildMediaDownloadInstructions(mediaLinks)`** — if `mediaLinks` is non-empty, this builds a `curl -L "<url>" -o <dest>` block and appends it to the end of the filled `CREATE_PROMPT` text. Destinations: videos → `public/hero-1.mp4, hero-2.mp4…` in array order, images → `public/images/image-1.<ext>…`, logos → `public/logos/logo-1.<ext>…`; extension is sniffed from the URL (query string stripped), falling back to `mp4` for video / `png` for anything else.
6. **`callBridgeTool('create_app_from_prompt', { appDescription, app_stack: 'react_website' })`** — the actual create call.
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

## 7. Prompt system (`server/prompts/masterPrompt.js`)

Full breakdown: **`docs/PROMPTS.md`** — read it before touching anything in this file.

**⚠️ Don't edit `CREATE_PROMPT` or `MEDIA_PROMPT` casually.** They are large, carefully-written templates pasted in verbatim by the project owner, encoding an entire design system and build spec. A small careless edit (breaking a `{{PLACEHOLDER}}` token, or removing a section) changes what every future generated site looks like. Edit the text between the `==== CREATE_PROMPT ====` / `==== MEDIA_PROMPT ====` comment markers directly if asked to, and always keep the placeholder tokens intact unless the change is specifically about removing that data source.

The short version:
- `masterPrompt.js` exports **`CREATE_PROMPT`** (used for `create_app_from_prompt`), **`MEDIA_PROMPT`** (used for the media follow-up `update_app_using_prompt` call), and **`fill(template, values)`** — a generic `{{KEY}}` replacer that substitutes any placeholder it has a value for and **leaves anything else untouched** (not blanked), so a partially-filled template stays valid.
- `CREATE_PROMPT` has three placeholders: `{{COMPANY_DATA}}`, `{{USER_PREFERENCES}}`, `{{COMPANY}}`.
- **None of those values are produced in `masterPrompt.js`** — the template only *consumes* them. They're all built in `server/routes/generate.js` (§6): `{{COMPANY}}` is just the form's `companyName`; `{{COMPANY_DATA}}` comes from a Claude call compiling prompt+companyData+scraped text; `{{USER_PREFERENCES}}` comes from the theme lookup table.
- `MEDIA_PROMPT` currently has no placeholders — it's used as-is.

## 8. Supabase

**Table names are `lpb_projects` and `lpb_generations`** — prefixed, not `projects`/`generations`. This prefix exists because of a real production bug: the code once referenced the unprefixed names against a database where the tables actually existed with the `lpb_` prefix, and every write silently no-opped (Supabase doesn't error loudly on a `.from()` call against a nonexistent table in the way you'd expect — the error just comes back in the `error` field, and it was going unchecked). **If inserts ever go missing again, check the table name first.**

**`lpb_projects`**
| Column | Type | Notes |
|---|---|---|
| `id` | `text`, primary key | Readable slug: `company-name-x7f2` (company name + random suffix), built by `makeProjectId()` |
| `repl_id` | `text` | The bridge's Repl ID for this project |
| `company_name` | `text`, not null | |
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
| `created_at` | `timestamptz`, not null | Defaults to `now()` |

There is **no column for the media follow-up call's own response** — only its instruction is persisted. The response is only surfaced transiently as `mediaBridgeResponse` in the API's JSON response (see `docs/API.md`); add a column for it if that's ever needed for auditing.

**How to run a schema change:** edit `supabase/schema.sql`, then paste the *whole file* into the Supabase SQL editor and run it. Every statement in that file is idempotent (`create table if not exists`, `alter table ... add column if not exists`), so re-running the entire file against a database that already has some or all of these tables/columns is always safe — you never need to hand-pick which lines are "new."

## 9. Code style rules

- **Compact, minimal code.** Standard libraries and official SDKs only (`express`, `@supabase/supabase-js`, `@anthropic-ai/sdk`, `multer`, `pdf-parse`, `cheerio`, `cors`, `dotenv` on the backend; `react`, `vite`, `tailwindcss` on the frontend). No ORMs, no state-management libraries, no unnecessary abstractions.
- **No speculative generality.** Don't add config, error handling, or flexibility for scenarios that can't currently happen.
- **A helper only gets its own file if it's shared across multiple files, or the runtime requires it** (e.g. `env.js` has to be its own file and the *first* import in `index.js`, because of how ES module import evaluation order works — see the comment at the top of that file). Otherwise, a helper lives inline in the one file that uses it. This is why `server/routes/generate.js` contains ~10 plain functions instead of being split into a `lib/` per concern, and why `client/src/App.jsx` contains its own `fetch()` helpers instead of a separate `api.js`.
- **Keep the file count as low as possible.** Before adding a new file, check whether the thing genuinely needs to be separate.

## 10. Current status

**Built and verified working:**
- Full new-project pipeline: scrape → compile `COMPANY_DATA` → theme → fill `CREATE_PROMPT` → append media curl block → create call → media follow-up call. Implemented in `server/routes/generate.js`.
- Update-mode pipeline: implemented, deliberately simple.
- `env.js` startup validation — confirmed to correctly detect and report missing vars, and to boot cleanly with a full set.
- `isError: true` / HTTP-200 gotcha — handled in `callBridgeTool()`.
- Supabase table names fixed to the `lpb_` prefix; every write's `error` is checked, logged to the terminal, and surfaced to the API response (`supabaseError`) rather than swallowed.
- Frontend (`App.jsx`): mode toggle, new-mode-only website URL / theme / media links fields (add/remove rows), result panel showing status, Repl link, media-wiring status, warnings (amber), and Supabase errors. Verified by actually driving a real Vite build in a headless browser: field visibility per mode, media-link add/remove, zero console errors.
- `fill()`'s placeholder substitution and `buildMediaDownloadInstructions()`'s curl-line generation — both unit-verified directly (not just read over).

**Not yet tested against the real external services** (only unit/logic-level checks and dummy-credential boot checks have been run in this repo so far):
- A real end-to-end generation against the actual Anthropic API and the actual Replit MCP bridge.
- `update_app_using_prompt`'s response shape — only `create_app_from_prompt`'s response shape (`structuredContent.replId/replUrl/phase`) has been confirmed against a real bridge response. The update-mode and media-follow-up calls are assumed to return something compatible but this hasn't been independently confirmed.
- `scrapeWebsite()` against a range of real, messy websites — the `cheerio` extraction logic is simple and was written carefully, but hasn't been run against real-world pages with unusual markup.

**Known limitations:**
- **The bridge Repl sleeps** and must be manually opened and run before any generation will succeed — no automatic wake-up or retry exists (§5).
- **No authentication** on this tool's own UI/API — anyone with network access can trigger generations or updates.
- **No file storage yet** — media must be publicly reachable URLs the bridge's `curl` calls can hit directly; there's no way to upload a file through this tool and have it hosted somewhere. The old PDF/image upload code is commented out in `generate.js`, not deleted, but it did something different (feeding extracted text/base64 into a prompt) and isn't a substitute for hosted media.
- **Media via URLs only** — no drag-and-drop upload for hero videos/images/logos.
- **No history or preview UI** — every generation is logged to `lpb_generations`, but there's no page to browse past generations or preview a generated site from inside this tool (only the "Open app" link to the live Replit URL).

## 11. Roadmap / next steps

- **Media file storage via Supabase Storage** — let users upload files directly in this tool instead of pasting URLs; the backend would upload to Supabase Storage and pass its public URL to the existing `curl`-download flow.
- **Auth** — protect the UI and `/api/*` so this isn't open to anyone who can reach the server.
- **History page** — a UI to browse `lpb_generations`/`lpb_projects` instead of only ever seeing the most recent result.
- **Site preview** — embed/iframe the generated Replit app inside this tool instead of only linking out to `replUrl`.
- **Paid Replit deployment for the bridge** — move the MCP bridge off a free, sleep-when-idle Repl onto a paid always-on deployment, removing the manual-wake limitation in §5.

## 12. Working rules

- **Update this file and `docs/` after every significant change.** If you change the generation flow, a prompt template, the schema, or the UI, the relevant section here (and in `docs/`) needs to change in the same pass — not "later."
- **Ask before assuming.** If a request is ambiguous or could be implemented multiple reasonable ways, ask rather than picking one silently.
- **Never delete or modify `server/.env`.** See §4 — this is repeated here because it is the single most important rule in this file.
