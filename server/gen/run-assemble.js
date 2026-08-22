// CLI entry for the assembler — turns a run's plan.json + shared-design.json
// + content/*.json + design output into a real, buildable Next.js site
// under runs/<name>/site/. Same isolation rules as the rest of server/gen.
//
// Usage:
//   node run-assemble.js --run=<name>
//
// Works on whatever pages exist for the run — a page with no design output
// (and no scaffold placeholder for its route) is simply skipped, reported
// under "Missing pages" below; every OTHER page still assembles normally,
// and the resulting site still builds.

import path from 'node:path';
import { existsSync } from 'node:fs';
import config from './config.js';
import { assembleSite } from './assembleSite.js';

function parseFlag(args, name) {
  const flag = args.find((a) => a.startsWith(`--${name}=`));
  return flag ? flag.slice(name.length + 3) : undefined;
}

async function main() {
  const args = process.argv.slice(2);
  const runName = parseFlag(args, 'run') || 'default';
  const runDir = config.runDir(runName);
  console.log(`[run: ${runName}]`);

  if (!existsSync(path.join(runDir, 'plan.json'))) {
    console.error(`FAILED — missing runs/${runName}/plan.json. Run node run-plan.js --run=${runName} first.`);
    process.exit(1);
  }

  const result = await assembleSite({ runName, config });

  console.log('\n=== SUMMARY ===');
  console.log(`Run: ${runName}`);
  console.log(`Site directory: runs/${runName}/site`);

  console.log(`\nPages written (${result.pagesWritten.length}):`);
  for (const p of result.pagesWritten) {
    console.log(`  - ${p.slug} -> ${p.path}  [${p.source}]`);
  }

  if (result.missingPages.length) {
    console.log(`\nMissing pages (${result.missingPages.length}) — the build still succeeds, these routes just won't exist:`);
    for (const m of result.missingPages) {
      console.log(`  - ${m.slug}: ${m.reason}`);
    }
  } else {
    console.log('\nMissing pages: none');
  }

  console.log('\nNext steps to build + preview:');
  console.log(`  cd runs/${runName}/site && npm install && npm run build`);
  console.log('  npx serve out');
}

main().catch((err) => {
  console.error('FAILED:', err.message);
  console.error(err.stack);
  process.exit(1);
});
