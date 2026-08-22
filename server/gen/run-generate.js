// Thin CLI wrapper around generateSite.js — runs the WHOLE HTML pipeline
// (crawl -> company data -> plan -> content -> html -> images -> verify)
// with one command, for testing generateSite.js itself. Same isolation
// rules as the rest of server/gen: disconnected from the live app, nothing
// outside this directory touched.
//
// Usage:
//   node run-generate.js --run=<name> --project=<projectId> --url=<startUrl> [--intent=<preset>]
//     [--skip-crawl] [--skip-plan] [--skip-content] [--skip-images] [--pages=/,/services]
//
// --pages=<comma-separated slugs> restricts content/html/verify to just
// those plan.json pages (e.g. --pages=/,/services runs only Home and
// Services) — for testing the orchestrator on a partial run without
// touching every page. A requested slug not present in plan.json fails
// fast with a clear error rather than silently building fewer pages than
// asked. content.json/html-manifest.json are merged with whatever's
// already on disk for pages NOT part of this run — a partial run never
// wipes out other pages' already-generated data.
//
// Reads runs/<run>/user-data.md for the free-text company description
// (creating a blank template on first run, same convention run-crawl.js
// already uses, if the file doesn't exist yet) — fill it in and re-run.
//
// The four --skip-* flags reuse an already-written artifact from a PRIOR
// run of this same --run name instead of re-generating it (and re-spending
// Claude), for testing the orchestration itself without paying for
// already-good stages every time:
//   --skip-crawl    reuse existing crawl.json + company-data.json (both —
//                   see generateSite.js's own comment for why they're one
//                   unit); --url/--intent/user-data.md become unused
//   --skip-plan     reuse existing plan.json
//   --skip-content  reuse existing content/<slug>.json for every page
//   --skip-images   skip Gemini entirely this run, leave html-site/assets/
//                   exactly as it already is
// A skipped stage whose artifact is missing fails fast with a clear
// "--skip-X given but Y not found" error (see generateSite.js) — it never
// silently regenerates instead.

import path from 'node:path';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import config from './config.js';
import { generateSite } from './generateSite.js';
import { presetIntents } from './intentSchema.js';

const USER_DATA_TEMPLATE = `# Company Name

# What They Do

# Services

# Target Customers

# Key Differentiators

# Proof

# Contact Details

# Tone & Feeling Wanted

# CTA Goal

# Anything To Avoid
`;

function parseFlag(args, name) {
  const flag = args.find((a) => a.startsWith(`--${name}=`));
  return flag ? flag.slice(name.length + 3) : undefined;
}

async function main() {
  const args = process.argv.slice(2);
  const runName = parseFlag(args, 'run') || 'default';
  const projectId = parseFlag(args, 'project') || runName;
  const websiteUrl = parseFlag(args, 'url');
  const intentPreset = parseFlag(args, 'intent') || 'other';
  const pagesFlag = parseFlag(args, 'pages');
  const pages = pagesFlag
    ? pagesFlag.split(',').map((s) => s.trim()).filter(Boolean)
    : undefined;

  const skip = {
    crawl: args.includes('--skip-crawl'),
    plan: args.includes('--skip-plan'),
    content: args.includes('--skip-content'),
    images: args.includes('--skip-images'),
  };

  // --url is only meaningful when crawl actually runs — --skip-crawl
  // reuses the already-written crawl.json/company-data.json instead, so
  // there's nothing for a start URL to do on that path.
  if (!websiteUrl && !skip.crawl) {
    console.error('FAILED — --url=<startUrl> is required (unless --skip-crawl is given).');
    process.exit(1);
  }
  if (!presetIntents.includes(intentPreset)) {
    console.error(`FAILED — --intent must be one of: ${presetIntents.join(', ')} (got "${intentPreset}")`);
    process.exit(1);
  }

  const runDir = config.runDir(runName);
  await fs.mkdir(runDir, { recursive: true });

  // user-data.md is only needed when crawl/company-data actually run —
  // --skip-crawl reuses the already-compiled company-data.json instead, so
  // this file doesn't need to exist (or be read) on that path.
  let userData = '';
  if (!skip.crawl) {
    const userDataPath = path.join(runDir, 'user-data.md');
    if (!existsSync(userDataPath)) {
      await fs.writeFile(userDataPath, USER_DATA_TEMPLATE);
      console.error(`Created blank template: ${userDataPath}`);
      console.error('Fill it in, then re-run this same command.');
      process.exit(1);
    }
    userData = await fs.readFile(userDataPath, 'utf8');
  }

  const skipSummary = Object.entries(skip).filter(([, v]) => v).map(([k]) => k);
  console.log(
    `[run: ${runName}] project=${projectId}${skip.crawl ? '' : ` url=${websiteUrl}`}${skip.crawl ? '' : ` intent=${intentPreset}`}` +
      (skipSummary.length ? ` skip=[${skipSummary.join(', ')}]` : '') +
      (pages ? ` pages=[${pages.join(', ')}]` : '')
  );

  const startedAt = Date.now();
  const result = await generateSite({
    runName,
    projectId,
    intent: intentPreset,
    websiteUrl,
    userData,
    config,
    skip,
    pages,
    onProgress(stage, detail) {
      const suffix = detail && Object.keys(detail).length ? ` ${JSON.stringify(detail)}` : '';
      console.log(`[gen:${stage}]${suffix}`);
    },
  });
  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);

  console.log('\n=== SUMMARY ===');
  console.log(`Run: ${runName}`);
  console.log(`Elapsed: ${elapsedSec}s`);

  if (!result.ok && result.stage && !result.siteDir) {
    // Fatal early-abort shape — see generateSite.js's own return-shape
    // comment: crawl/company-data/plan failures short-circuit here with
    // nothing further to report.
    console.error(`FAILED at stage "${result.stage}": ${result.error}`);
    process.exit(1);
  }

  console.log(`ok: ${result.ok}`);
  console.log(`Pages built: ${result.pagesBuilt}`);
  console.log(`Site dir: ${result.siteDir}`);
  console.log(
    `Images: ${result.imageReport.generated}/${result.imageReport.manifestCount} generated` +
      (result.imageReport.failed ? `, ${result.imageReport.failed} failed` : '')
  );
  if (!result.imageReport.verify.ok) {
    console.log(`Image verify: MISMATCH — ${result.imageReport.verify.referencedButMissing.length} referenced-but-missing (will 404)`);
  } else {
    console.log('Image verify: OK — every referenced image is on disk');
  }
  if (result.errors.length) {
    console.log(`\nErrors (${result.errors.length}):`);
    for (const e of result.errors) {
      console.log(`  - [${e.stage}]${e.slug ? ` ${e.slug}` : ''}: ${e.error}`);
    }
  }

  process.exit(result.ok ? 0 : 1);
}

main().catch((err) => {
  console.error('FAILED:', err.message);
  console.error(err.stack);
  process.exit(1);
});
