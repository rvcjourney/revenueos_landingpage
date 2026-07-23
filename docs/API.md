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
| `files` | file[] | no | currently inert — PDF/image extraction is disabled server-side (commented out in `generate.js`); the frontend has no upload input right now either |

**Response `200`**
```json
{
  "status": "success",
  "project": { "id": "acme-corp-x7f2", "repl_id": "abc123", "company_name": "Acme Corp", "created_at": "..." },
  "bridgeResponse": { "...": "raw response from the create/update bridge call, shape not guaranteed" },
  "mediaBridgeResponse": { "...": "raw response from the media follow-up call — only present when media links were supplied and the create call succeeded" },
  "warnings": ["Website scrape failed: HTTP 404", "Media wiring step failed — the app was created but media may not be attached."],
  "supabaseError": "lpb_projects insert: <message> (only present if a Supabase write failed)"
}
```

`status` is `"success"` or `"error"` depending on whether the **create/update** bridge call succeeded — independent of `supabaseError`, `warnings`, and (for new projects with media) the media follow-up call's own result. "Succeeded" means HTTP 2xx **and** the JSON body doesn't have `"isError": true`. `bridgeResponse` and `mediaBridgeResponse` are always the raw JSON (or `{ raw: "<text>" }` if the bridge didn't return JSON, or `{ error: "<message>" }` if the request itself failed) — the UI should not assume a fixed shape beyond that. If the bridge call for a new project succeeds but the `lpb_projects` insert fails, `project` is still populated (id, repl_id, company_name) from the bridge result and the client-generated id — it just wasn't persisted — so the replId is never lost from the response even when the DB write fails. `warnings` is only present when non-empty — currently populated by a failed website scrape or a failed media follow-up call; neither of those fails the request itself.

**New-project instruction pipeline** (see `docs/PROMPTS.md` for the full detail): scrape `websiteUrl` if given → Claude compiles `prompt` + `companyData` + scraped text into a `COMPANY_DATA` block → `theme` maps to a `USER_PREFERENCES` instruction → both get filled into `CREATE_PROMPT` (along with `companyName` as `{{COMPANY}}`) → if `mediaLinks` is non-empty, a `curl` download block is appended → that whole text is sent as `create_app_from_prompt`'s `appDescription`. If that succeeds and there are media links, a second call to `update_app_using_prompt` (same `replId`, `changeDescription: MEDIA_PROMPT`) wires them into the generated site.

For `mode="update"`, the backend calls `update_app_using_prompt` with `{ replId, changeDescription }`, where `changeDescription` is Claude's instruction from a plain `prompt` + `companyData` prompt (no scraping, theme, or media involved).

**Error responses**
- `400` — missing `prompt`, or missing `projectId` when `mode=update`
- `404` — `projectId` not found (update mode)
- `502` — the Anthropic API call failed

Note that a `200` response with `status: "error"` is also possible and common — that means the Anthropic call succeeded but the bridge call didn't (see the `isError`/HTTP-200 gotcha and the bridge-sleeps gotcha in `CLAUDE.md` §5). If `bridge_response`/`bridgeResponse` looks like a raw connection error rather than a real bridge payload, the bridge's Repl is very likely asleep and needs to be manually opened and run.

Every call (success or failure past the Anthropic step) is logged to the `lpb_generations` table with the final instruction sent to Claude and the raw bridge response, plus (new-project mode) the scraped text, theme, media links, and the media follow-up instruction if one was sent. If a Supabase insert fails, the response includes a `supabaseError` field (string) alongside the fields above — the UI should surface it rather than hide it.
