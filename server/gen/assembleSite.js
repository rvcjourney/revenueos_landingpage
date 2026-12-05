// The assembler — turns a run's separately-produced artifacts (plan.json,
// shared-design.json, content/*.json, and the design step's per-page
// components) into a real, buildable clone of server/gen/scaffold/ under
// runs/<name>/site/. Pure and silent by design, like every other agent
// module in server/gen (dataAgent/plannerAgent/contentAgent/designAgent
// return data, they never console.log) — run-assemble.js owns all printing.
//
// Never modifies server/gen/scaffold/ itself — only ever reads from it.

import path from 'node:path';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCAFFOLD_DIR = path.join(__dirname, 'scaffold');

// The 8 CSS custom-property names app/globals.css declares on :root — the
// single list both the token-resolution and the regex-substitution logic
// below iterate over.
const TOKEN_KEYS = [
  'brand-bg',
  'brand-fg',
  'brand-accent',
  'brand-accent-2',
  'brand-muted',
  'brand-border',
  'brand-font-display',
  'brand-font-body',
];

// '/' -> '' (site root), '/who-we-serve' -> the literal directory
// 'who-we-serve' — same convention run-design.js already uses, duplicated
// here rather than pulled into a shared file (only two call sites so far,
// below CLAUDE.md §10's "own file only if shared" threshold, same
// reasoning run-design.js's own copy of this function already documents).
function slugToRouteDir(slug) {
  if (slug === '/') return '';
  return slug.replace(/^\//, '');
}

// ==== step 1: clone the scaffold, excluding what gets generated/replaced ====

// app/page.jsx, app/services/page.jsx, app/insights/page.jsx: placeholder
// route files a real page component replaces (or, if none exists for that
// route, the ORIGINAL scaffold version is used as a same-content fallback —
// read directly from SCAFFOLD_DIR in step 4, not copied here, so both paths
// share one on-disk source of truth). app/globals.css and lib/site.js:
// generated from data in steps 2/3, never copied verbatim.
const EXCLUDED_FROM_CLONE = new Set([
  'app/page.jsx',
  'app/services/page.jsx',
  'app/insights/page.jsx',
  'app/globals.css',
  'lib/site.js',
]);

async function copyScaffoldTree(srcDir, destDir, relBase) {
  const entries = await fs.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      await fs.mkdir(destPath, { recursive: true });
      await copyScaffoldTree(srcPath, destPath, rel);
    } else {
      if (EXCLUDED_FROM_CLONE.has(rel)) continue;
      await fs.mkdir(path.dirname(destPath), { recursive: true });
      await fs.copyFile(srcPath, destPath);
    }
  }
}

// ==== step 2: globals.css token replacement ====

// Pulls the scaffold's OWN current placeholder values straight out of its
// globals.css text (rather than a second, hand-maintained copy of them
// here) — guarantees the final fallback tier can never drift out of sync
// with whatever server/gen/scaffold/app/globals.css actually says.
function extractPlaceholderTokens(scaffoldCssText) {
  const placeholders = {};
  for (const key of TOKEN_KEYS) {
    const match = scaffoldCssText.match(new RegExp(`--${key}\\s*:\\s*([^;]+);`));
    placeholders[key] = match ? match[1].trim() : '';
  }
  return placeholders;
}

function wrapFontFamily(name) {
  return `'${name}', system-ui, sans-serif`;
}

// The design agent's own designTokens output uses camelCase keys
// (brandBg, brandFg, brandAccent, brandAccent2, brandMuted, brandBorder,
// brandFontDisplay, brandFontBody — see designAgent.js's OUTPUT_SHAPE_
// REMINDER, which now requires exactly these names). A real
// shared-design.json produced under an earlier version of designAgent.js
// used this same camelCase shape while resolveBrandTokens() below only
// ever checked a different, short/kebab shape (sd.bg/sd.accent/
// sd['accent-2']/...) — every lookup silently missed, and every token fell
// through past shared-design.json entirely. Both shapes are checked here
// (camelCase first, then the old short names) so an existing
// shared-design.json keeps working without needing to be regenerated.
const SHARED_DESIGN_KEYS = {
  'brand-bg': ['brandBg', 'bg'],
  'brand-fg': ['brandFg', 'fg'],
  'brand-accent': ['brandAccent', 'accent'],
  'brand-accent-2': ['brandAccent2', 'accent-2'],
  'brand-muted': ['brandMuted', 'muted'],
  'brand-border': ['brandBorder', 'border'],
  'brand-font-display': ['brandFontDisplay', 'font-display'],
  'brand-font-body': ['brandFontBody', 'font-body'],
};

// A ranked plan.brand.colors[0] is very often WordPress block-editor
// swatch noise (#ffffff/#000000, or some other near-white/near-black/
// low-saturation gray) rather than a real brand hue — confirmed on a real
// run, where colors[0] was plain white and became --brand-accent because
// of the key-mismatch bug above. Only ever reached as the accent's
// LAST-resort fallback (shared-design.json's own curated choice, now read
// correctly, wins first) — but a bad fallback is still worth avoiding when
// it's the only thing available. "Saturated" here just means: not
// near-black, not near-white, and not a gray where R/G/B are all close to
// each other.
// Exported — also reused by htmlAgent.js, which needs this exact same
// "is this a real, plausible brand hue" check to resolve its own locked
// --brand-accent value from plan.brand.colors, deterministically, the same
// way this file resolves brand-accent for the Next.js/designAgent.js path.
export function isUsableAccentColor(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec((hex || '').trim());
  if (!m) return false;
  const r = parseInt(m[1].slice(0, 2), 16);
  const g = parseInt(m[1].slice(2, 4), 16);
  const b = parseInt(m[1].slice(4, 6), 16);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max <= 20) return false; // near-black
  if (min >= 235) return false; // near-white
  if (max - min < 20) return false; // R/G/B all near-equal — grayscale/near-grayscale, not a real hue
  return true;
}

// Exported — see isUsableAccentColor above for why.
export function firstSaturatedColor(colors) {
  return (colors || []).find(isUsableAccentColor) || null;
}

// ==== canvas theme (light/dark) detection from the crawl ====
//
// Confirmed as a real bug on a real run: the design agent chose its own
// light/dark mode for brandBg/brandFg (e.g. a near-black canvas for a site
// whose actual scraped background was near-white) — nothing tied that
// choice to what the company's REAL site actually is. brand-bg/brand-fg are
// no longer taken from shared-design.json at all (see resolveBrandTokens()
// below); they come from here instead, derived from plan.brand.colors —
// itself a verbatim passthrough of crawl.brand.colors (see
// plannerAgent.js's resolveBrand()), so this is genuinely "from the crawl"
// without assembleSite.js needing its own separate crawl.json read.
function hexToRgb(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec((hex || '').trim());
  if (!m) return null;
  return {
    hex: `#${m[1].toLowerCase()}`,
    r: parseInt(m[1].slice(0, 2), 16),
    g: parseInt(m[1].slice(2, 4), 16),
    b: parseInt(m[1].slice(4, 6), 16),
  };
}

function isNearWhite({ r, g, b }) {
  return Math.min(r, g, b) >= 235;
}
function isNearBlack({ r, g, b }) {
  return Math.max(r, g, b) <= 20;
}
// A soft/warm near-white or near-black tone (not stark #ffffff/#000000) —
// preferred over the pure value when the palette offers one, for a nicer
// canvas than a clinical extreme. Deliberately excludes anything already
// counted as near-white/near-black so the two categories never overlap.
function isSoftLight(rgb) {
  return Math.min(rgb.r, rgb.g, rgb.b) >= 210 && Math.max(rgb.r, rgb.g, rgb.b) - Math.min(rgb.r, rgb.g, rgb.b) <= 40 && !isNearWhite(rgb);
}
function isSoftDark(rgb) {
  return Math.max(rgb.r, rgb.g, rgb.b) <= 40 && Math.max(rgb.r, rgb.g, rgb.b) - Math.min(rgb.r, rgb.g, rgb.b) <= 25 && !isNearBlack(rgb);
}

// A genuinely neutral gray (R/G/B all within 12 of each other — a real
// low-saturation gray, not a tinted or saturated hue) whose channel value
// falls in the given [min, max] band. Used below for border/muted, which
// both want a REAL detected neutral gray from the palette, never a
// saturated color or the accent itself.
function isNeutralGray(rgb, min, max) {
  const hi = Math.max(rgb.r, rgb.g, rgb.b);
  const lo = Math.min(rgb.r, rgb.g, rgb.b);
  if (hi - lo > 12) return false;
  return hi >= min && hi <= max;
}

// First ranked (most-used) color satisfying isNeutralGray in [min, max], or
// null if the palette has nothing in that band at all.
function findNeutralInBand(parsed, [min, max]) {
  return parsed.find((c) => isNeutralGray(c, min, max))?.hex || null;
}

// Channel bands a border/muted candidate must fall in, per mode. Light-mode
// border sits just below the near-white cutoff (235) — a soft, visible but
// subtle divider gray, the "#d9d9d9 family." Light-mode muted sits in the
// middle of the scale — readable secondary text that's clearly de-emphasized
// from brand-fg without being near-invisible. Dark-mode bands are the
// mirror image. These are genuinely standard, widely-used gray tones (the
// defaults below are Tailwind's own gray-200/gray-500/zinc-800/gray-400),
// not arbitrary picks.
const BORDER_BAND = { light: [190, 234], dark: [20, 65] };
const MUTED_BAND = { light: [90, 160], dark: [140, 210] };
const DEFAULT_BORDER = { light: '#e5e7eb', dark: '#27272a' };
const DEFAULT_MUTED = { light: '#6b7280', dark: '#9ca3af' };

// Walks the ranked colors list (frequency order, so the FIRST match is the
// most-used qualifying color) and returns { mode, bg, fg, border, muted }.
// Step 1 determines mode from the first conclusively near-white or
// near-black entry — the site's real dominant canvas color, never an
// accent (accents are saturated hues and never match near-white/near-black).
// Step 2 picks the actual bg/fg hex, preferring a soft tone over the stark
// pure value when one exists in the palette (e.g. a warm off-white over
// clinical #ffffff), for both bg AND fg — a soft near-black ink (like
// #1c1c1c) reads far better than pure #000000 text, same reasoning as the
// bg side. Step 3 picks border/muted the same "prefer a real detected
// color" way, each from its own mode-appropriate band above, falling back
// to a sane per-mode default only when the palette genuinely has nothing
// usable in that band — confirmed necessary on a real run, where the
// design agent's own border/muted choices (picked under a wrong dark-mode
// assumption) were left stranded, near-black, on what turned out to be a
// light canvas once bg/fg were corrected.
// Exported — also reused by htmlAgent.js. That module needs the exact same
// light/dark + bg/fg resolution this Next.js/designAgent.js path already
// uses, deterministically computed from plan.brand.colors rather than left
// to a model's own judgment call (see htmlAgent.js's own comment on why its
// palette is resolved in code, not chosen per-call by Claude) — reusing
// this function rather than a second copy means both output targets can
// never resolve the same site's palette differently.
//
// `bodyBackground` (optional, from crawler.js's extractBodyBackgroundColor
// via plannerAgent.js's resolveBrand() — see both files' own comments): a
// property-aware signal — the actual declared body/html/:root background —
// trusted over the frequency-ranked `colors` list below when present and
// classifiable, since raw occurrence count is structurally the wrong signal
// for canvas color (it measures ink — text/border/shadow colors are
// declared on far more selectors than a page background typically is — not
// canvas). Confirmed as a real bug on a real run: a genuinely light site
// (white background, black text) had #000000 rank ahead of #ffffff in the
// frequency list purely because black text appeared on more selectors, so
// the FIRST-near-white-or-near-black-wins loop below picked dark. When
// `bodyBackground` is absent (common — many sites never explicitly declare
// a background, relying on the browser's white default) or doesn't
// classify as near-white/near-black/soft-light/soft-dark (e.g. a saturated
// brand-color canvas), this falls through to the exact same frequency loop
// as before — fully backward compatible, byte-identical output for every
// site where no background was captured.
//
// `forcedMode` (optional, 'light' | 'dark'): an explicit user override —
// see server/routes/generate.js's theme field, threaded through
// generateSite.js onto plan.brand.themeOverride. When set, this bypasses
// BOTH the bodyBackground trust step and the frequency loop entirely — a
// deliberate user choice always wins over any detection signal, so a
// detection miss (or an as-yet-unknown one) can never ship the wrong theme
// once the user has expressed a real preference.
export function detectThemeFromCrawl(colors, bodyBackground, forcedMode) {
  const parsed = (colors || []).map(hexToRgb).filter(Boolean);

  let mode = forcedMode === 'light' || forcedMode === 'dark' ? forcedMode : null;

  if (!mode) {
    const bgRgb = hexToRgb(bodyBackground);
    if (bgRgb) {
      if (isNearWhite(bgRgb) || isSoftLight(bgRgb)) mode = 'light';
      else if (isNearBlack(bgRgb) || isSoftDark(bgRgb)) mode = 'dark';
      // else: an explicit background exists but isn't classifiable as
      // near-white/near-black/soft-light/soft-dark (e.g. a saturated brand
      // color as the canvas) — mode falls through to the frequency loop
      // below; bgMatch still prefers bgRgb directly, further down.
    }
  }

  if (!mode) {
    for (const rgb of parsed) {
      if (isNearWhite(rgb)) {
        mode = 'light';
        break;
      }
      if (isNearBlack(rgb)) {
        mode = 'dark';
        break;
      }
    }
  }
  if (!mode) mode = 'light'; // no conclusive signal — light is the safer default for a business site

  // bodyBackground is only trusted as the actual `bg` VALUE when its own
  // classification agrees with the resolved `mode` — otherwise (most
  // notably: forcedMode='dark' set by the user while the real crawled
  // background is white) blindly using it would produce a canvas that
  // contradicts the mode it's supposedly the background OF, e.g. a "dark
  // mode" site with a white bg. Disagreement falls through to the normal
  // per-mode search over `colors`, exactly as when no bodyBackground was
  // captured at all.
  const bgRgbForMatch = hexToRgb(bodyBackground);
  const bgRgbAgreesWithMode =
    bgRgbForMatch &&
    (mode === 'light' ? isNearWhite(bgRgbForMatch) || isSoftLight(bgRgbForMatch) : isNearBlack(bgRgbForMatch) || isSoftDark(bgRgbForMatch));
  const bgMatch =
    (bgRgbAgreesWithMode ? bgRgbForMatch : null) ||
    (mode === 'light' ? parsed.find(isSoftLight) || parsed.find(isNearWhite) : parsed.find(isSoftDark) || parsed.find(isNearBlack));
  const fgMatch = mode === 'light' ? parsed.find(isSoftDark) || parsed.find(isNearBlack) : parsed.find(isSoftLight) || parsed.find(isNearWhite);

  return {
    mode,
    bg: bgMatch?.hex || (mode === 'light' ? '#ffffff' : '#0f0e0d'),
    fg: fgMatch?.hex || (mode === 'light' ? '#111111' : '#f5f5f5'),
    border: findNeutralInBand(parsed, BORDER_BAND[mode]) || DEFAULT_BORDER[mode],
    muted: findNeutralInBand(parsed, MUTED_BAND[mode]) || DEFAULT_MUTED[mode],
  };
}

// Three-tier fallback per token: (1) shared-design.json's own chosen value
// (checked under both its real camelCase key and the old short key, see
// SHARED_DESIGN_KEYS above) — the design agent's deliberate, curated
// choice, always wins when present; (2) for accent/fonts only, a value
// derived from plan.brand (the raw ranked crawl data) — accent-2 has no
// meaningful single-value equivalent in plan.brand's shape (just a ranked
// colors[] array with no semantic role), so only accent/fonts get this
// tier; (3) the scaffold's own placeholder, extracted above. This scheme
// applies ONLY to brand-accent/brand-accent-2/brand-font-display/
// brand-font-body now — brand-bg/brand-fg/brand-border/brand-muted are all
// forced from the crawl's detected theme instead (see the dedicated
// override below); shared-design.json's brandBg/brandFg/brandBorder/
// brandMuted are read here only so a caller inspecting resolvedTokens can
// still see what the design agent WOULD have chosen, they never win.
// Returns { [key]: { value, source } } — `source` is used below to decide
// whether a font needs a Google Fonts import (never for the placeholder
// Inter, matching the scaffold's own existing behavior of never importing
// it).
function resolveBrandTokens({ sharedDesign, planBrand, placeholders }) {
  const sd = sharedDesign || {};
  const accentFallback = firstSaturatedColor(planBrand?.colors);
  const detectedFonts = planBrand?.fonts?.detected || [];
  // font-display and font-body must stay DISTINCT even in the pure-fallback
  // case (no shared-design.json at all, or shared-design.json missing one
  // of the two font keys) — body falls back to the SECOND detected font
  // when one exists, never silently reusing display's own fallback.
  const displayFallback = detectedFonts[0] ? wrapFontFamily(detectedFonts[0]) : null;
  const bodyFallback = detectedFonts[1]
    ? wrapFontFamily(detectedFonts[1])
    : detectedFonts[0]
      ? wrapFontFamily(detectedFonts[0])
      : null;

  // shared-design.json's font values are bare names ("Urbanist"), unlike
  // the plan.brand fallback tier's already-wrapped values — `transform`
  // wraps a shared-design hit the same way, so both the emitted CSS value
  // and applyTokensToGlobalsCss()'s `^'([^']+)'` extraction regex (below)
  // stay consistent regardless of which tier actually supplied the value.
  function pick(key, planFallbackValue, transform = (v) => v) {
    for (const sdKey of SHARED_DESIGN_KEYS[key]) {
      const raw = sd[sdKey];
      if (raw) return { value: transform(raw), source: 'shared-design' };
    }
    if (planFallbackValue) return { value: planFallbackValue, source: 'plan.brand' };
    return { value: placeholders[key], source: 'scaffold-placeholder' };
  }

  // brand-bg/brand-fg/brand-border/brand-muted are the CANVAS — deliberately
  // forced from the crawl's detected theme (see detectThemeFromCrawl
  // above), UNCONDITIONALLY overriding whatever the design agent put in
  // shared-design.json for any of the four. This is the fix for a real bug:
  // the design agent has no reliable way to know whether the real company
  // site is light or dark themed, and picking the wrong one produces a
  // canvas — background, ink, AND a border/muted-gray pairing tuned for the
  // wrong mode — that fights the brand it's supposed to represent. Confirmed
  // as a real follow-on: fixing only bg/fg on an earlier pass left
  // brand-border sitting near-black (chosen under the wrong dark-mode
  // assumption) on what turned out to be a light canvas. Accent/accent-2/
  // fonts are NOT touched by this override and keep the normal three-tier
  // resolution above — only the four canvas/neutral tokens are
  // crawl-authoritative.
  const theme = detectThemeFromCrawl(planBrand?.colors, planBrand?.bodyBackground, planBrand?.themeOverride);

  return {
    'brand-bg': { value: theme.bg, source: 'crawl-theme' },
    'brand-fg': { value: theme.fg, source: 'crawl-theme' },
    'brand-accent': pick('brand-accent', accentFallback),
    'brand-accent-2': pick('brand-accent-2', null),
    'brand-muted': { value: theme.muted, source: 'crawl-theme' },
    'brand-border': { value: theme.border, source: 'crawl-theme' },
    'brand-font-display': pick('brand-font-display', displayFallback, wrapFontFamily),
    'brand-font-body': pick('brand-font-body', bodyFallback, wrapFontFamily),
    themeMode: theme.mode,
  };
}

function buildGoogleFontsImport(names) {
  const families = names.map((n) => `family=${encodeURIComponent(n).replace(/%20/g, '+')}:wght@400;500;600;700`).join('&');
  return `@import url('https://fonts.googleapis.com/css2?${families}&display=swap');\n\n`;
}

// Regex-substitutes only the VALUE half of each `--brand-*: <value>;`
// declaration inside the scaffold's own globals.css text — everything
// else (the :root comment, the body{} rule, the @tailwind directives) is
// left byte-for-byte untouched, so this is a targeted token swap, not a
// from-scratch file rebuild.
function applyTokensToGlobalsCss(scaffoldCssText, resolvedTokens) {
  let output = scaffoldCssText;
  for (const key of TOKEN_KEYS) {
    const re = new RegExp(`(--${key}\\s*:\\s*)[^;]+;`);
    output = output.replace(re, `$1${resolvedTokens[key].value};`);
  }

  const realFontNames = new Set();
  for (const key of ['brand-font-display', 'brand-font-body']) {
    const { value, source } = resolvedTokens[key];
    if (source === 'scaffold-placeholder') continue;
    const name = value.match(/^'([^']+)'/)?.[1];
    if (name) realFontNames.add(name);
  }
  if (realFontNames.size) {
    output = buildGoogleFontsImport([...realFontNames]) + output;
  }

  return output;
}

// ==== step 3: lib/site.js generation ====

function indentJson(value, spaces) {
  const pad = ' '.repeat(spaces);
  return JSON.stringify(value, null, 2).split('\n').join(`\n${pad}`);
}

// Same derivation run-content.js's buildSharedContext() already uses for
// this exact purpose (the home page's hero heading, or its first
// non-omitted section's heading) — duplicated here rather than shared,
// same below-threshold reasoning as slugToRouteDir() above. plan.json
// itself has no "tagline" field (plannerAgent.js never produces one — it's
// derived from written content, not planned structure), so this is the
// only real source for it.
async function deriveTagline(runDir) {
  const homeContentPath = path.join(runDir, 'content', 'home.json');
  if (!existsSync(homeContentPath)) return '';
  try {
    const homeContent = JSON.parse(await fs.readFile(homeContentPath, 'utf8'));
    const nonOmitted = (homeContent.sections || []).filter((s) => !s.omitted);
    const hero = nonOmitted.find((s) => s.type === 'hero') || nonOmitted[0];
    return hero?.heading || '';
  } catch {
    return '';
  }
}

function buildNav(plan) {
  return (plan.pages || []).map((p) => ({ label: p.navLabel || p.title || p.slug, href: p.slug }));
}

// projectId is the run's own name (--run=<name>) — mirrors the live
// pipeline's convention where a project's slug IS its own identifier
// (landingpage_projects.id); there is no separate "project id" concept anywhere
// upstream in server/gen to draw from instead.
function generateSiteJsSource({ projectId, siteName, tagline, nav, contact, brand, primaryCTA }) {
  return `// Generated by server/gen/assembleSite.js from runs/<name>/plan.json — a
// re-run of \`node run-assemble.js --run=<name>\` overwrites this file
// wholesale. See server/gen/scaffold/lib/site.js for the field-by-field
// contract every component in this scaffold relies on.

export const siteConfig = {
  projectId: ${JSON.stringify(projectId)},
  siteName: ${JSON.stringify(siteName)},
  tagline: ${JSON.stringify(tagline)},
  nav: ${indentJson(nav, 2)},
  contact: ${indentJson(contact, 2)},
  brand: ${indentJson(brand, 2)},
  primaryCTA: ${indentJson(primaryCTA, 2)},
};
`;
}

// ==== step 4: page placement ====

// Only these three routes have an original scaffold file to fall back to
// when no design output exists for them — every other planned page (e.g.
// "/who-we-serve") was never part of the hand-authored scaffold at all, so
// it has nothing to fall back to beyond simply not being created.
const SCAFFOLD_PLACEHOLDER_PATH = {
  '/': ['app', 'page.jsx'],
  '/services': ['app', 'services', 'page.jsx'],
  '/insights': ['app', 'insights', 'page.jsx'],
};

async function readScaffoldPlaceholder(slug) {
  const parts = SCAFFOLD_PLACEHOLDER_PATH[slug];
  if (!parts) return null;
  return fs.readFile(path.join(SCAFFOLD_DIR, ...parts), 'utf8');
}

// { runName, config }. Never throws for a missing/incomplete run on
// purpose beyond the required plan.json — shared-design.json, individual
// content files, and individual design outputs are all optional inputs
// this function degrades around (scaffold placeholders, empty fallback
// tokens, missingPages entries) rather than failing outright, so a
// partially-run pipeline still produces something buildable.
export async function assembleSite({ runName, config }) {
  const runDir = config.runDir(runName);
  const siteDir = path.join(runDir, 'site');

  const plan = JSON.parse(await fs.readFile(path.join(runDir, 'plan.json'), 'utf8'));

  let sharedDesign = {};
  const sharedDesignPath = path.join(runDir, 'shared-design.json');
  if (existsSync(sharedDesignPath)) {
    sharedDesign = JSON.parse(await fs.readFile(sharedDesignPath, 'utf8'));
  }

  await fs.mkdir(siteDir, { recursive: true });

  // Step 1 — clone the fixed scaffold (everything except the 5 generated/
  // replaced files above).
  await copyScaffoldTree(SCAFFOLD_DIR, siteDir, '');

  // Step 2 — globals.css with real brand tokens substituted in.
  const scaffoldCssText = await fs.readFile(path.join(SCAFFOLD_DIR, 'app', 'globals.css'), 'utf8');
  const placeholders = extractPlaceholderTokens(scaffoldCssText);
  const resolvedTokens = resolveBrandTokens({ sharedDesign, planBrand: plan.brand, placeholders });
  const finalCss = applyTokensToGlobalsCss(scaffoldCssText, resolvedTokens);
  await fs.writeFile(path.join(siteDir, 'app', 'globals.css'), finalCss);

  // Persisted so a later designPage() call (via run-design.js's own
  // sharedDesign passthrough) can read themeMode and know which canvas mode
  // the crawl actually resolved to, without re-deriving it itself — see
  // designAgent.js's HARD RULE on never choosing light/dark itself. Merged
  // onto whatever shared-design.json already had (never overwriting
  // accent/fonts/paletteSource), and written even if shared-design.json
  // didn't exist yet, so themeMode is always available going forward.
  await fs.writeFile(sharedDesignPath, JSON.stringify({ ...sharedDesign, themeMode: resolvedTokens.themeMode }, null, 2) + '\n');

  // Step 3 — lib/site.js filled from plan.json (+ the derived tagline).
  const tagline = await deriveTagline(runDir);
  const siteJsSource = generateSiteJsSource({
    projectId: runName,
    siteName: plan.siteName || '',
    tagline,
    nav: buildNav(plan),
    contact: plan.contact || {},
    brand: plan.brand || {},
    primaryCTA: plan.primaryCTA || {},
  });
  await fs.writeFile(path.join(siteDir, 'lib', 'site.js'), siteJsSource);

  // Step 4 — place each planned page's component. run-design.js writes its
  // output FLAT, directly under runs/<name>/site/<route>/page.jsx (no
  // "app" segment) — a path the scaffold clone above never touches, so it
  // remains readable here regardless of clone order. Intentionally NOT
  // deleted after being read: leaving it in place (harmless — outside
  // app/, Next's router never sees it) keeps this function safely
  // re-runnable, since a second assembleSite() call still has a source to
  // re-read even for a route with no scaffold placeholder fallback.
  const pagesWritten = [];
  const missingPages = [];
  for (const page of plan.pages || []) {
    const routeDir = slugToRouteDir(page.slug);
    const flatSourcePath = path.join(siteDir, routeDir, 'page.jsx');
    const targetDir = path.join(siteDir, 'app', routeDir);
    const targetPath = path.join(targetDir, 'page.jsx');

    let source = null;
    let sourceKind = null;
    if (existsSync(flatSourcePath)) {
      source = await fs.readFile(flatSourcePath, 'utf8');
      sourceKind = 'design';
    } else {
      const placeholder = await readScaffoldPlaceholder(page.slug);
      if (placeholder !== null) {
        source = placeholder;
        sourceKind = 'scaffold-placeholder';
      }
    }

    if (source === null) {
      missingPages.push({ slug: page.slug, reason: 'no design output and no scaffold placeholder for this route' });
      continue;
    }

    await fs.mkdir(targetDir, { recursive: true });
    await fs.writeFile(targetPath, source);
    pagesWritten.push({ slug: page.slug, path: path.relative(siteDir, targetPath), source: sourceKind });
  }

  // Step 5 — lib/posts.js: already copied verbatim by the scaffold clone
  // in step 1 (it is NOT in EXCLUDED_FROM_CLONE) — its empty
  // `export const posts = [];` is exactly right for now (PSEO populates it
  // later), and app/insights/page.jsx (either the real design output or
  // the scaffold's own placeholder, per step 4 above) already renders
  // correctly against an empty array. Nothing further to do here.

  return { ok: true, siteDir, pagesWritten, missingPages };
}
