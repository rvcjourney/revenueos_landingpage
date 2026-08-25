// Multi-page site crawler for the new generation pipeline. Adapted from
// test-lab/agents/scraper.js's single-page extraction (colors/fonts/custom
// properties, logo/favicon/og:image, contact incl. the JSON-LD @graph
// flattening + phone digit-count/URL-decode fixes) and
// server/lib/siteStructure.js's structure-outline walk — NOT imported from
// either, this is a fresh implementation scoped to server/gen's own
// standalone use, extended to walk multiple same-origin pages via BFS
// instead of a single page.
//
// crawlSite(startUrl, config) never throws. A single page's fetch/parse
// failure is recorded in errors[] and the crawl continues with whatever
// pages it already has — same "one failure never fails the whole run"
// contract scraper.js and siteStructure.js both already follow.

import * as cheerio from 'cheerio';

const MAX_PAGE_TEXT_CHARS = 6000;

// Anything ending in one of these is a static asset, never an HTML page —
// skipped before it's ever queued, not fetched-then-discarded.
const ASSET_EXT_RE = /\.(jpe?g|png|gif|webp|svg|ico|bmp|avif|pdf|zip|rar|7z|css|js|mjs|json|xml|txt|csv|mp4|mp3|wav|mov|avi|woff2?|ttf|eot|doc|docx|xls|xlsx|ppt|pptx)(?:[?#]|$)/i;

// Homepage-only — see crawlPage()'s isStartPage branch below. Same values
// test-lab/agents/scraper.js uses: a sane cap since some pages link dozens
// of CSS files, and a shorter timeout than the page fetch itself since a
// slow/dead stylesheet shouldn't stall the crawl.
const STYLESHEET_TIMEOUT_MS = 8000;
const MAX_STYLESHEETS_FETCHED = 10;

function emptyBrand() {
  return { colors: [], fonts: [], tokens: {}, logo: null, favicon: null, ogImage: null, bodyBackground: null };
}

function emptyContact() {
  return { emails: [], phones: [], addresses: [], social: [] };
}

async function fetchWithTimeout(url, timeoutMs, userAgent) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: controller.signal, headers: { 'User-Agent': userAgent } });
  } finally {
    clearTimeout(timeout);
  }
}

function resolveUrl(maybeRelative, base) {
  if (!maybeRelative) return null;
  try {
    return new URL(maybeRelative, base).href;
  } catch {
    return null;
  }
}

// Dedupe key that deliberately drops query string and hash — "?ref=..." or
// "#section" variants of the same page must never be queued/crawled as
// separate pages.
function dedupeKey(absUrl) {
  try {
    const u = new URL(absUrl);
    const path = u.pathname.replace(/\/$/, '') || '/';
    return `${u.origin}${path}`;
  } catch {
    return absUrl;
  }
}

// ==== color extraction (hex + rgb + hsl) ====

const COLOR_RE = /#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})\b|rgba?\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*(?:,\s*[\d.]+\s*)?\)|hsla?\(\s*[\d.]+\s*,\s*[\d.]+%\s*,\s*[\d.]+%\s*(?:,\s*[\d.]+\s*)?\)/gi;

function hslToHex(h, s, l) {
  h = ((h % 360) + 360) % 360;
  s /= 100;
  l /= 100;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0, g = 0, b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const toHex = (v) => Math.round((v + m) * 255).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function normalizeColorToHex(raw) {
  const value = (raw || '').trim();
  const hexMatch = value.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hexMatch) {
    const hex = hexMatch[1];
    const full = hex.length === 3 ? hex.split('').map((c) => c + c).join('') : hex;
    return `#${full.toLowerCase()}`;
  }
  const rgbMatch = value.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i);
  if (rgbMatch) {
    const [r, g, b] = rgbMatch.slice(1, 4).map(Number);
    if ([r, g, b].some((n) => n > 255)) return null;
    return `#${[r, g, b].map((n) => Math.round(n).toString(16).padStart(2, '0')).join('')}`;
  }
  const hslMatch = value.match(/^hsla?\(\s*([\d.]+)\s*,\s*([\d.]+)%\s*,\s*([\d.]+)%/i);
  if (hslMatch) {
    const [h, s, l] = hslMatch.slice(1, 4).map(Number);
    return hslToHex(h, s, l);
  }
  return null;
}

function extractColorsFromText(text, counts) {
  let match;
  COLOR_RE.lastIndex = 0;
  while ((match = COLOR_RE.exec(text))) {
    const hex = normalizeColorToHex(match[0]);
    if (hex) counts.set(hex, (counts.get(hex) || 0) + 1);
  }
}

// ---- body/html/:root background: a property-aware signal, separate from
// the blind frequency count above. extractColorsFromText() treats every
// color-looking token in the CSS text identically regardless of which
// property it came from — a real site's text color (color: #000) is
// typically declared far more often (every heading/paragraph/link) than its
// page background (background-color, often declared exactly once on body,
// sometimes not declared at all since white is the browser default), so
// raw frequency is structurally the wrong signal for canvas-color
// detection — it measures ink, not canvas. Confirmed as a real bug: a real
// light site (white background, black text) had #000000 rank ahead of
// #ffffff in the frequency-ranked list purely because black text appeared
// on more selectors, causing detectThemeFromCrawl() (assembleSite.js) to
// pick dark mode. This captures the actual declared background instead, so
// the detector can trust a real signal rather than infer one from
// occurrence count. Last declaration wins within the scanned text, a
// simple approximation of cascade order — not a real cascade resolver,
// same honesty as CUSTOM_PROP_RE below. ----
// `\b` around `:root` doesn't work as intended — `:` is a non-word
// character, so `\b` never fires at the boundary between it and a preceding
// space (both non-word, no \w/\W transition) — confirmed as a real bug via
// the offline unit test below (":root { background-color: #e8e8e8; }"
// matched nothing). `body`/`html` keep their own `\b`s (real word tokens);
// `:root` is matched as a plain literal with only a trailing `\b` (safe,
// since `t` is a word character and CSS always follows `:root` with
// whitespace or `{`, never another word character).
const BODY_BG_RULE_RE = /([^{}]*(?:\bbody\b|\bhtml\b|:root\b)[^{}]*)\{([^{}]*)\}/gi;
const BG_PROP_RE = /(?:^|;)\s*background(?:-color)?\s*:\s*([^;]+)/i;

// Returns the last-declared body/html/:root background color found in
// cssText, or null if none. A pure function, like extractColorsFromText's
// own shape — the CALLER decides cross-page priority (crawlPage() below
// applies "first page that finds one wins," the same convention already
// used for favicon/ogImage).
// Exported — the rest of this file's helpers stay internal-only, but this
// one is a pure, isolated regex extractor worth unit-testing directly
// (a realistic CSS string in, a hex or null out) without needing a full
// crawlSite() run against a real network fetch to exercise it.
export function extractBodyBackgroundColor(cssText) {
  let match;
  let found = null;
  BODY_BG_RULE_RE.lastIndex = 0;
  while ((match = BODY_BG_RULE_RE.exec(cssText))) {
    const declarations = match[2];
    const bgMatch = BG_PROP_RE.exec(declarations);
    if (!bgMatch) continue;
    // The background/background-color VALUE can be a shorthand (e.g.
    // "#fff url(...) no-repeat") — COLOR_RE.exec() below pulls the first
    // color-looking token out of it rather than requiring the whole value
    // to be a bare color, same tolerance normalizeColorToHex()'s callers
    // already need elsewhere.
    COLOR_RE.lastIndex = 0;
    const colorToken = COLOR_RE.exec(bgMatch[1]);
    const hex = colorToken ? normalizeColorToHex(colorToken[0]) : null;
    if (hex) found = hex; // last rule wins, approximating cascade order
  }
  return found;
}

// Every `--name: value;` custom property, captured verbatim — homepage
// external-stylesheet-only (see crawlPage()'s isStartPage branch), same
// technique test-lab/agents/scraper.js uses. Last declaration wins on a
// name collision across multiple stylesheets, a simple approximation of
// cascade order, not a real cascade resolver.
const CUSTOM_PROP_RE = /(--[a-zA-Z0-9-]+)\s*:\s*([^;}]+)/g;

function extractCustomProperties(text, into) {
  let match;
  CUSTOM_PROP_RE.lastIndex = 0;
  while ((match = CUSTOM_PROP_RE.exec(text))) {
    into[match[1]] = match[2].trim();
  }
}

// Reused, not reinvented: the exact filtering test-lab/agents/pageAgent.js's
// pickBrandTokens() already applies to a scrape's customProperties —
// excludes WordPress's generic per-site block-editor palette (--wp--*) and
// a form plugin's own styling (--wpforms-*), neither ever brand-specific,
// then keeps only names/values that actually signal a color or typography
// token (never a plain layout/spacing variable like --gap or --padding-top).
const BRAND_TOKEN_RE = /color|typo|font|primary|secondary|accent/i;

function pickBrandTokens(customProperties) {
  const out = {};
  for (const [name, value] of Object.entries(customProperties || {})) {
    if (name.startsWith('--wp--') || name.startsWith('--wpforms-')) continue;
    if (BRAND_TOKEN_RE.test(name) || BRAND_TOKEN_RE.test(value)) out[name] = value;
  }
  return out;
}

// ==== font extraction — filters generic CSS keywords AND icon-font names ====

const GENERIC_FONT_KEYWORDS = new Set([
  'sans-serif', 'serif', 'monospace', 'cursive', 'fantasy', 'system-ui',
  'ui-sans-serif', 'ui-serif', 'ui-monospace', 'ui-rounded', '-apple-system',
  'blinkmacsystemfont', 'inherit', 'initial', 'unset',
]);
// Icon fonts show up in font-family declarations just like real typefaces do
// (e.g. an Elementor/WordPress site loading "eicons" or "swiper-icons" for
// its own UI chrome) — these are never a brand's real typography signal, so
// they're filtered out rather than surfaced as a "detected font".
const ICON_FONT_RE = /^var\(|eicons|swiper-icons|font-?awesome|material-?icons|glyphicons|ionicons/i;

function isRealFont(name) {
  if (!name) return false;
  if (GENERIC_FONT_KEYWORDS.has(name.toLowerCase())) return false;
  if (ICON_FONT_RE.test(name)) return false;
  return true;
}

function extractGoogleFontFamilies($, into) {
  $('link[href*="fonts.googleapis.com"]').each((_, el) => {
    const href = $(el).attr('href') || '';
    try {
      const url = new URL(href, 'https://fonts.googleapis.com');
      for (const value of url.searchParams.getAll('family')) {
        for (const part of value.split('|')) {
          const name = part.split(':')[0].trim().replace(/\+/g, ' ');
          if (isRealFont(name)) into.add(name);
        }
      }
    } catch {
      // malformed href — skip this one link, not the whole page
    }
  });
}

function extractFontFamiliesFromText(text, into) {
  const re = /font-family\s*:\s*([^;}]+)/gi;
  let match;
  while ((match = re.exec(text))) {
    const firstFont = match[1].split(',')[0].trim().replace(/^["']|["']$/g, '');
    if (isRealFont(firstFont)) into.add(firstFont);
  }
}

// ==== structure outline — mirrors siteStructure.js's walk ====

const MEANINGFUL_TAGS = new Set([
  'header', 'footer', 'main', 'section', 'article',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'li', 'a', 'button', 'img',
]);
const BOUNDARY_CLASS_RE = /section|hero|cta|footer|header/i;

function isBoundaryElement($, el) {
  const cls = $(el).attr('class') || '';
  const role = $(el).attr('role') || '';
  return BOUNDARY_CLASS_RE.test(cls) || BOUNDARY_CLASS_RE.test(role);
}

function directText($, el) {
  const parts = [];
  $(el)
    .contents()
    .each((_, node) => {
      if (node.type === 'text') parts.push($(node).text());
    });
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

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

function walkStructure($, el, depth, lines, ctx) {
  const tag = (el.tagName || el.name || '').toLowerCase();
  if (!tag) return;

  const inFooter = ctx.inFooter || tag === 'footer';
  if (inFooter && (tag === 'li' || tag === 'a')) {
    return; // footer link-dump item — drop entirely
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
      emit = false;
    } else if (label) {
      navCtx.seen.add(label);
    }
  }

  let nextDepth = depth;
  if (emit) {
    lines.push(formatStructureLine($, el, tag, depth));
    nextDepth = depth + 1;
  }

  $(el)
    .children()
    .each((_, child) => walkStructure($, child, nextDepth, lines, { inFooter, navCtx }));
}

function extractOutline($) {
  const body = $('body').get(0);
  if (!body) return '';
  const lines = [];
  $(body)
    .children()
    .each((_, child) => walkStructure($, child, 0, lines, { inFooter: false, navCtx: null }));
  return lines.join('\n');
}

// ==== logo extraction ====

function extractLogoCandidates($, pageUrl) {
  const candidates = [];
  $('header img, nav img').each((_, el) => {
    const src = resolveUrl($(el).attr('src'), pageUrl);
    if (src) candidates.push(src);
  });
  $('img').each((_, el) => {
    const src = $(el).attr('src') || '';
    const alt = $(el).attr('alt') || '';
    const cls = $(el).attr('class') || '';
    if (/logo/i.test(src) || /logo/i.test(alt) || /logo/i.test(cls)) {
      const abs = resolveUrl(src, pageUrl);
      if (abs) candidates.push(abs);
    }
  });
  return candidates;
}

// ==== contact extraction ====

const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const PHONE_RE = /(\+?\d[\d\s\-().]{7,}\d)/g;
const SOCIAL_DOMAINS = ['facebook.com', 'twitter.com', 'x.com', 'instagram.com', 'linkedin.com', 'youtube.com', 'tiktok.com', 'threads.net', 'pinterest.com'];
// A real phone number is rarely fewer than 8 digits (a short local number)
// or more than 15 (E.164's own hard maximum) — the fix for a real, confirmed
// false positive (a digit run inside an image filename embedded in a page's
// own JSON-LD block matching as a "phone number"). The primary fix is
// stripping script/style before this function ever sees the text (see
// crawlPage() below); this digit-count bound is the second, independent
// layer of defense against the same class of false positive.
const MIN_PHONE_DIGITS = 8;
const MAX_PHONE_DIGITS = 15;

function urlDecodeSafe(str) {
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

function isPlausiblePhone(candidate) {
  const digits = candidate.replace(/\D/g, '');
  return digits.length >= MIN_PHONE_DIGITS && digits.length <= MAX_PHONE_DIGITS;
}

function addPhone(phones, raw) {
  const decoded = urlDecodeSafe(raw).trim();
  if (decoded && isPlausiblePhone(decoded)) phones.add(decoded);
}

// Flattens one JSON-LD object's contact-relevant fields into the site-wide
// sets. Called once per top-level parsed block AND once per item inside an
// @graph array (see extractContact below) — the fix for a real, confirmed
// bug where a Yoast-SEO-style {"@context":..., "@graph": [...]} wrapper's
// actual PostalAddress/telephone/email (nested inside @graph) was never
// reached because only the outer wrapper object was ever inspected.
function mergeJsonLdItem(item, sets) {
  if (!item || typeof item !== 'object') return;
  if (item.email) sets.emails.add(String(item.email));
  if (item.telephone) addPhone(sets.phones, String(item.telephone));
  if (item.address) {
    const addr = item.address;
    const addrText = typeof addr === 'string'
      ? addr
      : [addr.streetAddress, addr.addressLocality, addr.addressRegion, addr.postalCode, addr.addressCountry].filter(Boolean).join(', ');
    if (addrText) sets.addresses.add(addrText);
  }
  if (Array.isArray(item.sameAs)) item.sameAs.forEach((s) => sets.social.add(s));
}

// `html`/`textOnly` are this one page's own markup/text; `sets` are the
// site-wide accumulators passed in from crawlSite() below — contact info is
// merged directly into them rather than returned per-page, since the
// pipeline output only wants one site-wide contact block (see crawlSite()'s
// return shape).
function extractContact($, html, textOnly, sets) {
  (html.match(EMAIL_RE) || []).forEach((e) => sets.emails.add(e));
  $('a[href^="mailto:"]').each((_, el) => {
    const addr = ($(el).attr('href') || '').replace(/^mailto:/i, '').split('?')[0].trim();
    if (addr) sets.emails.add(addr);
  });

  // textOnly is expected to already have script/style/noscript stripped by
  // the caller — that's what keeps filename/URL digit runs embedded in
  // <script> JSON (JSON-LD, inline analytics, etc.) out of this scan.
  (textOnly.match(PHONE_RE) || []).forEach((p) => addPhone(sets.phones, p));
  $('a[href^="tel:"]').each((_, el) => {
    const num = ($(el).attr('href') || '').replace(/^tel:/i, '').trim();
    if (num) addPhone(sets.phones, num);
  });

  $('address').each((_, el) => {
    const t = fullText($, el);
    if (t) sets.addresses.add(t);
  });

  $('a[href]').each((_, el) => {
    const href = $(el).attr('href') || '';
    if (SOCIAL_DOMAINS.some((d) => href.includes(d))) sets.social.add(href);
  });

  $('script[type="application/ld+json"]').each((_, el) => {
    const raw = $(el).html() || '';
    try {
      const parsed = JSON.parse(raw);
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        mergeJsonLdItem(item, sets);
        if (Array.isArray(item['@graph'])) {
          item['@graph'].forEach((graphItem) => mergeJsonLdItem(graphItem, sets));
        }
      }
    } catch {
      // malformed JSON-LD block — skip it, not the whole page
    }
  });
}

// ==== per-page crawl ====

// Fetches and parses ONE page, merging its color/font/logo/contact signals
// into the site-wide accumulators and returning its own { url, path, title,
// description, outlineText, text } entry. Discovered same-origin links are
// returned separately (not queued here) so crawlSite() stays the single
// place that owns the BFS queue/visited-set/maxPages bookkeeping. Throws on
// a genuine fetch/parse failure — crawlSite() is the try/catch boundary
// that turns that into an errors[] entry and keeps going, same
// "one throwing building block, one catching orchestrator" split
// server/lib/siteStructure.js already uses (extractStructure() throws,
// getSiteStructure() catches). A stylesheet-fetch failure (start page only,
// see below) is NOT this function's own throw — it's a per-stylesheet
// failure, recorded in the returned errors[] instead, exactly like a
// per-page crawl failure never stops the rest of the crawl.
async function crawlPage(url, config, accumulators) {
  const pageErrors = [];
  const isStartPage = dedupeKey(url) === accumulators.startUrlKey;
  const res = await fetchWithTimeout(url, config.crawl.timeoutMs, config.crawl.userAgent);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  const $ = cheerio.load(html);

  // ---- colors + fonts: inline style="", <style> blocks — read BEFORE any
  // DOM stripping below erases them. External stylesheets are deliberately
  // NOT fetched here (unlike test-lab/agents/scraper.js) — across up to
  // maxPages pages that would multiply into a lot of extra requests for a
  // signal <style>/inline coverage already mostly captures; revisit if a
  // real run shows this missing too much. ----
  $('style').each((_, el) => {
    const blob = $(el).html() || '';
    extractColorsFromText(blob, accumulators.colorCounts);
    extractFontFamiliesFromText(blob, accumulators.fonts);
    // "First page that finds one wins" — same convention favicon/ogImage
    // already use below. Checked per <style> block so an earlier block on
    // the SAME page doesn't get shadowed by a later, unrelated one.
    if (!accumulators.bodyBackground) {
      accumulators.bodyBackground = extractBodyBackgroundColor(blob);
    }
  });
  $('[style]').each((_, el) => {
    const blob = $(el).attr('style') || '';
    extractColorsFromText(blob, accumulators.colorCounts);
  });
  // The most authoritative single signal for THIS page's real canvas color:
  // an inline style directly on <body> is exactly what's applied, no
  // cascade ambiguity at all — checked ahead of (and able to override) the
  // <style>-block scan above, since it's a stronger signal than anything
  // parsed out of a stylesheet.
  const bodyInlineStyle = $('body').attr('style') || '';
  const bodyInlineBg = extractBodyBackgroundColor(`body{${bodyInlineStyle}}`);
  if (bodyInlineBg) accumulators.bodyBackground = bodyInlineBg;
  extractGoogleFontFamilies($, accumulators.fonts);
  const metaThemeColor = normalizeColorToHex($('meta[name="theme-color"]').attr('content'));
  if (metaThemeColor) accumulators.colorCounts.set(metaThemeColor, (accumulators.colorCounts.get(metaThemeColor) || 0) + 1);

  // ---- START PAGE ONLY: fetch linked external stylesheets, same approach
  // as test-lab/agents/scraper.js (a real page's actual brand colors/tokens
  // very often live in a linked CSS file, not inline <style>/style=""). Not
  // done for every crawled page — across up to config.crawl.maxPages pages
  // that would multiply into a lot of extra requests for a signal the
  // homepage alone already gives a strong read on. Colors join the SAME
  // site-wide ranking map inline styles already feed; custom properties are
  // filtered through pickBrandTokens() (excluding --wp--*/--wpforms-*,
  // keeping only color/typography-signaling tokens) before being merged
  // into accumulators.brandTokens. ----
  if (isStartPage) {
    const stylesheetHrefs = $('link[rel="stylesheet"]')
      .map((_, el) => $(el).attr('href'))
      .get()
      .map((href) => resolveUrl(href, url))
      .filter(Boolean)
      .slice(0, MAX_STYLESHEETS_FETCHED);

    await Promise.all(
      stylesheetHrefs.map(async (href) => {
        try {
          const res = await fetchWithTimeout(href, STYLESHEET_TIMEOUT_MS, config.crawl.userAgent);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const cssText = await res.text();
          extractColorsFromText(cssText, accumulators.colorCounts);
          extractFontFamiliesFromText(cssText, accumulators.fonts);
          // Lowest-priority background source — only fills the gap when
          // neither an inline <body style> nor a same-page <style> block
          // already answered it (checked above, ahead of this homepage-only
          // external-stylesheet branch). Same harmless "last one to resolve
          // among concurrent fetches wins" tolerance the custom-properties
          // merge below already accepts for a name collision.
          if (!accumulators.bodyBackground) {
            const found = extractBodyBackgroundColor(cssText);
            if (found) accumulators.bodyBackground = found;
          }
          const rawCustomProps = {};
          extractCustomProperties(cssText, rawCustomProps);
          Object.assign(accumulators.brandTokens, pickBrandTokens(rawCustomProps));
        } catch (err) {
          pageErrors.push(`stylesheet fetch failed (${href}): ${err.message}`);
        }
      })
    );
  }

  // ---- logo/favicon/og:image — brand signal captured ONCE, first page that
  // has each wins (typically the homepage, crawled first) ----
  for (const candidate of extractLogoCandidates($, url)) {
    accumulators.logoCandidates.add(candidate);
  }
  if (!accumulators.favicon) {
    accumulators.favicon = resolveUrl(
      $('link[rel="icon"]').attr('href') || $('link[rel="shortcut icon"]').attr('href') || $('link[rel="apple-touch-icon"]').attr('href'),
      url
    );
  }
  if (!accumulators.ogImage) {
    accumulators.ogImage = resolveUrl($('meta[property="og:image"]').attr('content'), url);
  }

  // ---- link discovery — same-origin, asset/mailto/tel/anchor/query-only
  // dupes skipped before ever being queued ----
  const discovered = [];
  $('a[href]').each((_, el) => {
    const href = $(el).attr('href') || '';
    if (!href || href.startsWith('#')) return;
    if (/^(mailto|tel|javascript):/i.test(href)) return;
    const abs = resolveUrl(href, url);
    if (!abs) return;
    let parsed;
    try {
      parsed = new URL(abs);
    } catch {
      return;
    }
    if (!/^https?:$/.test(parsed.protocol)) return;
    if (config.crawl.sameOriginOnly && parsed.origin !== accumulators.startOrigin) return;
    if (ASSET_EXT_RE.test(parsed.pathname)) return;
    discovered.push(abs);
  });

  // ---- contact: a SEPARATE cheerio pass, script/style/noscript stripped,
  // used ONLY for the phone/text regex scan — the main $ stays untouched for
  // the structure walk below, which wants nav/header/footer intact ----
  const $textOnly = cheerio.load(html);
  $textOnly('script, style, noscript').remove();
  const bodyTextForContact = $textOnly('body').text().replace(/\s+/g, ' ').trim();
  extractContact($, html, bodyTextForContact, accumulators.contact);

  const title = $('title').first().text().trim() || null;
  const description = $('meta[name="description"]').attr('content') || null;

  // ---- structure outline + cleaned text: noise-only strip (script/style
  // FIRST, per this task's requirement), nav/header/footer kept as
  // landmarks ----
  $('script, style, noscript, svg, iframe').remove();
  const outlineText = extractOutline($);
  const body = $('body').get(0);
  const visibleText = body ? $(body).text().replace(/\s+/g, ' ').trim() : '';

  let pagePath;
  try {
    pagePath = new URL(url).pathname;
  } catch {
    pagePath = url;
  }

  return {
    page: {
      url,
      path: pagePath,
      title,
      description,
      outlineText,
      text: visibleText.slice(0, MAX_PAGE_TEXT_CHARS),
    },
    discovered,
    errors: pageErrors,
  };
}

// ==== the entry point ====

// BFS crawl starting at startUrl, same-origin only (per config.crawl), up to
// config.crawl.maxPages pages. Never throws — a single page's failure is
// recorded in errors[] and the crawl continues with whatever's left in the
// queue.
export async function crawlSite(startUrl, config) {
  const errors = [];

  let startOrigin;
  try {
    startOrigin = new URL(startUrl).origin;
  } catch (err) {
    return {
      startUrl,
      pagesCrawled: 0,
      brand: emptyBrand(),
      contact: emptyContact(),
      pages: [],
      errors: [`invalid startUrl: ${err.message}`],
    };
  }

  const visited = new Set([dedupeKey(startUrl)]);
  const queue = [startUrl];
  const pages = [];

  const accumulators = {
    startOrigin,
    // Compared against dedupeKey(url) inside crawlPage() to identify the
    // homepage for the stylesheet-fetching branch — the exact-string
    // startUrl (not just its origin) is what "start page" actually means
    // here.
    startUrlKey: dedupeKey(startUrl),
    colorCounts: new Map(),
    fonts: new Set(),
    brandTokens: {},
    logoCandidates: new Set(),
    favicon: null,
    ogImage: null,
    bodyBackground: null,
    contact: { emails: new Set(), phones: new Set(), addresses: new Set(), social: new Set() },
  };

  while (queue.length && pages.length < config.crawl.maxPages) {
    const url = queue.shift();
    try {
      const { page, discovered, errors: pageErrors } = await crawlPage(url, config, accumulators);
      pages.push(page);
      errors.push(...pageErrors);

      for (const link of discovered) {
        if (visited.size >= config.crawl.maxPages) break; // cap discovery growth too, not just the fetch loop
        const key = dedupeKey(link);
        if (visited.has(key)) continue;
        visited.add(key);
        queue.push(link);
      }
    } catch (err) {
      errors.push(`${url}: ${err.message}`);
      // one page's failure never stops the crawl — continue with whatever's
      // left in the queue
    }
  }

  const rankedColors = [...accumulators.colorCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([hex]) => hex);
  const logoCandidatesArr = [...accumulators.logoCandidates];

  return {
    startUrl,
    pagesCrawled: pages.length,
    brand: {
      colors: rankedColors,
      fonts: [...accumulators.fonts],
      // Homepage-only signal (see crawlPage()'s isStartPage branch) — CSS
      // custom properties from the start page's external stylesheets,
      // filtered down to color/typography-signaling tokens.
      tokens: accumulators.brandTokens,
      // Single best logo, not the full candidate list — first one found
      // (typically from the homepage/start page, crawled first in BFS
      // order) wins.
      logo: logoCandidatesArr[0] || null,
      favicon: accumulators.favicon,
      ogImage: accumulators.ogImage,
      // A property-aware canvas-color signal (see extractBodyBackgroundColor
      // above) — null when no explicit body/html/:root background could be
      // found anywhere in the crawl (a real, common case: many sites rely on
      // the browser's white default and never declare one), in which case
      // detectThemeFromCrawl() (assembleSite.js) falls back to its existing
      // frequency-ranked heuristic, unchanged.
      bodyBackground: accumulators.bodyBackground,
    },
    contact: {
      emails: [...accumulators.contact.emails],
      phones: [...accumulators.contact.phones],
      addresses: [...accumulators.contact.addresses],
      social: [...accumulators.contact.social],
    },
    pages,
    errors,
  };
}
