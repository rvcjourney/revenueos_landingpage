import multer from 'multer';
import fs from 'node:fs/promises';
import { createLlmClient } from '../lib/llmClient.js';
import * as cheerio from 'cheerio';
import { PDFParse } from 'pdf-parse';
import mammoth from 'mammoth';
import { supabase } from '../lib/supabase.js';
import { callBridgeTool, findReplId } from '../lib/mcpBridge.js';
import { makeProjectId } from '../lib/slug.js';
import { setStage } from '../lib/stages.js';
import { startBuildPoll } from '../lib/buildPoller.js';
import { getSiteStructure } from '../lib/siteStructure.js';
import { validateLogoFile, uploadLogo } from '../lib/logo.js';
import { fill, CREATE_PROMPT } from '../prompts/masterPrompt.js';
import { createRouter } from '../lib/asyncHandler.js';
import { generateSite } from '../gen/generateSite.js';
import genConfig from '../gen/config.js';
import { recordUsage } from '../lib/usage.js';
import { reserveCredits, useCredits, returnCredits } from '../lib/credits.js';

const router = createRouter();
// Two distinct file fields in one multipart request — 'files' (company
// documents, any count) and 'logo' (at most one). This changes req.files
// from a flat array to { files: [...], logo: [...] }, both optional/
// possibly-empty; every reader below reflects that shape.
const upload = multer({ storage: multer.memoryStorage() });
const uploadFields = upload.fields([{ name: 'files' }, { name: 'logo', maxCount: 1 }]);
const anthropic = createLlmClient();

// Caps the TOTAL combined extracted document text so a large upload can't
// bloat the Claude compile input unbounded.
const MAX_UPLOADED_TEXT_CHARS = 40000;

export async function callClaude(prompt, usageContext = {}) {
  let response;
  try {
    response = await anthropic.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 8192,
      messages: [{ role: 'user', content: prompt }],
    });
  } catch (err) {
    recordUsage({ ...usageContext, provider: 'anthropic', model: 'claude-sonnet-4-6', meta: { error: err.message } });
    throw err;
  }
  {
    const u = response.usage || {};
    recordUsage({
      ...usageContext,
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      inputTokens: u.input_tokens ?? null,
      outputTokens: u.output_tokens ?? null,
      cacheWriteTokens: u.cache_creation_input_tokens ?? null,
      cacheReadTokens: u.cache_read_input_tokens ?? null,
    });
  }
  const textBlock = response.content.find((b) => b.type === 'text');
  return textBlock ? textBlock.text : '';
}

const MAX_DETECTED_FONTS = 5;

// CSS-generic fallback keywords — not real brand font names, so they're
// filtered out rather than surfaced as a "detected font".
const GENERIC_FONT_KEYWORDS = new Set([
  'sans-serif',
  'serif',
  'monospace',
  'cursive',
  'fantasy',
  'system-ui',
  'ui-sans-serif',
  'ui-serif',
  'ui-monospace',
  'ui-rounded',
  '-apple-system',
  'blinkmacsystemfont',
  'inherit',
  'initial',
  'unset',
]);

// Google Fonts family names live in the <link>'s own query string (e.g.
// fonts.googleapis.com/css2?family=Inter:wght@400;600&family=Space+Grotesk)
// — read directly off the URL rather than the CSS it serves, since that CSS
// is fetched client-side and never appears in the scraped HTML at all.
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

// font-family declarations written directly in the page's own <style>
// blocks or inline style="" attributes — a custom/self-hosted font, or a
// Google Font whose <link> wasn't found for some reason. Not necessarily a
// Google Font itself, but still a real signal of the brand's intended
// typography.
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

// CSS custom properties whose NAME says they're a brand/theme color
// (--primary/--accent/--brand/--theme*) — highest-priority color signal,
// since the property name is an explicit declaration of intent, not an
// incidental use of color. Declared in <style> blocks or inline style=""
// attributes, same two sources extractInlineCssFontFamilies() reads above.
const BRAND_COLOR_VAR_RE = /--(?:[\w-]*-)?(?:primary|accent|brand|theme)[\w-]*\s*:\s*([^;}]+)/gi;

// background-color/color/border-color declarations in <style> blocks —
// the lowest-priority, noisiest signal (also catches plain structural
// chrome colors), so it's only checked after the two sources above.
const COLOR_DECLARATION_RE = /(?:background-color|(?<![\w-])color|border-color)\s*:\s*([^;}]+)/gi;

// Normalizes a CSS color literal (#rgb, #rrggbb, rgb(...)/rgba(...)) to a
// lowercase 6-digit hex string, or null if it isn't a recognizable literal
// color (a var() reference, a keyword like "inherit", an unparseable value)
// — mirrors GENERIC_FONT_KEYWORDS' role above: filtering non-signal noise.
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

// Filters out grays and near-black/near-white values — we only want an
// actual brand hue, not structural chrome colors that happen to be
// expressed as hex/rgb rather than a keyword.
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

// Combines all three sources in priority order (custom properties > meta
// theme-color > plain declarations), filters to qualifying brand hues, then
// returns the top 2-3 most-frequent hex values — ties keep the earlier
// (higher-priority) source's position, since it was inserted into the
// frequency count first.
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

export async function scrapeWebsite(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(url, { signal: controller.signal, headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();
    const $ = cheerio.load(html);
    // Font and color signals are read BEFORE style/link content is stripped
    // below — <style> blocks are gone once that removal runs.
    const fonts = extractFontSignals($);
    const colors = extractColorSignals($);
    $('script, style, nav, noscript, svg, iframe').remove();
    const title = $('title').first().text().trim();
    const description = $('meta[name="description"]').attr('content') || '';
    const headings = $('h1, h2, h3')
      .map((_, el) => $(el).text().trim())
      .get()
      .filter(Boolean)
      .join('\n');
    const paragraphs = $('p')
      .map((_, el) => $(el).text().trim())
      .get()
      .filter(Boolean)
      .join('\n');
    const text = [
      title && `Title: ${title}`,
      description && `Description: ${description}`,
      headings && `Headings:\n${headings}`,
      paragraphs && `Paragraphs:\n${paragraphs}`,
    ]
      .filter(Boolean)
      .join('\n\n');
    return { text, fonts, colors };
  } finally {
    clearTimeout(timeout);
  }
}

export function buildCompanyDataPrompt({ companyName, prompt, companyData, scrapedText, uploadedFilesText }) {
  return `Compile this into a COMPANY_DATA block: company name, positioning, what they do, services, target customers, pain points, differentiators, stats, industries, contact details, CTA wording, tone — plus, for each client success story or case study present in the provided data, preserve the full detail available: client (or client type if anonymized), industry, the challenge/problem, the approach taken, and the measurable outcome/results — do not compress these into a single line; keep them as structured multi-field entries. Only use provided facts, never invent. Output only the block.

Company name: ${companyName || 'Not provided'}

User request:
${prompt}

Company data provided by user:
${companyData || 'None provided'}

Scraped website content:
${scrapedText || 'None provided'}

Extracted content from uploaded company files:
${uploadedFilesText || 'None provided'}`;
}

// Extracts plain text from one uploaded file (PDF/DOCX/TXT) by extension.
// Throws on failure — the caller (extractUploadedFilesText) turns that into
// a per-file warning rather than failing the whole request, same convention
// as scrapeWebsite()'s failure handling below.
async function extractFileText(file) {
  const ext = (file.originalname.split('.').pop() || '').toLowerCase();
  if (ext === 'pdf') {
    const parser = new PDFParse({ data: file.buffer });
    try {
      const result = await parser.getText();
      return result.text;
    } finally {
      await parser.destroy();
    }
  }
  if (ext === 'docx') {
    const result = await mammoth.extractRawText({ buffer: file.buffer });
    return result.value;
  }
  if (ext === 'txt') {
    return file.buffer.toString('utf-8');
  }
  throw new Error('unsupported file type');
}

// Extracts every uploaded file's text, sequentially (these are typically a
// handful of small documents, not worth parallelizing). Never throws — a
// single bad/corrupt file is skipped and reported in `warnings`, matching
// scrapeWebsite()'s "a failure never fails the whole request" convention.
export async function extractUploadedFilesText(files, warnings) {
  if (!files || !files.length) return '';
  const blocks = [];
  for (const file of files) {
    try {
      const text = await extractFileText(file);
      if (text && text.trim()) {
        blocks.push(`--- ${file.originalname} ---\n${text.trim()}`);
      }
    } catch (err) {
      warnings.push(`Could not read uploaded file "${file.originalname}": ${err.message}`);
    }
  }
  const joined = blocks.join('\n\n');
  if (joined.length > MAX_UPLOADED_TEXT_CHARS) {
    warnings.push(`Uploaded document text was long (${joined.length} chars) and was truncated to ${MAX_UPLOADED_TEXT_CHARS} chars for processing.`);
    return joined.slice(0, MAX_UPLOADED_TEXT_CHARS) + '\n\n[...truncated for length...]';
  }
  return joined;
}

// ==== HTML-pipeline branch (server/gen), behind USE_HTML_GEN ====

// Friendly text for the HTML-gen pipeline's own sub-stages (generateSite()'s
// onProgress() callback, server/gen/generateSite.js) — persisted to
// landingpage_generations.sub_stage (supabase/schema.sql) so the UI can show real
// movement while the DB `stage` column itself sits frozen at
// 'site_building'/'running' for the whole multi-minute crawl-through-verify
// run. Per-page sub-stages (content/html) get the page slug appended when
// available, since those are the two stages a run spends the most real
// wall-clock time in (one Claude call per page, sequentially).
const SUB_STAGE_LABELS = {
  crawl: 'Scanning your website',
  'company-data': 'Understanding your company',
  plan: 'Planning site structure',
  chrome: 'Designing the header and footer',
  content: 'Writing page content',
  html: 'Designing the pages',
  images: 'Generating images',
  verify: 'Finalizing',
};

function subStageText(stage, detail) {
  const label = SUB_STAGE_LABELS[stage] || stage;
  if ((stage === 'content' || stage === 'html') && detail?.slug) {
    return `${label} (${detail.slug})`;
  }
  return label;
}

// Fire-and-forget by design — never awaited by onProgress below, so a slow
// or failed write here can never hold up the actual generation pipeline,
// same "don't block on a non-essential write" principle setStage() itself
// already follows (it no-ops silently on a falsy generationId rather than
// throwing). Passing `null` clears the column back to empty.
function writeSubStage(generationId, text) {
  if (!generationId) return;
  supabase
    .from('landingpage_generations')
    // updated_at too: it's the "still alive" signal the rebuild endpoint's
    // one-build-at-a-time check reads during a long site_building stage.
    .update({ sub_stage: text, updated_at: new Date().toISOString() })
    .eq('id', generationId)
    .then(({ error }) => {
      if (error) console.error('Supabase update to landingpage_generations (sub_stage) failed:', error);
    });
}

// Runs the whole server/gen pipeline for one fresh build, then STOPS —
// deliberately, as of the preview-publish decoupling below. Previously this
// handed off straight to pushHtmlSiteAndContinue() (server/lib/
// htmlSitePush.js) for the same generator-agnostic push/validate/deploy
// chain the Replit path uses from github_sync onward; that automatic
// hand-off is now removed. pushHtmlSiteAndContinue() itself is UNCHANGED
// and still exported/callable — it's still used by generations.js's
// resume-from-github_sync path, and a later step will add a user-triggered
// "Publish" endpoint that calls it directly, at which point this function's
// job is done: the site already exists on disk at
// server/gen/runs/<projectId>/html-site/, deterministically derivable from
// projectId alone (same path pushHtmlSiteAndContinue()'s callers already
// compute), so nothing extra needs to be persisted here for a later
// publish step to find it. Always resolves (never throws past its own
// try/catch) — every failure path is a setStage(..., 'failed', ...) call
// instead, since this always runs fire-and-forget (see the call site below)
// and an unhandled rejection here would otherwise be invisible.
async function runHtmlGenBuild({ generationId, projectId, userId, userData, websiteUrl, intent, intentFreeText, siteType, logoUrl, companyName, themeOverride, primaryOverride, secondaryOverride, headingFontOverride, bodyFontOverride, leadEmail, creditHandle }) {
  try {
    const result = await generateSite({
      runName: projectId,
      projectId,
      usageContext: { userId, projectId, generationId, action: 'new_site' },
      // siteType is passed through raw (undefined if not sent) — never
      // defaulted here. An absent value must reach normalizeIntent()/
      // validateIntent() as genuinely absent, not silently defaulted to
      // 'single', so a caller that predates this field gets exactly
      // today's behavior. See generateSite.js's normalizeIntent().
      intent: { preset: intent || 'other', freeText: intentFreeText || '', siteType: siteType || undefined },
      websiteUrl,
      userData,
      logoUrl,
      companyName,
      themeOverride,
      primaryOverride,
      secondaryOverride,
      headingFontOverride,
      bodyFontOverride,
      leadEmail,
      config: genConfig,
      onProgress(stage, detail) {
        console.log(`[gen:${generationId}:${stage}]`, detail && Object.keys(detail).length ? JSON.stringify(detail) : '');
        writeSubStage(generationId, subStageText(stage, detail));
      },
    });

    if (!result.ok) {
      await setStage(generationId, 'site_building', 'failed', `[${result.stage}] ${result.error}`);
      await returnCredits(creditHandle, { reason: `[${result.stage}] ${result.error}` });
      return;
    }
    if (result.errors.length) {
      console.warn(`[gen:${generationId}] completed with ${result.errors.length} page-level error(s):`, result.errors);
    }

    // Persists any unresolved content-fabrication/quality warnings
    // (generateSite.js's content stage, after the one automatic rewrite
    // cycle still didn't clear a validatePageContent() flag) so the user
    // reviewing their own preview can see exactly which page/claim to
    // spot-check before publishing — see supabase/schema.sql's own comment
    // on this column for the full reasoning. Filtered out of the mixed
    // `errors` array (which also holds unrelated hard page-build failures,
    // already logged above) by type, not written at all when there are
    // none — the normal case.
    const fabricationWarnings = result.errors.filter((e) => e.type === 'fabrication_warning');
    if (fabricationWarnings.length) {
      const { error: warnError } = await supabase
        .from('landingpage_generations')
        .update({ content_warnings: fabricationWarnings })
        .eq('id', generationId);
      if (warnError) console.error('Supabase update to landingpage_generations (content_warnings) failed:', warnError);
    }

    await setStage(generationId, 'site_building', 'done');
    // Leaving site_building for good — clear the sub-stage text so it
    // never lingers stale into preview_ready/github_sync/validation/deployment.
    writeSubStage(generationId, null);

    // Terminal-for-now: the site is generated and sitting on disk, ready to
    // preview, but deliberately not pushed to GitHub or deployed yet — see
    // this function's own comment above and stages.js's comment on
    // preview_ready itself.
    await setStage(generationId, 'preview_ready', 'done');
    await useCredits(creditHandle);
  } catch (err) {
    console.error(`[gen:${generationId}] HTML-pipeline build failed:`, err);
    await setStage(generationId, 'site_building', 'failed', err.message);
    await returnCredits(creditHandle, { reason: err.message });
  }
}

const THEME_INSTRUCTIONS = {
  dark: 'Use a dark theme: dark backgrounds, light text, high-contrast accent colors.',
  warm: 'Use a warm theme: warm color palette (terracotta, amber, cream tones), inviting and human mood.',
  light:
    'Use a LIGHT theme: white / near-white page backgrounds throughout, dark ink text, clean minimal aesthetic. The entire site must read as light-themed — do NOT use dark or near-black section backgrounds anywhere except optional intentional contrast bands (e.g. footer or one closing CTA). Keep the accent color for highlights and CTAs.',
  default:
    'Match the visual style of my website — derive the color palette, typography mood, and overall tone from the scraped website content in COMPANY_DATA rather than using a preset theme.',
};

// detectedFonts (from scrapeWebsite()'s font signals, see above) is appended
// as a guided — not strict — instruction: scraped fonts may be paid/custom
// and unavailable on Google Fonts, so the Agent is told to prefer them where
// it can and fall back to its own DESIGN PERSONALITY pairing otherwise,
// never told they're mandatory. Emits nothing extra when none were detected
// (no website given, the scrape failed, or the site just used no detectable
// fonts) — the no-website path is unaffected either way.
//
// detectedColors (from scrapeWebsite()'s color signals) is appended as a
// literal `scraped_colors: [...]` field, not prose — CREATE_PROMPT's
// PALETTE ENGINE step (1) looks for exactly that field name/shape and, when
// present, must use those exact hex values unmodified, so this is
// deliberately NOT phrased as a soft "prefer these" suggestion the way fonts
// are. Same "emit nothing extra when none were detected" convention as
// fonts otherwise.
export function buildUserPreferences(theme, detectedFonts = [], detectedColors = []) {
  const themeInstruction = THEME_INSTRUCTIONS[theme] || THEME_INSTRUCTIONS.default;
  const parts = [themeInstruction];
  if (detectedFonts.length) {
    parts.push(
      `BRAND SIGNALS — detected fonts on the company's existing site: ${detectedFonts.join(', ')}. Prefer these fonts (load via Google Fonts) for the site's typography when available; if any isn't available on Google Fonts, choose the closest match fitting the design personality. When no fonts were detected, ignore this and use the DESIGN PERSONALITY typography pairing.`
    );
  }
  if (detectedColors.length) {
    parts.push(`scraped_colors: ${JSON.stringify(detectedColors)}`);
  }
  return parts.join('\n\n');
}

function buildUpdateInstructionPrompt({ prompt, companyData }) {
  return `You are updating an existing landing page.

User request:
${prompt}

Company data:
${companyData || 'None provided'}`;
}

router.post('/', uploadFields, async (req, res) => {
  const { prompt, companyData, mode, projectId, companyName, leadEmail, websiteUrl, theme, intent, intentFreeText, siteType, primaryOverride, secondaryOverride, headingFontOverride, bodyFontOverride } = req.body;

  if (!prompt) return res.status(400).json({ error: 'prompt is required' });
  if (mode === 'update' && !projectId) {
    return res.status(400).json({ error: 'projectId is required for update mode' });
  }
  // Required only for new projects — update mode reuses the existing
  // project's already-stored lead_email, nothing to collect again. Never
  // trust the frontend's <input required> alone; re-validated here.
  if (mode !== 'update' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(leadEmail || '')) {
    return res.status(400).json({ error: 'A valid leadEmail is required' });
  }
  const uploadedLogoFile = req.files?.logo?.[0];
  if (uploadedLogoFile) {
    const logoCheck = validateLogoFile(uploadedLogoFile);
    if (!logoCheck.ok) return res.status(400).json({ error: logoCheck.error });
  }

  // Computed early (moved up from further below, where this used to only
  // gate which pipeline branch to run) — the credit reservation below needs
  // to know, before any paid AI call happens, whether this request is even
  // going to take the chargeable HTML-gen path. Values are unchanged either
  // way: a plain env-var read and a `mode` comparison, neither depends on
  // anything computed later in this handler.
  const useHtmlGen = process.env.USE_HTML_GEN === 'true';
  const isFreshBuild = mode !== 'update';

  let existingProject = null;
  if (mode === 'update') {
    // Scoped to the caller's own project — an id belonging to another user
    // 404s exactly like a nonexistent one, rather than leaking whether it
    // exists.
    const { data, error } = await supabase
      .from('landingpage_projects')
      .select('*')
      .eq('id', projectId)
      .eq('user_id', req.user.id)
      .single();
    if (error) console.error('Supabase select from landingpage_projects failed:', error);
    if (error || !data) {
      return res
        .status(404)
        .json({ error: 'project not found', ...(error && { supabaseError: error.message }) });
    }
    existingProject = data;
  }

  const supabaseErrors = [];

  // Inserted early — before any Claude/scrape/bridge work — so every stage
  // update below has a row to attach to, and the row is never thrown away on
  // failure (only ever updated in place), so a failed generation can be
  // inspected/retried from the exact stage it died on.
  let generationId = null;
  {
    const { data, error } = await supabase
      .from('landingpage_generations')
      .insert({
        project_id: existingProject?.id || null,
        user_id: req.user.id,
        user_prompt: prompt,
        company_data: companyData || null,
        mode: mode === 'update' ? 'update' : 'create',
      })
      .select('id')
      .single();
    if (error) {
      console.error('Supabase insert into landingpage_generations failed:', error);
      supabaseErrors.push(`landingpage_generations insert: ${error.message}`);
    } else {
      generationId = data.id;
    }
  }

  // Reserved here — right after generationId exists (the idempotency key
  // needs it) and before any paid AI call below (the company-data compile
  // Claude call is the first one, further down). Only for the chargeable
  // new_site path: the legacy Replit path (mode='update', or this same
  // fresh-build request when USE_HTML_GEN is off) is retired and never
  // charged — see the comment at that branch further below. A no-op handle
  // (never reserves/logs anything) when this isn't that path.
  const newSiteCreditHandle =
    useHtmlGen && isFreshBuild
      ? await reserveCredits({ userId: req.user.id, generationId, action: 'new_site' })
      : { mode: 'off' };

  const warnings = [];
  let scrapedText = '';
  let detectedFonts = [];
  let detectedColors = [];
  // Populated only when websiteUrl is given (see below) — null otherwise
  // (update mode, or a new project with no website). Logged, persisted,
  // AND fed into CREATE_PROMPT's {{SITE_STRUCTURE}} placeholder below (see
  // lib/siteStructure.js and masterPrompt.js's SOURCE SITE STRUCTURE
  // section).
  let siteStructure = null;
  let instruction;
  // Hoisted out of the new-project branch below (was a `const` scoped to
  // just that `else` block) — the HTML-pipeline branch (USE_HTML_GEN) needs
  // this same compiled fact block as its own userData input, from outside
  // that block's scope.
  let companyDataBlock = '';
  // Computed once, below, before the prompt is filled — never recomputed
  // later — so the slug baked into the generated site's own lead-capture
  // forms (CREATE_PROMPT's {{PROJECT_ID}}) is guaranteed to match the row
  // actually inserted into landingpage_projects afterward. New-project mode only.
  let newProjectId = null;

  try {
    if (mode === 'update') {
      await setStage(generationId, 'prompt_compilation', 'running');
      instruction = await callClaude(buildUpdateInstructionPrompt({ prompt, companyData }), {
        userId: req.user.id,
        projectId: existingProject?.id || null,
        generationId,
        action: 'edit',
        step: 'update_instruction',
      });
      await setStage(generationId, 'prompt_compilation', 'done');
    } else {
      if (websiteUrl) {
        await setStage(generationId, 'scraping', 'running');
        try {
          const scraped = await scrapeWebsite(websiteUrl);
          scrapedText = scraped.text;
          detectedFonts = scraped.fonts;
          detectedColors = scraped.colors;
          await setStage(generationId, 'scraping', 'done');
        } catch (err) {
          warnings.push(`Website scrape failed: ${err.message}`);
          await setStage(generationId, 'scraping', 'failed', err.message);
        }

        // Independent of scrapeWebsite() above — its own fetch, its own
        // failure mode — so it runs regardless of whether the scrape itself
        // succeeded. getSiteStructure() never throws (see lib/siteStructure.js),
        // so no try/catch is needed here.
        siteStructure = await getSiteStructure(websiteUrl, { userId: req.user.id, generationId, action: 'new_site' });
        console.log(
          `[siteStructure] ${siteStructure.sections.length} section(s) found: ${siteStructure.sections.map((s) => s.sectionType).join(', ')}`
        );
      }
      const uploadedFilesText = await extractUploadedFilesText(req.files?.files, warnings);
      await setStage(generationId, 'prompt_compilation', 'running');
      companyDataBlock = await callClaude(
        buildCompanyDataPrompt({ companyName, prompt, companyData, scrapedText, uploadedFilesText }),
        { userId: req.user.id, generationId, action: 'new_site', step: 'company_data' }
      );
      const userPreferences = buildUserPreferences(theme, detectedFonts, detectedColors);
      // Computed here, BEFORE the fill() call, specifically so {{PROJECT_ID}}
      // resolves to the real slug in the instruction sent to Replit — the
      // exact same value is reused verbatim for the landingpage_projects insert below
      // (never recomputed), so the slug the site's own forms POST as
      // `projectId` can never diverge from landingpage_projects.id.
      newProjectId = await makeProjectId(companyName);
      instruction = fill(CREATE_PROMPT, {
        COMPANY: companyName || 'the company',
        COMPANY_DATA: companyDataBlock,
        USER_PREFERENCES: userPreferences,
        PROJECT_ID: newProjectId,
        SITE_STRUCTURE: siteStructure?.sections?.length ? JSON.stringify(siteStructure.sections, null, 2) : '',
      });
      await setStage(generationId, 'prompt_compilation', 'done');
    }
  } catch (err) {
    await setStage(generationId, 'prompt_compilation', 'failed', err.message);
    if (generationId) {
      await supabase.from('landingpage_generations').update({ status: 'error' }).eq('id', generationId);
    }
    return res.status(502).json({ error: `Anthropic call failed: ${err.message}`, generationId });
  }

  const toolName = mode === 'update' ? 'update_app_using_prompt' : 'create_app_from_prompt';
  const toolArgs =
    mode === 'update'
      ? { replId: existingProject.repl_id, changeDescription: instruction }
      : { appDescription: instruction, app_stack: 'react_website', userSpecifiedAppName: companyName || 'Untitled' };

  await setStage(generationId, 'site_building', 'running');

  // HTML-pipeline port (server/gen), behind USE_HTML_GEN. Gated to
  // non-update mode: the new pipeline only ever does a fresh full-site
  // build (see server/gen/generateSite.js), so an update request always
  // goes to Replit regardless of the flag.
  if (useHtmlGen && isFreshBuild) {
    // Optional — same "no logo is a completely valid, unremarkable case"
    // convention the Replit path's own logo handling already established
    // (uploadLogo() itself never throws; a missing/unsupported/failed
    // upload just returns null and pushes a warning). Reused as-is, not
    // reimplemented — this is the exact same function/Storage bucket the
    // Replit path below uses.
    const htmlLogoFile = req.files?.logo?.[0];
    const logoUrl = await uploadLogo(htmlLogoFile, newProjectId, warnings);

    // Minimal project row up front — everything downstream (github_sync's
    // landingpage_projects.update(), runValidation()'s own lookups) needs a row to
    // already exist at this id, same as the Replit path's own insert below,
    // just without repl_id (no Replit repl exists for this path).
    const { data: htmlProject, error: htmlProjectError } = await supabase
      .from('landingpage_projects')
      .insert({
        id: newProjectId,
        repl_id: null,
        company_name: companyName || 'Untitled',
        lead_email: leadEmail,
        logo_url: logoUrl,
        intent: intent || null,
        user_id: req.user.id,
        is_lpb_project: true,
      })
      .select()
      .single();
    if (htmlProjectError) {
      console.error('Supabase insert into landingpage_projects failed:', htmlProjectError);
      supabaseErrors.push(`landingpage_projects insert: ${htmlProjectError.message}`);
    }
    const project =
      htmlProject || { id: newProjectId, company_name: companyName || 'Untitled', lead_email: leadEmail, logo_url: logoUrl, user_id: req.user.id };

    if (generationId) {
      // theme is written here too — previously dropped entirely for this
      // path (the Replit path's own theme write, further below, sits after
      // this branch's early return and was never reached). Reuses the
      // existing landingpage_generations.theme column, same convention/value shape
      // the Replit path already writes — no schema change needed.
      const { error: genLinkError } = await supabase
        .from('landingpage_generations')
        .update({ project_id: project.id, theme: theme || null })
        .eq('id', generationId);
      if (genLinkError) console.error('Supabase update to landingpage_generations (project_id/theme) failed:', genLinkError);
    }

    // Everything runHtmlGenBuild() needs, saved so "Rebuild website"
    // (POST /rebuild/:projectId below) can restart this project's build
    // without the user re-entering anything — the compiled company facts
    // included, so a rebuild skips the scrape + compile step entirely.
    const buildInput = {
      userData: companyDataBlock,
      websiteUrl: websiteUrl || null,
      intent: intent || null,
      intentFreeText: intentFreeText || '',
      siteType: siteType || null,
      logoUrl,
      companyName: project.company_name,
      theme: theme || null,
      primaryOverride: primaryOverride || null,
      secondaryOverride: secondaryOverride || null,
      headingFontOverride: headingFontOverride || null,
      bodyFontOverride: bodyFontOverride || null,
      leadEmail,
    };
    await saveBuildInput(generationId, buildInput);

    // Fire-and-forget — generateSite() alone can take several minutes
    // (multiple sequential Claude calls per page), so this must never block
    // the HTTP response. The UI already polls GET /api/generations/:id for
    // stage/status; every setStage() call inside runHtmlGenBuild() (and,
    // downstream, inside runValidation()/runDeployment() themselves) feeds
    // that exact same polling loop — same pattern the Replit path's own
    // startBuildPoll() already uses.
    runHtmlGenBuild({
      generationId,
      projectId: project.id,
      userId: req.user.id,
      userData: companyDataBlock,
      websiteUrl,
      intent,
      intentFreeText,
      siteType: buildInput.siteType || undefined,
      logoUrl,
      companyName: project.company_name,
      creditHandle: newSiteCreditHandle,
      // Explicit user overrides from the New Project form (theme/primary/
      // secondary/heading-font/body-font — see NewProject.jsx's Brand
      // section) — reconnects req.body's own fields into this pipeline's
      // resolution (generateSite.js's normalizeThemeOverride()/
      // normalizeColorOverride()/normalizeFontOverride(), assembleSite.js's
      // detectThemeFromCrawl(), htmlAgent.js's resolveLockedTokens()/
      // resolveLockedFont()), all of
      // which previously ignored these fields entirely and relied on
      // auto-detection alone. Each normalizes empty/malformed/unset to null
      // downstream, so leaving any of them blank is identical to today's
      // behavior. NOTE: primaryOverride/secondaryOverride were already
      // destructured from req.body and threaded through runHtmlGenBuild's
      // OWN generateSite() call in a prior pass, but never actually reached
      // this call site until now — a real gap, found and fixed in this same
      // pass, not a pre-existing intentional split.
      themeOverride: theme,
      primaryOverride,
      secondaryOverride,
      headingFontOverride,
      bodyFontOverride,
      // The user's required lead email — already validated above (must be
      // a real email, line ~561) and already persisted to
      // landingpage_projects.lead_email, but previously never reached this
      // pipeline at all: generateSite.js uses it as the site's displayed
      // contact email too, always taking priority over whatever the scrape
      // found (see generateSite.js's own comment on why).
      leadEmail,
    }).catch((err) => {
      console.error(`[gen:${generationId}] HTML-pipeline build failed unexpectedly:`, err);
    });

    return res.json({
      status: 'pending',
      project,
      generationId,
      ...(supabaseErrors.length && { supabaseError: supabaseErrors.join('; ') }),
    });
  }

  // Replit path — UNCHANGED, runs for: flag off, OR update mode.
  //
  // CREDITS: deliberately never charged. This whole path (both a fresh
  // build here when USE_HTML_GEN is off, and every update-mode edit) is
  // retired in favor of the HTML-gen pipeline above (new_site) and
  // POST /api/generations/:id/edit (edit/theme) — see server/lib/
  // credits.js's callers. Its own async completion (buildPoller.js) is
  // likewise never charged.
  const bridgeResult = await callBridgeTool(toolName, toolArgs);
  const status = bridgeResult.ok ? 'success' : 'error';
  const replId = mode === 'update' ? existingProject.repl_id : findReplId(bridgeResult.data);

  // Project insert happens here, right after a successful "new project" bridge
  // call. If it fails, `project` falls back to a not-persisted object built
  // from the bridge result so replId/replUrl still reach the UI.
  let project = existingProject;
  if (mode !== 'update' && bridgeResult.ok) {
    // Reuses the exact slug already computed (and baked into the site's own
    // forms via {{PROJECT_ID}}) before the bridge call above — never
    // recomputed here, so the two can never diverge.
    const id = newProjectId;
    // Optional — no logo is a completely valid, unremarkable case (the site
    // falls back to a text wordmark); uploadLogo() returns null for that
    // case, for an unsupported file type, or for a Storage failure, never
    // throwing, so this can't fail the project insert below.
    const logoFile = req.files?.logo?.[0];
    const logoUrl = await uploadLogo(logoFile, id, warnings);
    const { data, error } = await supabase
      .from('landingpage_projects')
      .insert({ id, repl_id: replId, company_name: companyName || 'Untitled', lead_email: leadEmail, logo_url: logoUrl, user_id: req.user.id, is_lpb_project: true })
      .select()
      .single();
    if (error) {
      console.error('Supabase insert into landingpage_projects failed:', error);
      supabaseErrors.push(`landingpage_projects insert: ${error.message}`);
      project = { id, repl_id: replId, company_name: companyName || 'Untitled', lead_email: leadEmail, logo_url: logoUrl, user_id: req.user.id };
    } else {
      project = data;
    }
  }

  if (generationId) {
    const { error: generationError } = await supabase
      .from('landingpage_generations')
      .update({
        project_id: project?.id || null,
        final_instruction: instruction,
        bridge_response: bridgeResult.data,
        status,
        scraped_text: scrapedText || null,
        theme: mode === 'update' ? null : theme || null,
        site_structure: siteStructure?.sections ?? null,
      })
      .eq('id', generationId);
    if (generationError) {
      console.error('Supabase update to landingpage_generations failed:', generationError);
      supabaseErrors.push(`landingpage_generations update: ${generationError.message}`);
    }
  }

  // The build itself is async on Replit's side — `site_building` is left
  // running and only flips to done/failed via the background poller (or the
  // "Mark as complete" manual fallback), never synchronously here.
  if (bridgeResult.ok && generationId && replId) {
    startBuildPoll(generationId, replId, undefined, mode === 'update');
  } else if (!bridgeResult.ok) {
    await setStage(generationId, 'site_building', 'failed', bridgeResult.data?.error || 'Bridge call failed');
  }

  res.json({
    status,
    project,
    generationId,
    bridgeResponse: bridgeResult.data,
    ...(warnings.length && { warnings }),
    ...(supabaseErrors.length && { supabaseError: supabaseErrors.join('; ') }),
  });
});

// ==== "Rebuild website" — restart a project's build from its saved inputs ====

// Separate write from the row's other updates on purpose: if the
// build_input column hasn't been migrated yet (supabase/schema.sql), this
// one write fails and is logged, but the build itself carries on.
async function saveBuildInput(generationId, buildInput) {
  if (!generationId) return;
  const { error } = await supabase.from('landingpage_generations').update({ build_input: buildInput }).eq('id', generationId);
  if (error) console.error('Supabase update to landingpage_generations (build_input) failed:', error);
}

// The newest saved build_input for a project, or — for a project built
// before build_input existed — one reconstructed from what was stored
// (raw prompt/company data, project row). `needsCompile` means userData
// still has to be compiled from those raw inputs (one Claude call).
async function loadBuildInput(project) {
  const { data: rows, error } = await supabase
    .from('landingpage_generations')
    .select('*')
    .eq('project_id', project.id)
    .eq('user_id', project.user_id)
    .order('created_at', { ascending: false })
    .limit(20);
  if (error) throw new Error(`Could not read this project's build history: ${error.message}`);
  const saved = (rows || []).find((r) => r.build_input?.userData);
  if (saved) return { input: saved.build_input, source: saved, needsCompile: false };

  const original = (rows || []).filter((r) => r.mode !== 'update' && r.user_prompt).pop();
  if (!original) return null;
  return {
    source: original,
    needsCompile: true,
    input: {
      userData: '',
      websiteUrl: null,
      intent: project.intent || null,
      intentFreeText: '',
      siteType: null,
      logoUrl: project.logo_url || null,
      companyName: project.company_name,
      theme: original.theme || null,
      primaryOverride: null,
      secondaryOverride: null,
      headingFontOverride: null,
      bodyFontOverride: null,
      leadEmail: project.lead_email,
    },
  };
}

// Moves the previous run folder aside (kept as <id>.previous, replacing
// any older one) so the rebuild starts clean — generateSite() otherwise
// reuses leftovers such as shared-chrome.json from the old run.
async function setAsidePreviousRun(projectId) {
  const dir = genConfig.runDir(projectId);
  const prev = `${dir}.previous`;
  await fs.rm(prev, { recursive: true, force: true });
  try {
    await fs.rename(dir, prev);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

router.post('/rebuild/:projectId', async (req, res) => {
  if (process.env.USE_HTML_GEN !== 'true') {
    return res.status(400).json({ error: 'Rebuild is only available for the website builder.' });
  }
  const { data: project, error: projectError } = await supabase
    .from('landingpage_projects')
    .select('*')
    .eq('id', req.params.projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) return res.status(404).json({ error: 'Project not found.' });
  if (project.repl_id) {
    return res.status(400).json({ error: 'This project was made with the old builder and cannot be rebuilt here.' });
  }

  // One build at a time per project — a second click (or a second tab)
  // must not start a parallel build writing into the same folder. Only
  // rows active in the last 45 min count: a row left 'running' by a server
  // restart mid-build must not block Rebuild forever.
  const activeSince = new Date(Date.now() - 45 * 60 * 1000).toISOString();
  const { data: running } = await supabase
    .from('landingpage_generations')
    .select('id')
    .eq('project_id', project.id)
    .eq('stage_status', 'running')
    .gt('updated_at', activeSince)
    .limit(1);
  if (running?.length) {
    return res.status(409).json({ error: 'This website is already being built. Please wait for it to finish.' });
  }

  let loaded;
  try {
    loaded = await loadBuildInput(project);
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
  if (!loaded) {
    return res.status(400).json({ error: "We couldn't find this project's original details. Please create it again." });
  }
  const { input, source, needsCompile } = loaded;

  const { data: gen, error: genError } = await supabase
    .from('landingpage_generations')
    .insert({
      project_id: project.id,
      user_id: req.user.id,
      user_prompt: source.user_prompt || 'Rebuild',
      company_data: source.company_data || null,
      mode: 'create',
      theme: input.theme,
      stage: needsCompile ? 'prompt_compilation' : 'site_building',
      stage_status: 'running',
    })
    .select('id')
    .single();
  if (genError) {
    console.error('Supabase insert into landingpage_generations (rebuild) failed:', genError);
    return res.status(502).json({ error: 'Could not start the rebuild. Please try again.' });
  }
  const generationId = gen.id;
  const creditHandle = await reserveCredits({ userId: req.user.id, generationId, action: 'new_site' });

  // An already-live site keeps serving the old version; the rebuilt one
  // shows as the preview until the user publishes it.
  if (project.live_url) {
    await supabase.from('landingpage_projects').update({ has_unpublished_edits: true }).eq('id', project.id);
  }

  res.json({ ok: true, generationId });

  // Fire-and-forget, same as a fresh build — never blocks the response.
  (async () => {
    if (needsCompile) {
      try {
        input.userData = await callClaude(
          buildCompanyDataPrompt({
            companyName: input.companyName,
            prompt: source.user_prompt,
            companyData: source.company_data || '',
            scrapedText: source.scraped_text || '',
            uploadedFilesText: '',
          }),
          { userId: req.user.id, projectId: project.id, generationId, action: 'new_site', step: 'company_data' }
        );
      } catch (err) {
        await setStage(generationId, 'prompt_compilation', 'failed', err.message);
        await returnCredits(creditHandle, { reason: err.message });
        return;
      }
      await setStage(generationId, 'prompt_compilation', 'done');
      await setStage(generationId, 'site_building', 'running');
    }
    await saveBuildInput(generationId, input);
    try {
      await setAsidePreviousRun(project.id);
    } catch (err) {
      await setStage(generationId, 'site_building', 'failed', `Could not clear the previous build: ${err.message}`);
      await returnCredits(creditHandle, { reason: err.message });
      return;
    }
    await runHtmlGenBuild({
      generationId,
      projectId: project.id,
      userId: req.user.id,
      userData: input.userData,
      websiteUrl: input.websiteUrl || undefined,
      intent: input.intent || undefined,
      intentFreeText: input.intentFreeText || '',
      siteType: input.siteType || undefined,
      logoUrl: input.logoUrl,
      companyName: input.companyName,
      themeOverride: input.theme || undefined,
      primaryOverride: input.primaryOverride || undefined,
      secondaryOverride: input.secondaryOverride || undefined,
      headingFontOverride: input.headingFontOverride || undefined,
      bodyFontOverride: input.bodyFontOverride || undefined,
      leadEmail: input.leadEmail,
      creditHandle,
    });
  })().catch((err) => console.error(`[rebuild:${generationId}] failed unexpectedly:`, err));
});

export default router;
