// Stage-4 CLI entry — turns a run's plan.json + content/<slug>.json into
// real page components via designAgent.js's designPage(). Same isolation
// rules as the rest of server/gen: disconnected from the live app, nothing
// outside this directory touched. Does NOT clone the rest of the scaffold
// (next.config.js, lib/site.js, components/*, ...) into runs/<name>/site/ —
// only the per-page component files this stage is scoped to produce;
// wiring runs/<name>/site/ into a fully buildable clone of
// server/gen/scaffold/ is a later, not-yet-built step.
//
// Usage:
//   node run-design.js --run=<name> [--page=<slug>]

import path from 'node:path';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import config from './config.js';
import { designPage } from './designAgent.js';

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

// Same conventions as run-content.js's own helpers — kept duplicated here
// rather than pulled into a shared file, matching this codebase's existing
// "own file only if shared across MULTIPLE files" threshold (CLAUDE.md
// §10's rule, already followed elsewhere in server/gen): only two call
// sites so far, not worth a new shared module yet.
function slugToFileName(slug) {
  if (slug === '/') return 'home';
  return slug.replace(/^\//, '').replace(/\//g, '-');
}

// '/' -> '' (site root — app/page.jsx equivalent), '/who-we-serve' -> the
// literal directory 'who-we-serve' — matches server/gen/scaffold/README.md's
// documented routing shape (one literal app/<slug>/page.jsx directory per
// planned page, no dynamic catch-all).
function slugToRouteDir(slug) {
  if (slug === '/') return '';
  return slug.replace(/^\//, '');
}

async function main() {
  const args = process.argv.slice(2);
  const runName = parseFlag(args, 'run') || 'default';
  const targetSlug = parseFlag(args, 'page');
  const runDir = config.runDir(runName);
  console.log(`[run: ${runName}]`);

  const plan = await loadJson(path.join(runDir, 'plan.json'), runName);

  const candidatePages = targetSlug ? plan.pages.filter((p) => p.slug === targetSlug) : plan.pages;
  if (targetSlug && !candidatePages.length) {
    console.error(`FAILED — no page with slug "${targetSlug}" in runs/${runName}/plan.json`);
    process.exit(1);
  }

  // Home ("/"), when part of this run, always goes first — every other
  // page needs sharedDesign, established only once home's own design is
  // finalized.
  const homeIncluded = candidatePages.some((p) => p.slug === '/');
  const orderedPages = homeIncluded
    ? [candidatePages.find((p) => p.slug === '/'), ...candidatePages.filter((p) => p.slug !== '/')]
    : candidatePages;

  const siteDir = path.join(runDir, 'site');
  await fs.mkdir(siteDir, { recursive: true });

  let sharedDesign;
  const sharedDesignPath = path.join(runDir, 'shared-design.json');
  if (!homeIncluded && existsSync(sharedDesignPath)) {
    // Home isn't part of THIS run (an isolated --page=/services re-design)
    // — seed sharedDesign from a prior full run's saved choice, so an
    // isolated page still matches the rest of the site instead of
    // inventing its own palette/type treatment.
    sharedDesign = JSON.parse(await fs.readFile(sharedDesignPath, 'utf8'));
    console.log('(seeded sharedDesign from existing shared-design.json)');
  }

  // Existing manifest entries for pages NOT part of this run are kept;
  // entries for pages we're (re-)designing now are dropped and replaced —
  // same "merge by page, not wholesale overwrite" convention
  // run-content.js's content.json already uses.
  const manifestPath = path.join(runDir, 'manifest.json');
  let existingManifest = [];
  if (existsSync(manifestPath)) {
    try {
      const parsed = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
      if (Array.isArray(parsed)) existingManifest = parsed;
    } catch {
      existingManifest = [];
    }
  }
  const targetSlugs = new Set(orderedPages.map((p) => p.slug));
  const retainedManifest = existingManifest.filter((entry) => !targetSlugs.has(entry.page));
  const newManifestEntries = [];

  let writtenCount = 0;

  for (const page of orderedPages) {
    console.log(`\n=== ${page.slug} ===`);
    const fileSlug = slugToFileName(page.slug);

    const contentPath = path.join(runDir, 'content', `${fileSlug}.json`);
    if (!existsSync(contentPath)) {
      console.error(`  FAILED — missing runs/${runName}/content/${fileSlug}.json (run node run-content.js --run=${runName} first)`);
      continue;
    }
    const pageContent = JSON.parse(await fs.readFile(contentPath, 'utf8'));

    let result;
    try {
      result = await designPage({ page, pageContent, plan, sharedDesign, config });
    } catch (err) {
      result = { ok: false, slug: page.slug, error: err.message, rawText: '' };
    }

    // Saved regardless of outcome — the whole point is to be able to
    // inspect exactly what went wrong on a failure, same convention
    // test-lab/agents/pageAgent.js already established for this exact
    // class of large, structurally fragile response.
    await fs.writeFile(
      path.join(runDir, `design-raw-${fileSlug}.md`),
      result.rawText || '(no response captured — see error below)'
    );

    if (!result.ok) {
      console.log(`  parse: FAILED — ${result.error}`);
      continue;
    }

    const routeDir = slugToRouteDir(page.slug);
    const targetDir = routeDir ? path.join(siteDir, routeDir) : siteDir;
    await fs.mkdir(targetDir, { recursive: true });
    const componentPath = path.join(targetDir, result.componentFileName);
    await fs.writeFile(componentPath, result.jsxSource + '\n');
    writtenCount++;

    if (page.slug === '/' && !sharedDesign) {
      sharedDesign = result.designTokens;
      await fs.writeFile(sharedDesignPath, JSON.stringify(sharedDesign, null, 2) + '\n');
    }

    for (const img of result.images) {
      newManifestEntries.push({ ...img, page: page.slug });
    }

    console.log(`  component written: runs/${runName}/site/${routeDir ? `${routeDir}/` : ''}${result.componentFileName}`);
    console.log(`  images requested: ${result.images.length}`);
    for (const img of result.images) {
      console.log(`    - [${img.section || 'unspecified'}] ${img.id || img.filename}`);
    }
    console.log('  parse: OK');
  }

  const mergedManifest = [...retainedManifest, ...newManifestEntries];

  // Filename collisions across the merged manifest would make two
  // different images overwrite each other once actual image files are
  // generated later — flagged now, at the cheapest possible point, rather
  // than discovered silently after a future image-generation stage exists.
  const filenameCounts = new Map();
  for (const entry of mergedManifest) {
    if (!entry.filename) continue;
    filenameCounts.set(entry.filename, (filenameCounts.get(entry.filename) || 0) + 1);
  }
  const collisions = [...filenameCounts.entries()].filter(([, count]) => count > 1).map(([name]) => name);
  if (collisions.length) {
    console.log(`\nWARNING — duplicate image filename(s) across the manifest: ${collisions.join(', ')}`);
  }

  await fs.writeFile(manifestPath, JSON.stringify(mergedManifest, null, 2) + '\n');

  console.log('\n=== SUMMARY ===');
  console.log(`Run: ${runName}`);
  console.log(`Pages processed: ${orderedPages.length}, components written: ${writtenCount}`);
  console.log(`Total images in manifest.json: ${mergedManifest.length}`);
  console.log(`\nWrote runs/${runName}/site/**/page.jsx, runs/${runName}/manifest.json, and runs/${runName}/design-raw-<slug>.md per page`);
}

main().catch((err) => {
  console.error('FAILED:', err.message);
  console.error(err.stack);
  process.exit(1);
});
