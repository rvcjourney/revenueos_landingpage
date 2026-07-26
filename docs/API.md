# API

Base URL in dev: `http://localhost:3001` (proxied through Vite at `/api/*`).

## `GET /api/projects`
List all projects, newest first.

**Response `200`**
```json
[
  { "id": "acme-corp-x7f2", "repl_id": "abc123", "company_name": "Acme Corp", "created_at": "2026-01-01T00:00:00Z" }
]
```

## `POST /api/generate`
`multipart/form-data` body:

| field | type | required | notes |
|---|---|---|---|
| `prompt` | string | yes | user's description of the landing page (update mode: the change request) |
| `companyData` | string | no | free-text company info, folded into `COMPANY_DATA` for new projects |
| `mode` | string | yes | `"new"` or `"update"` |
| `projectId` | string | if `mode=update` | id of the project to update |
| `companyName` | string | if `mode=new` | used to build the project id and fills `{{COMPANY}}` in `CREATE_PROMPT` |
| `websiteUrl` | string | no, new mode only | if set, the backend scrapes it server-side for context (see `docs/PROMPTS.md`) |
| `theme` | string | no, new mode only | `"dark"`, `"warm"`, `"light"`, or anything else/omitted → treated as "default" (match the scraped site) |
| `mediaLinks` | string | no, new mode only | JSON-encoded array of `{"type": "video"\|"image"\|"logo", "url": string}`; entries with an empty `url` are dropped server-side |
| `files` | file[] | no | accepted by the `multer` middleware (still needed to parse the other fields as `multipart/form-data`) but never read — there is no file-upload UI and no server-side extraction code anymore |

**Response `200`**
```json
{
  "status": "success",
  "project": { "id": "acme-corp-x7f2", "repl_id": "abc123", "company_name": "Acme Corp", "created_at": "..." },
  "generationId": "b3e1...-uuid",
  "bridgeResponse": { "...": "raw response from the create/update bridge call, shape not guaranteed" },
  "mediaBridgeResponse": { "...": "raw response from the media follow-up call — only present when media links were supplied and the create call succeeded" },
  "warnings": ["Website scrape failed: HTTP 404", "Media wiring step failed — the app was created but media may not be attached."],
  "supabaseError": "lpb_projects insert: <message> (only present if a Supabase write failed)"
}
```

`generationId` is the `lpb_generations` row's id — pass it to `GET /api/generations/:id` to poll pipeline-stage progress (see below and `CLAUDE.md` §7). It can be `null` if the initial `lpb_generations` insert itself failed (a `supabaseError` will be present in that case too) — the UI should skip polling when it's null. This response returns as soon as the create/update bridge call and the row update finish; the actual Replit build keeps running in the background and is tracked separately via the stage-progress endpoints, not by this response.

`status` is `"success"` or `"error"` depending on whether the **create/update** bridge call succeeded — independent of `supabaseError`, `warnings`, and (for new projects with media) the media follow-up call's own result. "Succeeded" means HTTP 2xx **and** the JSON body doesn't have `"isError": true`. `bridgeResponse` and `mediaBridgeResponse` are always the raw JSON (or `{ raw: "<text>" }` if the bridge didn't return JSON, or `{ error: "<message>" }` if the request itself failed) — the UI should not assume a fixed shape beyond that. If the bridge call for a new project succeeds but the `lpb_projects` insert fails, `project` is still populated (id, repl_id, company_name) from the bridge result and the client-generated id — it just wasn't persisted — so the replId is never lost from the response even when the DB write fails. `warnings` is only present when non-empty — currently populated by a failed website scrape or a failed media follow-up call; neither of those fails the request itself.

**New-project instruction pipeline** (see `docs/PROMPTS.md` for the full detail): scrape `websiteUrl` if given → Claude compiles `prompt` + `companyData` + scraped text into a `COMPANY_DATA` block → `theme` maps to a `USER_PREFERENCES` instruction → both get filled into `CREATE_PROMPT` (along with `companyName` as `{{COMPANY}}`) → if `mediaLinks` is non-empty, a `curl` download block is appended → that whole text is sent as `create_app_from_prompt`'s `appDescription`. If that succeeds and there are media links, a second call to `update_app_using_prompt` (same `replId`, `changeDescription: MEDIA_PROMPT`) wires them into the generated site.

For `mode="update"`, the backend calls `update_app_using_prompt` with `{ replId, changeDescription }`, where `changeDescription` is Claude's instruction from a plain `prompt` + `companyData` prompt (no scraping, theme, or media involved).

**Error responses**
- `400` — missing `prompt`, or missing `projectId` when `mode=update`
- `404` — `projectId` not found (update mode)
- `502` — the Anthropic API call failed

Note that a `200` response with `status: "error"` is also possible and common — that means the Anthropic call succeeded but the bridge call didn't (see the `isError`/HTTP-200 gotcha in `CLAUDE.md` §5). If `bridge_response`/`bridgeResponse` looks like a raw connection error rather than a real bridge payload, see the troubleshooting steps in `CLAUDE.md` §5 (check the bridge's `/api/health`, then `systemctl status replit-mcp-bridge` and `journalctl -u replit-mcp-bridge -f` on the VPS).

Every call (success or failure past the Anthropic step) is logged to the `lpb_generations` table with the final instruction sent to Claude and the raw bridge response, plus (new-project mode) the scraped text, theme, media links, and the media follow-up instruction if one was sent. If a Supabase insert fails, the response includes a `supabaseError` field (string) alongside the fields above — the UI should surface it rather than hide it.

Note: for new projects, the bridge's `create_app_from_prompt` call also receives `userSpecifiedAppName` (the `companyName` field) so the Replit app gets a readable title.

## `GET /api/replit-apps`
Calls the bridge's `list_apps` tool and returns whatever it reports — used by the "Sync from Replit" button in update mode to find apps that exist on Replit but aren't (or no longer are) in `lpb_projects`.

**Query params:** `query` (string, optional — forwarded to the bridge as a search filter), `limit` (number, optional).

**Response `200`**
```json
{ "apps": [{ "replId": "abc123", "title": "Acme Corp", "replUrl": "https://replit.com/@.../acme-corp", "timeUpdated": "2026-01-01T00:00:00Z" }] }
```

**Response `502`** — the bridge call itself failed: `{ "error": "Failed to list apps from bridge", "bridgeResponse": { ... } }`.

## `POST /api/replit-apps/import`
Imports one app returned by `GET /api/replit-apps` into `lpb_projects`, if it isn't already there.

**JSON body:** `{ "replId": "abc123", "title": "Acme Corp" }`

**Response `200`**
```json
{ "project": { "id": "acme-corp-x7f2", "repl_id": "abc123", "company_name": "Acme Corp", "created_at": "..." } }
```
If a row for that `replId` already exists in `lpb_projects`, the existing row is returned unchanged with `alreadyExists: true` added — no duplicate is created.

**Error responses**
- `400` — missing `replId`
- `500` — the Supabase insert failed (`supabaseError` included)

## `GET /api/generations`
Lists generations, newest first — for a future debug/history view (see `CLAUDE.md` §12). Not currently called by the main form.

**Query params:** `limit` (number, optional, default 20).

**Response `200`**
```json
[{ "id": "b3e1...-uuid", "project_id": "acme-corp-x7f2", "stage": "replit_building", "stage_status": "running", "created_at": "2026-01-01T00:00:00Z" }]
```

**Response `500`** — the Supabase select failed (`supabaseError` included).

## `GET /api/generations/:id`
The single-row progress snapshot the UI polls every 5s after a `POST /api/generate` call (see `CLAUDE.md` §7 for the full pipeline-stages design).

**Response `200`**
```json
{
  "stage": "image_generation",
  "stage_status": "done",
  "error": "1 of 6 images failed to generate",
  "replId": "abc123",
  "replUrl": "https://replit.com/@.../acme-corp",
  "imageManifest": [
    { "id": "hero-poster", "prompt": "...", "aspect": "16:9", "width": 1920, "height": 1080, "section": "hero", "path": "public/images/hero-poster.png" }
  ],
  "generatedImages": [
    { "id": "hero-poster", "path": "public/images/hero-poster.webp", "storage_url": "https://xyz.supabase.co/storage/v1/object/public/lpb-images/<generationId>/hero-poster.webp", "status": "uploaded" },
    { "id": "service-1", "path": "public/images/service-1.webp", "storage_url": null, "status": "failed" }
  ],
  "githubRepo": "motm-websites/client-acme-corp-x7f2",
  "validationResult": {
    "passed": false,
    "checks": [
      { "name": "commit_confirmed", "pass": true },
      { "name": "required_files", "pass": false, "detail": "missing: vite.config.*" },
      { "name": "build_script", "pass": true },
      { "name": "no_leaked_secrets", "pass": true }
    ]
  },
  "liveUrl": "https://acme-corp-x7f2.b2botix.ai"
}
```
`stage` is one of the 10 names in `server/lib/stages.js`'s `STAGES` list — every stage is implemented as of this pass. `stage_status` is `running` / `done` / `failed`. `error` is the stored `error_message` — normally only non-null when `stage_status` is `failed`, **except for `image_generation`**, which can be `done` with a non-null `error` holding a partial-failure summary like the example above (one bad image doesn't fail that stage, but the summary is still surfaced without needing to inspect `generatedImages`). `replId`/`replUrl` are pulled from the row's stored `bridge_response.structuredContent`, not separate columns.

`imageManifest` is the row's `image_manifest` column — `null` until the `image_manifest` stage completes (see `docs/PROMPTS.md` for the full entry contract).

`generatedImages` is the row's `generated_images` column — `null` until `image_generation` starts, then an array with one entry per manifest entry, updated incrementally as generation/upload progresses. `status` per entry: `failed` (Gemini generation failed after its retry), `generated` (made + optimized, not yet uploaded — a brief transient state), `uploaded` (has a real `storage_url`), or `upload_failed` (generated fine, but the Supabase Storage upload failed).

`githubRepo`/`liveUrl` aren't columns on `lpb_generations` at all — both come from one on-demand lookup against `lpb_projects` for this row's `project_id`. `githubRepo` is `null` until `github_sync` has completed successfully at least once for that project; once set, it's `"<org>/<repo>"` — build a link as `https://github.com/<githubRepo>`. `liveUrl` is `null` until the `live` stage reaches `done` — note that's a stricter condition than the `deployment` stage merely succeeding: `deployment` can be `done` while `live` is `failed`, if the deploy provider reported success but the site didn't actually respond when checked (see `CLAUDE.md` §7's `checkLive()`). `liveUrl` only gets set once that check passes.

`validationResult` is the row's `validation_result` column — `null` until the `validation` stage runs, which only happens after a confirmed `github_sync`. `passed` is `true` only if every entry in `checks` has `pass: true`; a failed check carries a `detail` string explaining what's wrong, a passed one omits it. `checks` always has exactly 4 entries in this order: `commit_confirmed`, `required_files`, `build_script`, `no_leaked_secrets`.

**Response `404`** — no generation with that id.

## `POST /api/generations/:id/complete`
Manual fallback for when the background build-completion poller can't reliably detect completion itself (see `CLAUDE.md` §7) — the UI's "Mark as complete" button. Cancels any in-progress poll for this generation, marks its `replit_building` stage `done`, and — if a `replId` can be found for this row — kicks off the same chain the automatic poller would have: image-manifest retrieval, then Gemini image generation, then Supabase Storage upload + injection (fire-and-forget; this response doesn't wait on any of it, since the full chain can take anywhere from 30s to several minutes depending on how many images are in the manifest).

**Response `200`**: `{ "ok": true }`. Always succeeds, even if the id doesn't correspond to a real row (the underlying update just silently affects zero rows).
