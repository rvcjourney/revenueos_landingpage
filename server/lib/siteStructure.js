// Website-structure extraction — turns a company's existing site into a
// structured, section-by-section breakdown (nav menus collapsed, CTAs
// labeled, footer link-dumps dropped) via extractStructure(), then asks
// Claude to group that outline into logical sections via classifySections().
//
// getSiteStructure(url) is the one function callers should actually use —
// it never throws, degrading to { sections: [], fonts: [], colors: [],
// spaShellSuspected: false } on any failure (fetch error, Claude error, bad
// JSON). Structure extraction is a nice-to-have signal, not a pipeline
// dependency — it must never be able to break a real generation.
//
// Ported from the throwaway prototype in server/test-scrape.js (untracked,
// never committed) — validated there against motm.tech (WordPress/
// Elementor), webflow.com, and vercel.com (Next.js SSR) before this port.
// Not yet wired into CREATE_PROMPT/fill() — routes/generate.js currently
// only logs and persists the result (see CLAUDE.md if that's still true by
// the time this comment is read).
//
// extractFontSignals/extractColorSignals and their helpers below are
// DUPLICATED from routes/generate.js, not imported — that file only exports
// scrapeWebsite() and its default router (neither of these helpers), and
// this pass's scope is narrowly "add this new module + one call site," not
// a refactor of generate.js's internals. If a third consumer ever needs
// these, pull all three into one shared lib/ file per CLAUDE.md §10's
// "shared across multiple files" rule — until then, this duplication is
// deliberate, not an oversight.

import * as cheerio from 'cheerio';
import Anthropic from '@anthropic-ai/sdk';
import { recordUsage } from './usage.js';

// Same client construction + model string as generate.js's callClaude().
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const MAX_DETECTED_FONTS = 5;
const GENERIC_FONT_KEYWORDS = new Set([
  'sans-serif', 'serif', 'monospace', 'cursive', 'fantasy', 'system-ui',
  'ui-sans-serif', 'ui-serif', 'ui-monospace', 'ui-rounded', '-apple-system',
  'blinkmacsystemfont', 'inherit', 'initial', 'unset',
]);

function extractGoogleFontFamilies($) {
  const families = new Set();
  $('link[href*="fonts.googleapis.com"]').each((_, el) => {
    const href = $(el).attr('href') || '';
    try {
      const url = new URL(href, 'https://fonts.googleapis.com');
      for (const value of url.searchParams.getAll('family')) {
        for (const part of value.split('|')) {
          const name = part.split(':')[0].trim().replace(/\+/g, ' ');
          if (name) families.add(name);
        }
      }
    } catch {
      // malformed href — skip this one link, not the whole scrape
    }
  });
  return families;
}

function extractInlineCssFontFamilies($) {
  const families = new Set();
  const blobs = [];
  $('style').each((_, el) => blobs.push($(el).html() || ''));
  $('[style]').each((_, el) => blobs.push($(el).attr('style') || ''));
  const fontFamilyRe = /font-family\s*:\s*([^;}]+)/gi;
  for (const blob of blobs) {
    let match;
    while ((match = fontFamilyRe.exec(blob))) {
      const firstFont = match[1].split(',')[0].trim().replace(/^["']|["']$/g, '');
      if (firstFont && !GENERIC_FONT_KEYWORDS.has(firstFont.toLowerCase())) {
        families.add(firstFont);
      }
    }
  }
  return families;
}

function extractFontSignals($) {
  const families = new Set([...extractGoogleFontFamilies($), ...extractInlineCssFontFamilies($)]);
  return [...families].slice(0, MAX_DETECTED_FONTS);
}

const MAX_DETECTED_COLORS = 3;
const BRAND_COLOR_VAR_RE = /--(?:[\w-]*-)?(?:primary|accent|brand|theme)[\w-]*\s*:\s*([^;}]+)/gi;
const COLOR_DECLARATION_RE = /(?:background-color|(?<![\w-])color|border-color)\s*:\s*([^;}]+)/gi;

function normalizeColorToHex(raw) {
  const value = (raw || '').trim();
  const hexMatch = value.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hexMatch) {
    const hex = hexMatch[1];
    const full = hex.length === 3 ? hex.split('').map((c) => c + c).join('') : hex;
    return `#${full.toLowerCase()}`;
  }
  const rgbMatch = value.match(/^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/i);
  if (rgbMatch) {
    const [r, g, b] = rgbMatch.slice(1, 4).map(Number);
    if ([r, g, b].some((n) => n > 255)) return null;
    return `#${[r, g, b].map((n) => n.toString(16).padStart(2, '0')).join('')}`;
  }
  return null;
}

function isQualifyingBrandColor(hex) {
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const lightness = (max + min) / 2;
  const saturation = max === min ? 0 : (max - min) / (1 - Math.abs(2 * lightness - 1));
  if (lightness < 0.08 || lightness > 0.92) return false;
  if (saturation < 0.15) return false;
  return true;
}

function extractCustomPropertyColors($) {
  const hexes = [];
  const blobs = [];
  $('style').each((_, el) => blobs.push($(el).html() || ''));
  $('[style]').each((_, el) => blobs.push($(el).attr('style') || ''));
  for (const blob of blobs) {
    let match;
    BRAND_COLOR_VAR_RE.lastIndex = 0;
    while ((match = BRAND_COLOR_VAR_RE.exec(blob))) {
      const hex = normalizeColorToHex(match[1]);
      if (hex) hexes.push(hex);
    }
  }
  return hexes;
}

function extractMetaThemeColor($) {
  const hex = normalizeColorToHex($('meta[name="theme-color"]').attr('content'));
  return hex ? [hex] : [];
}

function extractDeclarationColors($) {
  const hexes = [];
  $('style').each((_, el) => {
    const blob = $(el).html() || '';
    let match;
    COLOR_DECLARATION_RE.lastIndex = 0;
    while ((match = COLOR_DECLARATION_RE.exec(blob))) {
      const hex = normalizeColorToHex(match[1]);
      if (hex) hexes.push(hex);
    }
  });
  return hexes;
}

function extractColorSignals($) {
  const allHexes = [
    ...extractCustomPropertyColors($),
    ...extractMetaThemeColor($),
    ...extractDeclarationColors($),
  ];
  const counts = new Map();
  for (const hex of allHexes) {
    if (!isQualifyingBrandColor(hex)) continue;
    counts.set(hex, (counts.get(hex) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_DETECTED_COLORS)
    .map(([hex]) => hex);
}

// Tags always worth a line, regardless of their own direct text (a <section>
// with no direct text of its own is still a real structural landmark).
const MEANINGFUL_TAGS = new Set([
  'header', 'footer', 'main', 'section', 'article',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'li', 'a', 'button', 'img',
]);
// class/role substrings that imply a section boundary even on a tag that
// isn't in MEANINGFUL_TAGS (most often a <div>).
const BOUNDARY_CLASS_RE = /section|hero|cta|footer|header/i;

function isBoundaryElement($, el) {
  const cls = $(el).attr('class') || '';
  const role = $(el).attr('role') || '';
  return BOUNDARY_CLASS_RE.test(cls) || BOUNDARY_CLASS_RE.test(role);
}

// Text directly inside this element only — NOT its descendants' text. The
// default for most tags (p, li, div, ...). CTAs (a/button) and empty
// headings fall back to fullText() below instead — see formatStructureLine().
function directText($, el) {
  const parts = [];
  $(el)
    .contents()
    .each((_, node) => {
      if (node.type === 'text') parts.push($(node).text());
    });
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

// Full descendant text, collapsed/trimmed — used only where direct-text-only
// would systematically miss real content: CTA labels wrapped in a child
// <span> (a very common icon+label button pattern), and section-title
// headings that do the same.
function fullText($, el) {
  return $(el).text().replace(/\s+/g, ' ').trim();
}

function truncate(str, len = 120) {
  return str.length > len ? `${str.slice(0, len)}…` : str;
}

function shortClass(raw, len = 60) {
  const cls = (raw || '').replace(/\s+/g, ' ').trim();
  return cls.length > len ? `${cls.slice(0, len)}…` : cls;
}

function formatStructureLine($, el, tag, depth) {
  const indent = '  '.repeat(depth);
  const id = $(el).attr('id') || '';
  const cls = shortClass($(el).attr('class'));
  const attrs = [id && `id="${id}"`, cls && `class="${cls}"`].filter(Boolean).join(' ');
  let content;
  if (tag === 'img') {
    content = `[IMG alt="${$(el).attr('alt') || ''}"]`;
  } else if (tag === 'a' || tag === 'button') {
    const text = truncate(fullText($, el));
    content = text ? `[CTA] ${text}` : '[CTA]';
  } else if (/^h[1-6]$/.test(tag)) {
    const direct = directText($, el);
    content = `"${truncate(direct || fullText($, el))}"`;
  } else {
    content = `"${truncate(directText($, el))}"`;
  }
  return `${indent}<${tag}${attrs ? ' ' + attrs : ''}> ${content}`;
}

// Depth-first, document-order walk. A non-emitted element (an empty/wrapper
// div with no direct text and no boundary class) contributes no line and no
// indent level — its children are walked at the SAME depth as its own
// parent, which is what collapses runs of meaningless wrapper divs down to
// nothing instead of 15 levels of indentation.
//
// `ctx` carries two things down through the recursion:
// - inFooter: true for every descendant of a real <footer>. Inside a
//   footer, <li>/<a> link-list items are dropped outright and only h1-h6/p
//   ever get a line — a footer's headings/paragraphs (address, copyright,
//   tagline) are exactly the content worth keeping; everything else in a
//   footer tends to be link columns.
// - navCtx: a shared { seen: Set<label> } created the first time a <header>
//   or <nav> is entered (and reused for any <nav> nested inside that same
//   <header>, so sibling desktop/mobile menus share one dedup set). A CTA
//   (a/button) whose full-text label was already seen inside this same
//   header/nav subtree is skipped — first occurrence wins.
function walkStructure($, el, depth, lines, counts, ctx) {
  const tag = (el.tagName || el.name || '').toLowerCase();
  if (!tag) return;

  const inFooter = ctx.inFooter || tag === 'footer';
  if (inFooter && (tag === 'li' || tag === 'a')) {
    return; // footer link-dump item — drop entirely, don't recurse into it
  }

  const isHeading = /^h[1-6]$/.test(tag);
  let emit;
  if (inFooter) {
    emit = isHeading || tag === 'p';
  } else {
    const meaningful = MEANINGFUL_TAGS.has(tag);
    const isDiv = tag === 'div';
    const boundary = isBoundaryElement($, el);
    const hasDirectText = isDiv && directText($, el).length > 0;
    emit = meaningful || (isDiv && (hasDirectText || boundary)) || (!isDiv && !meaningful && boundary);
  }

  let navCtx = ctx.navCtx;
  if (!navCtx && (tag === 'header' || tag === 'nav')) {
    navCtx = { seen: new Set() };
  }
  if (emit && (tag === 'a' || tag === 'button') && navCtx) {
    const label = fullText($, el);
    if (label && navCtx.seen.has(label)) {
      emit = false; // repeated menu item (e.g. desktop + mobile nav copy)
    } else if (label) {
      navCtx.seen.add(label);
    }
  }

  let nextDepth = depth;
  if (emit) {
    lines.push(formatStructureLine($, el, tag, depth));
    nextDepth = depth + 1;
    if (isHeading) counts.headings++;
    else if (tag === 'p') counts.paragraphs++;
    else if (tag === 'li') counts.listItems++;
    else if (tag === 'a' || tag === 'button') counts.ctas++;
  }

  $(el)
    .children()
    .each((_, child) => walkStructure($, child, nextDepth, lines, counts, { inFooter, navCtx }));
}

// Fetches url, builds an indented, structure-preserving text outline of its
// <body> (nav/header/footer kept as landmarks, unlike scrapeWebsite() which
// strips them for content extraction). Throws on any failure (bad URL,
// timeout, non-2xx, no <body>) — getSiteStructure() below is the sole
// try/catch boundary; this is a clean, throwing building block, not a
// degrade-on-failure one itself.
export async function extractStructure(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  let html;
  try {
    const res = await fetch(url, { signal: controller.signal, headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    html = await res.text();
  } finally {
    clearTimeout(timeout);
  }

  const $ = cheerio.load(html);

  // Fonts/colors read BEFORE stripping — both read <style> blocks and
  // inline style="" attributes, which the noise-removal below would erase.
  const fonts = extractFontSignals($);
  const colors = extractColorSignals($);

  // Noise only — deliberately keeping nav/header/footer this time (unlike
  // scrapeWebsite()) since they're structural landmarks this extractor
  // actually wants to see.
  $('script, style, noscript, svg, iframe').remove();

  const body = $('body').get(0);
  if (!body) throw new Error('no <body> found');

  const lines = [];
  const counts = { headings: 0, paragraphs: 0, listItems: 0, ctas: 0 };
  $(body)
    .children()
    .each((_, child) => walkStructure($, child, 0, lines, counts, { inFooter: false, navCtx: null }));

  const visibleText = $(body).text().replace(/\s+/g, ' ').trim();
  const hasRootMount = $('#root').length > 0 || $('#__next').length > 0 || $('#app').length > 0;
  const spaShellSuspected = visibleText.length < 200 && hasRootMount;

  return {
    outlineText: lines.join('\n'),
    counts,
    fonts,
    colors,
    spaShellSuspected,
    visibleTextLength: visibleText.length,
  };
}

// Asks Claude to group extractStructure()'s outline into logical,
// body-only sections. nav/footer/modal section types are filtered out here
// (case-insensitive) — callers of this module only want body sections; the
// nav/footer landmarks that extractStructure() kept visible exist so Claude
// has enough context to correctly classify what surrounds them, not because
// a caller wants a "nav" or "footer" entry back. Throws on any failure
// (Claude error, non-JSON response, non-array response) — same
// throwing-building-block contract as extractStructure() above.
export async function classifySections(outlineText, usageContext = {}) {
  const prompt = `You are given an indented outline of a real webpage's DOM structure. Each line shows nesting depth (via indentation), the HTML tag, and that element's notable content — direct text in quotes, "[CTA] label" for links/buttons, or "[IMG alt="..."]" for images.

OUTLINE:
${outlineText}

Group this into logical page sections (e.g. nav, hero, features, testimonials, pricing, cta, faq, footer — use whichever types genuinely fit; don't force a category that doesn't apply, and don't invent sections not present in the outline). Output ONLY a JSON array, no prose, no markdown code fence. Each entry must have exactly these fields:
{
  "order": <integer, 0-based, top-to-bottom reading order>,
  "sectionType": <short lowercase label, e.g. "hero", "nav", "testimonials">,
  "heading": <that section's main heading text, or null if it has none>,
  "summary": <one sentence describing what this section contains>,
  "ctas": [<CTA label strings that belong to this section, [] if none>],
  "headingCount": <integer, headings found in this section>,
  "paragraphCount": <integer, paragraphs found in this section>
}`;

  let response;
  try {
    response = await anthropic.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 4096,
      messages: [{ role: 'user', content: prompt }],
    });
  } catch (err) {
    recordUsage({ ...usageContext, action: usageContext.action || 'new_site', step: 'site_structure', provider: 'anthropic', model: 'claude-sonnet-4-6', meta: { error: err.message } });
    throw err;
  }
  {
    const u = response.usage || {};
    recordUsage({
      ...usageContext,
      action: usageContext.action || 'new_site',
      step: 'site_structure',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      inputTokens: u.input_tokens ?? null,
      outputTokens: u.output_tokens ?? null,
      cacheWriteTokens: u.cache_creation_input_tokens ?? null,
      cacheReadTokens: u.cache_read_input_tokens ?? null,
    });
  }
  const textBlock = response.content.find((b) => b.type === 'text');
  const raw = (textBlock ? textBlock.text : '')
    .trim()
    .replace(/^```(?:json)?\n?/, '')
    .replace(/\n?```$/, '');

  let sections;
  try {
    sections = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Claude response was not valid JSON: ${err.message}`);
  }
  if (!Array.isArray(sections)) {
    throw new Error(`Claude response was valid JSON but not an array (got ${typeof sections})`);
  }

  // Body sections only — nav/footer are structural chrome the caller
  // doesn't want back, and "modal" (popups/overlays, e.g. a newsletter or
  // case-study-access dialog — see motm.tech's own elementor-location-popup)
  // isn't page body content either.
  const EXCLUDED_TYPES = new Set(['nav', 'footer', 'modal']);
  return sections.filter((s) => !EXCLUDED_TYPES.has(String(s?.sectionType || '').toLowerCase()));
}

// The one function callers should actually use. Never throws — degrades to
// { sections: [], fonts: [], colors: [], spaShellSuspected: false } on any
// failure, and also forces sections: [] (without discarding real
// fonts/colors) when extraction detects a client-rendered SPA shell with
// too little server HTML to meaningfully classify. Structure extraction is
// a nice-to-have signal for a future prompt-enrichment step, not a pipeline
// dependency — it must never be able to break a real generation.
export async function getSiteStructure(url, usageContext = {}) {
  try {
    const extracted = await extractStructure(url);

    if (extracted.spaShellSuspected) {
      console.warn(`[siteStructure] ${url} looks like a client-rendered SPA shell (little server HTML) — skipping classification`);
      return { sections: [], fonts: extracted.fonts, colors: extracted.colors, spaShellSuspected: true };
    }

    const sections = await classifySections(extracted.outlineText, usageContext);
    return { sections, fonts: extracted.fonts, colors: extracted.colors, spaShellSuspected: false };
  } catch (err) {
    console.warn(`[siteStructure] getSiteStructure(${url}) failed: ${err.message}`);
    return { sections: [], fonts: [], colors: [], spaShellSuspected: false };
  }
}
