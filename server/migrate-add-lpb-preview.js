// One-off migration: adds ONLY .lpb/preview.js and README-PREVIEW.md to a
// fixed list of existing client repos, in one commit each
// ("chore: add local partials preview"), via the GitHub Git Data API
// (commitFilesToRepo — the same function server/lib/htmlSitePush.js uses
// for every new site's own push). Because that function builds its new
// tree on top of the branch's CURRENT tree sha and only supplies these 2
// entries, every other file in each repo is left completely untouched —
// this never re-writes, reorders, or touches anything else.
//
// Reads client-tools/shipped/preview.js (already bundled — run
// `npm run build:lpb-preview` first if it's stale) and
// client-tools/shipped/README-PREVIEW.md directly — the exact same
// source server/lib/htmlSitePush.js's localPreviewFiles() reads for every
// NEW site, so an existing site migrated by this script and a brand-new
// site get byte-identical files.
//
// Usage:
//   node migrate-add-lpb-preview.js --dry-run   — reports what WOULD happen, pushes nothing
//   node migrate-add-lpb-preview.js             — actually commits
import './env.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { commitFilesToRepo } from './pseo/publishPage.js';
import { GITHUB_API, githubHeaders } from './lib/githubSync.js';

const REPOS = [
  'client-n-tex',
  'client-brykonchem-india-pvt-ltd',
  'client-globalsdo-4',
  'client-dealergtm-2',
  'client-revxforge',
  'client-balaji-springs',
  'client-eltec-instruments',
  'client-kardale-fabrication-works',
  'client-smk-modulars-llp',
  'client-leapworth-technologies-pvt-ltd',
];

const SHIPPED_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'client-tools', 'shipped');
const FILES_TO_ADD = [
  { from: 'preview.js', to: '.lpb/preview.js' },
  { from: 'README-PREVIEW.md', to: 'README-PREVIEW.md' },
];
const COMMIT_MESSAGE = 'chore: add local partials preview';
const BRANCH = 'main';

const dryRun = process.argv.includes('--dry-run');

async function fileExistsInRepo(org, repo, filePath) {
  const res = await fetch(`${GITHUB_API}/repos/${org}/${repo}/contents/${filePath}?ref=${BRANCH}`, { headers: githubHeaders() });
  return res.status === 200;
}

async function main() {
  const org = process.env.GITHUB_ORG;
  if (!org) throw new Error('GITHUB_ORG is not set');

  const files = [];
  for (const { from, to } of FILES_TO_ADD) {
    const content = await fs.readFile(path.join(SHIPPED_DIR, from), 'utf8');
    files.push({ path: to, content });
  }

  console.log(`${dryRun ? '[DRY RUN] ' : ''}Adding ${files.map((f) => f.path).join(', ')} to ${REPOS.length} repo(s) under ${org}/, one commit each: "${COMMIT_MESSAGE}"\n`);

  for (const repo of REPOS) {
    const existing = [];
    for (const f of files) {
      if (await fileExistsInRepo(org, repo, f.path)) existing.push(f.path);
    }
    const status = existing.length ? `will OVERWRITE: ${existing.join(', ')}` : 'fresh add — neither file exists yet';
    console.log(`- ${org}/${repo} — ${status}`);

    if (dryRun) continue;

    try {
      const sha = await commitFilesToRepo(org, repo, BRANCH, files, COMMIT_MESSAGE);
      console.log(`    committed ${sha}`);
    } catch (err) {
      console.error(`    FAILED: ${err.message}`);
    }
  }

  console.log(dryRun ? '\nDry run complete — nothing was pushed. Re-run without --dry-run to actually commit.' : '\nDone.');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
