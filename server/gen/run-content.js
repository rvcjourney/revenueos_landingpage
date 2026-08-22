// Stage-3 CLI entry — turns a run's plan.json + company-data.json into
// written page content via contentAgent.js's writePageContent()/
// validatePageContent(). Same isolation rules as the rest of server/gen:
// disconnected from the live app, nothing outside this directory touched.
//
// Usage:
//   node run-content.js --run=<name> [--page=<slug>]
//
// --page restricts the run to one page (e.g. --page=/services); omitted
// runs every page in plan.json.

import path from 'node:path';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import config from './config.js';
import { writePageContent, validatePageContent } from './contentAgent.js';

function parseFlag(args, name) {
  const flag = args.find((a) => a.startsWith(`--${name}=`));
  return flag ? flag.slice(name.length + 3) : undefined;
}

async function loadJson(filePath, runName) {
  if (!existsSync(filePath)) {
    console.error(`FAILED — missing input file: ${filePath}`);
    console.error(`Run node run-plan.js --run=${runName} first.`);
    process.exit(1);
  }
  return JSON.parse(await fs.readFile(filePath, 'utf8'));
}

// "/" -> home, "/who-we-serve" -> who-we-serve, "/a/b" -> a-b (defensive —
// today's planner only ever emits one level deep, but this stays correct
// either way rather than assuming).
function slugToFileName(slug) {
  if (slug === '/') return 'home';
  return slug.replace(/^\//, '').replace(/\//g, '-');
}

// Derived here in run-content.js, not returned by contentAgent.js itself —
// contentAgent.js's output shape has no dedicated tagline/keyPhrases
// fields, and this is an orchestration-level concern (what later pages get
// told about the home page), not a content-writing one. tagline: the home
// page's hero section heading (or its first non-omitted section's heading
// if there's no hero). keyPhrases: every non-omitted section heading on the
// home page, deduped, capped — enough for later pages to stay consistent
// with the established language without re-reading the full home page body.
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

async function main() {
  const args = process.argv.slice(2);
  const runName = parseFlag(args, 'run') || 'default';
  const targetSlug = parseFlag(args, 'page');
  const runDir = config.runDir(runName);
  console.log(`[run: ${runName}]`);

  const plan = await loadJson(path.join(runDir, 'plan.json'), runName);
  const companyData = await loadJson(path.join(runDir, 'company-data.json'), runName);

  const candidatePages = targetSlug ? plan.pages.filter((p) => p.slug === targetSlug) : plan.pages;
  if (targetSlug && !candidatePages.length) {
    console.error(`FAILED — no page with slug "${targetSlug}" in runs/${runName}/plan.json`);
    process.exit(1);
  }

  // Home ("/"), when it's part of this run, is always processed FIRST
  // regardless of its position in plan.pages — every other page in the same
  // run needs its sharedContext, so it can never come second.
  const homeIncluded = candidatePages.some((p) => p.slug === '/');
  const orderedPages = homeIncluded
    ? [candidatePages.find((p) => p.slug === '/'), ...candidatePages.filter((p) => p.slug !== '/')]
    : candidatePages;

  const contentDir = path.join(runDir, 'content');
  await fs.mkdir(contentDir, { recursive: true });

  let sharedContext;
  // Home isn't part of THIS run (e.g. an isolated --page=/services re-run)
  // — seed sharedContext from a prior full run's already-written
  // content/home.json if one exists, so an isolated single-page re-write
  // still reads consistently with the rest of the site instead of starting
  // fresh with no established name/tagline.
  if (!homeIncluded) {
    const homeContentPath = path.join(contentDir, 'home.json');
    if (existsSync(homeContentPath)) {
      const priorHome = JSON.parse(await fs.readFile(homeContentPath, 'utf8'));
      sharedContext = buildSharedContext(plan, priorHome);
      console.log('(seeded sharedContext from existing content/home.json)');
    }
  }

  const results = [];

  for (const page of orderedPages) {
    console.log(`\n=== ${page.slug} ===`);

    let pageContent = await writePageContent({ page, companyData, plan, sharedContext, config });
    let validation = await validatePageContent({ pageContent, companyData, plan, config });

    let revised = false;
    if (validation.verdict === 'revise') {
      console.log(`  QC verdict: revise (${validation.notes || 'see violations/weakSections'}) — re-writing once`);
      revised = true;
      const revisionNotes = buildRevisionNotes(validation);
      pageContent = await writePageContent({ page, companyData, plan, sharedContext, config, revisionNotes });
      validation = await validatePageContent({ pageContent, companyData, plan, config });
    }

    await fs.writeFile(
      path.join(contentDir, `${slugToFileName(page.slug)}.json`),
      JSON.stringify(pageContent, null, 2) + '\n'
    );

    // Home just finished (first in orderedPages when included) — every
    // subsequent page in THIS run now gets it as sharedContext.
    if (page.slug === '/') {
      sharedContext = buildSharedContext(plan, pageContent);
    }

    results.push({ page, pageContent, validation, revised });

    const written = pageContent.sections.filter((s) => !s.omitted).length;
    const omitted = pageContent.sections.filter((s) => s.omitted).length;
    console.log(`  sections: ${written} written, ${omitted} omitted`);
    console.log(
      `  grounding: ${validation.grounding.pass ? 'PASS' : 'FAIL'}${
        validation.grounding.violations?.length ? ` — ${validation.grounding.violations.join('; ')}` : ''
      }`
    );
    console.log(
      `  richness: ${validation.richness.pass ? 'PASS' : 'FAIL'}${
        validation.richness.weakSections?.length ? ` — ${validation.richness.weakSections.join('; ')}` : ''
      }`
    );
    console.log(`  revised: ${revised ? 'yes' : 'no'}`);
  }

  // Merged, not overwritten wholesale — a --page=... run must not blow away
  // other pages' already-written content sitting in a prior full run's
  // content.json.
  const combinedPath = path.join(runDir, 'content.json');
  let combined = {};
  if (existsSync(combinedPath)) {
    try {
      combined = JSON.parse(await fs.readFile(combinedPath, 'utf8'));
    } catch {
      combined = {};
    }
  }
  for (const { page, pageContent } of results) {
    combined[page.slug] = pageContent;
  }
  await fs.writeFile(combinedPath, JSON.stringify(combined, null, 2) + '\n');

  console.log(`\nWrote runs/${runName}/content/<slug>.json for ${results.length} page(s) and runs/${runName}/content.json`);
}

main().catch((err) => {
  console.error('FAILED:', err.message);
  console.error(err.stack);
  process.exit(1);
});
