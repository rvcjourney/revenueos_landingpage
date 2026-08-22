// Stage-2 CLI entry — turns a run's crawl.json + company-data.json +
// intent.json (all written by run-crawl.js) into plan.json via
// plannerAgent.js's planSite(). Same isolation rules as the rest of
// server/gen: disconnected from the live app, nothing outside this
// directory touched.
//
// Usage:
//   node run-plan.js --run=<name>

import path from 'node:path';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import config from './config.js';
import { planSite } from './plannerAgent.js';

function parseFlag(args, name) {
  const flag = args.find((a) => a.startsWith(`--${name}=`));
  return flag ? flag.slice(name.length + 3) : undefined;
}

async function loadJson(filePath, runName) {
  if (!existsSync(filePath)) {
    console.error(`FAILED — missing input file: ${filePath}`);
    console.error(`Run node run-crawl.js --run=${runName} --url=... first.`);
    process.exit(1);
  }
  return JSON.parse(await fs.readFile(filePath, 'utf8'));
}

async function main() {
  const args = process.argv.slice(2);
  const runName = parseFlag(args, 'run') || 'default';
  const runDir = config.runDir(runName);
  console.log(`[run: ${runName}]`);

  const crawl = await loadJson(path.join(runDir, 'crawl.json'), runName);
  const companyData = await loadJson(path.join(runDir, 'company-data.json'), runName);
  const intent = await loadJson(path.join(runDir, 'intent.json'), runName);

  console.log(`[run: ${runName}] Planning site with Claude...`);
  const plan = await planSite({ companyData, crawl, intent, config });

  await fs.writeFile(path.join(runDir, 'plan.json'), JSON.stringify(plan, null, 2) + '\n');

  console.log('\n=== SUMMARY ===');
  console.log(`Run: ${runName}`);
  console.log(`siteName: ${plan.siteName || '(none)'}`);
  console.log(`Pages (${plan.pages?.length || 0}):`);
  for (const page of plan.pages || []) {
    console.log(`  - ${page.slug}  (${page.navLabel || page.title || '(no navLabel)'})`);
  }
  console.log(`includeBlog: ${plan.includeBlog}`);
  console.log(
    `primaryCTA: ${plan.primaryCTA ? `"${plan.primaryCTA.label}" -> ${plan.primaryCTA.action}` : '(none)'}`
  );
  console.log(`Notes: ${plan.notes?.length ? plan.notes.join('; ') : '(none)'}`);
  console.log(`\nWrote runs/${runName}/plan.json`);
}

main().catch((err) => {
  console.error('FAILED:', err.message);
  console.error(err.stack);
  process.exit(1);
});
