# Prompts

How the site-generation prompts work, where each piece is built, and how to edit them.

**Don't edit `CREATE_PROMPT` or `MEDIA_PROMPT` casually.** They're large, deliberately-written templates encoding an entire design system and build spec, pasted in verbatim by the project owner. A careless edit — breaking a `{{PLACEHOLDER}}` token, dropping a section — changes what every future generated site looks like. Read this whole file before touching either one.

## The two templates

`server/prompts/masterPrompt.js` exports two large template strings, pasted in verbatim by the project owner:

- **`CREATE_PROMPT`** — the instruction sent as `create_app_from_prompt`'s `appDescription` when building a brand-new project. Contains three placeholders: `{{COMPANY_DATA}}`, `{{USER_PREFERENCES}}`, `{{COMPANY}}`.
- **`MEDIA_PROMPT`** — **historical, not called by anything anymore.** It used to be sent as `update_app_using_prompt`'s `changeDescription` in a follow-up call right after a new project was created, but only if the user had supplied media links. **Media links (the whole URL-link-based media feature) were removed end-to-end, UI and backend**, once the Gemini image pipeline (`CLAUDE.md` §7) made manual media URLs unnecessary — there's no `mediaLinks` field on `POST /api/generate` anymore (`docs/API.md`) and nothing in `generate.js` references `MEDIA_PROMPT`. It's kept exported from `masterPrompt.js` only for reference/history.

Both are plain JS template literals — no build step, no compilation. To change either, edit the text between the `==== CREATE_PROMPT ====` / `==== MEDIA_PROMPT ====` comment markers in `masterPrompt.js` directly; keep the placeholder tokens (`{{...}}`) intact if you want that data to keep flowing in.

## `fill(template, values)`

```js
export function fill(template, values) {
  return template.replace(/\{\{(\w+)\}\}/g, (match, key) =>
    Object.prototype.hasOwnProperty.call(values, key) ? values[key] : match
  );
}
```

Generic `{{KEY}}` replacement. For every placeholder found in the template, if `values` has a matching property it's substituted in; **if not, the placeholder is left untouched** (not blanked to an empty string) — so an incompletely-filled template stays readable/valid rather than silently losing a section. This means it's safe to reuse `fill()` for a template that doesn't need every possible key filled in on a given call.

## Where each placeholder's value actually comes from

None of this lives in `masterPrompt.js` — the templates only *consume* these values, they don't produce them. All of it is in `server/routes/generate.js`, only for `mode="new"`:

| Placeholder | Built by | How |
|---|---|---|
| `{{COMPANY}}` | route handler | Just `companyName`, the form field, passed straight through. |
| `{{COMPANY_DATA}}` | `buildCompanyDataPrompt()` + one `callClaude()` call | An inline instruction (not user-edited — it's specific to this pipeline, not a general-purpose template) asks Claude to compile `prompt` + `companyData` + the scraped website text into one fact block: company name, positioning, what they do, services, target customers, pain points, differentiators, stats, clients, industries, contact details, CTA wording, tone — using only provided facts, never inventing. Claude's text response *is* the `{{COMPANY_DATA}}` value. |
| `{{USER_PREFERENCES}}` | `buildUserPreferences(theme)` | A plain lookup table (`dark`/`warm`/`light`/`default`) mapping the theme select to an instruction sentence. `default` (also the fallback for any unrecognized value) explicitly tells Claude to derive the color palette and mood from `COMPANY_DATA` instead of using a preset — this is why the scrape step matters even though scraped text never appears in `CREATE_PROMPT` directly: it flows in through `COMPANY_DATA`. |

## The website scrape

`scrapeWebsite(url)` in `generate.js`: plain `fetch` (10s timeout via `AbortController`) + `cheerio.load()`. Strips `script`, `style`, `nav`, `noscript`, `svg`, `iframe`, then pulls `<title>`, `meta[name=description]`, all `h1`/`h2`/`h3` text, and all `p` text into one text blob. That blob is what feeds `buildCompanyDataPrompt()` above — it is never inserted into `CREATE_PROMPT` on its own.

If `websiteUrl` isn't provided, or the fetch/parse fails for any reason, this step is skipped/caught and a message is pushed into the API response's `warnings` array — the rest of the pipeline continues with an empty scraped-text string, it doesn't fail the request.

## The media `curl` block (removed)

**This no longer exists — historical section, kept so this doc isn't silently missing an explanation if you find a reference to it in old code/commits.** There used to be a `buildMediaDownloadInstructions(mediaLinks)` helper that built a plain-text curl-download block and appended it to the filled `CREATE_PROMPT` text, driven by a `mediaLinks` field the New Project form collected. The entire feature (form fields, backend field, helper function, `MEDIA_PROMPT` follow-up call above) was removed end-to-end once the Gemini image-manifest pipeline (below) made manual media URLs unnecessary. `POST /api/generate` has no `mediaLinks` field today (`docs/API.md`).

## The image-manifest contract

`CREATE_PROMPT` forbids Replit from generating, sourcing, or hotlinking any images itself — every image slot must use the existing themed fallback panel if no local file already exists for it (from user-supplied media downloaded via curl, above), so the site is fully working before any real images arrive. Its mandatory final step is writing `image-manifest.json` at the project root: a JSON array with one entry per missing image slot.

**Slots that need an entry:** the hero poster, one per service/offering card, one per industry/segment card, one per proof/case card, one per article/insight card, and the og-image. Industry/proof/insight cards previously had no image treatment at all (chips/icon-panels only) — the template now gives them one, specifically so this list has something to enumerate. **Client logos are excluded** — they're handled by the separate, existing media-link/curl mechanism above and are never part of the manifest.

**Entry schema** (your example, verbatim from `CREATE_PROMPT`):
```json
{
  "id": "hero-poster",
  "prompt": "<detailed Gemini image-generation prompt derived from the company data and this section's context>",
  "aspect": "16:9",
  "width": 1920,
  "height": 1080,
  "section": "hero",
  "path": "public/images/hero-poster.png"
}
```
`path` must exactly match the path that slot's `images.ts` registry entry expects, so dropping a real file there later works with zero code changes. Every `prompt` must be specific to the company's real industry/offerings/content (never generic stock-photo language), photographic/editorial in tone, and must explicitly require no text, no logos, and no watermarks anywhere in the frame.

**Retrieval** (not part of `CREATE_PROMPT` — this is server-side orchestration, see `CLAUDE.md` §7 for the full detail): once `site_building` reaches `done`, `fetchImageManifest(replId)` (`server/lib/mcpBridge.js`) asks the bridge's `ask_question` tool to output `image-manifest.json`'s contents verbatim as JSON, strips a code fence if the answer came wrapped in one, and parses it (rejecting anything that isn't a JSON array). `storeImageManifest()` (`server/lib/buildPoller.js`) wraps that in the `image_manifest` pipeline stage, retrying once after a 30-second delay if the first attempt fails — the Agent may still be writing the file right after reporting the build done — before giving up and marking the stage failed. The result lands in `landingpage_generations.image_manifest`, surfaced to the UI via `GET /api/generations/:id`.

**What happens to the manifest after that** (also server-side orchestration, not part of any prompt template — `server/lib/imagePipeline.js`, full detail in `CLAUDE.md` §7): `image_generation` calls Gemini for each entry's `prompt` sequentially (one retry, then skip on failure — a bad entry never fails the rest), resizes to the manifest's `width`/`height` and converts to WebP via `sharp`; `image_injection` uploads each result to a public Supabase Storage bucket and makes one more bridge call telling the Agent to curl them in and update `src/data/images.ts`. This is skipped gracefully (both stages marked `failed` with a clear message, nothing crashes) if `GEMINI_API_KEY` isn't set — it's an optional env var on purpose.

## Update mode doesn't use any of this

`mode="update"` never touches `CREATE_PROMPT`, `MEDIA_PROMPT`, scraping, theme, or media links. It's one `callClaude()` call over a small inline prompt (`buildUpdateInstructionPrompt` — just the raw `prompt` + `companyData`) whose output becomes `update_app_using_prompt`'s `changeDescription`. This is intentionally the simple path — updates are meant to be quick, targeted change requests against an app that already has its own established design.

## Editing checklist

- Paste your replacement text for `CREATE_PROMPT` or `MEDIA_PROMPT` between the matching `==== ... ====` comment markers in `server/prompts/masterPrompt.js`.
- Keep `{{COMPANY_DATA}}`, `{{USER_PREFERENCES}}`, and `{{COMPANY}}` somewhere in `CREATE_PROMPT` if you want that data to reach Claude — `fill()` won't error if you drop one, it'll just leave that `{{...}}` token as literal text in what gets sent (or, if you remove the token from the template entirely, the value is simply never used).
- Keep the `image-manifest.json` mandatory-final-step instruction (and the "don't generate/source/hotlink" rule above it) if you rewrite `CREATE_PROMPT` — the `image_manifest` pipeline stage (§7 in `CLAUDE.md`) depends on that file actually existing at the end of the build; if you drop the instruction, that stage will just fail every time with a parse/missing-file error.
- No other file needs to change for a prompt-text-only edit — `generate.js` imports the constants by name, not by content.
