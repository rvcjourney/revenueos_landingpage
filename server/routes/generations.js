import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import multer from 'multer';
import { supabase } from '../lib/supabase.js';
import { validateLogoFile, uploadLogo } from '../lib/logo.js';
import { setStage, STAGES } from '../lib/stages.js';
import { cancelBuildPoll, storeImageManifest, completeBuildAndContinue } from '../lib/buildPoller.js';
import { generateAndInjectImages } from '../lib/imagePipeline.js';
import { runGithubSync } from '../lib/githubSync.js';
import { runValidation } from '../lib/validate.js';
import { runDeployment } from '../lib/deploy.js';
import { ensureImagesPresent } from '../lib/imageVerify.js';
import { pushHtmlSiteAndContinue } from '../lib/htmlSitePush.js';
import { ensureSiteFilesOnDisk } from '../lib/siteFiles.js';
import { editHtmlPage, resolveEditScope, injectSharedChrome, resolveThemeEdit, applyThemeToPage, buildSharedChrome, injectBaseStyleReset, injectHeroLock, injectSplitBandFix, injectAnalyticsSnippet, chromeSupportsLogoReplace, writeSitePartials } from '../gen/htmlAgent.js';
import { slugToHtmlFileName } from '../gen/generateSite.js';
import { getStructuredContent } from '../lib/mcpBridge.js';
import { isAdminUser } from '../lib/admin.js';
import { createRouter } from '../lib/asyncHandler.js';
import { reserveCredits, useCredits, returnCredits, creditsForPages } from '../lib/credits.js';
import genConfig from '../gen/config.js';

const router = createRouter();

// The push/deploy chain an HTML-gen Publish walks (stages.js order).
const PUBLISH_STAGES = ['github_sync', 'validation', 'image_verification', 'deployment', 'live'];

// Turns a failed generation into { kind, title, message, action } that is
// safe to show ANY user: plain language, no repo names, ids, or raw error
// text — only the raw error's category is read here. `action` tells the UI
// which recovery to offer:
//   'publish' — the site is built and on disk; Publish can simply be retried
//   'rebuild' — the build itself didn't finish; start it again
//   null      — nothing the user can do on this server (still previewable)
// Returns null for anything that isn't failed.
function describeFailure(gen) {
  if (gen.stage_status !== 'failed') return null;
  const raw = (gen.error_message || '').toLowerCase();
  const has = (...words) => words.some((w) => raw.includes(w));

  if (PUBLISH_STAGES.includes(gen.stage)) {
    // Publish retry only exists for HTML-gen rows (no bridge_response) —
    // the legacy Replit path redeploys through admin Resume instead.
    const retry = gen.bridge_response ? null : 'publish';
    if (process.env.LOCAL_MODE === 'true') {
      return {
        kind: 'publish_unavailable',
        title: "Your site is built — publishing isn't set up here",
        message: "You can keep previewing and editing it. Putting it on a live address isn't available on this server.",
        action: null,
      };
    }
    if (gen.stage === 'live') {
      return {
        kind: 'site_not_responding',
        title: "Your site was published but isn't responding yet",
        message: 'This is usually a short delay while its secure address is set up. Wait a minute, then try again.',
        action: retry,
      };
    }
    return {
      kind: 'publish_failed',
      title: "We couldn't publish your site",
      message: 'Your site is built and nothing was lost. Try publishing again — if it keeps failing, contact support.',
      action: retry,
    };
  }

  if (has('401', 'invalid api key', 'incorrect api key', 'authentication', 'permission')) {
    return {
      kind: 'ai_unavailable',
      title: 'Our AI service is unavailable right now',
      message: "This is a problem on our side, not with your details. Please try again later — we've logged it.",
      action: 'rebuild',
    };
  }
  if (has('429', 'rate limit', 'quota', 'overloaded', '529', 'insufficient')) {
    return {
      kind: 'ai_busy',
      title: 'Our AI service is busy',
      message: 'Too many sites are being built at once. Wait a few minutes, then try again.',
      action: 'rebuild',
    };
  }
  if (has('max_tokens', 'truncat', 'too long', 'cut off')) {
    return {
      kind: 'too_large',
      title: 'Your site was too big to finish in one go',
      message: 'Try again with fewer pages, or a shorter description.',
      action: 'rebuild',
    };
  }
  if (has('timeout', 'timed out', 'fetch failed', 'econn', 'network', 'socket')) {
    return {
      kind: 'connection',
      title: 'A connection problem interrupted the build',
      message: 'This is usually temporary. Please try again.',
      action: 'rebuild',
    };
  }
  return {
    kind: 'build_failed',
    title: "We couldn't finish building your site",
    message: 'Please try again. If it happens again, contact support.',
    action: 'rebuild',
  };
}

// ==== edit-endpoint helpers (server/routes/generations.js's POST
// /:id/edit only — kept local rather than exported/shared, same "own file
// only if genuinely shared across multiple files" judgment already applied
// to routes/preview.js's own resolveRelPath()) ====

// Normalizes the free-text "page" field from the Make Changes form into the
// generator's own flat <slug>.html naming (slugToHtmlFileName() in
// server/gen/generateSite.js — not exported, so reimplemented here rather
// than exported for one small caller). Forgiving of common input: "",
// "home", "/", "Home", "index" all map to index.html; anything else is
// lowercased, trimmed, a leading slash stripped, spaces collapsed to
// hyphens, and given a .html extension if it doesn't already have one.
function pageInputToFileName(raw) {
  const cleaned = (raw || '').trim().toLowerCase().replace(/^\/+/, '');
  if (!cleaned || cleaned === 'home' || cleaned === 'index') return 'index.html';
  const slug = cleaned.replace(/\s+/g, '-');
  return slug.endsWith('.html') ? slug : `${slug}.html`;
}

// For a clear, corrective error message when the requested page doesn't
// exist — never throws, an unreadable/missing directory just yields no
// suggestions rather than failing the whole request differently.
async function listAvailablePages(siteDir) {
  try {
    const entries = await fs.readdir(siteDir);
    return entries.filter((f) => f.endsWith('.html')).map((f) => (f === 'index.html' ? 'Home' : f.replace(/\.html$/, '')));
  } catch {
    return [];
  }
}

// A small local variant of setStage() (lib/stages.js) that also writes
// sub_stage in the same update — setStage() itself deliberately isn't
// extended with a subStage param for this one caller's need (it's used
// everywhere else in this codebase without it). See POST /:id/edit below
// for why `stage` is passed through UNCHANGED here, never reassigned.
async function setEditStatus(generationId, stage, status, { subStage = null, errorMessage = null } = {}) {
  const { error } = await supabase
    .from('landingpage_generations')
    .update({ stage, stage_status: status, sub_stage: subStage, error_message: errorMessage, updated_at: new Date().toISOString() })
    .eq('id', generationId);
  if (error) console.error(`Supabase setEditStatus(${stage}, ${status}) failed:`, error);
}

// Used ONLY by the new open-ended (no page named) branch of POST /:id/edit
// below — the explicit-page branch keeps its own original, separately
// try/catched read/edit/write sequence untouched (see that branch's own
// comment for why: its three distinct failure modes carry three distinct,
// already-relied-upon HTTP status codes — 400 not-found, 502 edit-failed,
// 500 write-failed — collapsing them into one generic per-item result here
// would be a real behavior change for existing callers, not just an
// addition). This helper exists so a MULTI-page loop doesn't need its own
// copy of that same read/edit/write sequence — never throws, every failure
// mode (file not found, editHtmlPage() itself throwing, editHtmlPage()
// returning ok:false, the write-back failing) resolves to
// { slug, fileName, ok: false, error }, so the loop below never needs its
// own try/catch around a call to this.
async function editOnePage({ siteDir, slug, fileName, instruction, plan, projectId, logoUrl, companyName, gaId, config, chrome, heroStyle, usageContext = {} }) {
  const filePath = path.join(siteDir, fileName);

  let existingHtml;
  try {
    existingHtml = await fs.readFile(filePath, 'utf8');
  } catch {
    const available = await listAvailablePages(siteDir);
    return {
      slug,
      fileName,
      ok: false,
      error: `Page not found (looked for ${fileName}).${
        available.length ? ` Available pages: ${available.join(', ')}.` : ' No generated pages found on disk for this project.'
      }`,
    };
  }

  let result;
  try {
    result = await editHtmlPage({ existingHtml, editInstruction: instruction, plan, projectId, logoUrl, config, usageContext });
  } catch (err) {
    return { slug, fileName, ok: false, error: `Edit failed: ${err.message}` };
  }
  if (!result.ok) {
    return { slug, fileName, ok: false, error: `Edit failed: ${result.error}` };
  }

  // Unconditionally re-stamps the canonical header/footer over whatever the
  // edit produced (chrome is null — see loadSharedChrome() below — only for
  // an older run that predates this feature, in which case this is a
  // no-op, same as generateSite.js never having run it either). See
  // htmlAgent.js's own injectSharedChrome()/stripInjectedChrome() for why
  // this is safe to call unconditionally: it strips whatever chrome is
  // currently sitting at the injection points before re-inserting the
  // canonical one, so this can never stack a duplicate copy on top of
  // whatever editHtmlPage()'s own EDIT RULES preserved from the original.
  const finalHtml = chrome ? injectSharedChrome(result.htmlSource, chrome, { logoUrl, companyName }) : result.htmlSource;
  const finalHtmlWithReset = injectBaseStyleReset(finalHtml);
  const finalHtmlWithHero = injectHeroLock(finalHtmlWithReset, slug !== '/' ? heroStyle : null);
  const finalHtmlWithSplitBand = injectSplitBandFix(finalHtmlWithHero);
  const finalHtmlWithAnalytics = injectAnalyticsSnippet(finalHtmlWithSplitBand, gaId);

  try {
    await fs.writeFile(filePath, finalHtmlWithAnalytics, 'utf8');
  } catch (err) {
    return { slug, fileName, ok: false, error: `Edit succeeded but writing the file back failed: ${err.message}` };
  }

  return { slug, fileName, ok: true };
}

// Loads the exact chrome fragments generateSite.js's own buildSharedChrome()
// persisted for this project at generation time (server/gen/generateSite.js
// writes runs/<projectId>/shared-chrome.json — see that file's own comment).
// Missing/unreadable/incomplete degrades to null rather than failing the
// edit — an older run that predates this feature (or a run whose chrome
// generation itself failed, meaning the whole run would have aborted before
// producing any site to edit in the first place) simply skips re-stamping,
// same tolerance plan.json's own read already has just above this file's
// POST /:id/edit handler.
async function loadSharedChrome(projectId) {
  try {
    const raw = await fs.readFile(path.join(genConfig.runDir(projectId), 'shared-chrome.json'), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed?.navFragment && parsed?.footerFragment) {
      return { navFragment: parsed.navFragment, footerFragment: parsed.footerFragment };
    }
    return null;
  } catch {
    return null;
  }
}

// Loads home's captured hero style (server/gen/generateSite.js writes
// runs/<projectId>/hero-style.json once, right after home's HTML first
// succeeds — see that file's own comment). Same tolerance as
// loadSharedChrome() above: missing/unreadable/incomplete degrades to
// null rather than failing the edit — an older run predating this
// feature, or one whose extractHeroStyle() found nothing to capture,
// simply skips the hero lock, same as it always has.
async function loadHeroStyle(projectId) {
  try {
    const raw = await fs.readFile(path.join(genConfig.runDir(projectId), 'hero-style.json'), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed?.css ? { markup: parsed.markup || '', css: parsed.css } : null;
  } catch {
    return null;
  }
}

// Cheap, code-only, zero-API-cost first pass for the theme-edit branch
// below — a pure NEGATIVE filter: if none of these words appear anywhere
// in the instruction, it's confidently NOT a theme/palette/font edit, and
// resolveThemeEdit() (a real Claude call, htmlAgent.js) is skipped
// entirely. This is the actual cost saving — the overwhelming majority of
// edit instructions ("fix the services hero", "add a testimonials
// section") never mention any of these words, so most edits never pay for
// even the small classifier call. A keyword MATCH does not by itself
// confirm a theme edit (e.g. "the light gray button" matches "light" but
// isn't site-wide) — it only means "worth asking the real classifier."
const THEME_KEYWORD_RE = /\b(light|dark|white|black|theme|colou?r|font|typeface|accent|palette)\b/i;
function mightBeThemeEdit(instruction) {
  return THEME_KEYWORD_RE.test(instruction || '');
}

// Handles a detected theme/palette/font edit end to end — a SEPARATE
// branch from the content-edit logic in POST /:id/edit below, sharing none
// of its mutating code. Mutates plan.brand with only the fields themeEdit
// actually resolved, persists plan.json (the only other write site is
// generateSite.js:308, at initial generation — never overlapping in time,
// since a project's generation always finishes before any edit against it
// is reachable), regenerates shared-chrome.json via a standalone
// buildSharedChrome() call, then re-renders every page via
// applyThemeToPage() (htmlAgent.js) and re-stamps the new chrome onto each.
async function applyThemeEdit({ generationId, gen, project, plan, siteDir, themeEdit, heroStyle, usageContext = {} }) {
  // (a) mutate plan.brand — only the fields the classifier resolved; every
  // other existing field (colors, fonts.detected, logo, any override not
  // mentioned by this instruction) passes through untouched via the spread.
  plan.brand = {
    ...plan.brand,
    ...(themeEdit.mode ? { themeOverride: themeEdit.mode } : {}),
    ...(themeEdit.accent ? { primaryOverride: themeEdit.accent } : {}),
    ...(themeEdit.accent2 ? { secondaryOverride: themeEdit.accent2 } : {}),
    ...(themeEdit.headingFont ? { headingFontOverride: themeEdit.headingFont } : {}),
    ...(themeEdit.bodyFont ? { bodyFontOverride: themeEdit.bodyFont } : {}),
  };

  // Reserved here, before the first paid call below (buildSharedChrome) —
  // flat theme price, never multiplied by page count (unlike edit). A
  // theme edit is always ONE charge for the whole request, regardless of
  // how many pages get re-rendered — see the per-return settlement below.
  // requestId: a fresh UUID per request, since generationId is reused
  // across every future theme edit against this same generation — without
  // it, every theme edit on a given generation would collide on the same
  // idempotency key (see credits.js's own comment).
  const creditHandle = await reserveCredits({ userId: usageContext.userId, projectId: gen.project_id, generationId, action: 'theme', requestId: randomUUID() });

  await setEditStatus(generationId, gen.stage, 'running', { subStage: 'Applying the new theme…' });

  // (b) persist plan.json
  const planPath = path.join(genConfig.runDir(gen.project_id), 'plan.json');
  try {
    await fs.writeFile(planPath, JSON.stringify(plan, null, 2) + '\n');
  } catch (err) {
    await setEditStatus(generationId, gen.stage, 'failed', { errorMessage: `Could not save the updated theme: ${err.message}` });
    await returnCredits(creditHandle, { reason: err.message });
    return { status: 500, body: { error: `Could not save the updated theme: ${err.message}` } };
  }

  // (c) regenerate shared-chrome.json — buildSharedChrome() is standalone-
  // callable, same one-retry convention generateSite.js itself uses.
  await setEditStatus(generationId, gen.stage, 'running', { subStage: 'Redesigning the header and footer for the new theme…' });
  let newChrome;
  try {
    newChrome = await buildSharedChrome({ plan, projectId: gen.project_id, logoUrl: project?.logo_url || null, config: genConfig, usageContext });
    if (!newChrome.ok) {
      console.error(`[theme-edit] chrome regeneration failed for generation ${generationId}, retrying once: ${newChrome.error}`);
      newChrome = await buildSharedChrome({ plan, projectId: gen.project_id, logoUrl: project?.logo_url || null, config: genConfig, usageContext: { ...usageContext, attempt: 2, retryReason: `first chrome regen attempt failed: ${newChrome.error}` } });
    }
  } catch (err) {
    await setEditStatus(generationId, gen.stage, 'failed', { errorMessage: `Theme change failed while regenerating the header/footer: ${err.message}` });
    await returnCredits(creditHandle, { reason: err.message });
    return { status: 502, body: { error: `Theme change failed while regenerating the header/footer: ${err.message}` } };
  }
  if (!newChrome.ok) {
    await setEditStatus(generationId, gen.stage, 'failed', { errorMessage: `Theme change failed while regenerating the header/footer: ${newChrome.error}` });
    await returnCredits(creditHandle, { reason: newChrome.error });
    return { status: 502, body: { error: `Theme change failed while regenerating the header/footer: ${newChrome.error}` } };
  }
  const sharedChromePath = path.join(genConfig.runDir(gen.project_id), 'shared-chrome.json');
  try {
    await fs.writeFile(sharedChromePath, JSON.stringify({ navFragment: newChrome.navFragment, footerFragment: newChrome.footerFragment }, null, 2) + '\n');
  } catch (err) {
    await setEditStatus(generationId, gen.stage, 'failed', { errorMessage: `Theme change failed while saving the new header/footer: ${err.message}` });
    await returnCredits(creditHandle, { reason: err.message });
    return { status: 500, body: { error: `Theme change failed while saving the new header/footer: ${err.message}` } };
  }

  // Keep partials/header.html + footer.html (the client-repo-visible copy
  // of the chrome just regenerated above) in sync — one write per theme
  // edit, not per page.
  await writeSitePartials(siteDir, { chrome: newChrome, logoUrl: project?.logo_url || null, companyName: project?.company_name || null, gaId: project?.ga_measurement_id || null });

  // (d) re-render every page with the new tokens, re-stamping the new
  // chrome onto each — see applyThemeToPage()'s own comment for why it's a
  // dedicated function, not buildHtmlPage() or editHtmlPage().
  const pages = Array.isArray(plan?.pages) && plan.pages.length ? plan.pages : [{ slug: '/', title: 'Home', navLabel: 'Home' }];
  await setEditStatus(generationId, gen.stage, 'running', { subStage: `Applying the new theme to ${pages.length} page(s)…` });

  const results = [];
  for (const page of pages) {
    const htmlFileName = slugToHtmlFileName(page.slug);
    const filePath = path.join(siteDir, htmlFileName);

    let existingHtml;
    try {
      existingHtml = await fs.readFile(filePath, 'utf8');
    } catch (err) {
      results.push({ slug: page.slug, fileName: htmlFileName, ok: false, error: `Page not found on disk: ${err.message}` });
      continue;
    }

    let result;
    try {
      result = await applyThemeToPage({ existingHtml, plan, projectId: gen.project_id, logoUrl: project?.logo_url || null, config: genConfig, usageContext });
    } catch (err) {
      results.push({ slug: page.slug, fileName: htmlFileName, ok: false, error: `Theme re-render failed: ${err.message}` });
      continue;
    }
    if (!result.ok) {
      results.push({ slug: page.slug, fileName: htmlFileName, ok: false, error: `Theme re-render failed: ${result.error}` });
      continue;
    }

    const finalHtml = injectSharedChrome(result.htmlSource, newChrome, { logoUrl: project?.logo_url || null, companyName: project?.company_name || null });
    const finalHtmlWithReset = injectBaseStyleReset(finalHtml);
    const finalHtmlWithHero = injectHeroLock(finalHtmlWithReset, page.slug !== '/' ? heroStyle : null);
    const finalHtmlWithSplitBand = injectSplitBandFix(finalHtmlWithHero);
    const finalHtmlWithAnalytics = injectAnalyticsSnippet(finalHtmlWithSplitBand, project?.ga_measurement_id || null);
    try {
      await fs.writeFile(filePath, finalHtmlWithAnalytics, 'utf8');
    } catch (err) {
      results.push({ slug: page.slug, fileName: htmlFileName, ok: false, error: `Theme re-render succeeded but writing the file back failed: ${err.message}` });
      continue;
    }

    results.push({ slug: page.slug, fileName: htmlFileName, ok: true });
  }

  const succeeded = results.filter((r) => r.ok);
  const failed = results.filter((r) => !r.ok);

  if (!succeeded.length) {
    const summary = failed.map((r) => `${r.slug}: ${r.error}`).join('; ');
    await setEditStatus(generationId, gen.stage, 'failed', { errorMessage: summary });
    await returnCredits(creditHandle, { reason: summary });
    return { status: 502, body: { error: `Theme change failed for all ${failed.length} page(s): ${summary}`, results } };
  }

  await setEditStatus(
    generationId,
    gen.stage,
    'done',
    failed.length ? { errorMessage: `${failed.length} of ${results.length} page(s) failed to re-theme: ${failed.map((r) => r.slug).join(', ')}` } : {}
  );

  const { error: themeFlagError } = await supabase
    .from('landingpage_projects')
    .update({ has_unpublished_edits: true })
    .eq('id', gen.project_id);
  if (themeFlagError) console.error('Supabase update to landingpage_projects (has_unpublished_edits) failed:', themeFlagError);

  // Flat theme price, charged in full once at least one page re-rendered —
  // same "partial success still counts" convention as the content-edit
  // branch below, never scaled by how many pages actually succeeded.
  await useCredits(creditHandle);

  return { status: 200, body: { ok: true, results, themeEdit: true } };
}

// Shared by POST /:id/edit/scope (below) and the multi-page branch of
// POST /:id/edit (further below) — resolves plan.pages (with the same
// single-page fallback) into the scope resolver's actual slug list. Kept as
// one function so the two callers can never diverge in how they build
// resolveEditScope()'s input — same "one shared function, not two
// maintained call sites" principle this file's own setEditStatus()/
// editOnePage() already follow. Never catches resolveEditScope()'s own
// errors (it doesn't throw for a model-response problem — see its own
// comment — only for a setup/argument bug), so callers keep their existing
// try/catch around this exactly as before.
async function resolveScopeSlugs(plan, instruction, usageContext = {}) {
  const scopePages = Array.isArray(plan?.pages) && plan.pages.length ? plan.pages : [{ slug: '/', title: 'Home', navLabel: 'Home' }];
  const scopedSlugs = await resolveEditScope({ instruction, pages: scopePages }, genConfig, usageContext);
  return { scopePages, scopedSlugs };
}

router.get('/', async (req, res) => {
  const limit = Number(req.query.limit) || 20;
  const { data, error } = await supabase
    .from('landingpage_generations')
    .select('id, project_id, stage, stage_status, created_at')
    .eq('user_id', req.user.id)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) {
    console.error('Supabase select from landingpage_generations failed:', error);
    return res.status(500).json({ error: error.message, supabaseError: error.message });
  }
  res.json(data);
});

router.get('/:id', async (req, res) => {
  const { data, error } = await supabase
    .from('landingpage_generations')
    .select('*')
    .eq('id', req.params.id)
    .eq('user_id', req.user.id)
    .single();
  if (error || !data) {
    return res.status(404).json({ error: 'generation not found' });
  }
  let githubRepo = null;
  let liveUrl = null;
  let hasUnpublishedEdits = false;
  if (data.project_id) {
    const { data: proj } = await supabase
      .from('landingpage_projects')
      .select('github_repo, live_url')
      .eq('id', data.project_id)
      .single();
    githubRepo = proj?.github_repo || null;
    liveUrl = proj?.live_url || null;

    // Queried separately from github_repo/live_url above, deliberately —
    // this is a genuinely new column (supabase/schema.sql) that may not
    // have been migrated into the real database yet. Supabase fails an
    // ENTIRE select() if even one requested column doesn't exist — a real,
    // previously-documented incident in THIS EXACT handler (CLAUDE.md's
    // "Resolved incident" note on githubRepo/liveUrl once silently
    // breaking this same way). Splitting the query means a not-yet-run
    // migration can only degrade this one flag to false; it can never
    // take github_repo/live_url down with it again.
    const { data: editFlagRow } = await supabase
      .from('landingpage_projects')
      .select('has_unpublished_edits')
      .eq('id', data.project_id)
      .single();
    hasUnpublishedEdits = Boolean(editFlagRow?.has_unpublished_edits);
  }

  // Drives the "Replace logo" button's enabled/disabled state (ProjectDetail.jsx)
  // — true only for a project whose shared-chrome.json was built under the
  // new placeholder scheme (chromeSupportsLogoReplace(), htmlAgent.js). Every
  // pre-existing project (no placeholder) gets false here, same as a project
  // with no shared-chrome.json at all — POST /:id/logo re-checks this exact
  // same condition server-side regardless, this is purely so the UI doesn't
  // need to guess or attempt the call just to find out.
  let logoReplaceSupported = false;
  if (data.project_id) {
    try {
      const stored = JSON.parse(await fs.readFile(path.join(genConfig.runDir(data.project_id), 'shared-chrome.json'), 'utf8'));
      logoReplaceSupported = chromeSupportsLogoReplace(stored);
    } catch {
      logoReplaceSupported = false;
    }
  }

  // Non-admins get `stage`/`stage_status`/`liveUrl`/timestamps only — enough
  // to drive the friendly SimpleStatus view — never repo names, replId/
  // replUrl, validation internals, or raw bridge/deploy payloads. This is
  // enforced here, not just by what the frontend chooses to render, so a
  // curious user opening devtools' Network tab can't see it either. Fields
  // set to `undefined` are dropped entirely by JSON.stringify.
  const admin = isAdminUser(req.user.id);
  res.json({
    stage: data.stage,
    stage_status: data.stage_status,
    // Friendly HTML-gen sub-stage text (e.g. "Writing page content
    // (/services)") — deliberately NOT gated behind `admin` like every field
    // below it. It's plain, non-technical progress text (never a repo name,
    // id, or raw error), safe for every user to see, and is exactly what
    // lets a regular user's SimpleStatus view show real movement instead of
    // one frozen "Building" phase. Always null for a Replit-path row (that
    // path never writes this column) and null once the HTML-gen pipeline
    // itself moves past site_building (see generate.js's runHtmlGenBuild()).
    subStage: data.sub_stage || null,
    // Same non-sensitive treatment as subStage above, and the same signal
    // /resume and /publish both use server-side (an HTML-gen row never
    // calls the MCP bridge, so bridge_response is never set for it) — lets
    // the frontend tell HTML-gen and Replit-path projects apart even for a
    // non-admin caller, e.g. to gate the Publish/Re-publish button so it
    // only ever shows for a project that actually has a publish step at
    // all (the Replit path deploys automatically and has no such button).
    isHtmlGen: !data.bridge_response,
    // Same non-sensitive treatment as subStage/isHtmlGen above — drives
    // ProjectDetail.jsx's preview-vs-live source logic (an already-live
    // project with a pending, not-yet-published edit must show the
    // preview, not the stale live site) and the "unpublished changes"
    // indicator. See supabase/schema.sql's own comment on this column for
    // why nothing existing could answer this question.
    hasUnpublishedEdits,
    logoReplaceSupported,
    // Same non-sensitive treatment again — unresolved content-fabrication/
    // quality warnings from the HTML-gen content pipeline (server/gen/
    // generateSite.js + contentAgent.js's validatePageContent(), see
    // supabase/schema.sql's own comment on this column). This is plain,
    // actionable, non-technical "spot-check this section" guidance for the
    // exact person who needs it — the user reviewing their own preview
    // before publishing — not an internal pipeline detail, so it's never
    // gated behind admin either. Read via this handler's own `select('*')`
    // above (not an explicit column list), so a not-yet-migrated column
    // simply reads back undefined here rather than risking the same
    // whole-query failure the split hasUnpublishedEdits lookup above exists
    // to avoid.
    contentWarnings: data.content_warnings || null,
    // Plain-language failure explanation + what the user can do about it,
    // safe for everyone (see describeFailure()). Admins still also get the
    // raw `error` below.
    failure: describeFailure(data),
    error: admin ? data.error_message : undefined,
    replId: admin ? getStructuredContent(data.bridge_response)?.replId || null : undefined,
    replUrl: admin ? getStructuredContent(data.bridge_response)?.replUrl || null : undefined,
    imageManifest: admin ? data.image_manifest || null : undefined,
    generatedImages: admin ? data.generated_images || null : undefined,
    githubRepo: admin ? githubRepo : undefined,
    validationResult: admin ? data.validation_result || null : undefined,
    liveUrl,
    projectId: data.project_id || null,
    createdAt: data.created_at,
    updatedAt: data.updated_at,
    bridgeResponse: admin ? data.bridge_response || null : undefined,
    deployResult: admin ? data.deploy_result || null : undefined,
  });
});

router.post('/:id/complete', async (req, res) => {
  const generationId = req.params.id;

  const { data, error } = await supabase
    .from('landingpage_generations')
    .select('bridge_response, mode')
    .eq('id', generationId)
    .eq('user_id', req.user.id)
    .single();
  if (error || !data) {
    return res.status(404).json({ error: 'generation not found' });
  }

  cancelBuildPoll(generationId);

  const replId = getStructuredContent(data?.bridge_response)?.replId;
  if (!replId) {
    // Surfaced as a failed stage rather than silently doing nothing — a
    // missing replId used to mean the button did nothing with zero
    // indication why, which read as a stall identical to a stuck poll.
    await setStage(
      generationId,
      'site_building',
      'failed',
      'Could not determine replId for this generation — cannot continue the pipeline'
    );
    return res.json({ ok: true });
  }

  // Fire-and-forget: the downstream chain can take minutes (images, GitHub
  // push polling, deploy), and this button's response shouldn't wait on it.
  // skipImages keeps this manual path consistent with the automatic poller
  // (buildPoller.js) — an update-mode generation never touches
  // image-manifest.json, so there's nothing to regenerate here either.
  completeBuildAndContinue(generationId, replId, data.mode === 'update').catch((err) =>
    console.error(`completeBuildAndContinue failed for generation ${generationId}:`, err)
  );

  res.json({ ok: true });
});

// Publish (HTML-gen only) — the user-triggered action that turns a
// preview_ready generation (server/lib/stages.js) into a real, deployed
// site. Calls the exact same pushHtmlSiteAndContinue() (server/lib/
// htmlSitePush.js) the resume-from-github_sync case below already uses —
// never reimplemented, so this endpoint and /resume can never drift apart
// on what "push and continue" actually means.
//
// Also doubles as the re-publish path once a site is already live (a
// future "edit" step regenerates the same run directory in place, then
// this same endpoint pushes the update) — pushHtmlSiteAndContinue() needs
// no special-casing for that: it unconditionally resets `stage` back to
// github_sync and walks the chain again regardless of the row's current
// stage, and ensureRepo()/commitFilesToRepo() already treat an
// already-existing, already-populated repo as their normal path (a
// 422 on repo-create just means "already exists, carry on"; the
// auto_init/empty-repo handling only ever matters for the very first push
// on a brand-new repo — see CLAUDE.md's own history on that fix). Nothing
// in htmlSitePush.js, validate.js, or deploy.js needed to change for
// re-publish to work.
router.post('/:id/publish', async (req, res) => {
  const generationId = req.params.id;
  if (process.env.LOCAL_MODE === 'true') {
    return res.status(400).json({
      error: "Publishing isn't available on this server. Your site is built — you can keep previewing it.",
    });
  }
  const { data: gen, error } = await supabase
    .from('landingpage_generations')
    .select('*')
    .eq('id', generationId)
    .eq('user_id', req.user.id)
    .single();
  if (error || !gen) {
    return res.status(404).json({ error: 'generation not found' });
  }

  // Same HTML-vs-Replit signal as /resume below — an HTML-gen row never
  // calls the MCP bridge, so bridge_response is never set for it.
  const isHtmlGen = !gen.bridge_response;
  if (!isHtmlGen) {
    return res
      .status(400)
      .json({ error: 'Publish only applies to HTML-gen generations — the Replit path deploys automatically.' });
  }
  if (!gen.project_id) {
    return res.status(400).json({ error: 'This generation has no project_id — cannot publish' });
  }

  // Allow-list, not a blocklist — this is also what stops a double-fire
  // while the chain is already mid-flight (github_sync/validation/
  // deployment all sit outside this list while `running`, so a second
  // click before the frontend's own disabled-button state catches up is
  // rejected here too, not just relied on client-side).
  // A FAILED publish (any stage of the push/deploy chain) is publishable
  // again too — the site files are still on disk (checked below), and
  // pushHtmlSiteAndContinue() restarts the chain from github_sync either
  // way. This is what lets a regular user recover with "Try publishing
  // again" instead of being stuck on a dead-end error.
  const publishable =
    (gen.stage === 'preview_ready' && gen.stage_status === 'done') ||
    (gen.stage === 'live' && gen.stage_status === 'done') ||
    (PUBLISH_STAGES.includes(gen.stage) && gen.stage_status === 'failed');
  if (!publishable) {
    return res.status(400).json({
      error: `Cannot publish from stage "${gen.stage}"/"${gen.stage_status}" — publish is only available once the site is ready to preview, or already live (to push an update).`,
    });
  }

  // Durability fix: the local run directory (server/gen/runs/<projectId>/)
  // is gitignored and ephemeral — it can be gone by the time a re-publish
  // happens, even for a project that's genuinely live right now (confirmed
  // for real against generation 3a1b1044/project globalsdo-2). Once a
  // project has been published at least once, GitHub is the durable source
  // of truth for its files — ensureSiteFilesOnDisk() (server/lib/
  // siteFiles.js) rehydrates from there when needed and is a zero-API-call
  // no-op when the directory is already present (the normal first-publish
  // case, right after generateSite() just wrote it).
  const { data: project } = await supabase
    .from('landingpage_projects')
    .select('github_repo, last_pushed_commit')
    .eq('id', gen.project_id)
    .single();
  const [org, repoName] = (project?.github_repo || '').split('/');
  let siteDir;
  try {
    siteDir = await ensureSiteFilesOnDisk({
      projectId: gen.project_id,
      org,
      repoName,
      ref: project?.last_pushed_commit || 'main',
    });
  } catch (err) {
    return res.status(502).json({ error: `Failed to rehydrate site files from GitHub: ${err.message}` });
  }

  // Same existence check as before this fix — flagged, not silently
  // regenerated, if there's truly nothing to recover (never published, or
  // rehydration itself found nothing).
  try {
    await fs.access(siteDir);
  } catch {
    return res.status(400).json({ error: `No generated site files found on disk at ${siteDir} — cannot publish.` });
  }

  // Cleared unconditionally the moment publish is TRIGGERED (whether this
  // is the very first publish or a re-publish — already false/null in the
  // first case, so that write is just a harmless no-op there), not once
  // it's confirmed live. If the push/deploy chain that follows happens to
  // fail partway, the previously-live site is unaffected (still exactly
  // what it was), so this only costs a rare, cosmetic "unpublished
  // changes" indicator disappearing slightly before it's strictly earned —
  // not a functional bug — in exchange for not needing to hook a success
  // callback into pushHtmlSiteAndContinue()'s own multi-stage chain
  // (validate.js/deploy.js), which this whole feature has deliberately
  // left untouched throughout.
  const { error: clearError } = await supabase
    .from('landingpage_projects')
    .update({ has_unpublished_edits: false })
    .eq('id', gen.project_id);
  if (clearError) console.error('Supabase update to landingpage_projects (has_unpublished_edits) failed:', clearError);

  // Fire-and-forget — the push/validate/deploy chain can take minutes; the
  // UI already polls GET /api/generations/:id for stage/status, same as
  // every other long-running trigger in this app.
  pushHtmlSiteAndContinue({ generationId, projectId: gen.project_id, siteDir }).catch((err) =>
    console.error(`Publish failed for generation ${generationId}:`, err)
  );

  res.json({ ok: true, publishedFrom: gen.stage });
});

// POST /:id/logo — "Replace logo" (studio project page). multipart body,
// field name 'logo'. Same validation as the New Project form's upload
// (server/routes/generate.js), now shared via lib/logo.js. HTML-gen only —
// a Replit-path project, or an HTML-gen one with no shared-chrome.json
// (predates the placeholder/injectSharedChrome() scheme in htmlAgent.js),
// gets a clear "not supported" 400 rather than a confusing failure deeper
// in the pipeline. No Claude call anywhere in this route: injectSharedChrome()
// resolves the real logo markup fresh on every call (see its own comment),
// so re-stamping every page with the new logo is pure, free, deterministic
// string work — the only paid step is the upload itself.
const logoUpload = multer({ storage: multer.memoryStorage() }).single('logo');
router.post('/:id/logo', logoUpload, async (req, res) => {
  const generationId = req.params.id;
  const file = req.file;
  if (!file) return res.status(400).json({ error: 'logo file is required' });
  const logoCheck = validateLogoFile(file);
  if (!logoCheck.ok) return res.status(400).json({ error: logoCheck.error });

  const { data: gen, error } = await supabase
    .from('landingpage_generations')
    .select('*')
    .eq('id', generationId)
    .eq('user_id', req.user.id)
    .single();
  if (error || !gen) {
    return res.status(404).json({ error: 'generation not found' });
  }

  const isHtmlGen = !gen.bridge_response;
  if (!isHtmlGen) {
    return res.status(400).json({ error: 'Replacing the logo only applies to HTML-gen generations.' });
  }
  if (!gen.project_id) {
    return res.status(400).json({ error: 'This generation has no project_id — cannot replace logo' });
  }

  const { data: project } = await supabase
    .from('landingpage_projects')
    .select('logo_url, company_name, github_repo, last_pushed_commit, ga_measurement_id')
    .eq('id', gen.project_id)
    .single();

  // Same durability fix as /:id/edit, /:id/publish above — the local run
  // directory is gitignored/ephemeral, GitHub is the durable source of
  // truth once a project has published at least once.
  const [org, repoName] = (project?.github_repo || '').split('/');
  let siteDir;
  try {
    siteDir = await ensureSiteFilesOnDisk({
      projectId: gen.project_id,
      org,
      repoName,
      ref: project?.last_pushed_commit || 'main',
    });
  } catch (err) {
    return res.status(502).json({ error: `Failed to rehydrate site files from GitHub: ${err.message}` });
  }

  const sharedChromePath = path.join(genConfig.runDir(gen.project_id), 'shared-chrome.json');
  let stored;
  try {
    stored = JSON.parse(await fs.readFile(sharedChromePath, 'utf8'));
  } catch (err) {
    return res.status(400).json({
      error: 'Replacing the logo is not available for this site.',
    });
  }
  // Gated on the SAME chromeSupportsLogoReplace() check GET /:id surfaces as
  // logoReplaceSupported (so the button is already disabled before this
  // ever fires) — re-checked here too, server-side, never trusting the
  // client alone. A chrome built before the placeholder scheme existed must
  // never be touched: no fallback injection, exactly as before this feature.
  if (!chromeSupportsLogoReplace(stored)) {
    return res.status(400).json({
      error: 'Replacing the logo is not available for this site.',
    });
  }

  // Reserved here — every "this request was always going to be rejected"
  // check above has already run, so a 400 for an unsupported chrome/
  // missing file is never charged. Logo replace makes no AI call at all
  // (pure Storage upload + deterministic re-stamp below) — its price is
  // flat and nominal, not cost recovery. requestId: a fresh UUID per
  // request — generationId is reused across every future logo replace
  // against this same generation, same reason as edit/theme above.
  const creditHandle = await reserveCredits({ userId: req.user.id, projectId: gen.project_id, generationId, action: 'logo', requestId: randomUUID() });

  const warnings = [];
  const uploadedUrl = await uploadLogo(file, gen.project_id, warnings);
  if (!uploadedUrl) {
    await returnCredits(creditHandle, { reason: warnings[0] || 'Logo upload failed' });
    return res.status(502).json({ error: warnings[0] || 'Logo upload failed' });
  }

  // Cache-busting: the storage path is stable (logos/<projectId>.<ext>,
  // upsert: true) so the SAME URL would otherwise keep pointing a browser's
  // or CDN's cache at the old file. If the extension changed (e.g.
  // PNG -> JPG), uploadLogo() wrote to a NEW path, orphaning the old one —
  // clean it up rather than leaving a stale, unreferenced file in Storage.
  const logoUrl = `${uploadedUrl}?v=${Date.now()}`;
  const oldExt = (project?.logo_url || '').match(/\/logos\/[^/?]+\.([a-z0-9]+)(?:\?|$)/i)?.[1]?.toLowerCase();
  const newExt = uploadedUrl.match(/\/logos\/[^/?]+\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
  if (oldExt && newExt && oldExt !== newExt) {
    const { error: removeError } = await supabase.storage.from('landingpage-images').remove([`logos/${gen.project_id}.${oldExt}`]);
    if (removeError) console.error(`Failed to remove old logo (ext changed ${oldExt}->${newExt}) for ${gen.project_id}:`, removeError.message);
  }

  const { error: logoUpdateError } = await supabase.from('landingpage_projects').update({ logo_url: logoUrl }).eq('id', gen.project_id);
  if (logoUpdateError) {
    console.error('Supabase update to landingpage_projects (logo_url) failed:', logoUpdateError);
    await returnCredits(creditHandle, { reason: logoUpdateError.message });
    return res.status(500).json({ error: `Logo uploaded but could not save it: ${logoUpdateError.message}` });
  }

  // Re-stamp every page on disk with the new logo — deterministic, no
  // Claude call (injectSharedChrome() resolves the real markup fresh every
  // time it's called; the stored navFragment/footerFragment themselves
  // never need to change).
  const chrome = { navFragment: stored.navFragment, footerFragment: stored.footerFragment };
  const companyName = project?.company_name || null;

  let htmlFiles;
  try {
    htmlFiles = (await fs.readdir(siteDir)).filter((f) => f.endsWith('.html'));
  } catch (err) {
    await returnCredits(creditHandle, { reason: err.message });
    return res.status(500).json({ error: `Logo saved, but could not list the site's pages to re-stamp: ${err.message}` });
  }

  const restampErrors = [];
  for (const fileName of htmlFiles) {
    const filePath = path.join(siteDir, fileName);
    try {
      const existingHtml = await fs.readFile(filePath, 'utf8');
      await fs.writeFile(filePath, injectSharedChrome(existingHtml, chrome, { logoUrl, companyName }), 'utf8');
    } catch (err) {
      restampErrors.push(`${fileName}: ${err.message}`);
    }
  }
  if (htmlFiles.length && restampErrors.length === htmlFiles.length) {
    await returnCredits(creditHandle, { reason: restampErrors.join('; ') });
    return res.status(500).json({ error: `Logo saved, but re-stamping every page failed: ${restampErrors.join('; ')}` });
  }

  // Keep partials/header.html + footer.html (the resolved logo markup is
  // baked into them, same as every page) in sync with the new logo.
  await writeSitePartials(siteDir, { chrome, logoUrl, companyName, gaId: project?.ga_measurement_id || null });

  // Same "normal deploy path" as POST /:id/publish above, reused directly —
  // so the redirectTo/noindex logic in server/lib/deploy.js still applies
  // exactly as it would for any other deploy.
  await supabase.from('landingpage_projects').update({ has_unpublished_edits: false }).eq('id', gen.project_id);
  pushHtmlSiteAndContinue({ generationId, projectId: gen.project_id, siteDir }).catch((err) =>
    console.error(`Logo replace: publish failed for generation ${generationId}:`, err)
  );

  await useCredits(creditHandle);

  res.json({
    ok: true,
    logoUrl,
    pagesRestamped: htmlFiles.length - restampErrors.length,
    warnings: restampErrors.length ? restampErrors : undefined,
  });
});

// Cheap scope-preview companion to POST /:id/edit below — resolves WHICH
// page(s) a free-text instruction would apply to WITHOUT editing anything,
// so the UI can show a real confirmation ("this will update N pages: ...")
// before spending the real per-page edit cost, which the investigation
// behind this feature confirmed is roughly one full page (re)generation per
// resolved page — not something to run blind on a "change the colours
// everywhere" instruction. Same auth/ownership/isHtmlGen checks as
// /:id/edit; deliberately does NOT call ensureSiteFilesOnDisk() or touch
// html-site/ at all — no editHtmlPage() call, no file writes, no I/O beyond
// reading plan.json (same degrade-to-null-on-failure tolerance /:id/edit's
// own plan.json read already has, and the same resolveScopeSlugs() helper
// /:id/edit's own multi-page branch uses, unchanged — both callers can
// never resolve scope differently for the same inputs).
router.post('/:id/edit/scope', async (req, res) => {
  const generationId = req.params.id;
  const { instruction } = req.body || {};
  if (!instruction || typeof instruction !== 'string' || !instruction.trim()) {
    return res.status(400).json({ error: 'instruction is required' });
  }

  const { data: gen, error } = await supabase
    .from('landingpage_generations')
    .select('*')
    .eq('id', generationId)
    .eq('user_id', req.user.id)
    .single();
  if (error || !gen) {
    return res.status(404).json({ error: 'generation not found' });
  }

  // Same HTML-vs-Replit signal as /:id/edit itself.
  const isHtmlGen = !gen.bridge_response;
  if (!isHtmlGen) {
    return res.status(400).json({ error: 'Editing only applies to HTML-gen generations.' });
  }
  if (!gen.project_id) {
    return res.status(400).json({ error: 'This generation has no project_id — cannot resolve scope' });
  }

  const usageContext = { userId: req.user.id, projectId: gen.project_id, generationId, action: 'edit' };

  let plan = null;
  try {
    plan = JSON.parse(await fs.readFile(path.join(genConfig.runDir(gen.project_id), 'plan.json'), 'utf8'));
  } catch (err) {
    console.error(`Failed to read plan.json for scope resolution on generation ${generationId}:`, err.message);
  }

  // Theme/palette/font edits are unconditionally site-wide — every real
  // page gets touched, never a subset — so when the same hybrid detection
  // POST /:id/edit itself uses says this instruction is a theme edit, skip
  // resolveScopeSlugs()/resolveEditScope() (a content-specific concept)
  // entirely and report every real page directly. Same { slug, title,
  // navLabel } response shape the existing frontend confirmation UI
  // already expects, so it needs no changes to correctly show "This will
  // update N pages…" for a theme edit too.
  if (mightBeThemeEdit(instruction)) {
    let themeEdit = { isThemeEdit: false };
    try {
      themeEdit = await resolveThemeEdit(instruction, genConfig, usageContext);
    } catch (err) {
      console.error(`[theme-edit] scope-preview classification failed for generation ${generationId}: ${err.message}`);
    }
    if (themeEdit.isThemeEdit) {
      const allPages = Array.isArray(plan?.pages) && plan.pages.length ? plan.pages : [{ slug: '/', title: 'Home', navLabel: 'Home' }];
      return res.json({ pages: allPages.map((p) => ({ slug: p.slug, title: p.title || p.slug, navLabel: p.navLabel || p.title || p.slug })) });
    }
  }

  let scopePages;
  let scopedSlugs;
  try {
    ({ scopePages, scopedSlugs } = await resolveScopeSlugs(plan, instruction, usageContext));
  } catch (err) {
    return res.status(502).json({ error: `Could not determine which page(s) this applies to: ${err.message}` });
  }

  const bySlug = new Map(scopePages.map((p) => [p.slug, p]));
  const pages = scopedSlugs.map((slug) => {
    const match = bySlug.get(slug);
    return { slug, title: match?.title || slug, navLabel: match?.navLabel || match?.title || slug };
  });

  res.json({ pages });
});

// Prompt-based section editing (HTML-gen only) — "Option 3" per the
// feasibility audit: sends the whole current page as ground truth plus a
// scoped instruction, gets the whole page back with only the requested
// change applied (editHtmlPage(), server/gen/htmlAgent.js — a sibling of
// buildHtmlPage(), see that file's own comment for why sibling over
// extend). Works both before publish (edits the preview files a user is
// still previewing) and after (edits the same on-disk files; the change
// only reaches the live site once the user hits Re-publish, POST
// /:id/publish above — this endpoint never pushes/deploys anything itself).
// Deliberately synchronous — awaited, not fire-and-forget — this is ONE
// Claude call (seconds, not the multi-minute push/validate/deploy chain),
// so the caller just awaits the response and reloads the preview iframe.
router.post('/:id/edit', async (req, res) => {
  const generationId = req.params.id;
  const { page, instruction } = req.body || {};
  if (!instruction || typeof instruction !== 'string' || !instruction.trim()) {
    return res.status(400).json({ error: 'instruction is required' });
  }

  const { data: gen, error } = await supabase
    .from('landingpage_generations')
    .select('*')
    .eq('id', generationId)
    .eq('user_id', req.user.id)
    .single();
  if (error || !gen) {
    return res.status(404).json({ error: 'generation not found' });
  }

  // Same HTML-vs-Replit signal as /publish and /resume above.
  const isHtmlGen = !gen.bridge_response;
  if (!isHtmlGen) {
    return res.status(400).json({ error: 'Editing only applies to HTML-gen generations.' });
  }
  if (!gen.project_id) {
    return res.status(400).json({ error: 'This generation has no project_id — cannot edit' });
  }

  const usageContext = { userId: req.user.id, projectId: gen.project_id, generationId, action: 'edit' };

  const { data: project } = await supabase
    .from('landingpage_projects')
    .select('logo_url, company_name, github_repo, last_pushed_commit, ga_measurement_id')
    .eq('id', gen.project_id)
    .single();

  // Durability fix: rehydrate runs/<projectId>/html-site/ from GitHub
  // first if the local run directory is gone — see the identical comment
  // in POST /:id/publish above (this is the exact same fix, applied here
  // too since editing needs the real on-disk file just as much as
  // publishing needs the whole directory). A zero-API-call no-op when the
  // directory is already present.
  const [org, repoName] = (project?.github_repo || '').split('/');
  let siteDir;
  try {
    siteDir = await ensureSiteFilesOnDisk({
      projectId: gen.project_id,
      org,
      repoName,
      ref: project?.last_pushed_commit || 'main',
    });
  } catch (err) {
    return res.status(502).json({ error: `Failed to rehydrate site files from GitHub: ${err.message}` });
  }

  // plan.json is always written by generateSite() (server/gen/generateSite.js)
  // — the same brand-tokens/contact source the original page build used.
  // Missing/unreadable degrades to null rather than failing the whole edit:
  // resolveLockedTokens()/buildLogoBlock() (htmlAgent.js) already tolerate a
  // null/undefined plan, falling back to their own defaults. Hoisted above
  // the single-page/multi-page branch below — BOTH need it (the multi-page
  // branch also needs plan.pages for resolveEditScope()) — moved out of the
  // single-page branch's own body, where it used to sit inline; nothing
  // about how it's read or how failures degrade has changed.
  let plan = null;
  try {
    plan = JSON.parse(await fs.readFile(path.join(genConfig.runDir(gen.project_id), 'plan.json'), 'utf8'));
  } catch (err) {
    console.error(`Failed to read plan.json for edit on generation ${generationId}:`, err.message);
  }

  // Hoisted above the single-page/multi-page branch below for the same
  // reason `plan` is — BOTH branches must re-stamp the canonical chrome
  // after their own editHtmlPage() call(s), and both must use the exact
  // same loaded fragments to do it (never two separate reads that could
  // theoretically race a shared-chrome.json write elsewhere, however
  // unlikely — one read, reused).
  const chrome = await loadSharedChrome(gen.project_id);
  const heroStyle = await loadHeroStyle(gen.project_id);

  // ---- Theme/palette/font edit detection (additive). A cheap keyword
  // pre-check first — most edit instructions never mention any of these
  // words, so most edits never pay for the classifier call at all.
  // Deliberately biased toward isThemeEdit:false on any doubt — see
  // htmlAgent.js's resolveThemeEdit() and this file's applyThemeEdit() for
  // the full reasoning. ----
  let themeEdit = { isThemeEdit: false, mode: null, accent: null, accent2: null, headingFont: null, bodyFont: null };
  if (mightBeThemeEdit(instruction)) {
    try {
      themeEdit = await resolveThemeEdit(instruction, genConfig, usageContext);
    } catch (err) {
      console.error(`[theme-edit] classification failed for generation ${generationId}, falling through to content edit: ${err.message}`);
    }
  }

  if (themeEdit.isThemeEdit) {
    const { status, body } = await applyThemeEdit({ generationId, gen, project, plan, siteDir, themeEdit, heroStyle, usageContext });
    return res.status(status).json(body);
  }

  // Open-ended scope (Stage 1, backend only — see resolveEditScope() in
  // server/gen/htmlAgent.js): a non-empty `page` is the escape hatch, still
  // honored exactly as before even though the UI will stop sending one —
  // everything in this branch through its own res.json() below is
  // UNCHANGED from before this feature, including its three distinct
  // failure status codes (400 not-found, 502 edit-failed, 500 write-failed)
  // — only its FINAL success response is now wrapped in the same `results`
  // shape the new multi-page branch also returns, so a caller only ever has
  // to handle one response contract regardless of which branch actually ran.
  const trimmedPage = typeof page === 'string' ? page.trim() : '';

  if (trimmedPage) {
  const fileName = pageInputToFileName(page);
  const filePath = path.join(siteDir, fileName);

  let existingHtml;
  try {
    existingHtml = await fs.readFile(filePath, 'utf8');
  } catch {
    const available = await listAvailablePages(siteDir);
    return res.status(400).json({
      error: `Page "${page || 'Home'}" not found (looked for ${fileName}).${
        available.length ? ` Available pages: ${available.join(', ')}.` : ' No generated pages found on disk for this project — cannot edit.'
      }`,
    });
  }

  // Reserved here — after confirming the page actually exists (so a
  // request that was always going to 400 above is never charged), before
  // the paid editHtmlPage() call below. Single page = 1x the edit price,
  // always (never multiplied for this branch). requestId: a fresh UUID
  // per request — generationId is reused across every future edit against
  // this same generation, so without this every edit would collide on the
  // same idempotency key (see credits.js's own comment).
  const creditHandle = await reserveCredits({ userId: usageContext.userId, projectId: gen.project_id, generationId, action: 'edit', requestId: randomUUID() });

  // stage/stage_status handling: deliberately NOT "reuse preview_ready" as
  // literally suggested, and NOT a brand-new ordinal stage either — traced
  // through both and found each has a real problem. Reusing preview_ready
  // would overwrite `stage` while editing an ALREADY-LIVE project, and
  // stageDisplayStatus()'s purely-positional done/pending logic (client/
  // src/hooks/useGenerationProgress.js) would then show github_sync/
  // validation/deployment/live as "pending" again (their index sits after
  // preview_ready's) — a real, user-visible false regression for a site
  // that's still fully live and unaffected; SimpleStatus's friendly-phase
  // mapping would drop from "Live!" back to "Almost ready" for the same
  // reason. A new ordinal stage has the identical problem in the mirror
  // direction — no single fixed position in a LINEAR stage list is ever
  // correct for a repeatable side-action that can happen at multiple
  // different points along that line. Instead: `stage` passes through
  // COMPLETELY UNCHANGED (still preview_ready, or still live, whichever it
  // already was) and only `stage_status` toggles — 'running' while the
  // edit is in flight, 'done'/'failed' after. This correctly drives `busy`
  // (via isPipelineFinished) to disable Make Changes/Publish/Re-publish
  // during the edit, and reuses the EXISTING StageTracker/SimpleStatus
  // sub_stage rendering (built in an earlier step) to show "Applying your
  // changes…" — all without ever making an already-true "done"/"live" fact
  // look false, even briefly.
  await setEditStatus(generationId, gen.stage, 'running', { subStage: 'Applying your changes…' });

  let result;
  try {
    result = await editHtmlPage({
      existingHtml,
      editInstruction: instruction,
      plan,
      projectId: gen.project_id,
      logoUrl: project?.logo_url || null,
      config: genConfig,
      usageContext,
    });
  } catch (err) {
    await setEditStatus(generationId, gen.stage, 'failed', { errorMessage: err.message });
    await returnCredits(creditHandle, { reason: err.message });
    return res.status(502).json({ error: `Edit failed: ${err.message}` });
  }

  if (!result.ok) {
    await setEditStatus(generationId, gen.stage, 'failed', { errorMessage: result.error });
    await returnCredits(creditHandle, { reason: result.error });
    return res.status(502).json({ error: `Edit failed: ${result.error}` });
  }

  // Same unconditional re-stamp as editOnePage()'s own — see that
  // function's comment for why this is always safe to call, never a
  // duplicate-chrome risk.
  const finalHtml = chrome ? injectSharedChrome(result.htmlSource, chrome, { logoUrl: project?.logo_url || null, companyName: project?.company_name || null }) : result.htmlSource;
  const finalHtmlWithReset = injectBaseStyleReset(finalHtml);
  const finalHtmlWithHero = injectHeroLock(finalHtmlWithReset, fileName === 'index.html' ? null : heroStyle);
  const finalHtmlWithSplitBand = injectSplitBandFix(finalHtmlWithHero);
  const finalHtmlWithAnalytics = injectAnalyticsSnippet(finalHtmlWithSplitBand, project?.ga_measurement_id || null);

  try {
    await fs.writeFile(filePath, finalHtmlWithAnalytics, 'utf8');
  } catch (err) {
    await setEditStatus(generationId, gen.stage, 'failed', { errorMessage: `Edit succeeded but writing the file back failed: ${err.message}` });
    await returnCredits(creditHandle, { reason: `write failed: ${err.message}` });
    return res.status(500).json({ error: `Edit succeeded but could not save it: ${err.message}` });
  }

  // Keep partials/*.html in sync — chrome/logo/GA didn't necessarily
  // change from this one edit, but this is cheap and keeps the client
  // repo's visible source of truth from ever silently drifting behind it.
  await writeSitePartials(siteDir, { chrome, logoUrl: project?.logo_url || null, companyName: project?.company_name || null, gaId: project?.ga_measurement_id || null });

  await setEditStatus(generationId, gen.stage, 'done');

  // Marks this project's live site (if any) as out of sync with what's now
  // on disk — see supabase/schema.sql's own comment on this column. Set
  // unconditionally: even if this project has never been published yet,
  // this is a harmless, inert true (nothing reads it as meaningful until
  // liveUrl also exists — ProjectDetail.jsx's preview-vs-live logic).
  const { error: flagError } = await supabase
    .from('landingpage_projects')
    .update({ has_unpublished_edits: true })
    .eq('id', gen.project_id);
  if (flagError) console.error('Supabase update to landingpage_projects (has_unpublished_edits) failed:', flagError);

  await useCredits(creditHandle);

  res.json({ ok: true, results: [{ slug: trimmedPage, fileName, ok: true }] });
  return;
  }

  // ---- No page named — resolve scope from the instruction itself, then
  // edit every resolved page in turn. New territory with no prior contract
  // to preserve, so failures are aggregated across the whole batch rather
  // than mirroring the single-page branch's three distinct status codes —
  // same "one bad item never aborts the batch" convention this codebase's
  // other multi-item loops already use (e.g. server/pseo/pseoRoutes.js's
  // POST /publish-batch). ----
  await setEditStatus(generationId, gen.stage, 'running', { subStage: 'Figuring out which pages to change…' });

  let scopedSlugs;
  try {
    ({ scopedSlugs } = await resolveScopeSlugs(plan, instruction, usageContext));
  } catch (err) {
    // Only a setup/argument bug (missing config, no instruction) reaches
    // here — resolveEditScope() itself never throws for a model-response
    // problem, see its own comment.
    await setEditStatus(generationId, gen.stage, 'failed', { errorMessage: `Could not determine which page(s) to edit: ${err.message}` });
    return res.status(502).json({ error: `Could not determine which page(s) to edit: ${err.message}` });
  }

  await setEditStatus(generationId, gen.stage, 'running', { subStage: `Applying your changes to ${scopedSlugs.length} page(s)…` });

  // Reserved here — scope is now known, before the per-page edit loop
  // below (the paid work). Provisional: pages = every resolved slug;
  // settled down to however many actually succeeded once the loop finishes.
  // requestId: a fresh UUID per request, same reason as the single-page
  // branch above — generationId alone is reused across every future edit.
  const creditHandle = await reserveCredits({ userId: usageContext.userId, projectId: gen.project_id, generationId, action: 'edit', pages: scopedSlugs.length, requestId: randomUUID() });

  const results = [];
  for (const slug of scopedSlugs) {
    const fileName = pageInputToFileName(slug);
    results.push(
      await editOnePage({ siteDir, slug, fileName, instruction, plan, projectId: gen.project_id, logoUrl: project?.logo_url || null, companyName: project?.company_name || null, gaId: project?.ga_measurement_id || null, config: genConfig, chrome, heroStyle, usageContext })
    );
  }

  // One partials/ write for the whole batch, not per page — chrome/logo/GA
  // are site-wide, not per-page values.
  await writeSitePartials(siteDir, { chrome, logoUrl: project?.logo_url || null, companyName: project?.company_name || null, gaId: project?.ga_measurement_id || null });

  const succeeded = results.filter((r) => r.ok);
  const failed = results.filter((r) => !r.ok);

  if (!succeeded.length) {
    const summary = failed.map((r) => `${r.slug}: ${r.error}`).join('; ');
    await setEditStatus(generationId, gen.stage, 'failed', { errorMessage: summary });
    await returnCredits(creditHandle, { reason: summary });
    return res.status(502).json({ error: `Edit failed for all ${failed.length} page(s): ${summary}`, results });
  }

  // Partial failure still counts as an overall 'done' — most pages got the
  // change, which is a real, useful outcome, not a failure to hide behind a
  // 5xx; the specific failures are visible both in error_message (for
  // StageTracker/SimpleStatus) and in the results[] array itself.
  await setEditStatus(
    generationId,
    gen.stage,
    'done',
    failed.length ? { errorMessage: `${failed.length} of ${results.length} page(s) failed: ${failed.map((r) => r.slug).join(', ')}` } : {}
  );

  const { error: multiFlagError } = await supabase
    .from('landingpage_projects')
    .update({ has_unpublished_edits: true })
    .eq('id', gen.project_id);
  if (multiFlagError) console.error('Supabase update to landingpage_projects (has_unpublished_edits) failed:', multiFlagError);

  // Settle for the pages that ACTUALLY succeeded, not every page resolved
  // into scope above — e.g. 3 of 5 pages edited = charged for 3.
  await useCredits(creditHandle, { finalPages: succeeded.length, finalCredits: creditsForPages(creditHandle, succeeded.length) });

  res.json({ ok: true, results });
});

// Re-triggers the pipeline continuation from whatever stage a generation is
// currently stuck on, without regenerating from scratch (which re-spends
// Replit credits). Only meaningful once a Replit build exists — scraping/
// prompt_compilation happen inline in POST /api/generate itself, before any
// bridge call, so there's nothing on Replit's side yet to resume.
router.post('/:id/resume', async (req, res) => {
  const generationId = req.params.id;
  const { data: gen, error } = await supabase
    .from('landingpage_generations')
    .select('*')
    .eq('id', generationId)
    .eq('user_id', req.user.id)
    .single();
  if (error || !gen) {
    return res.status(404).json({ error: 'generation not found' });
  }

  // ?from=<stage> rewinds the row to an earlier stage before dispatching —
  // e.g. a generation already past `validation` and stuck at `deployment`
  // can be sent back through validation's app-dir re-scoring without
  // hand-editing Supabase. Omit it (default) to resume from wherever the
  // row currently sits, unchanged behavior.
  const from = req.query.from;
  if (from !== undefined && !STAGES.includes(from)) {
    return res.status(400).json({ error: `Unknown stage "${from}" for ?from=` });
  }
  const stage = from || gen.stage;
  if (from && from !== gen.stage) {
    await setStage(generationId, from, 'running');
  }

  if (!stage || stage === 'scraping' || stage === 'prompt_compilation') {
    return res.status(400).json({
      error: `Cannot resume from stage "${stage || 'none'}" — no Replit build has started yet for this generation. Submit a new generation instead.`,
    });
  }

  // HTML-vs-Replit signal: an HTML-gen generation (server/gen, behind
  // USE_HTML_GEN — see generate.js's runHtmlGenBuild()) never calls the MCP
  // bridge at all, so bridge_response is never set for it — not at insert
  // time, and no later write sets it either (unlike the Replit path, which
  // always writes bridge_response — even {ok:false, data:{error:...}} on a
  // failed bridge call — in its own final landingpage_generations update before
  // responding). By the time a generation can reach this route at all, every
  // Replit-path row has therefore already had bridge_response written, so
  // "no bridge_response" reliably means "this is an HTML-gen row" for any
  // generation whose stage is site_building or later — earlier stages
  // (scraping/prompt_compilation) are already rejected above. repl_id being
  // null is NOT used as the primary signal on its own: a rare historical
  // edge case (CLAUDE.md §5/§11's ".result-wrapper" incident) could in
  // theory leave a genuine Replit-path project row with repl_id: null too.
  const isHtmlGen = !gen.bridge_response;

  let replId = null;
  if (!isHtmlGen) {
    replId = getStructuredContent(gen.bridge_response)?.replId;
    if (!replId) {
      return res.status(400).json({ error: 'Could not determine replId for this generation — cannot resume' });
    }
  }

  let project = null;
  if (gen.project_id) {
    const { data: proj } = await supabase
      .from('landingpage_projects')
      .select('github_repo, last_pushed_commit')
      .eq('id', gen.project_id)
      .single();
    project = proj;
  }

  let resumeFn;

  if (isHtmlGen) {
    // HTML-gen generator-agnostic downstream chain — same stages as the
    // Replit path from github_sync onward (validation/image_verification/
    // deployment/live all run inside runValidation() itself), but every
    // validation/deployment call here must carry { static: true } — a
    // pushed static-HTML site has no Vite monorepo to locate and no build
    // step to check for; omitting this flag is exactly the bug this resume
    // path is fixing (see CLAUDE.md's own audit note on this).
    switch (stage) {
      case 'replit_building':
      case 'site_building': {
        if (gen.stage_status === 'done') {
          // generateSite() already returned ok:true and wrote every page
          // (see generateSite.js's own pagesBuilt gate — the only way this
          // stage_status could ever be 'done') — the process died one
          // setStage() call short of preview_ready (between generate.js:490
          // and :499). Free, correct recovery: confirm the files are still
          // really on disk, then just advance the stage — no regeneration.
          if (!gen.project_id) {
            return res.status(400).json({ error: 'This generation has no project_id — cannot resume' });
          }
          try {
            await fs.access(path.join(genConfig.runDir(gen.project_id), 'html-site', 'index.html'));
          } catch {
            return res.status(400).json({
              error: 'Cannot resume "site_building" — the site finished generating but its files are no longer on disk. Submit a new generation instead.',
            });
          }
          await setStage(generationId, 'preview_ready', 'done');
          return res.json({ ok: true, resumedFrom: stage, htmlGen: true, advancedTo: 'preview_ready' });
        }
        // stage_status === 'running' (or anything else) — HTML-gen has no
        // async external build to poll — generateSite() and the downstream
        // push already run synchronously inside one fire-and-forget call
        // (runHtmlGenBuild()). A generation genuinely stuck 'running' here
        // means the server died mid-generateSite() call — the only way to
        // resume is to run generateSite() again from scratch, which
        // necessarily re-spends real Claude/Gemini credits (the compiled
        // COMPANY_DATA text isn't persisted anywhere for this path — see
        // CLAUDE.md's own trace). Deliberately NOT done automatically; same
        // "never silently regenerate" principle as the
        // scraping/prompt_compilation rejection above.
        return res.status(400).json({
          error:
            'Cannot resume "site_building" for an HTML-gen generation — the site was never finished generating, and resuming would require regenerating it from scratch (real Claude/Gemini cost). Submit a new generation instead.',
        });
      }
      case 'image_manifest':
      case 'image_generation':
      case 'image_injection':
        // These are Replit-only stages (server/lib/buildPoller.js /
        // imagePipeline.js) — the HTML-gen pipeline generates and writes its
        // own images directly into html-site/assets/ inside generateSite()
        // itself, before anything is ever pushed, so a generation actually
        // stuck at one of these stage names could not really be HTML-gen in
        // the first place.
        return res.status(400).json({
          error: `Stage "${stage}" does not apply to HTML-gen generations (no separate image-manifest step) — cannot resume from here.`,
        });
      case 'github_sync': {
        // The one case this fix specifically targets: re-collect whatever
        // generateSite() already wrote to disk and re-enter the same push
        // + validate/deploy chain generate.js's own fresh-build path uses
        // (server/lib/htmlSitePush.js — shared, not reimplemented).
        if (!gen.project_id) {
          return res.status(400).json({ error: 'This generation has no project_id — cannot resume' });
        }
        const siteDir = path.join(genConfig.runDir(gen.project_id), 'html-site');
        try {
          await fs.access(siteDir);
        } catch {
          // Flagged, not silently regenerated — the run directory not
          // existing means this generation's site files are gone (e.g. never
          // written, or removed since), and re-collecting from disk is
          // impossible. Resuming from here would require a full
          // regeneration, which this route deliberately never does on its
          // own.
          return res.status(400).json({
            error: `Cannot resume "github_sync" — no generated site files found on disk at ${siteDir}. The site must be regenerated from scratch to resume (not done automatically here).`,
          });
        }
        resumeFn = () => pushHtmlSiteAndContinue({ generationId, projectId: gen.project_id, siteDir });
        break;
      }
      case 'validation': {
        if (!project?.github_repo || !project?.last_pushed_commit) {
          return res.status(400).json({ error: 'Missing github_repo/last_pushed_commit — resume github_sync first' });
        }
        const slashIdx = project.github_repo.indexOf('/');
        const org = project.github_repo.slice(0, slashIdx);
        const repoName = project.github_repo.slice(slashIdx + 1);
        resumeFn = () =>
          runValidation(generationId, gen.project_id, org, repoName, project.last_pushed_commit, { static: true });
        break;
      }
      case 'image_verification':
        if (!project?.github_repo) {
          return res.status(400).json({ error: 'Missing github_repo — resume github_sync first' });
        }
        resumeFn = async () => {
          const result = await ensureImagesPresent(generationId);
          if (result.ok) {
            await runDeployment(generationId, gen.project_id, project.github_repo, { static: true });
          }
        };
        break;
      case 'deployment':
      case 'live':
        if (!project?.github_repo) {
          return res.status(400).json({ error: 'Missing github_repo — resume github_sync first' });
        }
        resumeFn = () => runDeployment(generationId, gen.project_id, project.github_repo, { static: true });
        break;
      default:
        return res.status(400).json({ error: `Unknown stage "${stage}"` });
    }
  } else {
    // Replit path — UNCHANGED from before this fix.
    switch (stage) {
      case 'replit_building':
      case 'site_building':
        // Same skipImages consistency as POST /:id/complete above — an
        // update-mode generation resumed from here shouldn't regenerate images.
        resumeFn = () => completeBuildAndContinue(generationId, replId, gen.mode === 'update');
        break;
      case 'image_manifest':
        resumeFn = () => storeImageManifest(generationId, replId);
        break;
      case 'image_generation':
      case 'image_injection':
        if (!gen.image_manifest) {
          return res.status(400).json({ error: 'No stored image manifest to resume image generation from' });
        }
        // Re-runs the whole manifest, including entries that already
        // succeeded last time — this is correct but not optimally cheap; see
        // CLAUDE.md §7 for the known limitation.
        resumeFn = () => generateAndInjectImages(generationId, replId, gen.image_manifest);
        break;
      case 'github_sync':
        resumeFn = () => runGithubSync(generationId, replId);
        break;
      case 'validation': {
        if (!project?.github_repo || !project?.last_pushed_commit) {
          return res.status(400).json({ error: 'Missing github_repo/last_pushed_commit — resume github_sync first' });
        }
        const slashIdx = project.github_repo.indexOf('/');
        const org = project.github_repo.slice(0, slashIdx);
        const repoName = project.github_repo.slice(slashIdx + 1);
        resumeFn = () => runValidation(generationId, gen.project_id, org, repoName, project.last_pushed_commit);
        break;
      }
      case 'image_verification':
        if (!project?.github_repo) {
          return res.status(400).json({ error: 'Missing github_repo — resume github_sync first' });
        }
        // Only continues on to deployment if verification actually passes (or
        // legitimately found nothing to verify) — same gate validate.js's own
        // continuation uses, so resuming from here can never skip straight to
        // deployment past a genuine image_verification failure.
        resumeFn = async () => {
          const result = await ensureImagesPresent(generationId);
          if (result.ok) {
            await runDeployment(generationId, gen.project_id, project.github_repo);
          }
        };
        break;
      case 'deployment':
      case 'live':
        if (!project?.github_repo) {
          return res.status(400).json({ error: 'Missing github_repo — resume github_sync first' });
        }
        resumeFn = () => runDeployment(generationId, gen.project_id, project.github_repo);
        break;
      default:
        return res.status(400).json({ error: `Unknown stage "${stage}"` });
    }
  }

  resumeFn().catch((err) => console.error(`Resume failed for generation ${generationId} at stage ${stage}:`, err));
  res.json({ ok: true, resumedFrom: stage, htmlGen: isHtmlGen });
});

export default router;
