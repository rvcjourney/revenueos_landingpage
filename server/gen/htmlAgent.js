// Stage 4b — the SECOND design/build output target, alongside
// designAgent.js. Turns one page's FINAL written content (contentAgent.js's
// output — the exact same content designAgent.js consumes) into a real,
// complete, self-contained static HTML page, using SKILL.md's OWN NATIVE
// format: semantic HTML + a <style> block + a <script> block, no framework,
// no build step. designAgent.js exists because THIS pipeline's live
// scaffold target is React/Next.js; this file exists because that's a
// pipeline adaptation, not what the skill actually describes when followed
// literally — this is SKILL.md followed as originally authored. Only the
// design/build step differs from the designAgent.js path: crawling
// (crawler.js), planning (plannerAgent.js), and content-writing
// (contentAgent.js) are all fully reused as-is (see run-html.js, which
// reads the SAME plan.json/content/<slug>.json a prior run-plan.js/
// run-content.js run already produced).
//
// ONE streaming Claude call per page — NOT anthropic.messages.create() —
// same established, previously-confirmed lesson dataAgent.js/plannerAgent.js/
// contentAgent.js/designAgent.js already follow: a plain non-streaming call
// hangs once the response gets long enough, and a complete HTML document
// plus a large skill-context prompt is a response of exactly that size.

import fs from 'node:fs/promises';
import path from 'node:path';
import { createLlmClient } from '../lib/llmClient.js';
import * as cheerio from 'cheerio';
import { loadSkillText, extractFencedBlocks } from './designAgent.js';
import { detectThemeFromCrawl, firstSaturatedColor, isUsableAccentColor } from './assembleSite.js';
import { slugToHtmlFileName } from './generateSite.js';
import { recordUsage } from '../lib/usage.js';
import { LEADS_ENDPOINT, BASE_DOMAIN } from '../lib/platformDomain.js';

const anthropic = createLlmClient();

// ==== system prompt ====

// Appended AFTER the full skill text (SKILL.md + references), per this
// stage's own assembly order — same convention designAgent.js already
// established: the skill establishes the design authority first, this
// block then tells the model how that authority applies for THIS output
// target specifically. Deliberately short (per the same "SKILL.md decides,
// this only states the few things that actually override it" philosophy
// designAgent.js's own OPERATING_MODE_BLOCK follows) — there is far less to
// say here than for the Next.js target, because this target needs almost
// no adaptation: SKILL.md was ORIGINALLY authored for exactly this format
// (one HTML file, CSS in a <style> block, vanilla JS), so there is no
// "disregard the flat-file architecture" caveat to give at all — the one
// still needed for designAgent.js's React/Next.js target — and no
// Output Target Note to defer to either.
const OPERATING_MODE_BLOCK = `================================================================================
OPERATING MODE (this pipeline's HTML-output adaptation of the skill above — applies now)
================================================================================

Work autonomously, start to finish — there is no human available to answer a question or approve a step, so never ask one and never pause; decide and proceed.

Build a complete, premium, self-contained static page as SKILL.md specifies: semantic HTML, CSS in a single \`<style>\` block, vanilla JavaScript in a single \`<script>\` block. Follow the skill COMPLETELY — its layout, section rhythm, the industries/services marquee, motion/animation, scroll effects, footer design, and quality bar all apply in full, exactly as written; this is the skill's own native format, not an adaptation of it. No frameworks, no build step, no external CSS/JS files, no CDN dependency — this single HTML file must run entirely on its own, opened directly from disk or served as one flat file plus its assets/ folder.

CRASH-PROOFING — WIDGET JS MUST FAIL SILENTLY, NEVER HALT THE PAGE: wrap each interactive widget's setup code in its own \`try { ... } catch (e) {}\`, and null-check every \`getElementById\`/\`querySelector\` result before using it (e.g. \`if (el) { ... }\`) rather than assuming the element exists. One widget's runtime error must never be able to stop any other script on the page from running — see the LEAD FORM instruction below for why the contact form itself is isolated into its own separate script for exactly this reason.

SCOPE ALL STRUCTURAL/POSITIONING CSS TO IDS OR CLASSES — NEVER a bare element selector like \`nav {\`, \`header {\`, \`section {\`, \`footer {\` for a layout/position/fixed rule, because multiple such elements exist on a real page and a bare selector collides across every one of them (confirmed as a real bug: a bare \`nav { position: fixed; ... }\` rule also pinned an unrelated footer \`<nav class="footer-legal">\` to the top of the page, stacking an empty bar over the real header). The site's header \`<nav>\` MUST carry \`id="nav"\`, and every rule that positions or styles it as the header (\`position: fixed\`/\`sticky\`, its \`.scrolled\` state, any descendant rule, etc.) must be scoped to \`#nav\` — e.g. \`#nav\`, \`#nav.scrolled\` — never a bare \`nav\` selector. Any other \`<nav>\` on the page (a footer's legal-links nav, etc.) must never be affected by the header's own rules — it stays in normal document flow unless its own class explicitly says otherwise. The same scoping discipline applies to every other repeated element type on the page, not just nav.

Every image element (\`<img>\`, and any \`<svg>\`/\`<video>\`) must be able to shrink to fit its container — never let a body-section image's own intrinsic size force its container wider than intended. A global \`img, svg, video { max-width: 100%; height: auto }\`-style rule (or equivalent per-element sizing) is expected somewhere in your CSS.

LOCKED — THE PALETTE AND THE FONT FAMILY, NOT THE DESIGN: use ONLY the brand palette resolved from plan.brand (accent / bg / fg), provided below as literal CSS custom-property values — declare them (e.g. on \`:root\`) and use them for every color anywhere on the page; never a different or invented hex value. The canvas mode (light vs dark) is already resolved from the real scraped site, provided below — design WITH that mode, never against it. The font family is likewise already resolved (display + body, provided below with its exact embed snippet) — use ONLY that family for every heading, paragraph, label, and button on the page; never substitute a different family or invent your own. In every OTHER respect — layout, composition, sizing/hierarchy/pairing rhythm, motion, section count and order — the skill decides.

Use the provided CONTACT details for the footer/contact section exactly as given — never invent a phone number, email, or address beyond what's provided. Use the provided PAGE CONTENT as this page's copy, verbatim: grounded source material, not a prompt to paraphrase or invent beyond — you arrange, structure, group, and pace it into a real designed page, but every fact/claim on the page must trace back to it.

HEADER LOGO — MANDATORY ON EVERY PAGE: the header must always display a real brand mark, never a placeholder or an invented image — either the exact external LOGO URL provided below (rendered directly as an \`<img src="...">\`), or, when none is provided, a text wordmark of the site/company name. See LOGO below for the exact URL and rendering rules when one is given. Never fabricate a logo image, never generate one via the image manifest, never omit the brand mark entirely.

SHARED HEADER & FOOTER — DO NOT BUILD THEM YOURSELF: this site's header (\`<nav>\`) and footer (\`<footer>\`) are generated once, site-wide, and injected automatically into every page immediately after you build it — never include a \`<nav>\` or \`<footer>\` element anywhere in your own output, and never build your own header logo (the HEADER LOGO instruction above governs the SHARED header, not this page — ignore it here). Your page is just its own \`<main>\` content (plus anything else this specific page needs, e.g. its own contact-form section) — write it assuming a shared, fixed/sticky header sits immediately above it and a shared footer sits immediately below it: give your first section enough top spacing to clear a typical fixed header rather than jamming content against the viewport edge, and do not add closing chrome of your own (no repeated nav links, no copyright line, no "back to top" bar) — that is entirely the shared footer's job.

Every site includes a working contact form (fields: Name, Email, Phone, Company, Message) at the end of the home page and on the Contact page — the same form design in both places. Build it as a real HTML \`<form>\` styled with the brand tokens, paired with a clear submit button using the site's primary CTA styling. On submit, prevent the default form submission and use vanilla JS \`fetch\` to POST JSON to \`${LEADS_ENDPOINT}\` with body \`{ projectId, name, email, phone, company, message }\`. The \`projectId\` value is provided to you as PROJECT_ID below — declare it as a literal JS constant in the page's \`<script>\` block (e.g. \`const PROJECT_ID = "...";\`) and use that constant as \`projectId\` in the POST body; it is REQUIRED — the endpoint 400s without it — so it must never be omitted, invented, or a different value. Show a simple inline success message on a 2xx response, and a simple inline error message otherwise (use the response body's \`error\` string when present, a generic fallback otherwise) — this is the real endpoint's actual response contract, do not invent a different one. Place the resolved CONTACT details (email/phone/address/social) near the form, not folded invisibly into it. Note: submissions only succeed when the page is actually served from its real deployed \`*.${BASE_DOMAIN}\` (or connected custom) domain — the live endpoint's CORS policy only allows those origins. Build the form correctly for that deployed context; do not add any workaround for a local/file:// preview being unable to submit — that limitation is expected, not a bug to route around. The form's JavaScript (its \`PROJECT_ID\` constant, submit handler, and \`fetch\` call) must live in its OWN dedicated \`<script>\` block, separate from every other script on the page, so its submit handler attaches independently of any other script's success or failure — this is the one exception to "a single \`<script>\` block" above; every other widget still shares the one main script block, guarded per the CRASH-PROOFING rule above, but the form's own script is never merged into it.

HERO QUALITY FLOOR — guarantees required, composition still yours: whatever layout, alignment, and height you choose for the hero (centered, split, left-aligned, full-bleed, asymmetric — the skill's own Design direction decides), it must clear five bars: (1) the headline contains at least one short phrase set in --brand-accent (a color-fill, underline, or highlight treatment — your choice of word(s) and technique, never the whole headline in accent, per the skill's own "rare doses" rule); (2) any lede/subhead paragraph is capped to a readable measure (roughly 60-70ch, or an equivalent max-width in the unit you're already using) rather than stretching edge-to-edge; (3) the hero has deliberate vertical breathing room above and below its content, not copy jammed against the viewport edge or the section beneath it; (4) if hero text sits over the generated hero image, apply a deliberate contrast treatment behind it — a gradient, scrim, or translucent panel in the brand's own tone, tuned so the text passes the quality floor's real-contrast rule (4.5:1 body, 3:1 large text) against the image's actual content, not assumed; (5) the primary CTA in the hero is visually prominent — sized and styled so it reads as the obvious next action, using the accent per the skill's own restraint rule, not a same-weight link buried among other text. These are floors, not a template: two sites following all five can still look completely different from each other.

HERO SKELETON — MANDATORY STRUCTURE, YOUR OWN CONTENT: every page's hero must be built using this EXACT wrapper structure and class names, nothing renamed or restructured — a \`<section class="page-hero">\` containing, in order: a \`<div class="page-hero-bg">\` (the background image layer, only if this page's hero has one), a \`<div class="page-hero-scrim">\` (the contrast/gradient overlay, only if text sits over that image), a \`<div class="page-hero-content">\` (the positioning wrapper — alignment lives on this element), containing a \`<div class="page-hero-inner">\` (the content box), inside which: your kicker as \`<span class="page-hero-kicker">\` or \`<p class="page-hero-kicker">\`, the \`<h1>\`, any lede/body copy, and a \`<div class="page-hero-actions">\` wrapping the CTA button(s). This is a real, load-bearing contract, not stylistic advice: this site's visual consistency across every page is enforced automatically by targeting these exact class names against whatever you build — using different ones, or a different structure, silently breaks that guarantee for this specific page, leaving its hero looking inconsistent with the rest of the site. Fill every element with THIS page's own real content (headline, kicker text, body copy, image) — never invent or copy another page's copy — but the wrapper structure and class names themselves must match exactly, on every page including Home.

SPLIT BAND SKELETON — MANDATORY STRUCTURE FOR THIS ONE PATTERN: whenever a section pairs an image with taller sibling content — a list, a set of cards, several paragraphs, anything naturally taller than a single image — in a 2-column layout, build it as a \`<div class="split-band">\` (the grid/flex wrapper) containing exactly two children: a \`<div class="split-image-col">\` (the image side) and a \`<div class="split-content-col">\` (the taller content side) — nothing renamed, nothing restructured. This is a real, load-bearing contract, same as HERO SKELETON above: the image column is automatically stretched to fill the row's full height by targeting these exact class names, closing the dead space a shorter image column would otherwise leave beneath it. This applies ONLY to this specific pattern — an image beside genuinely taller sibling content — never to every 2-column layout, and never to a small decorative or inline image (an avatar, an icon, a logo) that was never meant to stretch to fill anything.

LAYOUT BALANCE: more broadly, whenever any section places two sibling columns or panels side by side, avoid leaving a visibly shorter one looking stranded against a taller partner — either give the shorter side genuine content to fill the space, size it deliberately (a fixed aspect-ratio, a background treatment), or reconsider the layout rather than leaving dead white space.`;

// Returns the system prompt as a one-block content array with a
// cache_control breakpoint on that block, instead of a plain string — this
// is the ENTIRE static prefix (skillText is module-cached, OPERATING_MODE_
// BLOCK has zero interpolation, see both above), byte-identical on every
// call from every one of this file's 4 callers (buildHtmlPage,
// buildSharedChrome, editHtmlPage, applyThemeToPage — each already just
// passes this return value straight through to `system` in its own
// anthropic.messages.stream() call, unmodified), so a single cached prefix
// is reused across all four, not just within one. No SDK beta header
// needed — cache_control on a system content block is GA on the live API;
// the installed @anthropic-ai/sdk's own TS types not yet modeling it on the
// non-beta surface is a type-declaration gap only, irrelevant to this
// plain-JS codebase, which sends whatever object shape it's given over
// HTTP regardless of what the SDK's .d.ts file declares.
//
// ttl: '1h' (also GA, same no-beta-header/no-SDK-upgrade reasoning) —
// confirmed necessary from real production data: two edits on the same
// project 5.5 minutes apart both showed cache_write>0/cache_read=0, i.e.
// every real call is landing past the default 5-minute TTL, so the 5m
// default was never actually being read back. The 1h write costs 2x input
// (vs 1.25x for 5m) but pays for itself after just one read within the
// hour, which is the overwhelmingly common case for both the generation
// pipeline (many sequential pages, minutes apart) and "make changes"/theme
// edits (user-paced, often >5 minutes between edits).
async function buildSystemPrompt() {
  const skillText = await loadSkillText();
  return [
    {
      type: 'text',
      text: `${skillText}\n\n${OPERATING_MODE_BLOCK}`,
      cache_control: { type: 'ephemeral', ttl: '1h' },
    },
  ];
}

// ==== user message ====

// Resolves the LOCKED bg/fg/accent tokens deterministically, in code, from
// plan.brand.colors — NOT left to the model's own per-call judgment the way
// designAgent.js's designTokens are. Two reasons this is the right call for
// this output target specifically: (1) designAgent.js's model-chooses-then-
// sharedDesign-propagates mechanism exists to keep MULTIPLE independently
// generated React pages visually consistent with each other; reusing that
// same mechanism here would just be complexity with no payoff, since
// detectThemeFromCrawl()/firstSaturatedColor() already produce the exact
// same values every time they're called for a given plan.brand — every
// page gets identical tokens for free, with no cross-call negotiation
// needed at all. (2) Reusing assembleSite.js's own crawl-theme detection
// (rather than asking the model to interpret plan.brand.colors itself, the
// way designAgent.js's PALETTE MAPPING GUIDANCE does) means this output
// target can never resolve the same site's palette differently than the
// Next.js target does — both read the real scraped site the same way.
// Strict #rrggbb only (case-insensitive) — same shape assembleSite.js's own
// hexToRgb() already requires everywhere else in this codebase (no 3-digit
// shorthand support anywhere else either, so not accepted here). A
// malformed override — "red" (a named color, not hex), "# zzz" (not hex
// digits), "#12" (wrong length) — must fall back to the scraped default,
// never get injected into a CSS custom property as-is; validating BEFORE
// the value ever reaches a template literal is what makes that guarantee
// actually hold, rather than trusting the caller already checked it.
function isValidHexColor(value) {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value.trim());
}

// Local, minimal hex->rgb — deriveShadeOf() below is the only caller, so
// this doesn't warrant importing/duplicating assembleSite.js's own
// (unexported) hexToRgb(); same regex shape as isValidHexColor() above.
function parseHex(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec((hex || '').trim());
  if (!m) return null;
  return {
    r: parseInt(m[1].slice(0, 2), 16),
    g: parseInt(m[1].slice(2, 4), 16),
    b: parseInt(m[1].slice(4, 6), 16),
  };
}

// A darker shade of `hex` (each channel scaled down ~28%) — the
// deterministic last-resort for accent-2 when the palette has no second
// usable hue at all: still visibly distinct from the primary, still
// recognizably related to it (a real "shade," not an arbitrary color),
// works regardless of canvas mode since darkening a hue keeps it usable in
// both light and dark contexts as a hover/secondary tone. Returns null only
// if `hex` itself isn't a valid 6-digit hex — defensive, not reachable in
// normal operation, since callers below only ever pass resolveLockedTokens'
// own already-resolved `accent`, which is always a valid hex by construction
// (override, firstSaturatedColor, or the hardcoded mode-based fallback).
function deriveShadeOf(hex) {
  const rgb = parseHex(hex);
  if (!rgb) return null;
  const shade = (c) => Math.max(0, Math.round(c * 0.72));
  return `#${[shade(rgb.r), shade(rgb.g), shade(rgb.b)].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

// Prefers a second real, usable hue from the crawled palette (skipping the
// primary itself, case-insensitively) over a derived shade — a genuinely
// distinct color the site's own scrape already suggests beats a
// mathematically-darkened variant of the primary, when the palette actually
// has one to offer. Falls through to deriveShadeOf() when it doesn't
// (a palette with only one usable hue, or none at all beyond what became
// the primary).
function deriveSecondaryAccent(colors, primaryAccent) {
  const normalizedPrimary = (primaryAccent || '').toLowerCase();
  const candidate = (colors || []).find((c) => isUsableAccentColor(c) && c.toLowerCase() !== normalizedPrimary);
  if (candidate) return candidate.toLowerCase();
  return deriveShadeOf(primaryAccent);
}

// Exported — same "pure, deterministic, worth unit-testing directly"
// reasoning as resolveLockedFont() below: no network/API call, cheap to test
// against real and synthetic plan.brand shapes.
export function resolveLockedTokens(plan) {
  const theme = detectThemeFromCrawl(plan?.brand?.colors, plan?.brand?.bodyBackground, plan?.brand?.themeOverride);

  // Guarantee shape, identical to themeOverride: validated BEFORE any
  // fallback is even considered, so a real override always wins outright —
  // resolved here, before any Claude call, never left as a hint the model
  // could ignore.
  const primaryOverride = isValidHexColor(plan?.brand?.primaryOverride) ? plan.brand.primaryOverride.trim().toLowerCase() : null;
  const accent = primaryOverride || firstSaturatedColor(plan?.brand?.colors) || (theme.mode === 'light' ? '#1a4d8f' : '#5b8def');

  const secondaryOverride = isValidHexColor(plan?.brand?.secondaryOverride) ? plan.brand.secondaryOverride.trim().toLowerCase() : null;
  // Genuinely nullable — see deriveShadeOf()'s own comment for the one
  // (practically unreachable) case that would leave this null; callers
  // (buildUserMessage/buildEditUserMessage) must omit the token entirely
  // when it is, never inject an empty --brand-accent-2 value.
  const accent2 = secondaryOverride || deriveSecondaryAccent(plan?.brand?.colors, accent);

  return { ...theme, accent, accent2 };
}

// resolveLockedTokens()'s accent2 is genuinely nullable (see its own
// comment) — these two build the LOCKED BRAND TOKENS block's optional
// --brand-accent-2 line/note ONLY when it resolved to something, so a null
// value is omitted entirely rather than ever injecting an empty CSS custom
// property. Kept as clean a CSS-declaration line as --brand-bg/fg/accent
// (no inline commentary on that line, which would corrupt it as CSS) — the
// usage guidance is its own separate sentence, appended after Canvas mode.
function buildAccent2Line(tokens) {
  return tokens.accent2 ? `  --brand-accent-2: ${tokens.accent2};\n` : '';
}
function buildAccent2Note(tokens) {
  if (!tokens.accent2) return '';
  return ` Secondary accent (--brand-accent-2): use ONLY for hover/active states, a secondary CTA tier, or small supporting accents — this is NOT a second primary, never let it compete with --brand-accent for attention, per the skill's own "accent in rare doses" restraint.`;
}

// ==== locked font (site-wide, resolved once per plan) ====
//
// Confirmed as a real bug (separate investigation, not fixed by anything
// above): buildHtmlPage() is called ONCE PER PAGE, each an independent
// Claude call with no memory of a prior page's own font choice — nothing
// in this file locked a font the way bg/fg/accent already were, and
// SKILL.md's own font guidance ("a display face, a body face... pick faces
// from the brand's own world") only ever says WHAT KIND of font, never
// WHICH ONE, so two independent calls interpreting that same vague
// instruction land on different real answers. This is the fix — same
// "resolved once per plan, in code, injected as a directive" shape
// resolveLockedTokens() already uses for color.
//
// A safe, real-character default pairing for when nothing was detected on
// the scraped site at all — SKILL.md's own rule ("Never Inter or Roboto as
// display") only forbids Inter as the DISPLAY face; it's a fine, ubiquitous
// BODY face, so it's used here as exactly that, paired with a distinctive
// display face that isn't a habitual default either.
const DEFAULT_FONT_PAIR = { display: 'Space Grotesk', body: 'Inter' };

// Standard-practice CSS fallback stack, same convention assembleSite.js's
// own wrapFontFamily() already uses for the Next.js/designAgent.js path —
// kept consistent rather than inventing a different fallback shape here.
function wrapFontFamily(name) {
  return `'${name}', system-ui, sans-serif`;
}

// plan.brand.fonts.detected (crawler.js's own extraction — see its own
// comments) is a real, already-populated array by the time this runs.
// ONLY detected[0] is ever read, for BOTH roles independently — a
// deliberate choice, not an oversight: crawler.js's own fonts array is
// built in plain document-encounter order (whichever <style>/<link>/
// stylesheet font-family declaration was found first across the crawled
// pages), with no role tag distinguishing "used on headings" from "used on
// body text" — confirmed by plannerAgent.js's own resolveBrand(), which
// wraps it as `{ detected: [...] }` specifically because, in its own words,
// role names aren't assigned at that stage since "this stage has no real
// basis to assign" them. detected[1], if it exists, could be a second real
// typeface or could just as easily be scrape noise (a widget's own font, a
// rarely-used utility class) — there is no confirmed signal either way, so
// it is never used here. (The sibling Next.js-scaffold pipeline,
// assembleSite.js, DOES fall back to detected[1] for body — a real,
// already-shipped precedent for that heuristic elsewhere in this codebase —
// but this function keeps its own "guarantee, not guess" philosophy: every
// other value it resolves is either an explicit override or a single
// confirmed-real signal, never a second, unconfirmed array slot. A user who
// genuinely wants two different fonts has the correct, explicit tool for
// that below — headingFontOverride/bodyFontOverride — rather than the
// system silently inferring it from scrape order.)
//
// headingFontOverride/bodyFontOverride short-circuit `detected`
// INDEPENDENTLY of each other, exactly how plan.brand.themeOverride/
// primaryOverride already short-circuit their own resolution above — same
// guarantee shape, resolved before any Claude call. Setting only one still
// leaves the other correctly falling through to the SAME scraped detected[0]
// (or DEFAULT_FONT_PAIR) as before this split — never an unset/blank second
// role. Both validated to a non-empty trimmed string here (font NAMES have
// no fixed format to check the way a hex color does — generateSite.js's own
// normalizeFontOverride() already rejects a non-string/empty value before
// either ever reaches here, so this is a second, defensive check, not the
// only one).
// Exported — same "worth unit-testing directly, pure data in/out" reasoning
// as crawler.js's extractBodyBackgroundColor: this resolves deterministically
// from plan.brand alone, no network/API call, so it's cheap to test against
// real and synthetic plan.brand shapes without spending a real generation.
export function resolveLockedFont(plan) {
  const headingOverride =
    typeof plan?.brand?.headingFontOverride === 'string' && plan.brand.headingFontOverride.trim() ? plan.brand.headingFontOverride.trim() : null;
  const bodyOverride =
    typeof plan?.brand?.bodyFontOverride === 'string' && plan.brand.bodyFontOverride.trim() ? plan.brand.bodyFontOverride.trim() : null;
  const detected = plan?.brand?.fonts?.detected?.[0];
  const display = headingOverride || detected || DEFAULT_FONT_PAIR.display;
  const body = bodyOverride || detected || DEFAULT_FONT_PAIR.body;

  const families = [...new Set([display, body])]; // display===body when detected[0] was used — one Google Fonts family, not a duplicate request
  const url = buildGoogleFontsUrl(families);
  const snippet = `<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="${url}" rel="stylesheet">`;

  return {
    display,
    body,
    displayCss: wrapFontFamily(display),
    bodyCss: wrapFontFamily(body),
    url,
    snippet,
  };
}

// A fixed, deliberately small weight set per family (400/500/600/700) —
// covers regular/medium/semibold/bold, the range a real site's headings +
// body + buttons typically need, without loading every weight Google Fonts
// offers. Matches the skill's own "fonts trimmed to only the weights in
// use" rule in spirit — it's a sane general default rather than a
// per-page-tuned exact set, since the model no longer gets to choose the
// embed itself (see this function's own callers: the embed is now a
// literal, code-computed value, never guessed by the model).
const GOOGLE_FONT_WEIGHTS = '400;500;600;700';

// Builds a single Google Fonts CSS2 API URL covering every family in
// `families` (deduped by the caller) — one HTTP request instead of one per
// family. Google's CSS2 API requires a space in a family name to be
// replaced with `+` (e.g. "Space Grotesk" -> "Space+Grotesk"); the rest of
// the name is passed through as-is, since real Google Fonts family names
// use only letters/digits/spaces.
function buildGoogleFontsUrl(families) {
  const familyParams = families
    .map((name) => `family=${encodeURIComponent(name).replace(/%20/g, '+')}:wght@${GOOGLE_FONT_WEIGHTS}`)
    .join('&');
  return `https://fonts.googleapis.com/css2?${familyParams}&display=swap`;
}

// `logoUrl` (an uploaded logo, already hosted on Supabase Storage) wins over
// `plan.brand.logo` (the crawled site's OWN existing logo — populated by
// plannerAgent.js's resolveBrand() from crawler.js's own logo extraction),
// which wins over no logo at all. Either way this is an EXTERNAL URL —
// unlike the manifest images (which get generated by Gemini, saved to
// html-site/assets/, and pushed as base64 blobs, see the images block
// below), a logo is never downloaded, never added to the image manifest,
// never treated as a repo asset — it's referenced directly via a plain
// <img src="<absolute-url>">, exactly like the CONTACT block's own
// plain-data values. Same "explicit flag/value from code, never guessed by
// the model" principle as the LOCKED BRAND TOKENS above — which of the two
// sources is in play is resolved here, not left for Claude to infer.
// Deliberately NOT given the real logo URL or any rendering instructions
// beyond "put the placeholder here" — the AI restyling/replacing an actual
// uploaded logo (inventing its own SVG mark, a text wordmark instead of a
// real image, a filter/recolor) was a real, confirmed bug; the only fix that
// actually guarantees compliance is to never hand the AI the real asset at
// all. applyLogoMarkup() (below) swaps this placeholder for the real,
// deterministic logo/wordmark markup after generation — on every path
// (initial build, edits, theme re-render, re-stamp), not just here.
const LOGO_PLACEHOLDER = '<span data-lpb-logo></span>';
function buildLogoBlock() {
  return `LOGO — the header's and footer's logo/brand slot must contain EXACTLY this placeholder and nothing else: ${LOGO_PLACEHOLDER}
Do not render an <img>, an inline SVG mark, or a text wordmark there yourself — do not invent a logo. Place this exact placeholder in the same spot a logo/brand mark would normally go (the start of the header, and the start of the footer's brand area), and do not wrap it in a link, style it, or add attributes to it. It will be replaced automatically with the real logo (or a text wordmark, if the company has none) after generation.`;
}

function buildSharedContextBlock(sharedContext) {
  if (sharedContext) {
    // heroStyle.css is never shown here — it's injected deterministically
    // after generation (injectHeroLock() below), so showing it in the
    // prompt would be redundant at best. heroStyle.markup IS shown — a
    // concrete real example to reproduce is a materially stronger signal
    // than an abstract rule (see HERO SKELETON above), and matching the
    // structure is what actually determines whether the CSS-injection
    // guarantee has anything real to apply to (see injectHeroLock()'s own
    // comment).
    const { heroStyle, ...contentOnly } = sharedContext;
    const heroReference = heroStyle
      ? `\n\nHOME'S HERO — REPRODUCE THIS EXACT STRUCTURE (see HERO SKELETON above): this is the home page's own hero markup, captured verbatim. Use the SAME class names in the SAME structure shown here, filled with THIS page's own content (headline, kicker text, body copy, image) — never home's copy, never a different skeleton. The visual look (alignment, kicker treatment, scrim, hero animation) will be forced to match this automatically regardless of what you write inside these elements, so getting the structure right is what actually matters here — do not invent a different one.\n\`\`\`html\n${heroStyle.markup}\n\`\`\``
      : '';
    return `SHARED CONTEXT (already established by the home page — reuse this site name, tagline register, and established language; this page must read as belonging to the same site):
${JSON.stringify(contentOnly, null, 2)}${heroReference}`;
  }
  return `SHARED CONTEXT: none yet — this is the first page being built (normally Home). The site name/tagline register/language you establish here becomes the standard every later page inherits, so write deliberately.`;
}

// Rebuild note for the bounded structural retry (generateSite.js) — a
// subpage whose first attempt didn't use the mandated hero skeleton gets
// this appended to its SECOND attempt's user message, escalating from
// "here's an example" to "you must reproduce this."
export function buildHeroStructureRetryNote(heroStyle) {
  return `HERO STRUCTURE CORRECTION — MANDATORY, not a suggestion: your previous attempt for this page did not use the required hero skeleton (see HERO SKELETON above and HOME'S HERO below). Rebuild this page's hero wrapped in the EXACT structure and class names shown here, filling in only THIS page's own headline/kicker text/body copy/image — never home's copy:
\`\`\`html
${heroStyle.markup}
\`\`\``;
}

const OUTPUT_SHAPE_REMINDER = `OUTPUT SHAPE — exactly two fenced blocks, nothing else:

First, a \`\`\`json block with exactly this shape:
{
  "images": [
    { "id": "", "filename": "", "prompt": "", "aspect": "", "width": 0, "height": 0, "section": "", "alt": "" }
  ]
}
Each entry's "prompt" must be derived DIRECTLY from the specific section it belongs to and that section's own actual written copy above — the image must depict what that section is literally about, never a generic/unrelated stock visual. Write real art-direction into each "prompt", not just a subject line: specify composition (framing, camera angle, depth of field), lighting, and a mood that genuinely fits THIS business, and END every prompt with an explicit quality clause requiring a sharp, in-focus, high-detail, photorealistic, premium finish with NO text, NO logos, and NO watermarks anywhere in the frame. "filename" is a plain lowercase file name with an extension (e.g. "hero-export-strategy.jpg", no spaces, no path) — this exact string is what the HTML below must reference. "alt" describes the real image, not a restatement of the section heading.

Then, a \`\`\`html block containing the ENTIRE page as one complete, valid, self-contained HTML document — \`<!DOCTYPE html>\` through \`</html>\`, nothing before or after it. Every image reference in this document (an \`<img src="...">\`, or a CSS \`background-image\`) must point at \`assets/<filename>\` — a RELATIVE path (no leading slash, no domain), using the EXACT SAME "filename" string as its matching manifest entry above, character for character, both directions: every filename referenced in the HTML has a manifest entry, and every manifest entry is referenced somewhere in the HTML. A relative path is required, not a convention — this page and its assets/ folder must work opened directly from disk (file://) per SKILL.md's own preview flow, which an absolute/root-relative path would break.`;

// Builds the canonical, plan-driven nav spec — walks plan.nav (the IA tree
// from plannerAgent.js; every slug in it is guaranteed real, since
// plannerAgent.js sanitizes/derives it before this stage ever sees it). A
// top-level item without children is a plain link; one WITH children is a
// dropdown whose own slug is still a real, clickable parent page. Falls
// back to the old flat plan.pages behavior when plan.nav is absent
// (defensive only — a run from before this change, or any future caller
// that doesn't go through plannerAgent.js's own sanitize/fallback step).
// Reuses slugToHtmlFileName() from generateSite.js — the exact function
// that decides each page's real on-disk filename — rather than a second
// copy, so the nav can never point at a filename that doesn't match what
// actually gets written to html-site/.
// Clean root-absolute path for a nav href — distinct from
// slugToHtmlFileName() (still used unchanged for the actual on-disk
// filename below): the deployed site's Caddy config serves these via
// try_files {path} {path}.html, so "/services" resolves to the real
// services.html file without the model ever needing to write the
// extension into a link.
function slugToCleanHref(slug) {
  if (slug === '/') return '/';
  return '/' + slug.replace(/^\//, '').replace(/\//g, '-');
}

function buildFlatNavLines(pages, currentSlug) {
  return pages.map((p) => {
    const label = p.navLabel || p.title || p.slug;
    const href = slugToCleanHref(p.slug);
    return `- ${label} → ${href}${p.slug === currentSlug ? '  (this is the current page)' : ''}`;
  });
}

function buildTreeNavLines(nav, currentSlug) {
  const lines = [];
  for (const item of nav) {
    const marker = item.slug === currentSlug ? '  (this is the current page)' : '';
    lines.push(`- ${item.label} → ${slugToCleanHref(item.slug)}${marker}`);
    if (Array.isArray(item.children) && item.children.length) {
      for (const child of item.children) {
        const childMarker = child.slug === currentSlug ? '  (this is the current page)' : '';
        lines.push(`  - ${child.label} → ${slugToCleanHref(child.slug)}${childMarker}  [dropdown item under "${item.label}"]`);
      }
    }
  }
  return lines;
}

function buildNavSpec(plan, currentSlug) {
  const pages = Array.isArray(plan?.pages) ? plan.pages : [];
  // NOTE: this branch is dead for any real plan — plannerAgent.js's own
  // output contract guarantees pages.length >= 1 (never 0) even for a
  // genuinely single-page site. The real single-page anchor-nav fix lives
  // in generateSite.js's post-generation block + buildSinglePageAnchorNav()
  // above — it can't happen here, since this function runs BEFORE any
  // page's real section ids exist (see generateSite.js's own stage
  // ordering). Left in place, unmodified, as a harmless no-op.
  if (!pages.length) {
    return 'SITE NAVIGATION: no other pages in this plan — single-page site, so an in-page anchor nav (href="#section") is fine here.';
  }

  const hasTree = Array.isArray(plan?.nav) && plan.nav.length > 0;
  const lines = hasTree ? buildTreeNavLines(plan.nav, currentSlug) : buildFlatNavLines(pages, currentSlug);

  return `SITE NAVIGATION (multi-page — use these EXACT links in the header nav on EVERY page, including this one):
${lines.join('\n')}

The header/nav MUST link using these exact clean root-absolute paths (e.g. href="/services", "/" for home) — never a .html suffix, never a relative filename. Do NOT use in-page anchors (href="#section") for cross-page navigation — anchors remain allowed ONLY for jumping to a section within the CURRENT page itself (e.g. a hero CTA scrolling to a lower section on this same page), never as a stand-in for a link to a different page. An item listed with an indented sub-item below it is a DROPDOWN: build it as a real, accessible dropdown menu — the parent label is itself a real link to its own clean path (from the list above), and the indented items appear in the dropdown beneath it, each linking to its own clean path. EVERY page listed above must appear in the header nav (nested items appear inside their parent's dropdown, not as separate top-level links), including the current page — it may be marked active/styled differently, but it still renders as a real link, never omitted.`;
}

function buildUserMessage({ page, pageContent, plan, sharedContext, projectId, logoUrl, heroStructureNote }) {
  const tokens = resolveLockedTokens(plan);
  const font = resolveLockedFont(plan);

  return `PAGE PLAN (this page only, from plan.json):
${JSON.stringify(page, null, 2)}

${buildNavSpec(plan, page.slug)}

FINAL WRITTEN CONTENT FOR THIS PAGE (verbatim — see OPERATING MODE above):
${JSON.stringify(pageContent, null, 2)}

LOCKED BRAND TOKENS (resolved from the real scraped site — declare as CSS custom properties and use them for EVERY color on the page; never a different or invented hex):
  --brand-bg: ${tokens.bg};
  --brand-fg: ${tokens.fg};
  --brand-accent: ${tokens.accent};
${buildAccent2Line(tokens)}Canvas mode: ${tokens.mode} — design WITH this mode (light: dark text on the light bg; dark: light text on the dark bg), never against it.${buildAccent2Note(tokens)}

LOCKED FONT (resolved once for the whole site — use these locked font faces for all typography; never substitute or invent a different one, and never load a different font from anywhere else):
  Display face (headings, hero text): ${font.displayCss}
  Body face (paragraphs, labels, buttons, everything else): ${font.bodyCss}
Paste this EXACT snippet into \`<head>\`, verbatim, before any other stylesheet — do not alter the URL, the weights, or the preconnect tags:
${font.snippet}
Also declare \`--font-display: ${font.displayCss};\` and \`--font-body: ${font.bodyCss};\` as CSS custom properties alongside the brand tokens on \`:root\` — the site's shared header/footer (injected automatically into this page, see SHARED HEADER & FOOTER above) reference these two variables for their own typography, so they must exist here.

${buildLogoBlock()}

CONTACT (use for the footer/contact section — never invent different contact details):
${JSON.stringify(plan?.contact || {}, null, 2)}

PROJECT_ID (see OPERATING MODE above — declare this EXACT string as a JS constant, e.g. \`const PROJECT_ID = ${JSON.stringify(projectId)};\`, and use it as the \`projectId\` field in the contact form's POST body; never invent or omit it): ${projectId}

${buildSharedContextBlock(sharedContext)}

${heroStructureNote ? `${heroStructureNote}\n\n` : ''}${OUTPUT_SHAPE_REMINDER}

Build this page now, following SKILL.md/references above and OPERATING MODE. Output EXACTLY two fenced blocks and nothing else: first \`\`\`json with the image manifest, then \`\`\`html with the complete page document.`;
}

// { page, pageContent, plan, sharedContext, config }. Never throws for a
// bad/malformed model response — parse failures degrade to
// { ok: false, error, rawText, stopReason }, same resilience convention
// designAgent.js's designPage() already established for this exact class
// of large, structurally fragile response, so a multi-page run-html.js loop
// can report one page's failure and continue with the rest. A setup
// problem (missing config/arguments) still throws immediately — that is a
// caller bug, not a model-response issue.
export async function buildHtmlPage({ page, pageContent, plan, sharedContext, projectId, logoUrl, config, heroStructureNote, usageContext = {} }) {
  if (!config?.models?.design) {
    throw new Error('buildHtmlPage: config.models.design is not set');
  }
  if (!page || typeof page !== 'object') {
    throw new Error('buildHtmlPage: page is required');
  }
  if (!pageContent || typeof pageContent !== 'object') {
    throw new Error('buildHtmlPage: pageContent is required');
  }
  if (!projectId || typeof projectId !== 'string') {
    throw new Error('buildHtmlPage: projectId is required (the exact value the contact form must POST as leads-endpoint projectId)');
  }

  const system = await buildSystemPrompt();

  const stream = anthropic.messages.stream({
    model: config.models.design,
    max_tokens: 64000,
    system,
    messages: [{ role: 'user', content: buildUserMessage({ page, pageContent, plan, sharedContext, projectId, logoUrl, heroStructureNote }) }],
  });

  let fullText = '';
  stream.on('text', (chunk) => {
    fullText += chunk;
  });

  let final;
  try {
    final = await stream.finalMessage();
  } catch (err) {
    recordUsage({ ...usageContext, projectId, action: usageContext.action || 'new_site', step: 'html_page', provider: 'anthropic', model: config.models.design, meta: { error: err.message } });
    throw err;
  }
  const stopReason = final.stop_reason;
  {
    const u = final.usage || {};
    recordUsage({
      ...usageContext,
      projectId,
      action: usageContext.action || 'new_site',
      step: 'html_page',
      provider: 'anthropic',
      model: config.models.design,
      inputTokens: u.input_tokens ?? null,
      outputTokens: u.output_tokens ?? null,
      cacheWriteTokens: u.cache_creation_input_tokens ?? null,
      cacheWrite5mTokens: u.cache_creation?.ephemeral_5m_input_tokens ?? null,
      cacheWrite1hTokens: u.cache_creation?.ephemeral_1h_input_tokens ?? null,
      cacheReadTokens: u.cache_read_input_tokens ?? null,
    });
  }

  const { blocks, trailingUnclosed } = extractFencedBlocks(fullText);
  const jsonBlock = blocks[0];
  const htmlBlock = blocks[1];

  if (!jsonBlock || jsonBlock.lang !== 'json' || !htmlBlock || htmlBlock.lang !== 'html') {
    const truncated = stopReason === 'max_tokens';
    const error = truncated
      ? `response was truncated at the max_tokens limit (64000) before both fenced blocks completed${trailingUnclosed ? ` — trailing unclosed \`\`\`${trailingUnclosed.lang || ''}\` block present` : ''}`
      : `expected exactly two fenced blocks (\`\`\`json then \`\`\`html), found ${blocks.length}`;
    return { ok: false, slug: page.slug, error, rawText: fullText, stopReason };
  }

  let manifest;
  try {
    manifest = JSON.parse(jsonBlock.content);
  } catch (err) {
    return { ok: false, slug: page.slug, error: `image manifest block was not valid JSON: ${err.message}`, rawText: fullText, stopReason };
  }
  if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.images)) {
    return { ok: false, slug: page.slug, error: 'image manifest block was valid JSON but had no "images" array', rawText: fullText, stopReason };
  }

  return {
    ok: true,
    slug: page.slug,
    images: manifest.images,
    htmlSource: htmlBlock.content.trim(),
    rawText: fullText,
    stopReason,
  };
}

// ==== shared chrome (site-wide header + footer, injected deterministically
// — Strategy A2 from the header/footer-consistency investigation) ====
//
// buildNavSpec()/resolveLockedTokens()/resolveLockedFont()/buildLogoBlock()
// already guarantee every PAGE receives the identical nav links/palette/
// font/logo as literal inputs — but each page is still an INDEPENDENT
// Claude call free to reinvent the surrounding header/footer markup, CSS,
// and JS from scratch, so two pages of the same real site were confirmed
// (real evidence: server/gen/runs/test1/html-site/index.html vs
// services.html) to diverge in wrapper structure, mobile-menu mechanism,
// footer column layout, even factual details (a different copyright year,
// an invented nav item that isn't a real page). However precisely worded,
// no prompt can make two SEPARATE sampled Claude responses byte-identical —
// that's exactly the class of bug the font lock (resolveLockedFont() above)
// already fixed for a single token; this is the same fix for a much larger
// chunk of markup. The only real guarantee is generating the header/footer
// ONCE and injecting it verbatim everywhere, in code, never re-asking the
// model to reproduce it — see injectSharedChrome() below.

const SHARED_CHROME_OUTPUT_SHAPE = `OUTPUT SHAPE — exactly two fenced \`\`\`html blocks, nothing else:

First, a \`\`\`html block containing ONLY the site's header — a single self-contained \`<nav id="nav">...</nav>\` element, including its OWN \`<style>\` and (if needed) \`<script>\` tags placed immediately alongside it (inside or directly after the \`<nav>\` element itself) — do NOT wrap it in \`<html>\`/\`<head>\`/\`<body>\`, do NOT reference any selector outside \`#nav\`'s own scope, and do NOT assume any particular page content surrounds it — it will be injected into many different pages, each with completely different content below it.

Then, a \`\`\`html block containing ONLY the site's footer — a single self-contained \`<footer id="footer">...</footer>\` element, same rules: its own \`<style>\` (and \`<script>\` if needed) placed immediately alongside it, no outer \`<html>\`/\`<head>\`/\`<body>\` wrapper, no selector outside \`#footer\`'s own scope.

This header and footer will be injected VERBATIM, byte-for-byte identical, into every single page of the site — they must work correctly regardless of which page they end up on.`;

// Parallel to buildNavSpec()'s own multi-page-oriented text — NOT a
// modification of buildNavSpec() itself (left fully untouched, per the
// "existing multi-page logic must stay untouched" requirement). Used ONLY
// when a real, extracted single-page anchor list is available (see
// generateSite.js's post-generation single-page block) — buildNavSpec()'s
// own multi-page framing text ("clean root-absolute paths", "never a
// .html suffix") is actively wrong for anchor hrefs, so this is a
// deliberately separate, small builder.
function buildSinglePageNavSpecText(anchorEntries) {
  const lines = anchorEntries.map((e) => `- ${e.label} → #${e.id}`);
  return `SITE NAVIGATION (single-page site — this page's own real sections, use these EXACT in-page anchor links in the header nav):
${lines.join('\n')}

The header/nav MUST link using these exact in-page anchors (e.g. href="#${anchorEntries[0]?.id || 'section-id'}") — a real, working smooth-scroll to that section on this same page, never a page-navigation link, since there is only one page. EVERY item listed above must appear in the header nav.`;
}

// "home-hero" -> "Hero", "how-it-works" -> "How It Works" — last-resort
// fallback only, when a real section id has no planner-provided navLabel
// to use instead (guaranteed to fire at least once per real single-page
// site — the mandatory contact-form section, added by OPERATING_MODE_BLOCK
// independently of the planner's own sections array, never has a planner
// match — confirmed against real generated output: test1's plan.json has
// no "contact" entry in plan.pages[0].sections at all, yet the real HTML
// has <section id="contact">).
function humanizeSectionId(id) {
  return id
    .replace(/^home-/, '')
    .split(/[-_]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

// Cheerio is already an established dependency (server/gen/crawler.js's own
// scraper) — reused here rather than a fragile hand-rolled regex. Returns
// every <section id="..."> in the real generated page, in the exact
// document order they appear. Never throws — a parse failure degrades to
// an empty array, same "post-processing helper never crashes the run"
// convention as every other resilient function in this file.
export function extractSectionIds(html) {
  try {
    const $ = cheerio.load(html);
    const ids = [];
    $('section[id]').each((_, el) => {
      const id = $(el).attr('id');
      if (id) ids.push(id);
    });
    return ids;
  } catch (err) {
    console.error(`[extractSectionIds] parse failed: ${err.message}`);
    return [];
  }
}

// Pure, deterministic — matches each REAL section id (from
// extractSectionIds(), the actually-generated page) against the planner's
// OWN section plan (plan.pages[0].sections, if present) to build a real
// anchor-nav entry list, in the order sections actually appear on the
// page. Confirmed reliable against real generated output: the planner's
// own section.id values are exactly what the model uses as the real
// <section id="..."> attribute (verified byte-for-byte against
// server/gen/runs/test1/plan.json vs. its real HTML).
//
// Never throws. Three-tier resolution per real id:
//  - a planner section with a matching id AND navSkip !== true -> use its
//    navLabel if present, else humanizeSectionId(id) (an older plan
//    predating the navLabel/navSkip schema addition still matches by id,
//    just without a curated label).
//  - a planner section with a matching id AND navSkip === true -> excluded
//    entirely.
//  - no planner match at all (guaranteed for the mandatory contact-form
//    section, confirmed above) -> humanizeSectionId(id), always included,
//    never silently dropped just because the planner didn't know about it.
export function buildSinglePageAnchorNav(sections, sectionIds) {
  const bySectionId = new Map((Array.isArray(sections) ? sections : []).map((s) => [s.id, s]));
  const entries = [];
  for (const id of sectionIds || []) {
    const planned = bySectionId.get(id);
    if (planned?.navSkip) continue;
    const label = planned?.navLabel?.trim() || humanizeSectionId(id);
    entries.push({ id, label });
  }
  return entries;
}

function buildSharedChromeUserMessage({ plan, logoUrl, singlePageAnchorNav }) {
  const tokens = resolveLockedTokens(plan);
  const font = resolveLockedFont(plan);
  const navSpecText = singlePageAnchorNav && singlePageAnchorNav.length ? buildSinglePageNavSpecText(singlePageAnchorNav) : buildNavSpec(plan, null);

  return `You are building the SHARED HEADER AND FOOTER for a multi-page site — NOT a full page. This header (\`<nav id="nav">\`) and footer (\`<footer id="footer">\`) will be generated ONCE and then injected, byte-for-byte identical, into every page of the site (right after \`<body>\` and right before \`</body>\` respectively) — so they must be entirely self-contained and must not assume anything about what page content surrounds them.

ONE NAV BAR ONLY — HARD RULE: the header must be a SINGLE horizontal bar — exactly ONE \`<nav>\` element, the one carrying \`id="nav"\`, and NO other \`<nav>\` element anywhere in the header fragment. Never emit a second navigation row, a secondary/utility nav strip, a mobile-nav duplicate, or any extra link bar stacked above or below the main one. Put the logo and every nav link inside that single \`<nav id="nav">\`. The whole header fragment you output is injected verbatim into every page, so a second \`<nav>\` renders as a duplicate bar on every page — this is a correctness failure, not a style choice.

${navSpecText}

LOCKED BRAND TOKENS — REFERENCE THEM VIA CSS VARIABLES, NEVER INLINE A LITERAL HEX: every page this chrome gets injected into already declares these as CSS custom properties on \`:root\` (per the LOCKED BRAND TOKENS instruction elsewhere in this system) — your own \`<style>\` block must use \`var(--brand-bg, ...)\`, \`var(--brand-fg, ...)\`, \`var(--brand-accent, ...)\`, and \`var(--brand-accent-2, ...)\` for every color, never a hardcoded hex value written directly into your CSS anywhere. This is what keeps the header/footer on the exact same live tokens as the page body, so a later color edit can never drift them apart. Pass the resolved value below as each \`var()\`'s fallback (its second argument) — purely defensive, in case this fragment is ever rendered standalone outside a page that declares the variable — never used as a literal in place of the variable itself:
  --brand-bg: ${tokens.bg}
  --brand-fg: ${tokens.fg}
  --brand-accent: ${tokens.accent}
${buildAccent2Line(tokens)}Canvas mode: ${tokens.mode} — design WITH this mode, never against it.${buildAccent2Note(tokens)}

LOCKED FONT — REFERENCE VIA CSS VARIABLES, NEVER INLINE A LITERAL FONT-FAMILY VALUE: every page also declares \`--font-display\`/\`--font-body\` as CSS custom properties on \`:root\`, alongside the brand tokens above (see the LOCKED FONT instruction elsewhere in this system — it declares these two variables specifically so this chrome fragment, and any other shared element, can reference them). Use \`var(--font-display, ${font.displayCss})\` for headings/hero text and \`var(--font-body, ${font.bodyCss})\` for everything else — never the literal family name inlined directly, for the same drift-proofing reason as the colors above:
  Display face (headings, hero text): var(--font-display, ${font.displayCss})
  Body face (paragraphs, labels, buttons, everything else): var(--font-body, ${font.bodyCss})

${buildLogoBlock()}

CONTACT (use for the footer only — never invent different contact details):
${JSON.stringify(plan?.contact || {}, null, 2)}

FOOTER LINKS — REAL PAGES ONLY, NEVER AN INVENTED ONE: every link in the footer (legal, social, or otherwise) must point ONLY at a real page from the SITE NAVIGATION list above (or \`/\`), or at a genuine external URL (e.g. a real social profile link from CONTACT above) — never invent an additional internal page that isn't in that list, such as \`/privacy\` or \`/terms\`, just because it's a common footer convention. If you want a legal-disclosure line (a privacy/terms mention, or the fictional-brand disclosure) and there is no real page for it to link to, write it as plain text — never as a link to a page that doesn't exist.

FOOTER MUST CARRY \`id="footer"\` — the exact same requirement the header already has for \`id="nav"\` — so it can be reliably identified and injected. This is a requirement specific to this shared-chrome build; per-page builds never build their own footer at all, so they are never asked for this.

Since this header appears on EVERY page (not just one), do not statically mark any single nav item as "the current page" in the markup — either leave every item in its neutral state, or (optional, your choice) add a small vanilla-JS snippet to the header's own \`<script>\` that compares \`window.location.pathname\` against each link's \`href\` at runtime and applies an active/current style. Never hardcode one specific page as current.

${SHARED_CHROME_OUTPUT_SHAPE}

Build the shared header and footer now. Output EXACTLY two fenced \`\`\`html blocks and nothing else: first the header, then the footer.`;
}

// { plan, projectId, logoUrl, config }. Same client/model/resilience shape
// as buildHtmlPage() above: one streaming call (never anthropic.messages.
// create()), config.models.design, never throws for a bad/malformed model
// response — degrades to { ok: false, error, rawText, stopReason } instead,
// so generateSite.js can retry/abort the run itself rather than this
// function deciding that. A setup problem (missing config) still throws
// immediately — a caller bug, not a model-response issue, same distinction
// buildHtmlPage()/editHtmlPage() already draw.
//
// Reuses buildSystemPrompt() UNCHANGED (full skill text + OPERATING_MODE_
// BLOCK) rather than a separate, lighter prompt — this grounds the chrome in
// the exact same design authority/brand voice as every page it wraps, and
// keeps this call a genuine mirror of buildHtmlPage()'s own shape rather
// than a second prompt-construction path to maintain. The tradeoff (the
// same large system prompt paid for once more per site) is the real cost
// this feature has, already called out in the investigation as roughly one
// extra page's worth of generation cost, once per site — not per page, not
// per edit.
//
// projectId is accepted (mirrors buildHtmlPage()'s signature) but not
// currently used in the prompt — there is no contact form in the shared
// chrome (the contact form is a page-level section, confirmed as a sibling
// of <footer>, never nested inside it — see the investigation's own grep
// evidence), so PROJECT_ID has nothing to do here. Kept in the signature for
// shape-parity and in case a future chrome element needs it.
//
// Validates the two returned fragments actually carry id="nav"/id="footer"
// before reporting ok:true — cheap, and the one thing that must never
// silently slip through, since injectSharedChrome() below (and every page's
// own CSS-scoping rules) depend on those exact ids existing.
export async function buildSharedChrome({ plan, projectId, logoUrl, config, singlePageAnchorNav, usageContext = {} }) {
  if (!config?.models?.design) {
    throw new Error('buildSharedChrome: config.models.design is not set');
  }

  const system = await buildSystemPrompt();

  const stream = anthropic.messages.stream({
    model: config.models.design,
    max_tokens: 16000,
    system,
    messages: [{ role: 'user', content: buildSharedChromeUserMessage({ plan, logoUrl, singlePageAnchorNav }) }],
  });

  let fullText = '';
  stream.on('text', (chunk) => {
    fullText += chunk;
  });

  let final;
  try {
    final = await stream.finalMessage();
  } catch (err) {
    recordUsage({ ...usageContext, projectId, action: usageContext.action || 'new_site', step: 'shared_chrome', provider: 'anthropic', model: config.models.design, meta: { error: err.message } });
    throw err;
  }
  const stopReason = final.stop_reason;
  {
    const u = final.usage || {};
    recordUsage({
      ...usageContext,
      projectId,
      action: usageContext.action || 'new_site',
      step: 'shared_chrome',
      provider: 'anthropic',
      model: config.models.design,
      inputTokens: u.input_tokens ?? null,
      outputTokens: u.output_tokens ?? null,
      cacheWriteTokens: u.cache_creation_input_tokens ?? null,
      cacheWrite5mTokens: u.cache_creation?.ephemeral_5m_input_tokens ?? null,
      cacheWrite1hTokens: u.cache_creation?.ephemeral_1h_input_tokens ?? null,
      cacheReadTokens: u.cache_read_input_tokens ?? null,
    });
  }

  const { blocks, trailingUnclosed } = extractFencedBlocks(fullText);
  const navBlock = blocks[0];
  const footerBlock = blocks[1];

  if (!navBlock || navBlock.lang !== 'html' || !footerBlock || footerBlock.lang !== 'html') {
    const truncated = stopReason === 'max_tokens';
    const error = truncated
      ? `shared chrome response was truncated at the max_tokens limit (16000) before both fenced blocks completed${trailingUnclosed ? ` — trailing unclosed \`\`\`${trailingUnclosed.lang || ''}\` block present` : ''}`
      : `expected exactly two fenced \`\`\`html blocks (header then footer), found ${blocks.length}`;
    return { ok: false, error, rawText: fullText, stopReason };
  }

  const navFragment = navBlock.content.trim();
  const footerFragment = footerBlock.content.trim();

  if (!/<nav[^>]*\bid=["']nav["']/i.test(navFragment)) {
    return { ok: false, error: 'shared header fragment is missing id="nav"', rawText: fullText, stopReason };
  }
  if (!/<footer[^>]*\bid=["']footer["']/i.test(footerFragment)) {
    return { ok: false, error: 'shared footer fragment is missing id="footer"', rawText: fullText, stopReason };
  }

  return { ok: true, navFragment, footerFragment, rawText: fullText, stopReason };
}

// Strips whatever nav/footer chrome is CURRENTLY sitting at the two fixed
// injection points (immediately after <body>, immediately before </body>)
// before re-injecting the canonical fragments. Without this, calling
// injectSharedChrome() a second time on an already-injected page (e.g.
// after an edit) would stack a SECOND copy on top of whatever the edit
// preserved — editHtmlPage()'s own EDIT RULES instruct the model to keep
// everything else byte-for-byte identical, which means the previously
// injected chrome is normally still sitting right there in the "current
// page" ground truth it was given. Position-based, not content-pattern-
// based: because the chrome ALWAYS lives at these exact two positions (a
// guarantee injectSharedChrome() itself enforces, every single time it
// runs), matching "whatever sits between <body> and the first </nav>" /
// "between the last <footer id="footer"...> and </body>" reliably targets
// exactly the chrome slot regardless of its current content — no need to
// parse or understand that content at all. This also makes injectSharedChrome()
// fully idempotent: calling it twice in a row on the same input yields the
// same output both times, which is what makes "unconditionally re-stamp
// after every edit, no special-casing" actually safe.
//
// One known, accepted edge case: if the header fragment's OWN markup ever
// nested a second <nav> inside itself (unusual — a header landmark nesting
// another <nav> landmark is atypical HTML the skill's own guidance doesn't
// encourage), the non-greedy match below would stop at that INNER </nav>
// rather than the outer one, leaving a small stray fragment behind rather
// than a clean strip. Not a crash or data-loss risk either way — worth
// flagging, not worth a full HTML parser for.
// ==== client-repo partials (Phase 1: HTML-gen multi-page static sites
// only) — markers a developer can see and a reason to never hand-edit the
// block between them. shared-chrome.json (the real source today) only
// ever lives on THIS server's local disk (runs/<projectId>/, never pushed
// — lib/htmlSitePush.js's .html-only push filter), so a developer cloning
// the client repo has no visibility into it at all; promoting the content
// to partials/*.html in the repo itself (writeSitePartials() below) is
// what actually fixes that. vps-deploy-service/stampPartials.js re-fills
// these exact marker regions from partials/*.html on every STATIC deploy —
// it keeps its OWN copy of these strings (a separate deployed
// service/process), same cross-boundary duplication convention as
// DOMAIN_SUFFIX in lib/deploy.js/pseo/publishPage.js/routes/webhooks.js.
export const CHROME_MARKER = {
  head: { start: '<!-- lpb-head:start — edit partials/head.html, not this block -->', end: '<!-- lpb-head:end -->' },
  header: { start: '<!-- lpb-header:start — edit partials/header.html, not this block -->', end: '<!-- lpb-header:end -->' },
  footer: { start: '<!-- lpb-footer:start — edit partials/footer.html, not this block -->', end: '<!-- lpb-footer:end -->' },
};

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Exact-text matching — still used for GA_PARTIAL_MARKER below (a marker
// INSIDE partials/head.html itself, never written into a live page, so
// the wording-drift bug chromeMarkerBlockRegex() below exists to fix
// doesn't apply to it).
function markerBlockRegex(marker) {
  return new RegExp(`\\s*${escapeRegExp(marker.start)}[\\s\\S]*?${escapeRegExp(marker.end)}\\s*`, 'i');
}

// Matches an lpb-<type> marker block (type: 'head'/'header'/'footer') by
// the TAG alone, tolerant of ANY trailing comment text — NOT the exact
// current CHROME_MARKER.start/.end strings. Fixes a real production bug:
// when CHROME_MARKER's wording last changed, exact-text matching no
// longer recognized a page's existing (now-stale-worded) marker, so a
// studio-side edit/theme/logo-replace re-stamp inserted a SECOND block
// alongside the unrecognized first one — duplicate header/footer live.
// Global, so a page already carrying more than one block of the same type
// (from that bug) has every occurrence found; stripInjectedChrome()/
// stripInjectedAnalytics() below strip them all before a fresh single
// block is reinserted, collapsing any duplicate set back down to one.
function chromeMarkerBlockRegex(type) {
  return new RegExp(`\\s*<!--\\s*lpb-${type}:start\\b[^>]*-->[\\s\\S]*?<!--\\s*lpb-${type}:end\\b[^>]*-->\\s*`, 'gi');
}

function wrapInMarker(marker, content) {
  return `${marker.start}\n${content}\n${marker.end}`;
}

// True once a page carries the partials markers (freshly generated under
// this feature, or migrated by server/migrate-html-gen-partials.js) — used
// by that migration script to skip a page it's already touched, so
// re-running it is a safe no-op rather than double-wrapping. Tag-only
// matching (chromeMarkerBlockRegex(), see its own comment) — recognizes a
// marker regardless of its exact trailing wording.
export function hasChromeMarkers(pageHtml) {
  return typeof pageHtml === 'string' && chromeMarkerBlockRegex('header').test(pageHtml) && chromeMarkerBlockRegex('footer').test(pageHtml);
}

// Exported for server/migrate-html-gen-partials.js's own safety-net check
// (strip the chrome both before and after migrating a page, and confirm
// nothing else differs) — every other caller in this file still only ever
// uses this internally, via injectSharedChrome().
export function stripInjectedChrome(pageHtml) {
  // New marker-wrapped form first (idempotent re-stamp of an
  // already-migrated/newly-generated page) — replaced with '' (not '\n'):
  // the insertion side below ALWAYS adds its own fresh '\n' on each side,
  // so the strip side must remove ALL surrounding whitespace it matched,
  // not leave one behind, or repeated stamp/strip cycles accumulate a
  // blank line each time. Same symmetry the original (pre-marker) strip
  // below already relied on for its own idempotency.
  let result = pageHtml.replace(chromeMarkerBlockRegex('header'), '');
  result = result.replace(chromeMarkerBlockRegex('footer'), '');
  // ... then the OLD unmarked, position-anchored form, kept so re-editing a
  // page that predates this feature (not yet migrated) stays idempotent
  // too — exactly the strip this function always did before markers existed.
  result = result.replace(/(<body[^>]*>)\s*<nav[^>]*\bid=["']nav["'][^>]*>[\s\S]*?<\/nav>\s*/i, '$1');
  result = result.replace(/\s*<footer[^>]*\bid=["']footer["'][^>]*>[\s\S]*?<\/footer>\s*(<\/body>)/i, '$1');
  return result;
}

// Captures whatever currently sits at the chrome injection points — used
// ONLY by the migration script's drift check (server/migrate-html-gen-
// partials.js); the live edit/theme/logo paths below always re-stamp
// unconditionally instead of inspecting what's there. Returns null for a
// fragment that isn't found in the expected position at all, rather than
// guessing.
export function extractCurrentChromeFragments(pageHtml) {
  const headerMatch = pageHtml.match(/<body[^>]*>\s*(<nav[^>]*\bid=["']nav["'][^>]*>[\s\S]*?<\/nav>)/i);
  const footerMatch = pageHtml.match(/(<footer[^>]*\bid=["']footer["'][^>]*>[\s\S]*?<\/footer>)\s*<\/body>/i);
  return { header: headerMatch ? headerMatch[1] : null, footer: footerMatch ? footerMatch[1] : null };
}

export function normalizeHtmlForCompare(html) {
  return (html || '').replace(/\s+/g, ' ').trim();
}

// ==== deterministic logo rendering (never left to the model, see
// buildLogoBlock()'s own comment on why) ====

function escapeHtmlAttr(value) {
  return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// shortcut: one fixed max-height for every site's nav logo and another for
// every footer logo, not derived per-site from that site's own header/footer
// dimensions — revisit if a real site's chrome is unusually short/tall and a
// real logo ends up looking visually wrong relative to it.
const NAV_LOGO_MAX_HEIGHT = '40px';
const FOOTER_LOGO_MAX_HEIGHT = '32px';

// The ONLY place that decides what actually renders for the logo. No
// filters, no recoloring, no size changes beyond a fixed max-height — the
// uploaded file renders exactly as uploaded, scaled only to fit.
function resolveLogoMarkup({ logoUrl, companyName, maxHeight }) {
  const name = companyName || 'Company';
  if (logoUrl) {
    return `<img src="${escapeHtmlAttr(logoUrl)}" alt="${escapeHtmlAttr(`${name} logo`)}" style="max-height:${maxHeight};width:auto;object-fit:contain;display:block" loading="lazy">`;
  }
  return `<span style="font-weight:700;font-size:1.1rem;line-height:1;">${escapeHtmlAttr(name)}</span>`;
}

function hasLogoPlaceholder(fragment) {
  return typeof fragment === 'string' && fragment.includes('data-lpb-logo');
}

// True only for a project whose shared-chrome.json was built under the NEW
// placeholder scheme (both nav and footer carry it) — i.e. a genuinely new
// site, not one generated before this feature existed. Exported so
// routes/generations.js can gate the "Replace logo" endpoint/UI on it: this
// is deliberately all-or-nothing, never a per-project new/old mix.
export function chromeSupportsLogoReplace(chrome) {
  return hasLogoPlaceholder(chrome?.navFragment) && hasLogoPlaceholder(chrome?.footerFragment);
}

// Replaces every `data-lpb-logo` placeholder (buildLogoBlock()'s own
// instruction to the model) inside `fragment` with the real, deterministic
// logo/wordmark markup. Deliberately a STRICT no-op — returns `fragment`
// completely unchanged — when the placeholder isn't present, rather than
// falling back to injecting the logo some other way: every site generated
// before this placeholder scheme existed has no placeholder at all, and
// must keep behaving exactly as it always has, byte-for-byte, not gain a
// new logo it was never asked for. This is what makes injectSharedChrome()
// below a true no-op for every pre-existing run — only a chrome that
// genuinely opted into the new scheme (chromeSupportsLogoReplace() above)
// is ever touched.
function applyLogoMarkup(fragment, logoOptions) {
  if (!hasLogoPlaceholder(fragment)) return fragment;
  const markup = resolveLogoMarkup(logoOptions);
  return fragment.replace(/<[a-z][a-z0-9]*[^>]*\bdata-lpb-logo\b[^>]*>(?:\s*<\/[a-z][a-z0-9]*>)?/gi, markup);
}

// Pure, deterministic — the actual reliability guarantee this whole feature
// exists to provide. Strips any chrome already sitting at the injection
// points (stripInjectedChrome() above — a no-op on a page that has none
// yet), then inserts `chrome.navFragment` immediately after the <body...>
// opening tag and `chrome.footerFragment` immediately before the closing
// </body> tag — both GUARANTEED to exist exactly once in any document
// buildHtmlPage()'s own OUTPUT_SHAPE_REMINDER already requires ("a
// complete, valid, self-contained HTML document — <!DOCTYPE html> through
// </html>"), which is why anchoring here is reliable where trying to
// locate/replace an unpredictable model-generated <nav>/<footer> element
// would not be.
//
// A missing/incomplete `chrome` (null, or missing either fragment — e.g.
// no shared-chrome.json exists yet for an older run) is a deliberate no-op:
// returns `pageHtml` completely unchanged, never throws. A `<body>`/
// `</body>` anchor that's somehow missing from `pageHtml` itself (should
// never happen given the output-shape contract above, but defended anyway)
// degrades to prepending/appending the fragment rather than silently
// dropping it — "still gets the chrome, in a slightly wrong document
// position" is a far better failure than "silently missing the chrome
// entirely" for something this deterministic.
// `logoOptions` ({ logoUrl, companyName }, optional) drives applyLogoMarkup()
// above, applied to navFragment/footerFragment BEFORE insertion — but only
// ever has any effect on a chrome built under the new placeholder scheme
// (chromeSupportsLogoReplace()); any other chrome (every project generated
// before this feature existed) passes through applyLogoMarkup() completely
// unchanged, so this whole mechanism is a true no-op for them, byte-for-
// byte identical to injectSharedChrome()'s own pre-logo-feature behavior.
// For a chrome that DOES support it, which project/logo it renders for is
// resolved fresh on every single call — the stored shared-chrome.json
// fragments keep the placeholder forever. This is also what makes a logo
// REPLACEMENT (a new logo_url) free of any Claude call: re-running
// injectSharedChrome() with the new logoUrl on every existing page
// re-stamps the real markup without ever touching navFragment/
// footerFragment's own stored text.
export function injectSharedChrome(pageHtml, chrome, logoOptions = {}) {
  if (!chrome || !chrome.navFragment || !chrome.footerFragment) return pageHtml;

  const navFragment = applyLogoMarkup(chrome.navFragment, { ...logoOptions, maxHeight: NAV_LOGO_MAX_HEIGHT });
  const footerFragment = applyLogoMarkup(chrome.footerFragment, { ...logoOptions, maxHeight: FOOTER_LOGO_MAX_HEIGHT });
  const headerBlock = wrapInMarker(CHROME_MARKER.header, navFragment);
  const footerBlock = wrapInMarker(CHROME_MARKER.footer, footerFragment);

  let result = stripInjectedChrome(pageHtml);

  const hasBodyOpen = /<body([^>]*)>/i.test(result);
  result = hasBodyOpen
    ? result.replace(/<body([^>]*)>/i, (m) => `${m}\n${headerBlock}\n`)
    : `${headerBlock}\n${result}`;

  const hasBodyClose = /<\/body>/i.test(result);
  result = hasBodyClose
    ? result.replace(/<\/body>/i, `${footerBlock}\n</body>`)
    : `${result}\n${footerBlock}`;

  return result;
}

// What partials/header.html and footer.html SHOULD contain right now, for
// a given chrome + logo — the exact same fragment text injectSharedChrome()
// stamps into every page, just without the page-level marker wrapper (a
// partial file IS the content; it doesn't need to mark its own
// boundaries). Shared by writeSitePartials() below and the migration
// script's drift check.
export function buildChromePartialContent(chrome, logoOptions = {}) {
  if (!chrome?.navFragment || !chrome?.footerFragment) return null;
  return {
    header: applyLogoMarkup(chrome.navFragment, { ...logoOptions, maxHeight: NAV_LOGO_MAX_HEIGHT }),
    footer: applyLogoMarkup(chrome.footerFragment, { ...logoOptions, maxHeight: FOOTER_LOGO_MAX_HEIGHT }),
  };
}

// ==== base style reset (Fix A — deterministic, code-injected, never left
// to per-page model chance) ====
//
// Confirmed as a real, empirically observed gap: two real generations were
// checked directly — one included a bare `img { max-width: 100% }` reset
// (server/gen/runs/globalsdo-2/html-site/index.html:58), the other relied
// entirely on per-component wrapper rules that happen to work for that
// run's own images (server/gen/runs/test1/html-site/services.html:490-496)
// but aren't a guarantee for every section. Every real generated page's
// <img> tags carry hardcoded width/height HTML attributes (echoed from the
// image manifest's own width/height fields, OUTPUT_SHAPE_REMINDER above) —
// without a max-width override, a failed/broken image still renders at its
// full raw intrinsic size and can blow out a grid column. Same "resolved
// once, guaranteed, in code" philosophy as resolveLockedTokens()/
// resolveLockedFont()/injectSharedChrome() — never trust this to a prompt
// instruction alone.
const BASE_STYLE_RESET = `<style>img,svg,video{max-width:100%;height:auto;display:block}</style>`;

// Strips any PREVIOUSLY injected reset block before re-inserting — same
// idempotency reasoning as stripInjectedChrome() above, but simpler and
// more reliable: the injected content here is a fixed, known constant, not
// arbitrary model-generated markup, so an exact literal match (global flag,
// in case more than one somehow exists) is unambiguous.
function stripInjectedBaseStyleReset(pageHtml) {
  return pageHtml.replace(/\s*<style>img,svg,video\{max-width:100%;height:auto;display:block\}<\/style>\s*/gi, '');
}

// Pure, deterministic. Inserts the fixed reset <style> tag immediately
// after the opening <head> tag — GUARANTEED to exist exactly once in any
// document buildHtmlPage()'s own OUTPUT_SHAPE_REMINDER already requires,
// same anchor-point reliability principle injectSharedChrome() already
// established for <body>/</body>. A missing <head> (should never happen
// given that contract, but defended anyway) degrades to prepending the
// reset at the document's very start rather than silently dropping it.
//
// Structurally disjoint from injectSharedChrome() (that only ever touches
// <body>/</body>, this only ever touches <head>) — the two can be called in
// either order with identical results; called together at every write site
// injectSharedChrome() already runs from.
export function injectBaseStyleReset(pageHtml) {
  const stripped = stripInjectedBaseStyleReset(pageHtml);
  const hasHead = /<head[^>]*>/i.test(stripped);
  return hasHead
    ? stripped.replace(/<head[^>]*>/i, (m) => `${m}\n${BASE_STYLE_RESET}\n`)
    : `${BASE_STYLE_RESET}\n${stripped}`;
}

// ==== GA4 analytics snippet (Fix B — deterministic, code-injected, never
// left to per-page model chance) ====
//
// Same "pure, deterministic, guaranteed anchor" principle as
// injectBaseStyleReset() above — a project's ga_measurement_id
// (supabase/schema.sql, nullable) is a plain per-project setting, not
// something any page's own Claude call should ever be trusted to remember
// to paste in consistently across every page/edit.

// GA4's own measurement-id shape (e.g. "G-XXXXXXXXXX") — a strict allowlist,
// not general escaping, since a real gaId is never expected to carry
// HTML-meaningful characters at all; anything that doesn't match this is
// treated exactly like an empty gaId (silent no-op on insertion), never
// partially injected. Same "don't trust the value, verify independently"
// principle used elsewhere in this codebase (e.g. server/pseo/
// plannerAgent.js's hard entry cap on an otherwise-trusted model/DB value).
const GA_ID_RE = /^G-[A-Z0-9]+$/;

export function buildAnalyticsSnippet(gaId) {
  return `<script async src="https://www.googletagmanager.com/gtag/js?id=${gaId}"></script>\n<script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}gtag('js',new Date());gtag('config','${gaId}');</script>`;
}

// Inner marker WITHIN partials/head.html itself (not within a live page —
// see CHROME_MARKER.head for that) — scopes the GA snippet to its own
// sub-region of head.html so a developer's own additions alongside it
// (GSC verification meta, pixels, anything else — head.html is otherwise
// free-form) are never clobbered when buildHeadPartialContent() below
// updates just the GA portion.
const GA_PARTIAL_MARKER = {
  start: "<!-- lpb-ga:start — managed by this project's GA setting in studio; edit the GA field there, not this block -->",
  end: '<!-- lpb-ga:end -->',
};

// Merges the current GA snippet into an existing partials/head.html's text
// without disturbing anything a developer added around it. Only the
// GA_PARTIAL_MARKER region is ever replaced/removed — a null/invalid gaId
// removes that region entirely (so clearing GA in studio doesn't leave a
// stale snippet), never leaves the rest of the file untouched. Missing/
// empty existingText just means "no developer additions yet."
export function buildHeadPartialContent(existingText, gaId) {
  const withoutGa = (existingText || '').replace(markerBlockRegex(GA_PARTIAL_MARKER), '\n').trim();
  if (!gaId || !GA_ID_RE.test(gaId)) return withoutGa ? `${withoutGa}\n` : '';
  const gaBlock = wrapInMarker(GA_PARTIAL_MARKER, buildAnalyticsSnippet(gaId));
  return withoutGa ? `${gaBlock}\n${withoutGa}\n` : `${gaBlock}\n`;
}

// Strips any PREVIOUSLY injected head content before re-inserting — the
// NEW generic lpb-head marker first (idempotent re-stamp of an
// already-migrated/newly-generated page), then the OLD page-level lpb-ga
// marker this function used to write directly (kept so re-editing a page
// that predates this feature stays idempotent too).
// Exported for the same reason as stripInjectedChrome() above.
export function stripInjectedAnalytics(pageHtml) {
  let result = pageHtml.replace(chromeMarkerBlockRegex('head'), '');
  result = result.replace(/\s*<!-- lpb-ga:start -->[\s\S]*?<!-- lpb-ga:end -->\s*/gi, '\n');
  return result;
}

// Pure, deterministic. The strip runs UNCONDITIONALLY, then the generic
// CHROME_MARKER.head block is ALWAYS re-inserted — empty when there's no
// valid gaId, carrying the GA snippet when there is. The marker itself is
// unconditional (not gated on gaId) so every page always has an
// lpb-head region for a deploy-time stamp to fill from partials/head.html
// later, even for a project that has never set GA at all — a page with no
// GA and never touched by partials stamping just carries one empty,
// invisible comment pair in <head>, same net visual effect as before this
// marker scheme existed. GA's own sub-marker lives inside the PARTIAL
// file itself (buildHeadPartialContent() above), never duplicated in a page.
export function injectAnalyticsSnippet(pageHtml, gaId) {
  const stripped = stripInjectedAnalytics(pageHtml);
  const content = gaId && GA_ID_RE.test(gaId) ? buildAnalyticsSnippet(gaId) : '';
  const block = wrapInMarker(CHROME_MARKER.head, content);
  const hasHead = /<head[^>]*>/i.test(stripped);
  return hasHead
    ? stripped.replace(/<head[^>]*>/i, (m) => `${m}\n${block}\n`)
    : `${block}\n${stripped}`;
}

// Writes/updates partials/header.html, footer.html, head.html inside a
// generated site's directory — the ACTUAL repo-visible source of truth a
// developer can open and edit, now that shared-chrome.json itself only
// ever lives on this server's local disk (lib/htmlSitePush.js's .html-only
// push filter never ships that JSON file). Called from every code path
// that already touches chrome/logo/GA for an HTML-gen project (initial
// build, per-page edit, theme re-render, logo replace) — each just passes
// whatever chrome/logoUrl/companyName/gaId it already has in scope,
// deliberately NOT a page-by-page call (one write per project per touch,
// not per page). Never throws — a failure here is logged and otherwise
// ignored, same "a side-channel write failure shouldn't fail the whole
// request" convention as this file's own hero-style.json write.
export async function writeSitePartials(siteDir, { chrome, logoUrl, companyName, gaId } = {}) {
  const partialsDir = path.join(siteDir, 'partials');
  try {
    await fs.mkdir(partialsDir, { recursive: true });

    const chromeContent = buildChromePartialContent(chrome, { logoUrl, companyName });
    if (chromeContent) {
      await fs.writeFile(path.join(partialsDir, 'header.html'), chromeContent.header + '\n', 'utf8');
      await fs.writeFile(path.join(partialsDir, 'footer.html'), chromeContent.footer + '\n', 'utf8');
    }

    const headPath = path.join(partialsDir, 'head.html');
    let existingHead = '';
    try {
      existingHead = await fs.readFile(headPath, 'utf8');
    } catch {
      // no existing head.html yet — buildHeadPartialContent() treats
      // missing/empty the same way, nothing special to do here
    }
    await fs.writeFile(headPath, buildHeadPartialContent(existingHead, gaId), 'utf8');
  } catch (err) {
    console.error(`[partials] failed to write partials/ at ${siteDir}: ${err.message}`);
  }
}

// ==== hero lock (home-decides, subpages-inherit — deterministic, code-
// injected, never left to per-page model chance) ====
//
// Same root cause as chrome/base-reset: real evidence (server/gen/runs/
// test1/html-site/index.html vs services.html) confirmed hero alignment,
// kicker treatment, and scrim darkness genuinely diverge across pages of
// the same site — each page is an independent Claude call with no visual
// carryover. Unlike chrome, the hero has genuinely per-page CONTENT (a
// different headline on every page), so this can't be a byte-identical
// stamp — only the VISUAL CSS is locked; the model still writes its own
// content into the mandated skeleton (HERO SKELETON, above).

const HERO_LOCK_CLASSES = [
  'page-hero',
  'page-hero-bg',
  'page-hero-scrim',
  'page-hero-content',
  'page-hero-inner',
  'page-hero-kicker',
  'page-hero-actions',
];

// Same brace-depth-counting technique as server/pseo/readSite.js's
// extractBalancedBlock() — not a real CSS parser, best-effort structural
// extraction, same accepted convention already used in this codebase for
// this exact class of problem (pull one known block out of unstructured
// text without a full parser dependency).
function extractBalancedCss(text, startIndex, maxLength = 4000) {
  const openIdx = text.indexOf('{', startIndex);
  if (openIdx === -1) return null;
  let depth = 0;
  for (let i = openIdx; i < text.length && i < openIdx + maxLength; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') {
      depth--;
      if (depth === 0) return text.slice(startIndex, i + 1);
    }
  }
  return null;
}

// Finds every top-level rule in `text` whose selector references a
// mandated hero class — used both directly (top-level scan) and against
// just the INSIDE of an @media block (see extractHeroStyle() below), so a
// responsive override is re-synthesized with ONLY the matched hero rules,
// never an unrelated neighbor rule that happens to share the breakpoint.
function collectClassRules(text) {
  const found = [];
  const spans = [];
  const overlaps = (start) => spans.some(([s, e]) => start >= s && start < e);
  for (const cls of HERO_LOCK_CLASSES) {
    const classRe = new RegExp(`[^{}]*\\.${cls}(?![\\w-])[^{]*\\{`, 'g');
    let cm;
    while ((cm = classRe.exec(text))) {
      if (overlaps(cm.index)) continue;
      const rule = extractBalancedCss(text, cm.index);
      if (rule) {
        found.push(rule);
        spans.push([cm.index, cm.index + rule.length]);
      }
    }
  }
  return found;
}

// Best-effort extraction of home's captured hero markup + CSS. Never
// throws — every failure mode (no .page-hero, no <style> block, .page-hero
// present but none of the mandated classes actually used, malformed HTML)
// returns null so the caller degrades to "no lock, today's behavior,"
// never breaks.
export function extractHeroStyle(htmlSource) {
  try {
    const $ = cheerio.load(htmlSource);
    const heroEl = $('.page-hero').first();
    if (!heroEl.length) return null;
    const markup = $.html(heroEl).trim();
    if (!markup) return null;

    const styleText = $('style').map((_, el) => $(el).html() || '').get().join('\n');
    if (!styleText) return null;

    const rules = [];

    // Pass 1: @media blocks — re-synthesized with ONLY the matched hero
    // rules inside (never the whole block verbatim), so a responsive
    // override never leaks an unrelated rule sharing the same breakpoint.
    const mediaRe = /@media[^{]*\{/g;
    const mediaSpans = [];
    let m;
    while ((m = mediaRe.exec(styleText))) {
      const block = extractBalancedCss(styleText, m.index);
      if (!block) continue;
      mediaSpans.push([m.index, m.index + block.length]);
      const conditionMatch = /@media[^{]*/.exec(block);
      const condition = conditionMatch ? conditionMatch[0].trim() : '@media';
      const inner = block.slice(block.indexOf('{') + 1, block.lastIndexOf('}'));
      const innerHeroRules = collectClassRules(inner);
      if (innerHeroRules.length) rules.push(`${condition} {\n${innerHeroRules.join('\n')}\n}`);
    }

    // Pass 2: top-level rules referencing a mandated class, skipping
    // anything already handled as part of an @media block above.
    const isInsideMedia = (idx) => mediaSpans.some(([s, e]) => idx >= s && idx < e);
    for (const cls of HERO_LOCK_CLASSES) {
      const classRe = new RegExp(`[^{}]*\\.${cls}(?![\\w-])[^{]*\\{`, 'g');
      let cm;
      while ((cm = classRe.exec(styleText))) {
        if (isInsideMedia(cm.index)) continue;
        const rule = extractBalancedCss(styleText, cm.index);
        if (rule && !rules.includes(rule)) rules.push(rule);
      }
    }

    if (!rules.length) return null;

    // Pass 3: any animation referenced inside a captured rule also needs
    // its @keyframes definition pulled in, or a subpage's copy of the
    // hero silently loses the motion (confirmed real: test1's own
    // `.hero-bg { animation: hero-slow-zoom ... }` + a separately
    // declared `@keyframes hero-slow-zoom {...}` elsewhere in the sheet).
    const animNames = new Set();
    for (const rule of rules) {
      const animRe = /animation(?:-name)?\s*:\s*([a-zA-Z0-9_-]+)/g;
      let am;
      while ((am = animRe.exec(rule))) {
        if (am[1] && am[1] !== 'none') animNames.add(am[1]);
      }
    }
    for (const name of animNames) {
      const kfRe = new RegExp(`@keyframes\\s+${name}\\s*\\{`);
      const km = kfRe.exec(styleText);
      if (km) {
        const kfBlock = extractBalancedCss(styleText, km.index);
        if (kfBlock && !rules.includes(kfBlock)) rules.push(kfBlock);
      }
    }

    return { markup, css: rules.join('\n\n') };
  } catch (err) {
    console.error(`[extractHeroStyle] failed, degrading to no lock: ${err.message}`);
    return null;
  }
}

// Cheap boolean check — does this page actually use the mandated hero
// wrapper at all? Used by generateSite.js's bounded structural retry;
// deliberately separate from extractHeroStyle() (which does the full CSS
// extraction) since the retry check only needs a yes/no answer.
export function hasHeroSkeleton(htmlSource) {
  try {
    return cheerio.load(htmlSource)('.page-hero').length > 0;
  } catch {
    return false;
  }
}

const HERO_LOCK_STYLE_ID = 'hero-lock';

// Content-agnostic strip: locates the injected block by its fixed `id`
// attribute, not by matching its (per-project-varying) CSS content — same
// technique stripInjectedChrome() already uses for chrome's own dynamic
// content (an id-anchored, non-greedy match), since the fixed-literal-
// string technique stripInjectedBaseStyleReset() uses only works because
// THAT injected content never varies.
function stripInjectedHeroLock(pageHtml) {
  return pageHtml.replace(
    new RegExp(`\\s*<style[^>]*\\bid=["']${HERO_LOCK_STYLE_ID}["'][^>]*>[\\s\\S]*?<\\/style>\\s*`, 'gi'),
    ''
  );
}

// Pure, deterministic. heroStyle: { markup, css } from extractHeroStyle()
// (or null/missing — a deliberate no-op, same convention as
// injectSharedChrome()'s own missing-chrome guard). Only `.css` is ever
// injected — `.markup` exists solely for the prompt-level reference
// (buildSharedContextBlock() above); it is NEVER stamped onto the page
// itself, since that would overwrite the page's own real content, which
// this feature must never do. Callers MUST guard `slug !== '/'` before
// calling this — home is never a target.
export function injectHeroLock(pageHtml, heroStyle) {
  if (!heroStyle || !heroStyle.css) return pageHtml;

  const stripped = stripInjectedHeroLock(pageHtml);
  const block = `<style id="${HERO_LOCK_STYLE_ID}">\n${heroStyle.css}\n</style>`;
  const hasHead = /<head[^>]*>/i.test(stripped);
  return hasHead
    ? stripped.replace(/<head[^>]*>/i, (m) => `${m}\n${block}\n`)
    : `${block}\n${stripped}`;
}

// ==== split-band fix (universal, deterministic — no per-project capture,
// unlike hero-lock, since the fix values are the same on every site) ====
//
// Confirmed real, recurring pattern: a 2-column section pairing an image
// with taller sibling content (cards/list) leaves dead space below the
// shorter image column — real evidence in two independent generations
// (server/gen/runs/test1/html-site/index.html's .diff-layout,
// server/gen/runs/globalsdo-2/html-site/index.html's .solution-grid),
// both using align-items:center with no mechanism for the image column
// to match the taller sibling's height, so the leftover row space just
// gets repositioned, never closed. Same "resolve once, inject as
// guarantee" shape as HERO SKELETON above — simpler here since the CSS
// itself never varies per project.

const SPLIT_BAND_FIX_STYLE_ID = 'split-band-fix';
const SPLIT_BAND_FIX_CSS = `.split-band{align-items:stretch}.split-image-col img{height:100%;object-fit:cover}`;

// Same id-anchored, content-agnostic strip technique as
// stripInjectedHeroLock() — used here even though this content happens to
// be fixed, so a later wording edit to SPLIT_BAND_FIX_CSS can never
// silently desync from its own strip regex the way a literal-string
// match (stripInjectedBaseStyleReset()'s approach) would.
function stripInjectedSplitBandFix(pageHtml) {
  return pageHtml.replace(
    new RegExp(`\\s*<style[^>]*\\bid=["']${SPLIT_BAND_FIX_STYLE_ID}["'][^>]*>[\\s\\S]*?<\\/style>\\s*`, 'gi'),
    ''
  );
}

// Pure, deterministic, unconditional — no slug guard, unlike
// injectHeroLock(): this fix targets a fixed, mandated class-name
// contract with no "source of truth" page — home can have its own
// split-band section (both real samples above do) and gets exactly the
// same fix as any other page.
//
// Inserted right before </head> — deliberately the OPPOSITE anchor from
// injectHeroLock()/injectBaseStyleReset() (which insert right after
// <head> opens). .split-band/.split-image-col img share the exact same
// specificity (0,1,0 / 0,1,1) as whatever the model's own generated CSS
// for those same mandated class names would be — for equal specificity,
// CSS resolves ties by document order, so anchoring at the END of <head>
// guarantees this rule is always the LAST declaration for these
// selectors, winning regardless of what the model wrote, rather than
// relying on the model never redeclaring them (this doesn't apply to
// base-reset, whose bare img/svg/video selector this rule beats on
// specificity alone, order-independent).
export function injectSplitBandFix(pageHtml) {
  const stripped = stripInjectedSplitBandFix(pageHtml);
  const block = `<style id="${SPLIT_BAND_FIX_STYLE_ID}">${SPLIT_BAND_FIX_CSS}</style>`;
  const hasHeadClose = /<\/head>/i.test(stripped);
  return hasHeadClose
    ? stripped.replace(/<\/head>/i, `${block}\n</head>`)
    : `${stripped}\n${block}`;
}

// ==== edit mode (prompt-based section editing, "Option 3": whole page as
// ground truth) ====
//
// A SIBLING of buildHtmlPage() above, not an extension of it — deliberate.
// The two have genuinely different response contracts: generation returns
// TWO fenced blocks (a fresh image manifest + the html), edit returns ONE
// (just the html) — edit mode never generates new images (see
// buildEditUserMessage()'s own EDIT RULES below), so there is no manifest
// to parse. Folding that into buildHtmlPage()'s existing two-block parsing
// via a mode flag would mean more branching in already-nontrivial parsing
// code for two truly different shapes, rather than two small, readable
// functions. System-prompt construction (buildSystemPrompt(), unchanged)
// and the brand-tokens/logo/contact building blocks below are shared as-is
// — only the user message and the response contract differ.

const EDIT_OUTPUT_SHAPE_REMINDER = `OUTPUT SHAPE — exactly one fenced block, nothing else:

A single \`\`\`html block containing the ENTIRE revised page as one complete, valid, self-contained HTML document — \`<!DOCTYPE html>\` through \`</html>\`, nothing before or after it. No JSON block, no image manifest — this edit must never introduce a new image that needs generating (see EDIT RULES above).`;

function buildEditUserMessage({ existingHtml, editInstruction, plan, projectId, logoUrl }) {
  const tokens = resolveLockedTokens(plan);
  const font = resolveLockedFont(plan);

  return `CURRENT PAGE — this is the exact, complete, currently-live HTML document for this page. It is ground truth, not a draft: your job is to return this SAME document with ONLY the requested change applied.
\`\`\`html
${existingHtml}
\`\`\`

REQUESTED CHANGE:
${editInstruction}

EDIT RULES — read carefully, these override nothing else above but constrain HOW you apply the change:
- Apply ONLY the requested change. Preserve everything else — layout, copy, other sections, structure, CSS, JS — BYTE-FOR-BYTE identical to the current page above, UNLESS the requested change genuinely requires touching shared CSS or JS (e.g. a new interactive behavior, a color token the change specifically needs). Do not "improve," reformat, rewrite, restyle, or reorganize anything the request didn't ask about — resist the urge to polish unrelated parts of the page.
- Every existing \`assets/<filename>\` reference (an \`<img src>\`, a CSS \`background-image: url(...)\`) must remain EXACTLY as it is now — same filename, same location, same alt text — UNLESS the requested change is SPECIFICALLY about that image. Never invent a new image reference, never rename or drop an existing one as a side effect of an unrelated change.
- This edit must NOT introduce a NEW image needing generation — there is no image-generation step attached to an edit. If the requested change genuinely seems to need a new photo/graphic that doesn't already exist in assets/, do not reference a file that doesn't exist; instead make the best copy/layout change you can without it (e.g. adjust text/spacing/an existing image's placement) and leave a brief \`<!-- NOTE: ... -->\` HTML comment near that spot explaining what a follow-up image would add — never a broken or fabricated image reference.
- Never remove or rename the header logo, the contact form, its \`PROJECT_ID\` constant, or its POST endpoint (\`${LEADS_ENDPOINT}\`) — every buildability rule from the original build (SKILL.md, OPERATING MODE above) still applies in full: scoped CSS selectors (never a bare \`nav\`/\`header\`/\`section\`/\`footer\` rule), the locked brand tokens below, the mandatory header logo, the working contact form.
- Never remove, alter, or replace the font \`<link>\`/preconnect tags already in \`<head>\`, and never introduce a different font family anywhere, including in any new section the change adds — the page's locked font (below) stays exactly as embedded.
- Keep the exact same document shape: one self-contained HTML file, all CSS still in the existing single \`<style>\` block, all JS still in the existing single \`<script>\` block — never split into external files.
- Preserve the contact form's isolated \`<script>\` block and every widget's defensive guards (per-widget \`try/catch\`, null-checked element lookups) exactly as they already exist on the page — never merge the form's script back into the shared block, and never remove or weaken an existing guard, even if the requested change touches nearby code. Any new widget or script this edit introduces must follow the same isolation/guarding rules.

LOCKED BRAND TOKENS (already declared in the page above — reuse the exact same values, never a different or invented hex):
  --brand-bg: ${tokens.bg};
  --brand-fg: ${tokens.fg};
  --brand-accent: ${tokens.accent};
${buildAccent2Line(tokens)}Canvas mode: ${tokens.mode} — design WITH this mode, never against it.${buildAccent2Note(tokens)}

LOCKED FONT (already embedded in the page above — reuse the exact same family everywhere, never substitute or invent a different one):
  Display face (headings, hero text): ${font.displayCss}
  Body face (paragraphs, labels, buttons, everything else): ${font.bodyCss}
The \`--font-display\`/\`--font-body\` custom properties (declared on \`:root\` alongside the brand tokens) must remain exactly as they already are — the shared header/footer reference them; never remove, rename, or change their values.

${buildLogoBlock()}

CONTACT (use for the footer/contact section if the edit touches it — never invent different contact details):
${JSON.stringify(plan?.contact || {}, null, 2)}

PROJECT_ID (must still appear as the exact JS constant in the page's contact-form script, unchanged): ${projectId}

${EDIT_OUTPUT_SHAPE_REMINDER}

Apply the requested change now. Output EXACTLY one fenced block: \`\`\`html with the complete revised page document.`;
}

// { existingHtml, editInstruction, plan, projectId, logoUrl, config }.
// Same resilience convention as buildHtmlPage() above — never throws for a
// bad/malformed model response, degrades to { ok: false, error, rawText,
// stopReason } instead, so a caller (the edit endpoint) can surface a clear
// error without the on-disk file having been touched (the caller only
// writes htmlSource back to disk on ok:true — see routes/generations.js).
// A setup problem (missing config/arguments) still throws immediately —
// that's a caller bug, not a model-response issue.
export async function editHtmlPage({ existingHtml, editInstruction, plan, projectId, logoUrl, config, usageContext = {} }) {
  if (!config?.models?.design) {
    throw new Error('editHtmlPage: config.models.design is not set');
  }
  if (!existingHtml || typeof existingHtml !== 'string') {
    throw new Error('editHtmlPage: existingHtml is required');
  }
  if (!editInstruction || typeof editInstruction !== 'string') {
    throw new Error('editHtmlPage: editInstruction is required');
  }
  if (!projectId || typeof projectId !== 'string') {
    throw new Error('editHtmlPage: projectId is required (the exact value the contact form must keep POSTing as leads-endpoint projectId)');
  }

  const system = await buildSystemPrompt();

  const stream = anthropic.messages.stream({
    model: config.models.design,
    max_tokens: 64000,
    system,
    messages: [{ role: 'user', content: buildEditUserMessage({ existingHtml, editInstruction, plan, projectId, logoUrl }) }],
  });

  let fullText = '';
  stream.on('text', (chunk) => {
    fullText += chunk;
  });

  let final;
  try {
    final = await stream.finalMessage();
  } catch (err) {
    recordUsage({ ...usageContext, projectId, action: usageContext.action || 'edit', step: 'edit_page', provider: 'anthropic', model: config.models.design, meta: { error: err.message } });
    throw err;
  }
  const stopReason = final.stop_reason;
  {
    const u = final.usage || {};
    recordUsage({
      ...usageContext,
      projectId,
      action: usageContext.action || 'edit',
      step: 'edit_page',
      provider: 'anthropic',
      model: config.models.design,
      inputTokens: u.input_tokens ?? null,
      outputTokens: u.output_tokens ?? null,
      cacheWriteTokens: u.cache_creation_input_tokens ?? null,
      cacheWrite5mTokens: u.cache_creation?.ephemeral_5m_input_tokens ?? null,
      cacheWrite1hTokens: u.cache_creation?.ephemeral_1h_input_tokens ?? null,
      cacheReadTokens: u.cache_read_input_tokens ?? null,
    });
  }

  const { blocks, trailingUnclosed } = extractFencedBlocks(fullText);
  const htmlBlock = blocks.find((b) => b.lang === 'html') || blocks[0];

  if (!htmlBlock || htmlBlock.lang !== 'html') {
    const truncated = stopReason === 'max_tokens';
    const error = truncated
      ? `response was truncated at the max_tokens limit (64000) before the html block completed${trailingUnclosed ? ` — trailing unclosed \`\`\`${trailingUnclosed.lang || ''}\` block present` : ''}`
      : `expected one fenced \`\`\`html block, found ${blocks.length} block(s)`;
    return { ok: false, error, rawText: fullText, stopReason };
  }

  return { ok: true, htmlSource: htmlBlock.content.trim(), rawText: fullText, stopReason };
}

// ==== theme/palette/font re-render (additive — a THIRD sibling alongside
// buildHtmlPage()/editHtmlPage(), sharing none of editHtmlPage()'s own
// code) ====
//
// Deliberately NOT buildHtmlPage(): that function does a fresh build from
// pageContent and always invents a NEW image manifest with new filenames
// on every call (OUTPUT_SHAPE_REMINDER) — a theme edit never re-runs image
// generation, so reusing it would produce a page referencing assets/
// filenames that were never actually generated, breaking every image.
// Deliberately NOT editHtmlPage()/buildEditUserMessage() either: that
// function's own LOCKED BRAND TOKENS text says "reuse the exact same
// values ... never a different or invented hex" — exactly backwards for a
// call whose whole point is CHANGING those values, and rewriting that
// contract would risk the ordinary content-edit path (see
// routes/generations.js's theme-edit branch for why the two must never
// share logic). This function instead reuses editHtmlPage()'s OWN
// mechanism — the existing HTML as ground truth — so real image
// references/copy/layout are naturally preserved, but with its own
// dedicated prompt that REQUIRES the tokens to change, not stay the same.

const THEME_RERENDER_OUTPUT_SHAPE = `OUTPUT SHAPE — exactly one fenced block, nothing else:

A single \`\`\`html block containing the ENTIRE revised page as one complete, valid, self-contained HTML document — \`<!DOCTYPE html>\` through \`</html>\`, nothing before or after it. No JSON block, no image manifest — this re-theme must never introduce a new image that needs generating.`;

function buildThemeReRenderUserMessage({ existingHtml, plan, projectId, logoUrl }) {
  const tokens = resolveLockedTokens(plan);
  const font = resolveLockedFont(plan);

  return `CURRENT PAGE — this is the exact, complete, currently-live HTML document for this page.
\`\`\`html
${existingHtml}
\`\`\`

THE SITE'S LOCKED BRAND TOKENS AND/OR FONT HAVE CHANGED. Your job is to update this page so it correctly reflects the NEW values below — this is a deliberate, site-wide re-theme, not an ordinary edit, so you ARE expected to touch color and typography values throughout the page wherever they were derived from the OLD tokens.

RE-THEME RULES — read carefully:
- Update the \`:root\` CSS custom property declarations (\`--brand-bg\`, \`--brand-fg\`, \`--brand-accent\`, \`--brand-accent-2\` if present, \`--font-display\`, \`--font-body\`) to the NEW values below, and update every place in the page's CSS that used the OLD values (directly or via \`var()\`) so the whole page is visually consistent with the new palette/mode/font — including any color you previously derived FROM the old tokens (a hover shade, a muted text tone, a tinted background) rather than referencing a variable directly. Do not leave any old-mode color behind.
- Do NOT touch page content, copy, section structure, or layout — only color/typography styling changes. Do not "improve" or reorganize anything.
- Every existing \`assets/<filename>\` reference (an \`<img src>\`, a CSS \`background-image: url(...)\`) must remain EXACTLY as it is now — same filename, same location, same alt text. This re-theme must NOT introduce a NEW image reference of any kind.
- Never remove or rename the header logo, the contact form, its \`PROJECT_ID\` constant, or its POST endpoint (\`${LEADS_ENDPOINT}\`).
- Keep the exact same document shape: one self-contained HTML file, all CSS still in the existing single \`<style>\` block, all JS still in the existing single \`<script>\` block.
- Same isolation/guarding rule as an ordinary edit: preserve the contact form's isolated \`<script>\` block and every widget's defensive guards exactly as they already exist — a re-theme changes colors/typography only, never script structure.

NEW LOCKED BRAND TOKENS (use these — they are DIFFERENT from what's currently in the page above; that is expected and correct):
  --brand-bg: ${tokens.bg};
  --brand-fg: ${tokens.fg};
  --brand-accent: ${tokens.accent};
${buildAccent2Line(tokens)}Canvas mode: ${tokens.mode} — design WITH this mode (light: dark text on the light bg; dark: light text on the dark bg).${buildAccent2Note(tokens)}

NEW LOCKED FONT (use these — they are DIFFERENT from what's currently embedded; replace the \`<link>\`/preconnect snippet in \`<head>\` with this exact one):
  Display face (headings, hero text): ${font.displayCss}
  Body face (paragraphs, labels, buttons, everything else): ${font.bodyCss}
Paste this EXACT snippet into \`<head>\`, verbatim, replacing whatever font \`<link>\`/preconnect tags are currently there:
${font.snippet}

${buildLogoBlock()}

PROJECT_ID (must still appear as the exact JS constant in the page's contact-form script, unchanged): ${projectId}

${THEME_RERENDER_OUTPUT_SHAPE}

Apply the new theme now. Output EXACTLY one fenced block: \`\`\`html with the complete revised page document.`;
}

// { existingHtml, plan, projectId, logoUrl, config }. Same resilience
// convention as editHtmlPage()/buildHtmlPage() — never throws for a bad/
// malformed model response, degrades to { ok: false, error, rawText,
// stopReason } instead. A setup problem still throws immediately.
export async function applyThemeToPage({ existingHtml, plan, projectId, logoUrl, config, usageContext = {} }) {
  if (!config?.models?.design) {
    throw new Error('applyThemeToPage: config.models.design is not set');
  }
  if (!existingHtml || typeof existingHtml !== 'string') {
    throw new Error('applyThemeToPage: existingHtml is required');
  }
  if (!projectId || typeof projectId !== 'string') {
    throw new Error('applyThemeToPage: projectId is required');
  }

  const system = await buildSystemPrompt();

  const stream = anthropic.messages.stream({
    model: config.models.design,
    max_tokens: 64000,
    system,
    messages: [{ role: 'user', content: buildThemeReRenderUserMessage({ existingHtml, plan, projectId, logoUrl }) }],
  });

  let fullText = '';
  stream.on('text', (chunk) => {
    fullText += chunk;
  });

  let final;
  try {
    final = await stream.finalMessage();
  } catch (err) {
    recordUsage({ ...usageContext, projectId, action: usageContext.action || 'theme', step: 'theme_page', provider: 'anthropic', model: config.models.design, meta: { error: err.message } });
    throw err;
  }
  const stopReason = final.stop_reason;
  {
    const u = final.usage || {};
    recordUsage({
      ...usageContext,
      projectId,
      action: usageContext.action || 'theme',
      step: 'theme_page',
      provider: 'anthropic',
      model: config.models.design,
      inputTokens: u.input_tokens ?? null,
      outputTokens: u.output_tokens ?? null,
      cacheWriteTokens: u.cache_creation_input_tokens ?? null,
      cacheWrite5mTokens: u.cache_creation?.ephemeral_5m_input_tokens ?? null,
      cacheWrite1hTokens: u.cache_creation?.ephemeral_1h_input_tokens ?? null,
      cacheReadTokens: u.cache_read_input_tokens ?? null,
    });
  }

  const { blocks, trailingUnclosed } = extractFencedBlocks(fullText);
  const htmlBlock = blocks.find((b) => b.lang === 'html') || blocks[0];

  if (!htmlBlock || htmlBlock.lang !== 'html') {
    const truncated = stopReason === 'max_tokens';
    const error = truncated
      ? `response was truncated at the max_tokens limit (64000) before the html block completed${trailingUnclosed ? ` — trailing unclosed \`\`\`${trailingUnclosed.lang || ''}\` block present` : ''}`
      : `expected one fenced \`\`\`html block, found ${blocks.length} block(s)`;
    return { ok: false, error, rawText: fullText, stopReason };
  }

  return { ok: true, htmlSource: htmlBlock.content.trim(), rawText: fullText, stopReason };
}

// ==== edit scope resolution (open-ended "Make changes" — Stage 1, backend
// only) ====
//
// Lets a user describe a change in plain language WITHOUT naming a page —
// "change the colours across the whole website", "fix the hero on the
// services page" — and have the system decide which page(s) it applies to,
// instead of forcing a separate "Which page?" field every time. Mirrors
// plannerAgent.js's planSite() shape exactly: ONE streaming Claude call
// (never anthropic.messages.create() — same established, previously-
// confirmed lesson every other Claude call in this pipeline already
// follows), strict-JSON-only output, fence-stripped before parsing.

const EDIT_SCOPE_SYSTEM_PROMPT = `You are the scope-resolution stage of a website editing pipeline. A user has described, in plain language, a change to make to their already-generated website. Your only job is to decide which page or pages of the site that change actually applies to — you do not make the change yourself.

You are given the site's real page list (each with its slug, title, and nav label) and the user's free-text instruction. Decide:

- If the instruction clearly targets one specific page — it names a page ("the services page", "the contact page"), or describes something only one page plausibly has (a specific hero, a specific section) — return ONLY that page's slug (or slugs, if it genuinely names more than one specific page).
- If the instruction describes something that applies site-wide — colors, fonts, the header/nav, the footer, overall tone or style, "everywhere", "the whole site" — return EVERY page's slug from the list you were given.
- If you are genuinely unsure which of the two applies, prefer the BROADER interpretation. Applying a change to a page the user didn't strictly mean is a much smaller problem than silently skipping a page they did mean.

Output STRICT JSON only — no prose, no markdown code fence, no commentary before or after it — a single JSON array of page slugs, using the EXACT slug strings from the page list you were given, nothing invented, for example:
["/", "/services"]

Never invent a slug that isn't in the page list you were given. Never return an empty array — if genuinely unsure, return every slug from the list.`;

function buildEditScopeUserMessage({ instruction, pages }) {
  const pageLines = pages.map((p) => `- ${p.slug} — "${p.title || p.navLabel || p.slug}" (nav label: "${p.navLabel || ''}")`).join('\n');
  return `EDIT INSTRUCTION (plain language, from the user):
${instruction}

SITE PAGES (the ONLY valid slugs you may return):
${pageLines}

Decide which page slug(s) this instruction applies to. Output ONLY the JSON array, nothing else.`;
}

// { instruction, pages }, config — `pages` is plan.pages (or any array of
// { slug, title, navLabel } objects) from the run's own plan.json, the same
// source buildNavSpec() above already reads. Returns a plain array of slug
// strings (never empty, never a slug outside `pages`).
//
// Deliberately MORE resilient than editHtmlPage()/buildHtmlPage() — those
// return { ok: false, error } and let the caller decide what to do; this
// function has an obvious, safe fallback available (apply to every page)
// that neither of those does, so it takes that fallback itself rather than
// pushing the decision up to routes/generations.js. ANY failure along the
// way — the Anthropic call itself throwing, a non-JSON response, valid JSON
// that isn't a non-empty array, or a response containing no slug that
// actually matches a real page — is caught and logged, then degrades to
// "every page" rather than either throwing or returning nothing. This is a
// deliberate choice, not the only reasonable one: returning an error for
// the ROUTE to surface (blocking the edit rather than silently widening its
// scope) would also be defensible, and would avoid ever spending N edit
// calls on a misclassified scope — but "the edit didn't apply to the one
// page I meant" is a strictly worse, more confusing failure for a user to
// debug than "the edit ran everywhere, some of it wasn't needed but nothing
// broke," so the wider-scope fallback was chosen as the safer default.
// A setup problem (missing config, no instruction, no pages) still throws
// immediately — that's a caller bug, not a model-response issue, same
// distinction buildHtmlPage()/editHtmlPage() already draw.
export async function resolveEditScope({ instruction, pages }, config, usageContext = {}) {
  if (!config?.models?.planner) {
    throw new Error('resolveEditScope: config.models.planner is not set');
  }
  if (!instruction || typeof instruction !== 'string' || !instruction.trim()) {
    throw new Error('resolveEditScope: instruction is required');
  }
  if (!Array.isArray(pages) || !pages.length) {
    throw new Error('resolveEditScope: pages is required and must be a non-empty array');
  }

  const allSlugs = pages.map((p) => p.slug);
  let usageTokens = null;

  try {
    const stream = anthropic.messages.stream({
      model: config.models.planner,
      max_tokens: 2000,
      system: EDIT_SCOPE_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: buildEditScopeUserMessage({ instruction, pages }) }],
    });

    let fullText = '';
    stream.on('text', (chunk) => {
      fullText += chunk;
    });
    const final = await stream.finalMessage();
    const u = final.usage || {};
    usageTokens = {
      inputTokens: u.input_tokens ?? null,
      outputTokens: u.output_tokens ?? null,
      cacheWriteTokens: u.cache_creation_input_tokens ?? null,
      cacheReadTokens: u.cache_read_input_tokens ?? null,
    };

    const stripped = fullText
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/```\s*$/i, '')
      .trim();

    const parsed = JSON.parse(stripped);
    if (!Array.isArray(parsed) || !parsed.length) {
      throw new Error('response was not a non-empty JSON array');
    }

    // Never trust the model's slugs verbatim — same "don't trust the LLM to
    // round-trip structured input" principle plannerAgent.js's own
    // resolveContact()/resolveBrand() already apply to plan.contact/brand.
    const validSlugs = new Set(allSlugs);
    const resolved = [...new Set(parsed.filter((s) => typeof s === 'string' && validSlugs.has(s)))];

    if (!resolved.length) {
      throw new Error('response contained no slug matching a real page');
    }

    recordUsage({ ...usageContext, ...usageTokens, action: usageContext.action || 'edit', step: 'scope_classify', provider: 'anthropic', model: config.models.planner });
    return resolved;
  } catch (err) {
    console.error(`[resolveEditScope] falling back to ALL ${allSlugs.length} page(s) after failure: ${err.message}`);
    recordUsage({ ...usageContext, ...(usageTokens || {}), action: usageContext.action || 'edit', step: 'scope_classify', provider: 'anthropic', model: config.models.planner, meta: { error: err.message } });
    return allSlugs;
  }
}

// ==== theme/palette/font edit detection (additive — a SIBLING of
// resolveEditScope() above, never modifying it) ====
//
// Lets a user describe a site-wide theme/palette/font change in plain
// language ("make the whole site light", "use a blue accent") and have it
// applied deterministically in code instead of being handed to the
// per-page edit model, which currently has to fight its own "reuse the
// exact same [locked] values" instruction to comply — wasted cost and an
// unreliable outcome. Mirrors resolveEditScope()'s shape exactly: one
// streaming call (never anthropic.messages.create()), config.models.planner,
// strict JSON output, fence-stripped before parsing.

const THEME_EDIT_SYSTEM_PROMPT = `You are the theme/palette/font-detection stage of a website editing pipeline. A user has described, in plain language, a change to make to their already-generated website. Your only job is to decide whether this instruction is a SITE-WIDE THEME, COLOR PALETTE, or FONT change — as opposed to an ordinary content/layout/copy edit — and if it is, extract the specific target values it implies. You do not make the change yourself.

A THEME/PALETTE/FONT edit is one that asks to change the site's overall light/dark mode, its brand colors, or its typography — e.g. "make the whole site light", "switch to dark mode", "change the accent color to green", "use a different font everywhere". It is NOT a theme edit if it's about page content, copy, layout, a specific section, an image, or anything scoped to one part of the site rather than the site's locked visual tokens.

Given the instruction, decide:
- "isThemeEdit": true only if the instruction is clearly asking for a site-wide theme/palette/font change. If genuinely ambiguous or clearly about something else, false.
- "mode": "light" or "dark" if the instruction asks for a specific canvas mode (e.g. "make it light", "dark mode", "make the background white/black"), else null. Never guess a mode from a color name alone unless the instruction is explicitly about the canvas/background.
- "accent": a "#rrggbb" hex value ONLY if the instruction names a specific color for the primary accent. If it names a color by word only ("blue", "green"), pick a reasonable, real, saturated hex for that color name. null if no accent change was requested.
- "accent2": same rules as "accent", for a SECONDARY/hover accent, only if the instruction specifically asks for a second color. null otherwise — never fabricate one just because a primary color was given.
- "headingFont"/"bodyFont": a real Google Font family name ONLY if the instruction names a specific font — headingFont for a heading/display-face request, bodyFont for a body-copy request, both if the instruction asks generically without specifying a role. null for whichever role wasn't mentioned.

Output STRICT JSON only — no prose, no markdown code fence, no commentary before or after it — a single JSON object matching exactly this shape:
{ "isThemeEdit": false, "mode": null, "accent": null, "accent2": null, "headingFont": null, "bodyFont": null }

If isThemeEdit is false, every other field must be null. Never return isThemeEdit: true with every other field also null — if you can't identify ANY concrete target value, this isn't actionable as a theme edit; return isThemeEdit: false instead so it falls through to the normal content-edit path.`;

function buildThemeEditUserMessage(instruction) {
  return `EDIT INSTRUCTION (plain language, from the user):
${instruction}

Decide whether this is a theme/palette/font edit and extract any target values. Output ONLY the JSON object, nothing else.`;
}

// resolveThemeEdit(instruction, config) — deliberately the OPPOSITE default
// bias from resolveEditScope(): that function defaults to "apply to every
// page" on failure/ambiguity, since over-applying an edit to an extra page
// is a small, recoverable cost. Here, failure/ambiguity defaults to
// { isThemeEdit: false, ... } — misclassifying an ordinary content edit as
// a theme edit would divert it onto a much more expensive, more
// consequential branch (a full site-wide re-render) instead of the
// existing, always-worked content-edit path, so the safe default is to
// fall through to that path rather than trigger the new one.
//
// A setup problem (missing config) still throws immediately — a caller
// bug, not a model-response issue, same distinction every other resolver
// in this file draws. (routes/generations.js additionally wraps its own
// call site in try/catch, so even a setup bug degrades to isThemeEdit:false
// there rather than 500ing the request — see that file's own comment.)
export async function resolveThemeEdit(instruction, config, usageContext = {}) {
  if (!config?.models?.planner) {
    throw new Error('resolveThemeEdit: config.models.planner is not set');
  }
  if (!instruction || typeof instruction !== 'string' || !instruction.trim()) {
    throw new Error('resolveThemeEdit: instruction is required');
  }

  const fallback = { isThemeEdit: false, mode: null, accent: null, accent2: null, headingFont: null, bodyFont: null };
  let usageTokens = null;
  const recordThemeClassifyUsage = (extra = {}) =>
    recordUsage({ ...usageContext, ...(usageTokens || {}), action: usageContext.action || 'edit', step: 'theme_classify', provider: 'anthropic', model: config.models.planner, ...extra });

  try {
    const stream = anthropic.messages.stream({
      model: config.models.planner,
      max_tokens: 500,
      system: THEME_EDIT_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: buildThemeEditUserMessage(instruction) }],
    });

    let fullText = '';
    stream.on('text', (chunk) => {
      fullText += chunk;
    });
    const final = await stream.finalMessage();
    const u = final.usage || {};
    usageTokens = {
      inputTokens: u.input_tokens ?? null,
      outputTokens: u.output_tokens ?? null,
      cacheWriteTokens: u.cache_creation_input_tokens ?? null,
      cacheReadTokens: u.cache_read_input_tokens ?? null,
    };

    const stripped = fullText
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/```\s*$/i, '')
      .trim();

    const parsed = JSON.parse(stripped);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('response was not a JSON object');
    }
    if (!parsed.isThemeEdit) {
      recordThemeClassifyUsage();
      return fallback;
    }

    const mode = parsed.mode === 'light' || parsed.mode === 'dark' ? parsed.mode : null;
    const accent = isValidHexColor(parsed.accent) ? parsed.accent.trim().toLowerCase() : null;
    const accent2 = isValidHexColor(parsed.accent2) ? parsed.accent2.trim().toLowerCase() : null;
    const headingFont = typeof parsed.headingFont === 'string' && parsed.headingFont.trim() ? parsed.headingFont.trim() : null;
    const bodyFont = typeof parsed.bodyFont === 'string' && parsed.bodyFont.trim() ? parsed.bodyFont.trim() : null;

    // Defensive, same "don't trust the model's structured output blindly"
    // principle as resolveEditScope()'s own slug-validation: isThemeEdit:
    // true with nothing to actually apply is a degenerate response, not a
    // real theme edit.
    if (!mode && !accent && !accent2 && !headingFont && !bodyFont) {
      recordThemeClassifyUsage();
      return fallback;
    }

    recordThemeClassifyUsage();
    return { isThemeEdit: true, mode, accent, accent2, headingFont, bodyFont };
  } catch (err) {
    console.error(`[resolveThemeEdit] falling back to isThemeEdit:false after failure: ${err.message}`);
    recordThemeClassifyUsage({ meta: { error: err.message } });
    return fallback;
  }
}
