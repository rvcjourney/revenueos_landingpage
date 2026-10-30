# Editing header, footer, and head code directly in a client repo

This applies to **HTML-gen (static) sites only** — the flat, multi-page
`.html` sites this app builds by default today (`client-<slug>` repos with
`index.html`, `about.html`, etc. at the repo root or `appDir`, no `vite.config`,
no React components). It does **not** apply to the older React/Replit-built
sites (no `partials/` folder, nothing to edit this way) or to any site this
app didn't build at all (e.g. a client's existing WordPress site).

## Where things live

Every page in the repo has three marked regions:

```html
<head>
  <!-- lpb-head:start — edit partials/head.html, not this block -->
  ...
  <!-- lpb-head:end -->
</head>
<body>
  <!-- lpb-header:start — edit partials/header.html, not this block -->
  ...
  <!-- lpb-header:end -->
  <main>page content</main>
  <!-- lpb-footer:start — edit partials/footer.html, not this block -->
  ...
  <!-- lpb-footer:end -->
</body>
```

The real content lives in three files at the repo root (or inside `appDir`
for a monorepo-shaped repo):

- `partials/header.html` — the nav/header, shared by every page.
- `partials/footer.html` — the footer, shared by every page.
- `partials/head.html` — GA, Google Search Console verification, pixels, or
  any other `<head>`-level code, shared by every page.

## What to do

**To change the header or footer:** edit `partials/header.html` or
`partials/footer.html` directly, commit, push to `main`. The next deploy
copies that file's content into every page's matching marker — you never
need to touch an individual page.

**To add GA, a GSC verification tag, a pixel, or any other head code:** edit
`partials/head.html` directly, same way. If this project already has a GA
measurement ID set in studio, you'll see a block there marked:

```html
<!-- lpb-ga:start — managed by this project's GA setting in studio; edit the GA field there, not this block -->
...
<!-- lpb-ga:end -->
```

Leave that block alone (it's kept in sync automatically whenever the GA
field changes in studio) — add anything else above or below it freely.

**Never edit the marked block inside an individual page.** It gets fully
replaced from the partial on the next deploy — any change made there is
silently overwritten, not merged.

## How it actually takes effect

Nothing runs at commit time. The stamping happens on the deploy service,
right before Caddy is told about the new build — so pushing to `main` (which
triggers a redeploy automatically) is enough; there's no separate "re-stamp"
step to run yourself.

## If a site has no `partials/` folder

Then it predates this feature and hasn't been migrated yet — editing a
page's header/footer directly is the current reality for it (same as every
site before this existed). Ask whoever runs `server/migrate-html-gen-partials.js`
to migrate it, or make one real edit through studio (any "Make changes"
request, a theme change, or a logo replace) — that also creates the
`partials/` files for a site, from whatever is already live, as a side
effect.

## If your edit doesn't seem to show up live

Check that the project actually has a `partials/` folder in the repo at all
— if it doesn't, stamping has nothing to read from and silently does
nothing (by design: never guesses, never overwrites a site that hasn't
opted in). If it does, make sure you pushed to `main` and the deploy
actually ran (check the usual deploy logs) — editing `partials/*.html`
alone, without a deploy, has no effect on the live site.
