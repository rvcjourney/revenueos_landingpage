// Stage-1 CLI entry for the new Next.js-based generation pipeline
// (server/gen/ — see the isolation rules noted where this directory was
// scaffolded: nothing outside server/gen/ is touched, nothing in the live
// app imports server/gen/ yet, this stays fully disconnected until proven).
//
// Usage:
//   node run-crawl.js --run=<name> --url=<startUrl> --intent=<preset>
//
// Reads runs/<name>/user-data.md + runs/<name>/intent.txt (creating the
// folder and blank templates on first run if missing), crawls the site,
// compiles the user data, and writes crawl.json / company-data.json /
// intent.json into that same run folder. Never prints API keys — only the
// summary fields listed at the bottom.

import path from 'node:path';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import config from './config.js';
import { crawlSite } from './crawler.js';
import { compileUserData } from './dataAgent.js';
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

async function ensureRunFiles(runDir) {
  await fs.mkdir(runDir, { recursive: true });

  const userDataPath = path.join(runDir, 'user-data.md');
  if (!existsSync(userDataPath)) {
    await fs.writeFile(userDataPath, USER_DATA_TEMPLATE);
    console.log(`Created blank template: ${userDataPath}`);
  }

  const intentPath = path.join(runDir, 'intent.txt');
  if (!existsSync(intentPath)) {
    await fs.writeFile(intentPath, '');
    console.log(`Created blank template: ${intentPath}`);
  }

  return { userDataPath, intentPath };
}

async function main() {
  const args = process.argv.slice(2);
  const runName = parseFlag(args, 'run') || 'default';
  const url = parseFlag(args, 'url');
  const intentPresetFlag = parseFlag(args, 'intent');

  const runDir = config.runDir(runName);
  console.log(`[run: ${runName}]`);

  const { userDataPath, intentPath } = await ensureRunFiles(runDir);

  if (!url) {
    console.error('FAILED — --url=<startUrl> is required.');
    console.error(`(runs/${runName}/user-data.md and intent.txt have been created/confirmed — fill them in, then re-run with --url=...)`);
    process.exit(1);
  }

  // intent.preset comes from the --intent flag (validated against
  // presetIntents below); intent.freeText comes from runs/<name>/intent.txt
  // — kept as a separate file rather than a second flag since free-text
  // elaboration doesn't belong on a command line.
  const preset = intentPresetFlag || 'other';
  if (!presetIntents.includes(preset)) {
    console.error(`FAILED — --intent must be one of: ${presetIntents.join(', ')} (got "${preset}")`);
    process.exit(1);
  }
  const freeText = (await fs.readFile(intentPath, 'utf8')).trim();
  const intent = { preset, freeText };

  console.log(`[run: ${runName}] Crawling ${url} (max ${config.crawl.maxPages} pages)...`);
  const crawlResult = await crawlSite(url, config);

  const userDataRaw = await fs.readFile(userDataPath, 'utf8');
  console.log(`[run: ${runName}] Compiling user data with Claude...`);
  const companyData = await compileUserData(userDataRaw, intent);

  await fs.writeFile(path.join(runDir, 'crawl.json'), JSON.stringify(crawlResult, null, 2) + '\n');
  await fs.writeFile(path.join(runDir, 'company-data.json'), JSON.stringify(companyData, null, 2) + '\n');
  await fs.writeFile(path.join(runDir, 'intent.json'), JSON.stringify(intent, null, 2) + '\n');

  console.log('\n=== SUMMARY ===');
  console.log(`Run: ${runName}`);
  console.log(`Start URL: ${url}`);
  console.log(`Pages crawled: ${crawlResult.pagesCrawled}`);
  console.log(`Colors found: ${crawlResult.brand.colors.length}`);
  console.log(`Fonts found: ${crawlResult.brand.fonts.length}`);
  console.log(
    `Contact — emails: ${crawlResult.contact.emails.length}, phones: ${crawlResult.contact.phones.length}, addresses: ${crawlResult.contact.addresses.length}, social: ${crawlResult.contact.social.length}`
  );
  console.log(`Crawl errors: ${crawlResult.errors.length ? crawlResult.errors.join('; ') : '(none)'}`);
  console.log(`Intent: preset="${intent.preset}"${intent.freeText ? `, freeText="${intent.freeText}"` : ' (no freeText)'}`);
  console.log(`Missing info (company data): ${companyData.missingInfo?.length ? companyData.missingInfo.join(', ') : '(none)'}`);
  console.log(`\nWrote runs/${runName}/crawl.json, company-data.json, and intent.json`);
}

main().catch((err) => {
  console.error('FAILED:', err.message);
  console.error(err.stack);
  process.exit(1);
});
