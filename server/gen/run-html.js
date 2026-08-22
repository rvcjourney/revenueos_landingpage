// Stage-4b CLI entry — turns a run's ALREADY-PRODUCED plan.json +
// content/<slug>.json (from run-plan.js/run-content.js) into a real,
// self-contained static HTML site via htmlAgent.js's buildHtmlPage() —
// SKILL.md's own native output format (a flat directory of .html files +
// one assets/ folder), as an alternative to run-design.js's React/Next.js
// target. Reuses the SAME crawl/plan/content a prior run for this --run
// name already produced — only the design/build step differs. Same
// isolation rules as the rest of server/gen: disconnected from the live
// app, nothing outside this directory touched.
//
// Usage:
//   node run-html.js --run=<name> [--page=<slug>]
//   node run-html.js --run=<name> --images-only
//
// --images-only skips every buildHtmlPage() call entirely (zero Claude
// cost) — it loads the ALREADY-WRITTEN runs/<name>/html-manifest.json,
// (re-)runs only the Gemini image step against it into
// runs/<name>/html-site/assets/, then verifies the result against the
// ALREADY-WRITTEN .html files (referenced-but-missing / generated-but-
// unreferenced). Exists specifically for the case where the HTML pages
// already came out right but the images failed for a reason unrelated to
// the pages themselves (e.g. a Gemini billing/credits failure) — retrying
// just the image step needs no re-generation of the pages at all.

import path from 'node:path';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import config from './config.js';
import { buildHtmlPage } from './htmlAgent.js';
import { generateImages } from './imageAgent.js';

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

// Same conventions as run-content.js's/run-design.js's own copies — kept
// duplicated here rather than pulled into a shared file, matching this
// codebase's existing "own file only if shared across MULTIPLE files"
// threshold (CLAUDE.md §10's rule, already followed by run-design.js's own
// duplicated copy of this exact function).
function slugToFileName(slug) {
  if (slug === '/') return 'home';
  return slug.replace(/^\//, '').replace(/\//g, '-');
}

// '/' -> 'index.html', '/who-we-serve' -> 'who-we-serve.html' — SKILL.md's
// own native output shape (a flat directory of .html files plus assets/),
// not the Next.js scaffold's one-literal-directory-per-page routing
// run-design.js produces.
function slugToHtmlFileName(slug) {
  if (slug === '/') return 'index.html';
  return `${slug.replace(/^\//, '').replace(/\//g, '-')}.html`;
}

// Same derivation run-content.js's own buildSharedContext() uses — kept
// duplicated here rather than shared, same below-threshold reasoning as
// slugToFileName() above: this file reads content/home.json fresh from
// disk, it doesn't re-run contentAgent.js itself, so it needs its own copy
// of this exact derivation rather than an import with no natural home.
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

// ==== --images-only: image generation + verify, no Claude calls ====

// Same regex/scan shape as imageAgent.js's own verifyImages()/
// scanJsxImageReferences() (the Next.js/designAgent.js path's image-verify
// step), adapted for THIS output target: a flat directory of .html files
// (not nested .jsx files under site/) referencing images as
// src="assets/<filename>" (not src="/images/<filename>") — a relative
// path with no leading slash, per htmlAgent.js's OUTPUT_SHAPE_REMINDER (see
// that file's own comment on why: this page + its assets/ folder must work
// opened directly from disk, which an absolute/root-relative path would
// break). Deliberately NOT reused from imageAgent.js as-is — a different
// path prefix and a different (flat, non-recursive) file layout — and
// deliberately NOT exported/shared, since this is the only file that needs
// this exact shape (CLAUDE.md §10's "own file only if shared across
// MULTIPLE files" threshold). Only scans `src="..."` attributes, per this
// feature's own scope — a CSS `background-image: url(assets/...)`
// reference, if a page ever used one instead, would not be caught here.
const ASSET_SRC_RE = /src=["']assets\/([^"'{}]+)["']/g;

// Returns Map<filename, absoluteHtmlFilePath[]> — every assets/<filename>
// referenced by any src="..." across every top-level .html file in
// htmlSiteDir (runs/<name>/html-site/ itself is flat — one .html per page,
// plus the assets/ subfolder, which is skipped since it holds the images
// themselves, not markup). Never throws — an unreadable directory/file is
// simply skipped, same "one bad entry never blocks the report" convention
// imageAgent.js's own findJsxFiles()/scanJsxImageReferences() already use.
// `explicitFiles` (optional) — an explicit list of absolute .html file
// paths to scan instead of discovering them by reading htmlSiteDir. Added
// for generateSite.js's own --pages partial-run support: a partial run
// must only report on the pages it's actually responsible for this call,
// not every .html file physically sitting in html-site/ from a prior full
// run — passing the exact file list generateSite.js already knows (derived
// from its own, possibly-filtered, pages array) achieves that without this
// function needing any idea of "pages" or "plan.json" itself. Omitted (the
// run-html.js --images-only path below), this keeps its original
// whole-directory-scan behavior unchanged.
async function scanHtmlAssetReferences(htmlSiteDir, explicitFiles) {
  let htmlFiles = explicitFiles;
  if (!htmlFiles) {
    let entries;
    try {
      entries = await fs.readdir(htmlSiteDir, { withFileTypes: true });
    } catch {
      return new Map();
    }
    htmlFiles = entries
      .filter((e) => e.isFile() && e.name.endsWith('.html'))
      .map((e) => path.join(htmlSiteDir, e.name));
  }

  const referencedBy = new Map();
  for (const file of htmlFiles) {
    let text;
    try {
      text = await fs.readFile(file, 'utf8');
    } catch {
      continue;
    }
    ASSET_SRC_RE.lastIndex = 0;
    let match;
    while ((match = ASSET_SRC_RE.exec(text))) {
      const filename = match[1];
      if (!referencedBy.has(filename)) referencedBy.set(filename, []);
      referencedBy.get(filename).push(file);
    }
  }
  return referencedBy;
}

// { manifest, assetsDir, htmlSiteDir } — manifest is the full array from
// html-manifest.json (every entry, not just ones generateImages() reported
// as "generated" — this checks the real filesystem independently, same
// "second source of truth" reasoning as imageAgent.js's own verifyImages()).
// Never throws; only ever reports.
// Exported — also reused by generateSite.js, which needs this exact same
// referenced-vs-on-disk report as its own final pipeline stage, rather than
// a second copy of the scan/compare logic.
export async function verifyHtmlImages({ manifest, assetsDir, htmlSiteDir, htmlFiles }) {
  const onDisk = new Set();
  for (const entry of manifest) {
    try {
      await fs.access(path.join(assetsDir, entry.filename));
      onDisk.add(entry.filename);
    } catch {
      // not present on disk — falls into missingOnDisk below
    }
  }

  const referencedBy = await scanHtmlAssetReferences(htmlSiteDir, htmlFiles);
  const referencedFilenames = new Set(referencedBy.keys());

  const missingOnDisk = manifest.map((e) => e.filename).filter((f) => !onDisk.has(f));
  const referencedButMissing = [...referencedFilenames]
    .filter((f) => !onDisk.has(f))
    .map((filename) => ({ filename, referencedBy: referencedBy.get(filename) }));
  const generatedButUnreferenced = [...onDisk].filter((f) => !referencedFilenames.has(f));

  return {
    totalManifestEntries: manifest.length,
    presentOnDisk: onDisk.size,
    missingOnDisk,
    referencedButMissing,
    generatedButUnreferenced,
    ok: referencedButMissing.length === 0,
  };
}

async function runImagesOnly(runName, runDir) {
  console.log('(--images-only: skipping every buildHtmlPage() call — zero Claude cost this run)');

  const htmlSiteDir = path.join(runDir, 'html-site');
  const assetsDir = path.join(htmlSiteDir, 'assets');
  const manifestPath = path.join(runDir, 'html-manifest.json');

  if (!existsSync(manifestPath)) {
    console.error(`FAILED — missing runs/${runName}/html-manifest.json. Run node run-html.js --run=${runName} first (without --images-only) to produce it.`);
    process.exit(1);
  }
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  if (!Array.isArray(manifest) || !manifest.length) {
    console.log('html-manifest.json is empty — nothing to generate or verify.');
    return;
  }

  await fs.mkdir(assetsDir, { recursive: true });
  console.log(`Generating ${manifest.length} image(s) into runs/${runName}/html-site/assets ...`);
  const imageResults = await generateImages(manifest, assetsDir, config);
  await fs.writeFile(path.join(runDir, 'html-image-results.json'), JSON.stringify(imageResults, null, 2) + '\n');

  console.log('\n=== IMAGE STATUS ===');
  for (const r of imageResults) {
    console.log(`  - ${r.id} (${r.filename}): ${r.status}${r.error ? ` — ${r.error}` : ''}`);
  }
  const generated = imageResults.filter((r) => r.status === 'generated');
  const failed = imageResults.filter((r) => r.status !== 'generated');
  console.log(`\nGenerated: ${generated.length}/${imageResults.length}`);
  if (failed.length) console.log(`Failed: ${failed.length}`);

  const verification = await verifyHtmlImages({ manifest, assetsDir, htmlSiteDir });
  await fs.writeFile(path.join(runDir, 'html-image-verify.json'), JSON.stringify(verification, null, 2) + '\n');

  console.log('\n=== HTML IMAGE VERIFY ===');
  console.log(`Manifest entries: ${verification.totalManifestEntries}, present on disk: ${verification.presentOnDisk}`);

  if (verification.missingOnDisk.length) {
    console.log(`Missing on disk (${verification.missingOnDisk.length}):`);
    for (const f of verification.missingOnDisk) console.log(`  - ${f}`);
  }

  if (verification.referencedButMissing.length) {
    console.log(`\nMISMATCH — referenced in HTML but NOT on disk (${verification.referencedButMissing.length}) — these WILL 404:`);
    for (const { filename, referencedBy } of verification.referencedButMissing) {
      console.log(`  - ${filename}`);
      for (const file of referencedBy) console.log(`      referenced in ${path.relative(runDir, file)}`);
    }
  } else {
    console.log('No referenced-but-missing images — every src="assets/..." on disk.');
  }

  if (verification.generatedButUnreferenced.length) {
    console.log(`\nMISMATCH — generated but never referenced by any page (${verification.generatedButUnreferenced.length}):`);
    for (const f of verification.generatedButUnreferenced) console.log(`  - ${f}`);
  } else {
    console.log('No generated-but-unreferenced images.');
  }

  console.log(`\nWrote runs/${runName}/html-image-results.json and runs/${runName}/html-image-verify.json`);
  if (!verification.ok) {
    console.log('\n⚠ At least one image reference will 404 once served — see MISMATCH list above.');
  }
}

async function main() {
  const args = process.argv.slice(2);
  const runName = parseFlag(args, 'run') || 'default';
  const targetSlug = parseFlag(args, 'page');
  const imagesOnly = args.includes('--images-only');
  const runDir = config.runDir(runName);
  console.log(`[run: ${runName}]`);

  if (imagesOnly) {
    await runImagesOnly(runName, runDir);
    return;
  }

  const plan = await loadJson(path.join(runDir, 'plan.json'), runName);

  const candidatePages = targetSlug ? plan.pages.filter((p) => p.slug === targetSlug) : plan.pages;
  if (targetSlug && !candidatePages.length) {
    console.error(`FAILED — no page with slug "${targetSlug}" in runs/${runName}/plan.json`);
    process.exit(1);
  }

  // Home ("/"), when part of this run, always goes first — every other
  // page needs sharedContext, established only once home's own content has
  // been read.
  const homeIncluded = candidatePages.some((p) => p.slug === '/');
  const orderedPages = homeIncluded
    ? [candidatePages.find((p) => p.slug === '/'), ...candidatePages.filter((p) => p.slug !== '/')]
    : candidatePages;

  const htmlSiteDir = path.join(runDir, 'html-site');
  await fs.mkdir(htmlSiteDir, { recursive: true });

  let sharedContext;
  if (!homeIncluded) {
    // Home isn't part of THIS run (an isolated --page=/services re-run) —
    // seed sharedContext from the already-written content/home.json, so an
    // isolated single-page build still reads consistently with the rest of
    // the site instead of starting fresh with no established name/tagline.
    const homeContentPath = path.join(runDir, 'content', 'home.json');
    if (existsSync(homeContentPath)) {
      const priorHome = JSON.parse(await fs.readFile(homeContentPath, 'utf8'));
      sharedContext = buildSharedContext(plan, priorHome);
      console.log('(seeded sharedContext from existing content/home.json)');
    }
  }

  // Existing manifest entries for pages NOT part of this run are kept;
  // entries for pages we're (re-)building now are dropped and replaced —
  // same "merge by page, not wholesale overwrite" convention
  // run-design.js's manifest.json handling already uses.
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
      result = await buildHtmlPage({ page, pageContent, plan, sharedContext, projectId: runName, config });
    } catch (err) {
      result = { ok: false, slug: page.slug, error: err.message, rawText: '' };
    }

    // Saved regardless of outcome — same "inspect exactly what went wrong
    // on a failure" convention run-design.js's design-raw-<slug>.md already
    // established.
    await fs.writeFile(
      path.join(runDir, `html-raw-${fileSlug}.md`),
      result.rawText || '(no response captured — see error below)'
    );

    if (!result.ok) {
      console.log(`  parse: FAILED — ${result.error}`);
      continue;
    }

    const htmlFileName = slugToHtmlFileName(page.slug);
    await fs.writeFile(path.join(htmlSiteDir, htmlFileName), result.htmlSource + '\n');
    writtenCount++;

    if (page.slug === '/' && !sharedContext) {
      sharedContext = buildSharedContext(plan, pageContent);
    }

    for (const img of result.images) {
      newManifestEntries.push({ ...img, page: page.slug });
    }

    console.log(`  html written: runs/${runName}/html-site/${htmlFileName}`);
    console.log(`  images requested: ${result.images.length}`);
    for (const img of result.images) {
      console.log(`    - [${img.section || 'unspecified'}] ${img.id || img.filename}`);
    }
    console.log('  parse: OK');
  }

  const mergedManifest = [...retainedManifest, ...newManifestEntries];

  // Filename collisions across the merged manifest would make two different
  // images overwrite each other once actual image files are generated below
  // — flagged now, at the cheapest possible point, same convention
  // run-design.js's own manifest.json handling already established.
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

  console.log('\n=== HTML SUMMARY ===');
  console.log(`Run: ${runName}`);
  console.log(`Pages processed: ${orderedPages.length}, HTML files written: ${writtenCount}`);
  console.log(`Total images in html-manifest.json: ${mergedManifest.length}`);

  // Reuses the SAME Gemini image step imageAgent.js already provides for
  // the Next.js/designAgent.js path (see run-images.js) — htmlAgent.js's
  // images[] entries are shaped identically (id/filename/prompt/aspect/
  // width/height), so generateImages() needs no change at all to serve
  // this second output target; only the destination directory differs.
  if (mergedManifest.length) {
    const assetsDir = path.join(htmlSiteDir, 'assets');
    await fs.mkdir(assetsDir, { recursive: true });
    console.log(`\nGenerating ${mergedManifest.length} image(s) into runs/${runName}/html-site/assets ...`);
    const imageResults = await generateImages(mergedManifest, assetsDir, config);
    await fs.writeFile(path.join(runDir, 'html-image-results.json'), JSON.stringify(imageResults, null, 2) + '\n');

    const generated = imageResults.filter((r) => r.status === 'generated');
    const failed = imageResults.filter((r) => r.status !== 'generated');
    console.log(`Images generated: ${generated.length}/${imageResults.length}`);
    if (failed.length) {
      console.log(`Images failed: ${failed.length}`);
      for (const r of failed) {
        console.log(`  - ${r.id} (${r.filename}): ${r.error}`);
      }
    }
  } else {
    console.log('\nNo images in manifest — skipping image generation.');
  }

  console.log(
    `\nWrote runs/${runName}/html-site/*.html, runs/${runName}/html-site/assets/, runs/${runName}/html-manifest.json, and runs/${runName}/html-raw-<slug>.md per page`
  );
}

// Guarded — this file is now ALSO imported as a plain module (generateSite.js
// imports verifyHtmlImages from it), not just run as a CLI script. Without
// this guard, that import would unconditionally execute main() (parsing
// process.argv, hitting process.exit(1) on the very first missing-file
// check) the moment ANYTHING imports this file — including, critically, the
// live app's own server/routes/generate.js at server BOOT, regardless of
// whether USE_HTML_GEN is ever turned on. Only fires when this file is
// actually the process's own entry point (`node run-html.js ...`), same as
// before for real CLI use. Compared via pathToFileURL(), not a raw
// `file://${process.argv[1]}` string concat — process.argv[1] is a plain
// OS path (backslashes on Windows), which a naive concat would never match
// against import.meta.url's real forward-slash/percent-encoded form; this
// codebase runs on Windows (see CLAUDE.md's environment notes), so that
// naive version would silently never guard anything there.
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((err) => {
    console.error('FAILED:', err.message);
    console.error(err.stack);
    process.exit(1);
  });
}
