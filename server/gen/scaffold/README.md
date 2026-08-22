# Generation scaffold

The canonical Next.js skeleton every generated site is cloned from. This is
authored once, by hand, and never regenerated — the pipeline's job is to
clone this folder per project and fill in the parts documented below, never
to write a scaffold from scratch per site.

**Not wired to the generation pipeline yet.** No code in `server/gen/`
currently clones or fills this scaffold, and it has never had
`npm install` run against it. It exists purely as the authored template a
later stage will clone.

## Stack

Next.js 14 (App Router), statically exported (`output: 'export'` in
`next.config.js` — no Node server at runtime, just pre-rendered HTML/CSS/JS),
Tailwind CSS, Framer Motion (`framer-motion`, pinned `^11.0.0` — the same
library the live pipeline's own `CREATE_PROMPT` requires for every Replit-
generated site, see `server/prompts/masterPrompt.js`; no exact version is
pinned there, so this scaffold pins its own known-stable v11 line rather
than leaving it to drift). Deliberately Next 14 + React 18, not the Next 15
/ React 19 line — a static-export scaffold has no use for Next 15's
server-focused changes, and staying on the more broadly proven combination
avoids unnecessary friction.

## What's fixed vs. what the pipeline fills in

**Fixed — authored here, never regenerated per site:**
- `next.config.js`, `tailwind.config.js`, `postcss.config.js`, `jsconfig.json`
- `app/layout.jsx` (imports `Header`/`Footer`, wraps every page)
- `app/globals.css` (the brand token *names* — `--brand-bg`, `--brand-fg`,
  `--brand-accent`, `--brand-accent-2`, `--brand-muted`, `--brand-border`,
  `--brand-font-display`, `--brand-font-body`)
- `components/Header.jsx`, `components/Footer.jsx`, `components/LeadForm.jsx`
- `components/motion/` — `Reveal.jsx`, `Stagger.jsx`, `Parallax.jsx`,
  `MotionImage.jsx`, `Marquee.jsx` (see "Motion primitives" below)
- `app/insights/page.jsx` (the listing shell — see below)
- `app/sitemap.js`

**Filled in per generation:**
- `lib/site.js` — the single site-config object (`projectId`, `siteName`,
  `tagline`, `nav[]`, `contact{}`, `brand{}`, `primaryCTA`). The pipeline
  writes this file wholesale from `plan.json` (see
  `server/gen/plannerAgent.js`'s resolved `contact`/`brand` output) plus the
  project's own slug for `projectId`. Every component reads site identity
  from here and nowhere else — filling in this one file is what re-skins
  the whole site.
- `lib/posts.js` — the blog/insights posts array, appended to by a later SEO
  pipeline stage (mirrors the live pipeline's own existing PSEO convention —
  see the top-level repo's `CLAUDE.md` §8/§14). Field names are load-bearing:
  `slug`, `title`, `excerpt`, `date`, `category`, `readTime`, `image`. Do not
  rename them or restructure the array (no object-keyed map, no nesting).
- `app/globals.css`'s `:root` custom-property *values* (the token names stay
  fixed, only the hex values / font-family strings change).
- `public/images/` — every image a generated page references
  (`/images/<file>.webp`, etc.) is copied in here. Empty (just a `.gitkeep`)
  in this template.
- One `app/<slug>/page.jsx` per page `plan.json` actually plans for that
  site (see below) — `app/services/page.jsx` in this template is an
  *example* of the pattern, not guaranteed content; a real site only gets a
  `/services` directory if its own plan calls for one.

## Routing shape for a statically-exported multi-page site

One **literal directory per planned page** — `app/services/page.jsx`,
`app/who-we-serve/page.jsx`, `app/contact/page.jsx`, and so on — not a
dynamic `app/[slug]/page.jsx` catch-all with `generateStaticParams()`.

This was a deliberate choice, not the default: a catch-all dynamic route
works fine under `output: 'export'`, but it adds a layer of indirection
(`generateStaticParams()` has to enumerate every slug up front, and every
page then goes through one shared component with a `params.slug` branch)
for no real benefit here, since the pipeline already knows the exact,
small, fixed set of pages a site has the moment `plan.json` exists. Literal
per-slug directories map 1:1 with the pipeline's own natural unit of work
(one `content/<slug>.json` file in, one `app/<slug>/page.jsx` file out),
need no shared branching component, and are the simpler thing to generate
correctly. `app/page.jsx` is always Home (`plan.json`'s `slug: "/"`) and
never has its own subdirectory.

A per-post detail route for Insights (`app/insights/[slug]/page.jsx`) is a
natural next addition once the SEO pipeline that populates `lib/posts.js`
actually exists, but is intentionally not part of this scaffold pass — the
listing page's card links already point at `/insights/<slug>`, they simply
have nowhere to resolve to yet.

## How a generated page component is expected to be shaped

Every page component:
- Is a Server Component by default (no `'use client'` on the page file
  itself). Interactivity/motion is composed in by IMPORTING a client
  component — the motion primitives below, or `LeadForm.jsx` — never by
  putting a hook or an `on*` event handler directly in the page file. If a
  page needs a bespoke piece of interactivity the primitives don't cover,
  that piece belongs in its own small `'use client'` file, imported into
  the (still-Server-Component) page — never inline in the page itself.
- Imports `{ siteConfig }` from `@/lib/site` for anything site-wide (nav,
  contact, brand) — never receives these as props, never hardcodes them.
- Never imports or renders `Header`/`Footer` itself — `app/layout.jsx`
  already wraps every page with both.
- Reads color exclusively via the `brand-*` Tailwind utilities
  (`bg-brand-accent`, `text-brand-fg`, `border-brand-border`, ...),
  including with opacity modifiers and gradients built FROM those
  utilities (`from-brand-accent`, `bg-brand-accent/20`, ...) — prefer
  tokens over a literal hex value; a literal hex is a last resort for a
  shade no token/token-derived value can produce, not a default choice —
  so a brand swap is almost always purely a `lib/site.js`/`globals.css`
  edit, never a component edit.
- Renders a `<LeadForm />` wherever the page's plan calls for a conversion
  point (see `components/LeadForm.jsx` — it already POSTs the exact
  `{ projectId, name, email, phone, company, message }` shape
  `server/routes/leads.js`'s live `/api/leads` endpoint expects).

## Motion primitives (`components/motion/`)

Five small, generic, prop-driven client components — the ONLY interactivity
primitives a generated page composes with for motion/scroll effects. Each
starts with `'use client'`; a page importing one stays a Server Component
itself, since importing a client component into a server component is
exactly what static export supports (see "Static export + client
components" below).

- **`Reveal`** — fades/slides one element up as it scrolls into view
  (`whileInView`). The general-purpose "this appears on scroll" wrapper;
  reach for this before writing a bespoke `whileInView` block inline.
  `<Reveal><h2>...</h2></Reveal>`
- **`Stagger`** / **`Stagger.Item`** — reveals a list of children one after
  another instead of all at once. Wrap the list container in `<Stagger>`
  and each item in `<Stagger.Item>`.
  ```jsx
  <Stagger className="grid grid-cols-3 gap-6">
    {items.map((item) => (
      <Stagger.Item key={item.id}><Card {...item} /></Stagger.Item>
    ))}
  </Stagger>
  ```
- **`Parallax`** — a light scroll-linked vertical translate
  (`useScroll`/`useTransform`) for background/image depth. Subtle by
  default (`distance` defaults to 40px) — this is a depth treatment, not a
  gimmick.
- **`MotionImage`** — a plain `<img>` that fades up and scales in slightly
  on scroll. Forwards every normal `<img>` prop (`src`, `alt`, `width`,
  `height`, ...); wrap it in your own `div` for container-level
  clipping/rounding.
- **`Marquee`** — the one primitive here that is NOT scroll-triggered: a
  slim strip of `items` (strings) that scrolls continuously and loops
  seamlessly, forever, starting the instant it paints. Built with a plain
  CSS `@keyframes` animation, not framer-motion — see the file's own
  top-of-file comment for why. `<Marquee items={['Manufacturing', 'Retail', 'Logistics']} className="text-sm text-brand-muted" />`

Every prop, default, and design rationale is documented as a comment at the
top of its own file — read the file directly for the full contract before
using it.

### Static export + client components

A `'use client'` component is fully compatible with `output: 'export'` —
Next.js pre-renders its initial HTML at build time exactly like a Server
Component, then ships the component's JS to hydrate and run client-side in
the browser (that hydration is what makes `whileInView`/`useScroll`/etc.
actually animate). This is standard, documented Next.js static-export
behavior, not something specific to this scaffold — what static export
actually forbids is a component that needs a LIVE SERVER at request time
(a dynamic route with no `generateStaticParams()`, `cookies()`/`headers()`
without static params, ISR revalidation, a Route Handler doing per-request
work). None of the motion primitives above touch any of that — they run
entirely in the browser, with no server dependency at all.

## Where images go

`public/images/<file>` — referenced from a page component as
`/images/<file>` (Next's static-export convention: everything under
`public/` is served from the site root). `images.unoptimized: true` in
`next.config.js` means these are served as-is, with no build-time
resizing — any resizing/format conversion (the live pipeline's own image
pipeline already does this with `sharp`, see `server/lib/imagePipeline.js`)
must happen before a file lands here, not after.
