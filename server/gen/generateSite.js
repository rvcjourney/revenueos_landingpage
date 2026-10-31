// The single end-to-end orchestrator for the HTML output pipeline —
// crawl -> company data -> plan -> content -> html -> images -> verify —
// as ONE importable function, so a future live-app caller (not yet wired;
// nothing outside server/gen imports this today) can drive the whole thing
// in-process instead of shelling out to seven separate CLI scripts.
//
// Reuses the EXACT SAME core agent functions run-crawl.js/run-plan.js/
// run-content.js/run-html.js/run-images.js already call — imported
// directly, never re-implemented — so this produces byte-for-byte the same
// runs/<name>/ output those scripts do today. Deliberately does NOT touch
// the Next.js-scaffold path (run-design.js/run-assemble.js/designAgent.js)
// — this pipeline only ever builds the SKILL.md-native HTML target.
//
// Every write lands under runs/<runName>/, same filenames/shapes the CLI
// scripts already use (crawl.json, company-data.json, intent.json,
// plan.json, content/<slug>.json, content.json, html-site/<slug>.html,
// html-manifest.json, html-raw-<slug>.md, html-image-results.json,
// html-image-verify.json) — a run produced by generateSite() and a run
// produced by the seven CLI scripts in sequence are indistinguishable on
// disk.

import path from 'node:path';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import config from './config.js';
import { crawlSite } from './crawler.js';
import { compileUserData } from './dataAgent.js';
import { planSite } from './plannerAgent.js';
import { writePageContent, validatePageContent } from './contentAgent.js';
import { buildHtmlPage, buildSharedChrome, injectSharedChrome, injectBaseStyleReset, extractSectionIds, buildSinglePageAnchorNav, extractHeroStyle, hasHeroSkeleton, injectHeroLock, buildHeroStructureRetryNote, injectSplitBandFix, writeSitePartials } from './htmlAgent.js';
import { generateImages } from './imageAgent.js';
import { verifyHtmlImages } from './run-html.js';

// ==== small helpers, duplicated from the CLI scripts on purpose ====
//
// slugToFileName/slugToHtmlFileName/buildSharedContext already exist,
// identically, in run-design.js, run-content.js, and run-html.js — each a
// small, independent copy, matching this codebase's own established
// "own file only if shared across MULTIPLE files, otherwise duplicate"
// threshold (CLAUDE.md §10; already the convention every one of those three
// files' own header comments cite for their copy). generateSite.js is a
// fourth consumer of the exact same few lines, so it gets its own copy too
// rather than reaching for a new shared-utils file nothing asked for.

function slugToFileName(slug) {
  if (slug === '/') return 'home';
  return slug.replace(/^\//, '').replace(/\//g, '-');
}

// '/' -> 'index.html', '/who-we-serve' -> 'who-we-serve.html' — SKILL.md's
// own native output shape (a flat directory of .html files plus assets/),
// same as run-html.js's own slugToHtmlFileName().
export function slugToHtmlFileName(slug) {
  if (slug === '/') return 'index.html';
  return `${slug.replace(/^\//, '').replace(/\//g, '-')}.html`;
}

const MAX_KEY_PHRASES = 8;
function buildSharedContext(plan, homeContent) {
  const nonOmitted = (homeContent?.sections || []).filter((s) => !s.omitted);
  const hero = nonOmitted.find((s) => s.type === 'hero') || nonOmitted[0];
  const keyPhrases = [...new Set(nonOmitted.map((s) => s.heading).filter(Boolean))].slice(0, MAX_KEY_PHRASES);
  return {
    siteName: plan?.siteName || '',
    tagline: hero?.heading || '',
    keyPhrases,
  };
}

function buildRevisionNotes(validation) {
  const parts = [];
  if (validation.grounding?.violations?.length) {
    parts.push(`Grounding violations to fix (remove them or ground them in COMPANY DATA): ${validation.grounding.violations.join('; ')}`);
  }
  if (validation.richness?.weakSections?.length) {
    parts.push(`Weak/thin sections to strengthen: ${validation.richness.weakSections.join('; ')}`);
  }
  if (validation.notes) parts.push(validation.notes);
  return parts.join('\n');
}

// For the unresolved-after-rewrite warning below (not the revision-notes
// prompt text above, which addresses the model) — leads with the actual
// grounding violations when there are any, since that's the case this
// warning exists for (a persisting fabricated stat/name/credential); falls
// back to richness notes only when grounding itself already passed and
// what's still failing is purely a quality issue, so the message never
// overclaims "fabrication" for what's really a stock-word/thin-section
// complaint.
function buildUnresolvedValidationDetail(validation) {
  const parts = [];
  if (validation.grounding?.violations?.length) {
    parts.push(...validation.grounding.violations);
  } else if (validation.richness?.weakSections?.length) {
    parts.push(...validation.richness.weakSections);
  }
  if (!parts.length && validation.notes) parts.push(validation.notes);
  return parts.length ? parts.join('; ') : 'flagged for revision but the validator gave no further detail';
}

// { preset, freeText } required by compileUserData()/intentSchema.js —
// generateSite() accepts either that exact shape or a bare preset string
// (run-generate.js's own --intent=<preset> flag has no separate freeText
// source, unlike run-crawl.js's intent.txt), and normalizes here so every
// downstream stage always sees the real object shape.
function normalizeIntent(intent) {
  if (typeof intent === 'string') return { preset: intent || 'other', freeText: '' };
  if (intent && typeof intent === 'object') {
    // siteType is passed through VERBATIM — including a garbage/typo'd
    // value — rather than defaulted or filtered here. validateIntent()
    // (intentSchema.js), called right after this by both
    // compileUserData() and planSite(), is the one place that enforces
    // 'single'/'multi'/undefined and throws loudly on anything else. An
    // absent siteType must reach that check as genuinely undefined, not
    // silently coerced to a default — this is what makes a caller that
    // never sends this field behave exactly as it did before this field
    // existed. Previously this line silently dropped any property other
    // than preset/freeText — the one bug that would have defeated the
    // whole feature.
    return { preset: intent.preset || 'other', freeText: intent.freeText || '', siteType: intent.siteType };
  }
  return { preset: 'other', freeText: '' };
}

async function reportProgress(onProgress, stage, detail) {
  if (typeof onProgress === 'function') {
    await onProgress(stage, detail);
  } else {
    console.log(`[gen:${stage}]`, detail === undefined ? '' : detail);
  }
}

// Home ("/") always ordered first — every later page's sharedContext (for
// content) and shared brand tokens (for html, though those are resolved
// deterministically from plan.brand, not from sharedContext — see
// htmlAgent.js) depend on it. Same ordering rule run-content.js/
// run-design.js/run-html.js's own CLI loops already apply.
function orderPages(pages) {
  const home = pages.find((p) => p.slug === '/');
  const rest = pages.filter((p) => p.slug !== '/');
  return home ? [home, ...rest] : pages;
}

// { runName, projectId, intent, websiteUrl, userData, config, onProgress,
//   skip }.
//
// `skip` — { crawl, plan, content, images }, all optional booleans (default
// falsy) — reuses an already-written artifact from a PRIOR run instead of
// re-generating it, so testing the orchestration itself doesn't re-spend
// Claude on stages that already produced good output. Each stage checks its
// own flag independently EXCEPT skip.crawl, which governs stage 1 AND
// stage 2 together (see the stage-1/2 block below for why): a skipped stage
// loads its existing runs/<runName>/ artifact straight off disk; a missing
// artifact for a skipped stage is a clear, immediate FATAL abort (the exact
// "--skip-X given but Y not found" message this was asked for), never a
// silent fall-through into regenerating it anyway — that would defeat the
// whole point of asking to skip it.
//
// Two distinct return shapes, both documented in-line at their own return
// statement below:
//   - a FATAL early-abort: { ok: false, stage, error, runName } — only for
//     the three single-shot stages (crawl/company-data/plan) where a
//     failure leaves nothing for any later stage to work from, so the whole
//     call aborts immediately rather than pretending there's a partial site.
//   - a NORMAL completion (including a PARTIAL one, e.g. one page's content
//     or html generation failed but others succeeded): the full
//     { ok, runName, siteDir, pagesBuilt, imageReport, errors } shape.
//     `ok` here means "at least one page's HTML was actually written" —
//     matching this whole codebase's established "partial success over
//     total failure" convention (contentAgent.js's per-section degrade,
//     designAgent.js/htmlAgent.js's per-page resilience in the CLI loops
//     this function mirrors). Per-page failures inside the content/html
//     stages are collected into `errors`, never abort the run outright —
//     same resilience contract run-content.js/run-html.js's own CLI loops
//     already have; only images (step 6) are unconditionally non-fatal
//     regardless of how many succeed, per this task's own explicit rule.
// `pages` (optional) — an array of slugs (e.g. ['/', '/services']) to
// restrict the run to, for testing the orchestrator on a partial site
// without touching every page. When given, content/html/verify all operate
// ONLY on the matching plan.json pages — a --skip-content check (stage 4)
// then only requires content/<slug>.json for a REQUESTED page, not every
// page in the plan, since the loop it runs in never sees the others. A
// requested slug with no match in plan.json is a fatal error (same "don't
// silently do less than what was asked" principle as the --skip-X missing-
// artifact errors). content.json and html-manifest.json are MERGED with
// whatever's already on disk for pages NOT part of this run (same "retain
// entries for pages not part of this run" convention run-design.js/
// run-html.js's own CLI loops already use) — a partial run must never wipe
// out other pages' already-generated data just because this call didn't
// touch them.
//
// `logoUrl` (optional) — an already-hosted, absolute URL (Supabase Storage
// for an uploaded logo; the caller resolves that upload, this function never
// does) passed straight through to every page's buildHtmlPage() call
// unchanged. Not a file this pipeline pushes or manages itself — see
// htmlAgent.js's own handling for why it's rendered as a direct <img src>,
// never downloaded/treated as a local asset.
// 'dark'/'light' -> themselves; anything else ('warm', 'default', unset,
// update-mode's null) -> null, meaning "no override, auto-detect stays the
// default" — matching THEME_INSTRUCTIONS' own dark/light/warm/default shape
// in server/routes/generate.js, but only dark/light are canvas-mode
// preferences; warm is a palette mood that says nothing about light-vs-dark,
// so it must NOT silently force a mode.
function normalizeThemeOverride(theme) {
  return theme === 'dark' || theme === 'light' ? theme : null;
}

// Same validation htmlAgent.js's own isValidHexColor() applies before ever
// trusting an override — duplicated rather than imported (htmlAgent.js
// doesn't export it, and this is a one-line regex, well under CLAUDE.md
// §10's "own file only if shared across multiple files" threshold for
// pulling it into a shared module). A malformed value (not a plain
// #rrggbb) normalizes to null here too, so plan.brand.primaryOverride/
// secondaryOverride are NEVER anything other than a valid hex or null by
// the time htmlAgent.js reads them — validated at the earliest point it
// enters this pipeline, not trusted downstream.
function normalizeColorOverride(value) {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value.trim()) ? value.trim().toLowerCase() : null;
}

// A font NAME has no fixed format to validate against the way a hex color
// does — just a non-empty trimmed string, else null. Same validate-at-entry
// principle as normalizeColorOverride() above: htmlAgent.js's
// resolveLockedFont() re-checks this too (defensively, not the only guard),
// but plan.brand.headingFontOverride/bodyFontOverride are never anything
// other than a real string or null by the time they leave this function.
// Called twice below (once per role) — the validation is identical for
// both, so this one function covers both rather than two near-duplicates.
function normalizeFontOverride(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

// Pure — the site's DISPLAYED contact email always prefers a real
// leadEmail (the New Project form's required "email to receive leads")
// over whatever plannerAgent.js's resolveContact() already resolved
// (companyData.contact.email, then the scraped crawl's own email — see
// that function's own comment) — trimmed/blank/non-string leadEmail falls
// through to the existing value unchanged, never blanking a real
// scraped/company-data email. Only `email` is touched; phone/address/
// social pass through from `planContact` untouched either way.
// Exported — same "pure, deterministic, worth unit-testing directly"
// reasoning as htmlAgent.js's resolveLockedFont()/resolveLockedTokens().
export function resolveContactEmail(planContact, leadEmail) {
  return {
    ...planContact,
    email: (typeof leadEmail === 'string' && leadEmail.trim()) || planContact?.email || '',
  };
}

export async function generateSite({ runName, projectId, intent, websiteUrl, userData, logoUrl, companyName, themeOverride, primaryOverride, secondaryOverride, headingFontOverride, bodyFontOverride, leadEmail, config: cfg, onProgress, skip, pages: pageFilter, usageContext = {} }) {
  const conf = cfg || config;
  const runDir = conf.runDir(runName);
  await fs.mkdir(runDir, { recursive: true });

  const { crawl: skipCrawl, plan: skipPlan, content: skipContent, images: skipImages } = skip || {};
  const errors = [];
  let intentObj = normalizeIntent(intent);

  // ---- stage 1+2: crawl + company data (skip.crawl reuses BOTH, as one
  // unit — company-data.json's own compileUserData() output already has
  // the intent it was compiled with baked in as its own `.intent` field, so
  // re-deriving intentObj from a possibly-different --intent flag on this
  // run while reusing the OLD company-data.json would silently desync the
  // two; loading company-data.json's own `.intent` back out avoids that) ----
  let crawl;
  let companyData;
  if (skipCrawl) {
    await reportProgress(onProgress, 'crawl', { skipped: true });
    const crawlPath = path.join(runDir, 'crawl.json');
    const companyDataPath = path.join(runDir, 'company-data.json');
    if (!existsSync(crawlPath)) {
      return { ok: false, stage: 'crawl', error: '--skip-crawl given but crawl.json not found', runName };
    }
    if (!existsSync(companyDataPath)) {
      return { ok: false, stage: 'crawl', error: '--skip-crawl given but company-data.json not found', runName };
    }
    try {
      crawl = JSON.parse(await fs.readFile(crawlPath, 'utf8'));
      companyData = JSON.parse(await fs.readFile(companyDataPath, 'utf8'));
    } catch (err) {
      return { ok: false, stage: 'crawl', error: `--skip-crawl given but existing crawl.json/company-data.json could not be read: ${err.message}`, runName };
    }
    if (companyData.intent) intentObj = companyData.intent;
    await reportProgress(onProgress, 'company-data', { skipped: true });
  } else {
    await reportProgress(onProgress, 'crawl', { websiteUrl });
    try {
      crawl = await crawlSite(websiteUrl, conf);
      await fs.writeFile(path.join(runDir, 'crawl.json'), JSON.stringify(crawl, null, 2) + '\n');
    } catch (err) {
      return { ok: false, stage: 'crawl', error: err.message, runName };
    }

    await reportProgress(onProgress, 'company-data', { intent: intentObj });
    try {
      companyData = await compileUserData(userData, intentObj, usageContext);
      await fs.writeFile(path.join(runDir, 'company-data.json'), JSON.stringify(companyData, null, 2) + '\n');
      await fs.writeFile(path.join(runDir, 'intent.json'), JSON.stringify(intentObj, null, 2) + '\n');
    } catch (err) {
      return { ok: false, stage: 'company-data', error: err.message, runName };
    }
  }

  // ---- stage 3: plan ----
  let plan;
  if (skipPlan) {
    await reportProgress(onProgress, 'plan', { skipped: true });
    const planPath = path.join(runDir, 'plan.json');
    if (!existsSync(planPath)) {
      return { ok: false, stage: 'plan', error: '--skip-plan given but plan.json not found', runName };
    }
    try {
      plan = JSON.parse(await fs.readFile(planPath, 'utf8'));
    } catch (err) {
      return { ok: false, stage: 'plan', error: `--skip-plan given but plan.json could not be read: ${err.message}`, runName };
    }
  } else {
    await reportProgress(onProgress, 'plan', {});
    try {
      plan = await planSite({ companyData, crawl, intent: intentObj, config: conf, usageContext });
      await fs.writeFile(path.join(runDir, 'plan.json'), JSON.stringify(plan, null, 2) + '\n');
    } catch (err) {
      return { ok: false, stage: 'plan', error: err.message, runName };
    }
  }

  // In-memory only, deliberately not re-persisted into plan.json on disk —
  // applies for the rest of THIS run's own downstream calls (assembleSite.js
  // and htmlAgent.js both read plan.brand.themeOverride, see
  // detectThemeFromCrawl()'s own comment for why it wins over every other
  // signal). Known limitation: a later --skip-plan/resume run that reloads
  // plan.json fresh from disk won't see this override baked back in — same
  // "not every edge case is covered on day one" honesty this codebase
  // already applies elsewhere (e.g. PSEO's resume-regenerates-from-scratch
  // note); the override is guaranteed for the run it was actually passed to.
  // primaryOverride/secondaryOverride/headingFontOverride/bodyFontOverride
  // merged the same way, same limitation — htmlAgent.js's
  // resolveLockedTokens()/resolveLockedFont() read all five off plan.brand
  // exactly like themeOverride. headingFontOverride/bodyFontOverride replace
  // the old single fontOverride field — resolveLockedFont() now resolves
  // each role independently (see its own comment for why detected[1] is
  // deliberately never used as a second scraped signal).
  plan.brand = {
    ...plan.brand,
    themeOverride: normalizeThemeOverride(themeOverride),
    primaryOverride: normalizeColorOverride(primaryOverride),
    secondaryOverride: normalizeColorOverride(secondaryOverride),
    headingFontOverride: normalizeFontOverride(headingFontOverride),
    bodyFontOverride: normalizeFontOverride(bodyFontOverride),
  };

  // The user's required New Project "email to receive leads" (routes/
  // generate.js's own required-field validation already guarantees it's a
  // real email whenever it's provided) always wins as the site's DISPLAYED
  // contact email too — confirmed as a real gap: plannerAgent.js's own
  // resolveContact() only ever chooses between companyData.contact.email
  // (from the compiled COMPANY_DATA block, which never includes leadEmail
  // at all) and the scraped crawl's own email, so a real site's own scraped
  // address was silently winning over what the user actually typed into a
  // required field. Merged here, after planning, same "resolved once per
  // plan, in code" shape as the brand overrides above — deliberately NOT
  // added inside resolveContact() itself, so that function's own company-
  // data-vs-crawl precedence stays untouched for whatever it's used for
  // outside this one field.
  plan.contact = resolveContactEmail(plan.contact, leadEmail);

  let planPages = plan.pages || [];
  if (pageFilter && pageFilter.length) {
    const wanted = new Set(pageFilter);
    const matched = planPages.filter((p) => wanted.has(p.slug));
    const matchedSlugs = new Set(matched.map((p) => p.slug));
    const notFound = pageFilter.filter((slug) => !matchedSlugs.has(slug));
    if (notFound.length) {
      return { ok: false, stage: 'plan', error: `--pages requested slug(s) not found in plan.json: ${notFound.join(', ')}`, runName };
    }
    planPages = matched;
  }

  const pages = orderPages(planPages);
  if (!pages.length) {
    return { ok: false, stage: 'plan', error: 'plan.json has no pages', runName };
  }

  // ---- stage 4: content (per page, write + validate + one revise retry) ----
  const contentDir = path.join(runDir, 'content');
  await fs.mkdir(contentDir, { recursive: true });

  const contentBySlug = new Map(); // slug -> pageContent, for stage 5 below
  const combinedContent = {};
  let sharedContentContext;

  if (skipContent) {
    for (const page of pages) {
      await reportProgress(onProgress, 'content', { slug: page.slug, skipped: true });
      const fileSlug = slugToFileName(page.slug);
      const contentPath = path.join(contentDir, `${fileSlug}.json`);
      if (!existsSync(contentPath)) {
        return { ok: false, stage: 'content', error: `--skip-content given but content/${fileSlug}.json not found for page "${page.slug}"`, runName };
      }
      let pageContent;
      try {
        pageContent = JSON.parse(await fs.readFile(contentPath, 'utf8'));
      } catch (err) {
        return { ok: false, stage: 'content', error: `--skip-content given but content/${fileSlug}.json could not be read: ${err.message}`, runName };
      }
      combinedContent[page.slug] = pageContent;
      contentBySlug.set(page.slug, pageContent);
      if (page.slug === '/') {
        sharedContentContext = buildSharedContext(plan, pageContent);
      }
    }
  } else {
    for (const page of pages) {
      await reportProgress(onProgress, 'content', { slug: page.slug });
      try {
        let pageContent = await writePageContent({ page, companyData, plan, sharedContext: sharedContentContext, config: conf, usageContext });
        let validation = await validatePageContent({ pageContent, companyData, plan, config: conf, usageContext });

        if (validation.verdict === 'revise') {
          const revisionNotes = buildRevisionNotes(validation);
          const retryUsageContext = { ...usageContext, attempt: 2, retryReason: 'content validation returned verdict=revise' };
          pageContent = await writePageContent({ page, companyData, plan, sharedContext: sharedContentContext, config: conf, revisionNotes, usageContext: retryUsageContext });
          validation = await validatePageContent({ pageContent, companyData, plan, config: conf, usageContext: retryUsageContext });

          // The one automatic rewrite above fixes most real violations. If
          // the SAME page still comes back 'revise' after that, the model
          // didn't resolve what it was told to fix — previously this
          // shipped the content anyway with no trace anywhere. Surfaced
          // now, not hard-blocked: a flagged item can be a false positive,
          // and one section failing its second review should never take
          // down an otherwise-good multi-page run.
          if (validation.verdict === 'revise') {
            const detail = buildUnresolvedValidationDetail(validation);
            console.error(`[gen:${runName}:fabrication-warning] ${page.slug}: ${detail}`);
            errors.push({ page: page.slug, type: 'fabrication_warning', detail });
          }
        }

        const fileSlug = slugToFileName(page.slug);
        await fs.writeFile(path.join(contentDir, `${fileSlug}.json`), JSON.stringify(pageContent, null, 2) + '\n');
        combinedContent[page.slug] = pageContent;
        contentBySlug.set(page.slug, pageContent);

        if (page.slug === '/') {
          sharedContentContext = buildSharedContext(plan, pageContent);
        }
      } catch (err) {
        errors.push({ stage: 'content', slug: page.slug, error: err.message });
      }
    }

    if (!contentBySlug.size) {
      return { ok: false, stage: 'content', error: 'no page content was successfully written for any page', runName };
    }
  }

  // Merged with whatever's already in content.json for pages NOT part of
  // this run — see this function's own doc comment on `pages` above for
  // why (a partial --pages run must never wipe out other pages' data).
  {
    const combinedPath = path.join(runDir, 'content.json');
    let existingCombined = {};
    if (existsSync(combinedPath)) {
      try {
        existingCombined = JSON.parse(await fs.readFile(combinedPath, 'utf8'));
      } catch {
        existingCombined = {};
      }
    }
    const mergedContent = { ...existingCombined, ...combinedContent };
    await fs.writeFile(combinedPath, JSON.stringify(mergedContent, null, 2) + '\n');
  }

  // ---- stage 4.5: shared chrome (site-wide header + footer, Strategy A2 —
  // see htmlAgent.js's own buildSharedChrome()/injectSharedChrome() for the
  // full "why"). Generated ONCE, BEFORE any page — including home — so
  // every page (home included) is a symmetric consumer of the exact same
  // fragments; nothing derives the chrome from home's own build.
  //
  // Reused from a prior run's shared-chrome.json when one already exists
  // for this projectId, rather than unconditionally regenerating — this
  // matters for the CLI's own --skip-plan/--pages partial-rebuild flows
  // (run-generate.js), where regenerating a DIFFERENT chrome mid-way through
  // an already-built site would silently break the very consistency
  // guarantee this feature exists to provide, against the OTHER pages in
  // that same run directory that this call never touches. It's a no-op
  // distinction for the live app itself: runHtmlGenBuild() (server/routes/
  // generate.js) only ever calls generateSite() for a genuinely NEW project
  // id (update-mode requests never reach this pipeline at all — they go to
  // the Replit path or the per-page edit endpoint instead), so runDir(name)
  // never already has a shared-chrome.json there in production; this branch
  // only ever fires for the CLI testing/resume scenarios it's meant for.
  //
  // One retry on a bad/malformed model response (same one-retry convention
  // as this pipeline's other resilience paths, e.g. the content stage's own
  // revision retry above) — still failing after that is FATAL for the whole
  // run, not a per-page degradation: every page below is now instructed
  // (OPERATING_MODE_BLOCK) to never build its own nav/footer at all, so a
  // run that can't produce a real chrome would otherwise ship every page
  // with NO header/footer whatsoever — worse than the pre-fix
  // inconsistent-but-present nav/footer this feature replaces.
  const sharedChromePath = path.join(runDir, 'shared-chrome.json');
  let chrome;
  if (existsSync(sharedChromePath)) {
    await reportProgress(onProgress, 'chrome', { skipped: true, reused: true });
    try {
      const stored = JSON.parse(await fs.readFile(sharedChromePath, 'utf8'));
      if (!stored?.navFragment || !stored?.footerFragment) throw new Error('missing navFragment/footerFragment');
      chrome = { ok: true, navFragment: stored.navFragment, footerFragment: stored.footerFragment };
    } catch (err) {
      return { ok: false, stage: 'chrome', error: `Existing shared-chrome.json could not be read: ${err.message}`, runName };
    }
  } else {
    await reportProgress(onProgress, 'chrome', {});
    try {
      chrome = await buildSharedChrome({ plan, projectId, logoUrl, config: conf, usageContext });
      if (!chrome.ok) {
        console.error(`[gen:${runName}:chrome] first attempt failed: ${chrome.error} — retrying once`);
        chrome = await buildSharedChrome({ plan, projectId, logoUrl, config: conf, usageContext: { ...usageContext, attempt: 2, retryReason: `first chrome attempt failed: ${chrome.error}` } });
      }
    } catch (err) {
      return { ok: false, stage: 'chrome', error: err.message, runName };
    }
    if (!chrome.ok) {
      return { ok: false, stage: 'chrome', error: `Shared header/footer generation failed after a retry: ${chrome.error}`, runName };
    }
    await fs.writeFile(sharedChromePath, JSON.stringify({ navFragment: chrome.navFragment, footerFragment: chrome.footerFragment }, null, 2) + '\n');
  }

  // ---- stage 5: html (per page) ----
  const htmlSiteDir = path.join(runDir, 'html-site');
  await fs.mkdir(htmlSiteDir, { recursive: true });
  const heroStylePath = path.join(runDir, 'hero-style.json');

  let sharedHtmlContext;
  const manifestEntries = [];
  let pagesBuilt = 0;

  for (const page of pages) {
    const pageContent = contentBySlug.get(page.slug);
    if (!pageContent) continue; // this page's content stage already failed and was recorded above

    await reportProgress(onProgress, 'html', { slug: page.slug });

    let result;
    try {
      result = await buildHtmlPage({ page, pageContent, plan, sharedContext: sharedHtmlContext, projectId, logoUrl, config: conf, usageContext });
    } catch (err) {
      result = { ok: false, slug: page.slug, error: err.message, rawText: '' };
    }

    const fileSlug = slugToFileName(page.slug);
    await fs.writeFile(path.join(runDir, `html-raw-${fileSlug}.md`), result.rawText || '(no response captured — see error below)');

    if (!result.ok) {
      errors.push({ stage: 'html', slug: page.slug, error: result.error });
      continue;
    }

    // Hero-structure bounded retry (subpages only, only when home actually
    // captured a lock to enforce) — one retry, never a loop; a missing
    // structure after the retry is flagged, not fatal. See htmlAgent.js's
    // hasHeroSkeleton()/extractHeroStyle() for the underlying checks.
    if (page.slug !== '/' && sharedHtmlContext?.heroStyle && !hasHeroSkeleton(result.htmlSource)) {
      await reportProgress(onProgress, 'hero-structure-retry', { slug: page.slug });
      let retryResult;
      try {
        retryResult = await buildHtmlPage({
          page, pageContent, plan, sharedContext: sharedHtmlContext, projectId, logoUrl, config: conf,
          heroStructureNote: buildHeroStructureRetryNote(sharedHtmlContext.heroStyle),
          usageContext: { ...usageContext, attempt: 2, retryReason: 'missing mandated hero skeleton on first attempt' },
        });
      } catch (err) {
        retryResult = null;
      }
      if (retryResult?.ok) result = retryResult;
      if (!hasHeroSkeleton(result.htmlSource)) {
        console.error(`[gen:${runName}:hero-structure] ${page.slug}: still missing the mandated hero skeleton after one retry — shipping as-is, flagged.`);
        errors.push({
          page: page.slug,
          type: 'hero_structure_warning',
          detail: 'This page did not use the mandated hero skeleton, even after one retry — its hero may not match the rest of the site.',
        });
      }
    }

    const htmlFileName = slugToHtmlFileName(page.slug);
    const heroStyleForThisPage = page.slug !== '/' ? sharedHtmlContext?.heroStyle : null;
    const finalHtml = injectSplitBandFix(injectHeroLock(injectBaseStyleReset(injectSharedChrome(result.htmlSource, chrome, { logoUrl, companyName })), heroStyleForThisPage));
    await fs.writeFile(path.join(htmlSiteDir, htmlFileName), finalHtml + '\n');
    pagesBuilt++;

    if (page.slug === '/' && !sharedHtmlContext) {
      sharedHtmlContext = buildSharedContext(plan, pageContent);
      const heroStyle = extractHeroStyle(result.htmlSource);
      if (heroStyle) {
        sharedHtmlContext.heroStyle = heroStyle;
        try {
          await fs.writeFile(heroStylePath, JSON.stringify(heroStyle, null, 2) + '\n');
        } catch (err) {
          console.error(`[gen:${runName}:hero-lock] failed to persist hero-style.json: ${err.message} — subpages this run still get the lock (in-memory), but a later edit/theme-change won't be able to reuse it.`);
        }
      } else {
        console.warn(`[gen:${runName}:hero-lock] could not extract a hero style from home's page — proceeding without a hero lock for this run (today's behavior).`);
      }
    }

    for (const img of result.images) {
      manifestEntries.push({ ...img, page: page.slug });
    }
  }

  // ---- stage 5.5: single-page anchor nav (Fix B — post-generation,
  // single-page-only). buildNavSpec()'s own single-page branch is dead
  // code for any real plan (see its own comment), so a genuinely
  // single-page site's chrome — built at stage 4.5, BEFORE this page's
  // real section ids exist anywhere — falls through to the multi-page
  // framing and produces a useless one-item "Home" nav. This can only be
  // corrected AFTER the page exists, since the real section ids the
  // anchor nav needs don't exist until buildHtmlPage() (just above)
  // writes them. Gated on plan.pages.length === 1 (the TRUE, full site
  // page count — not the possibly --pages-filtered `pages` array used by
  // the loop above) so a partial CLI rebuild of one page of a larger
  // multi-page site is never mistaken for a genuinely single-page one.
  // Never fails the whole run — a best-effort correction, not a required
  // step; every failure mode degrades to "keep the original chrome."
  if (plan.pages.length === 1 && pagesBuilt === 1) {
    await reportProgress(onProgress, 'single-page-nav', {});
    try {
      const onlyPage = pages[0];
      const htmlFileName = slugToHtmlFileName(onlyPage.slug);
      const onlyPagePath = path.join(htmlSiteDir, htmlFileName);
      const writtenHtml = await fs.readFile(onlyPagePath, 'utf8');
      const sectionIds = extractSectionIds(writtenHtml);
      const anchorEntries = buildSinglePageAnchorNav(onlyPage.sections, sectionIds);

      if (anchorEntries.length) {
        let correctedChrome = await buildSharedChrome({ plan, projectId, logoUrl, config: conf, singlePageAnchorNav: anchorEntries, usageContext: { ...usageContext, step: 'single_page_nav_chrome' } });
        if (!correctedChrome.ok) {
          console.error(`[gen:${runName}:single-page-nav] chrome regeneration failed, retrying once: ${correctedChrome.error}`);
          correctedChrome = await buildSharedChrome({ plan, projectId, logoUrl, config: conf, singlePageAnchorNav: anchorEntries, usageContext: { ...usageContext, step: 'single_page_nav_chrome', attempt: 2, retryReason: `first attempt failed: ${correctedChrome.error}` } });
        }
        if (correctedChrome.ok) {
          await fs.writeFile(sharedChromePath, JSON.stringify({ navFragment: correctedChrome.navFragment, footerFragment: correctedChrome.footerFragment }, null, 2) + '\n');
          // injectSharedChrome() alone can never touch <head> (its own
          // strip/insert regexes are structurally anchored to <body>/
          // </body> — confirmed, not assumed), so the reset stage 5
          // already wrote is safe either way. Re-applying
          // injectBaseStyleReset() here anyway is a genuine no-op given
          // its own idempotency, kept purely as free defense-in-depth
          // against injectSharedChrome() ever being changed later in a
          // way that weakens that guarantee.
          const reStamped = injectBaseStyleReset(injectSharedChrome(writtenHtml, correctedChrome, { logoUrl, companyName }));
          await fs.writeFile(onlyPagePath, reStamped + '\n', 'utf8');
        } else {
          console.error(`[gen:${runName}:single-page-nav] chrome regeneration failed after a retry, keeping the original chrome: ${correctedChrome.error}`);
        }
      } else {
        console.error(`[gen:${runName}:single-page-nav] no section ids extracted from the generated page — keeping the original chrome`);
      }
    } catch (err) {
      console.error(`[gen:${runName}:single-page-nav] failed, keeping the original chrome: ${err.message}`);
    }
  }

  // ---- stage 5.6: partials/ (header.html, footer.html, head.html) — the
  // client-repo-visible copy of shared-chrome.json, which itself never
  // leaves this server's local disk (lib/htmlSitePush.js only pushes
  // .html files). Re-reads shared-chrome.json fresh rather than reusing
  // the in-memory `chrome` var, so this always reflects whichever chrome
  // is truly final — including the single-page-nav correction just above,
  // which writes a NEW chrome to disk but never reassigns `chrome` itself.
  // gaId is null here: GA isn't set until after creation, via studio — the
  // edit/theme/logo paths (routes/generations.js) are what keep head.html
  // in sync with it from then on.
  try {
    const finalChrome = JSON.parse(await fs.readFile(sharedChromePath, 'utf8'));
    await writeSitePartials(htmlSiteDir, { chrome: finalChrome, logoUrl, companyName, gaId: null });
  } catch (err) {
    console.error(`[gen:${runName}:partials] failed to write partials/: ${err.message}`);
  }

  // Merged the same way content.json is above — entries for pages NOT part
  // of this run are retained; entries for pages that ARE part of this run
  // are replaced wholesale by manifestEntries (this run's fresh output for
  // them), never appended alongside their own stale prior entries.
  {
    const manifestPath = path.join(runDir, 'html-manifest.json');
    let existingManifest = [];
    if (existsSync(manifestPath)) {
      try {
        const parsed = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
        if (Array.isArray(parsed)) existingManifest = parsed;
      } catch {
        existingManifest = [];
      }
    }
    const thisRunSlugs = new Set(pages.map((p) => p.slug));
    const retainedManifest = existingManifest.filter((entry) => !thisRunSlugs.has(entry.page));
    const mergedManifest = [...retainedManifest, ...manifestEntries];
    await fs.writeFile(manifestPath, JSON.stringify(mergedManifest, null, 2) + '\n');
  }

  if (!pagesBuilt) {
    return { ok: false, stage: 'html', error: 'no page HTML was successfully built for any page', runName };
  }

  // ---- stage 6: images (never fatal — the site ships without images if
  // Gemini fails, same "optional, degrade gracefully" convention the live
  // pipeline's own image_generation stage already follows) ----
  await reportProgress(onProgress, 'images', { count: manifestEntries.length, skipped: Boolean(skipImages) });

  let imageResults = [];
  if (skipImages) {
    // No Gemini calls at all, assets/ and any prior html-image-results.json
    // are left exactly as they are — this is a "don't touch images this
    // run" flag, not "treat every image as failed", so nothing is rewritten
    // here. Stage 7's verify still runs below, against whatever is
    // currently on disk, since that's still useful to see even when this
    // run made no attempt to fix a prior gap.
  } else if (manifestEntries.length) {
    const assetsDir = path.join(htmlSiteDir, 'assets');
    try {
      await fs.mkdir(assetsDir, { recursive: true });
      imageResults = await generateImages(manifestEntries, assetsDir, conf, usageContext);
    } catch (err) {
      // generateImages() itself never throws (see imageAgent.js) — this
      // catch exists only as a last-resort net around a truly unexpected
      // failure (e.g. the assets/ mkdir itself), logged and continued past,
      // never allowed to take the whole run down over an optional asset.
      errors.push({ stage: 'images', error: err.message });
    }
    await fs.writeFile(path.join(runDir, 'html-image-results.json'), JSON.stringify(imageResults, null, 2) + '\n');
  }

  // ---- stage 7: verify (referenced-vs-on-disk report) ----
  // htmlFiles is passed explicitly (this run's own `pages`, not a directory
  // scan) so a --pages partial run reports only on those pages' HTML, not
  // every .html file physically sitting in html-site/ from an earlier full
  // run — see verifyHtmlImages()'s own comment in run-html.js.
  await reportProgress(onProgress, 'verify', {});
  const assetsDir = path.join(htmlSiteDir, 'assets');
  await fs.mkdir(assetsDir, { recursive: true });
  const htmlFiles = pages.map((p) => path.join(htmlSiteDir, slugToHtmlFileName(p.slug))).filter((f) => existsSync(f));
  const verification = await verifyHtmlImages({ manifest: manifestEntries, assetsDir, htmlSiteDir, htmlFiles });
  await fs.writeFile(path.join(runDir, 'html-image-verify.json'), JSON.stringify(verification, null, 2) + '\n');

  return {
    ok: pagesBuilt > 0,
    runName,
    siteDir: htmlSiteDir,
    pagesBuilt,
    imageReport: {
      manifestCount: manifestEntries.length,
      generated: imageResults.filter((r) => r.status === 'generated').length,
      failed: imageResults.filter((r) => r.status !== 'generated').length,
      results: imageResults,
      verify: verification,
    },
    errors,
  };
}
