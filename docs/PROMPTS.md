# Prompts

How the site-generation prompts work, where each piece is built, and how to edit them.

**Don't edit `CREATE_PROMPT` or `MEDIA_PROMPT` casually.** They're large, deliberately-written templates encoding an entire design system and build spec, pasted in verbatim by the project owner. A careless edit — breaking a `{{PLACEHOLDER}}` token, dropping a section — changes what every future generated site looks like. Read this whole file before touching either one.

## The two templates

`server/prompts/masterPrompt.js` exports two large template strings, pasted in verbatim by the project owner:

- **`CREATE_PROMPT`** — the instruction sent as `create_app_from_prompt`'s `appDescription` when building a brand-new project. Contains three placeholders: `{{COMPANY_DATA}}`, `{{USER_PREFERENCES}}`, `{{COMPANY}}`.
- **`MEDIA_PROMPT`** — sent as `update_app_using_prompt`'s `changeDescription` in a follow-up call, right after a new project is created, but only if the user supplied media links. It has no placeholders — it's used as-is (`fill(MEDIA_PROMPT, {})` is a no-op, called anyway for consistency with the rest of the pipeline).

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

## The media `curl` block

Also not part of either template. If the user supplies media links, `buildMediaDownloadInstructions(mediaLinks)` builds a plain-text block ("Before building, download these files into the project using curl:" + one `curl -L "<url>" -o <dest>` line per link) and it's appended directly onto the end of the already-`fill()`ed `CREATE_PROMPT` text, right before it's sent as `appDescription`. Destination paths: videos → `public/hero-1.mp4, hero-2.mp4…` in upload order, images → `public/images/image-1.<ext>…`, logos → `public/logos/logo-1.<ext>…`, extension guessed from the URL (falling back to `mp4` for video / `png` otherwise).

## Update mode doesn't use any of this

`mode="update"` never touches `CREATE_PROMPT`, `MEDIA_PROMPT`, scraping, theme, or media links. It's one `callClaude()` call over a small inline prompt (`buildUpdateInstructionPrompt` — just the raw `prompt` + `companyData`) whose output becomes `update_app_using_prompt`'s `changeDescription`. This is intentionally the simple path — updates are meant to be quick, targeted change requests against an app that already has its own established design.

## Editing checklist

- Paste your replacement text for `CREATE_PROMPT` or `MEDIA_PROMPT` between the matching `==== ... ====` comment markers in `server/prompts/masterPrompt.js`.
- Keep `{{COMPANY_DATA}}`, `{{USER_PREFERENCES}}`, and `{{COMPANY}}` somewhere in `CREATE_PROMPT` if you want that data to reach Claude — `fill()` won't error if you drop one, it'll just leave that `{{...}}` token as literal text in what gets sent (or, if you remove the token from the template entirely, the value is simply never used).
- No other file needs to change for a prompt-text-only edit — `generate.js` imports the constants by name, not by content.
