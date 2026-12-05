# API

Base URL in dev: `http://localhost:3001` (proxied through Vite at `/api/*`).

**Every route below requires `Authorization: Bearer <supabase-access-token>`** — verified via `requireAuth` (`server/lib/auth.js`, see `CLAUDE.md` §5.5), mounted ahead of every route. Missing/invalid/expired token → `401 { "error": "missing bearer token" }` or `401 { "error": "invalid or expired token" }`. Every route below is additionally scoped to the caller's own data (`user_id`) — an id belonging to another user behaves exactly like a nonexistent one (`404`), never a `403` that would confirm it exists.

## `GET /api/projects`
The dashboard-list endpoint: the caller's own projects, newest first, each with its latest generation's stage/status/thumbnail merged in.

**Response `200`**
```json
[
  {
    "id": "acme-corp-x7f2",
    "repl_id": "abc123",
    "company_name": "Acme Corp",
    "created_at": "2026-01-01T00:00:00Z",
    "github_repo": "motm-websites/client-acme-corp-x7f2",
    "live_url": "https://acme-corp-x7f2.b2botix.ai",
    "app_dir": "",
    "user_id": "…",
    "stage": "live",
    "stageStatus": "done",
    "thumbnailUrl": "https://xyz.supabase.co/storage/v1/object/public/landingpage-images/…/hero-poster.webp",
    "latestGenerationId": "…"
  }
]
```
`stage`/`stageStatus`/`thumbnailUrl`/`latestGenerationId` are `null` for a project with no generations yet. `thumbnailUrl` is derived from the latest generation's `generated_images`/`image_manifest` (the manifest entry whose `section` is `"hero"`) — `null` if none has uploaded yet, in which case the UI shows a placeholder instead.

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
| `files` | file[] | no | accepted by the `multer` middleware (still needed to parse the other fields as `multipart/form-data`) but never read — there is no file-upload UI and no server-side extraction code |

For `mode="update"`, `projectId` must belong to the caller (`user_id` match) — otherwise `404`, same as a nonexistent id. There is no `mediaLinks` field — media links were removed end-to-end (UI and backend) once the Gemini image pipeline made manual media URLs unnecessary (`CLAUDE.md` §6/§7).

**Response `200`**
```json
{
  "status": "success",
  "project": { "id": "acme-corp-x7f2", "repl_id": "abc123", "company_name": "Acme Corp", "created_at": "...", "user_id": "..." },
  "generationId": "b3e1...-uuid",
  "bridgeResponse": { "...": "raw response from the create/update bridge call, shape not guaranteed" },
  "warnings": ["Website scrape failed: HTTP 404"],
  "supabaseError": "landingpage_projects insert: <message> (only present if a Supabase write failed)"
}
```

`generationId` is the `landingpage_generations` row's id — pass it to `GET /api/generations/:id` to poll pipeline-stage progress (see below and `CLAUDE.md` §7). It can be `null` if the initial `landingpage_generations` insert itself failed (a `supabaseError` will be present in that case too) — the UI should skip polling when it's null. This response returns as soon as the create/update bridge call and the row update finish; the actual Replit build keeps running in the background and is tracked separately via the stage-progress endpoints, not by this response.

`status` is `"success"` or `"error"` depending on whether the **create/update** bridge call succeeded — independent of `supabaseError`/`warnings`. "Succeeded" means HTTP 2xx **and** the JSON body doesn't have `"isError": true`. `bridgeResponse` is always the raw JSON (or `{ raw: "<text>" }` if the bridge didn't return JSON, or `{ error: "<message>" }` if the request itself failed) — the UI should not assume a fixed shape beyond that. If the bridge call for a new project succeeds but the `landingpage_projects` insert fails, `project` is still populated (id, repl_id, company_name) from the bridge result and the client-generated id — it just wasn't persisted — so the replId is never lost from the response even when the DB write fails. `warnings` is only present when non-empty — currently populated by a failed website scrape; that never fails the request itself.

**New-project instruction pipeline** (see `docs/PROMPTS.md` for the full detail): scrape `websiteUrl` if given → Claude compiles `prompt` + `companyData` + scraped text into a `COMPANY_DATA` block → `theme` maps to a `USER_PREFERENCES` instruction → both get filled into `CREATE_PROMPT` (along with `companyName` as `{{COMPANY}}`) → that whole text is sent as `create_app_from_prompt`'s `appDescription`.

For `mode="update"`, the backend calls `update_app_using_prompt` with `{ replId, changeDescription }`, where `changeDescription` is Claude's instruction from a plain `prompt` + `companyData` prompt (no scraping or theme involved).

**Error responses**
- `400` — missing `prompt`, or missing `projectId` when `mode=update`
- `404` — `projectId` not found, or belongs to another user (update mode)
- `502` — the Anthropic API call failed

Note that a `200` response with `status: "error"` is also possible and common — that means the Anthropic call succeeded but the bridge call didn't (see the `isError`/HTTP-200 gotcha in `CLAUDE.md` §5). If `bridge_response`/`bridgeResponse` looks like a raw connection error rather than a real bridge payload, see the troubleshooting steps in `CLAUDE.md` §5 (check the bridge's `/api/health`, then `systemctl status replit-mcp-bridge` and `journalctl -u replit-mcp-bridge -f` on the VPS).

Every call (success or failure past the Anthropic step) is logged to the `landingpage_generations` table with the final instruction sent to Claude and the raw bridge response, plus (new-project mode) the scraped text and theme. If a Supabase insert fails, the response includes a `supabaseError` field (string) alongside the fields above — the UI should surface it rather than hide it.

Note: for new projects, the bridge's `create_app_from_prompt` call also receives `userSpecifiedAppName` (the `companyName` field) so the Replit app gets a readable title.

## `GET /api/replit-apps`
**Not called from the redesigned UI** (`CLAUDE.md` §5.5) — kept reachable for direct/admin use only, since there's no per-user ownership boundary over the one shared Replit account. Calls the bridge's `list_apps` tool and returns whatever it reports — a recovery tool for apps that exist on Replit but aren't (or no longer are) in `landingpage_projects`.

**Query params:** `query` (string, optional — forwarded to the bridge as a search filter), `limit` (number, optional).

**Response `200`**
```json
{ "apps": [{ "replId": "abc123", "title": "Acme Corp", "replUrl": "https://replit.com/@.../acme-corp", "timeUpdated": "2026-01-01T00:00:00Z" }] }
```

**Response `502`** — the bridge call itself failed: `{ "error": "Failed to list apps from bridge", "bridgeResponse": { ... } }`.

## `POST /api/replit-apps/import`
Imports one app returned by `GET /api/replit-apps` into `landingpage_projects`, if it isn't already there.

**JSON body:** `{ "replId": "abc123", "title": "Acme Corp" }`

**Response `200`**
```json
{ "project": { "id": "acme-corp-x7f2", "repl_id": "abc123", "company_name": "Acme Corp", "created_at": "..." } }
```
If a row for that `replId` already exists in `landingpage_projects`, the existing row is returned unchanged with `alreadyExists: true` added — no duplicate is created.

**Error responses**
- `400` — missing `replId`
- `500` — the Supabase insert failed (`supabaseError` included)

## `GET /api/generations`
Lists generations, newest first — for a future debug/history view (see `CLAUDE.md` §12). Not currently called by the main form.

**Query params:** `limit` (number, optional, default 20).

**Response `200`**
```json
[{ "id": "b3e1...-uuid", "project_id": "acme-corp-x7f2", "stage": "site_building", "stage_status": "running", "created_at": "2026-01-01T00:00:00Z" }]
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
    { "id": "hero-poster", "path": "public/images/hero-poster.webp", "storage_url": "https://xyz.supabase.co/storage/v1/object/public/landingpage-images/<generationId>/hero-poster.webp", "status": "uploaded" },
    { "id": "service-1", "path": "public/images/service-1.webp", "storage_url": null, "status": "failed", "error": "429 RESOURCE_EXHAUSTED: quota exceeded for generate_content_free_tier_requests" }
  ],
  "githubRepo": "motm-websites/client-acme-corp-x7f2",
  "validationResult": {
    "passed": false,
    "appDir": "artifacts/acme-corp",
    "checks": [
      { "name": "commit_confirmed", "pass": true },
      { "name": "required_files", "pass": false, "detail": "missing: vite.config.*" },
      { "name": "build_script", "pass": true },
      { "name": "no_leaked_secrets", "pass": true }
    ]
  },
  "liveUrl": "https://acme-corp-x7f2.b2botix.ai",
  "projectId": "acme-corp-x7f2",
  "createdAt": "2026-01-01T00:00:00Z",
  "updatedAt": "2026-01-01T00:05:00Z",
  "bridgeResponse": { "...": "the raw stored bridge_response for this row, shape not guaranteed — see CLAUDE.md §5" },
  "deployResult": { "provider": "vps_service", "ok": true, "liveUrl": "https://acme-corp-x7f2.b2botix.ai" }
}
```
`stage` is one of the 10 names in `server/lib/stages.js`'s `STAGES` list — every stage is implemented as of this pass. `stage_status` is `running` / `done` / `failed`. `error` is the stored `error_message` — normally only non-null when `stage_status` is `failed`, **except for `image_generation`**, which can be `done` with a non-null `error` holding a partial-failure summary like the example above (one bad image doesn't fail that stage, but the summary is still surfaced without needing to inspect `generatedImages`). `replId`/`replUrl` are pulled from the row's stored `bridge_response`, not separate columns — via `getStructuredContent()` (`server/lib/mcpBridge.js`), **not** a direct `.structuredContent` read, since the bridge inconsistently wraps that field under an extra `.result` level depending on the call (confirmed from real production data — this caused a real stall where `replId` silently resolved to `null`; see `CLAUDE.md` §5/§7).

`imageManifest` is the row's `image_manifest` column — `null` until the `image_manifest` stage completes (see `docs/PROMPTS.md` for the full entry contract).

`generatedImages` is the row's `generated_images` column — `null` until `image_generation` starts, then an array with one entry per manifest entry, updated incrementally as generation/upload progresses. `status` per entry: `failed` (Gemini generation failed after its retry), `generated` (made + optimized, not yet uploaded — a brief transient state), `uploaded` (has a real `storage_url`), or `upload_failed` (generated fine, but the Supabase Storage upload failed). `failed` entries also carry an `error` field — the real, unwrapped Gemini error message (see `CLAUDE.md` §11 for a confirmed real cause: a `429`/`limit: 0` free-tier quota block, not a code bug).

`githubRepo`/`liveUrl` aren't columns on `landingpage_generations` at all — both come from one on-demand lookup against `landingpage_projects` for this row's `project_id`. `githubRepo` is `null` until `github_sync` has completed successfully at least once for that project; once set, it's `"<org>/<repo>"` — build a link as `https://github.com/<githubRepo>`. `liveUrl` is `null` until the `live` stage reaches `done` — note that's a stricter condition than the `deployment` stage merely succeeding: `deployment` can be `done` while `live` is `failed`, if the deploy provider reported success but the site didn't actually respond when checked (see `CLAUDE.md` §7's `checkLive()`). `liveUrl` only gets set once that check passes.

`validationResult` is the row's `validation_result` column — `null` until the `validation` stage runs, which only happens after a confirmed `github_sync`. `passed` is `true` only if every entry in `checks` has `pass: true`; a failed check carries a `detail` string explaining what's wrong, a passed one omits it. `checks` always has exactly 4 entries in this order: `commit_confirmed`, `required_files`, `build_script`, `no_leaked_secrets`. `appDir` is the subdirectory within the repo where `required_files`/`build_script` actually looked (`""` for repo root) — the Agent pushes its entire pnpm monorepo workspace, not just the site, so this is rarely `""` in practice; `null` only if no `vite.config.*` could be found anywhere in the repo. Also persisted to `landingpage_projects.app_dir` so `deployment` (and a resumed `deployment`/`validation`) reuse the same detected directory. See `CLAUDE.md` §7 for the detection algorithm.

`projectId`/`createdAt`/`updatedAt`/`bridgeResponse`/`deployResult` are the row's `project_id`/`created_at`/`updated_at`/`bridge_response`/`deploy_result` columns, returned as-is (the last two raw, not reshaped) — added to back the UI's elapsed-time display and its "Show raw stage data" debug toggle. `deployResult` is `{ provider, ok, liveUrl?, detail? }`, `null` until the `deployment` stage runs.

**Response `404`** — no generation with that id.

## `POST /api/generations/:id/complete`
Manual fallback for when the background build-completion poller can't reliably detect completion itself (see `CLAUDE.md` §7) — the UI's "Mark as complete" button. Cancels any in-progress poll for this generation, then calls `completeBuildAndContinue()` — the same function the poller's own `DONE` detection calls — which marks `site_building` `done` and kicks off the same chain the automatic path would have: image-manifest retrieval, then Gemini image generation, Supabase Storage upload + injection, GitHub sync, validation, and deployment (fire-and-forget; this response doesn't wait on any of it, since the full chain can take anywhere from 30s to several minutes).

**If a `replId` can't be found for this row**, the row is marked `site_building`/`failed` with a clear message instead of the route silently doing nothing — a past version of this route did nothing in that case, which read as an indefinite stall with no indication why.

**Response `200`**: `{ "ok": true }`. Always succeeds, even if the id doesn't correspond to a real row (the underlying update just silently affects zero rows).

## `POST /api/generations/:id/resume`
Re-triggers the pipeline continuation from whatever stage a generation is *currently* stuck on, without regenerating from scratch (regenerating re-spends Replit Agent credits). Looks at the row's `stage` and re-runs the same function every other path already uses for that stage — see `CLAUDE.md` §7 for the full per-stage dispatch table.

**Query param `from`** (optional) — rewinds the row to an earlier stage before dispatching, instead of resuming from wherever it currently sits. E.g. `POST /api/generations/:id/resume?from=validation` on a generation already past `validation` and stuck at `deployment` sends it back through `validation`'s app-directory re-scoring (`scoreAppDirCandidates()`, §7) cleanly, without hand-editing Supabase. Must be one of the `STAGES` names (`lib/stages.js`) or the request is rejected with `400`. Omit it (default) for unchanged behavior — resume from the row's current stage.

**Response `200`**: `{ "ok": true, "resumedFrom": "<stage>" }` — `resumedFrom` reflects `from` when given, not necessarily the row's stage at request time (fire-and-forget, same reasoning as `/complete`).

**Error responses**
- `404` — no generation with that id.
- `400` — `{ "error": "..." }` for any of: an unrecognized `?from=` value; the (possibly rewound) stage is `scraping`/`prompt_compilation` (no Replit build exists yet to resume — those run inline in `POST /api/generate`, before any bridge call); no `replId` can be found; or a stage-specific prerequisite is missing (e.g. resuming `validation` without a stored `github_repo`/`last_pushed_commit`, or resuming `image_generation`/`image_injection` without a stored `image_manifest`).

Resuming `image_generation`/`image_injection` re-runs the **entire** stored manifest, including entries that already succeeded — correct, but not the cheapest possible resume for that specific case (see `CLAUDE.md` §11's known limitations).
