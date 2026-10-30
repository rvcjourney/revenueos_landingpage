// One-off migration for EXISTING HTML-gen (static) projects: promotes each
// project's shared-chrome.json (server/gen/runs/<id>/, server-local only —
// never pushed, see lib/htmlSitePush.js's .html-only push filter) into
// real partials/header.html, partials/footer.html, partials/head.html
// files INSIDE the client's own GitHub repo, and adds the lpb-head/
// lpb-header/lpb-footer markers to every existing page so a future static
// deploy's stampPartials() (vps-deploy-service) can re-fill them from
// those files going forward. New HTML-gen projects get both automatically
// from generateSite.js/routes/generations.js (see htmlAgent.js's
// writeSitePartials()) — this script exists only to backfill projects that
// predate that.
//
// Safety: NEVER silently overwrites a page whose current header/footer
// doesn't match what shared-chrome.json says it should be (a real
// possibility — a page could have been hand-edited after generation). A
// page like that is reported as "drift" and left completely untouched —
// not migrated, no markers added — rather than guessed at. A page that
// already carries the markers (e.g. touched by a studio edit since this
// feature shipped) is reported as already-migrated and left alone too.
//
// Usage (from the server/ directory):
//   node migrate-html-gen-partials.js --dry-run                 — every HTML-gen project, report only, writes NOTHING (not even local disk)
//   node migrate-html-gen-partials.js --dry-run --site=n-tex    — one project only
//   node migrate-html-gen-partials.js --site=n-tex              — actually migrates + commits + pushes that one project
//   node migrate-html-gen-partials.js                           — actually migrates + commits + pushes EVERY HTML-gen project (use --site first)
//
// Reads server/.env directly, same convention as backfill-is-static.js.

import dotenv from 'dotenv';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import genConfig from './gen/config.js';
import { ensureSiteFilesOnDisk } from './lib/siteFiles.js';
import { runExclusiveForProject } from './lib/githubSync.js';
import { commitFilesToRepo } from './pseo/publishPage.js';
import {
  injectSharedChrome,
  injectAnalyticsSnippet,
  buildChromePartialContent,
  buildHeadPartialContent,
  hasChromeMarkers,
  extractCurrentChromeFragments,
  normalizeHtmlForCompare,
} from './gen/htmlAgent.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '.env') });

const REQUIRED_ENV_VARS = ['SUPABASE_URL', 'SUPABASE_KEY', 'GITHUB_TOKEN'];
const missingEnv = REQUIRED_ENV_VARS.filter((key) => !process.env[key]);
if (missingEnv.length) {
  console.error(`Missing required env var(s): ${missingEnv.join(', ')} — set in server/.env`);
  process.exit(1);
}

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

const DRY_RUN = process.argv.includes('--dry-run');
const siteArg = process.argv.find((a) => a.startsWith('--site='));
const SITE_FILTER = siteArg ? siteArg.slice('--site='.length) : null;

// Shows the actual point of divergence, not just the first N characters —
// a long shared fragment (a real footer can run several KB) with one
// small change deep inside it would otherwise show two identical-looking
// truncated prefixes, which is useless for a human reviewing drift. Works
// on the ALREADY-NORMALIZED (whitespace-collapsed) strings the drift check
// itself compares, so the window is readable and the two snippets are
// directly comparable, at the cost of not preserving original formatting.
function diffWindow(normalizedA, normalizedB, context = 80) {
  let i = 0;
  const minLen = Math.min(normalizedA.length, normalizedB.length);
  while (i < minLen && normalizedA[i] === normalizedB[i]) i++;
  const start = Math.max(0, i - context);
  const snippet = (s) => {
    const end = Math.min(s.length, i + context);
    return `${start > 0 ? '…' : ''}${s.slice(start, end)}${end < s.length ? '…' : ''}`;
  };
  return { current: snippet(normalizedA), canonical: snippet(normalizedB), charOffset: i };
}

// Same reliable-stage caveat as backfill-is-static.js — scraping/
// prompt_compilation run inline before EITHER pipeline has touched the
// bridge, so bridge_response being null at those stages proves nothing.
const UNRELIABLE_STAGES = new Set(['scraping', 'prompt_compilation']);

async function findHtmlGenProjects() {
  const { data: generations, error } = await supabase
    .from('lpb_generations')
    .select('project_id, stage, bridge_response, created_at')
    .not('project_id', 'is', null)
    .order('created_at', { ascending: false });
  if (error) throw new Error(`Failed to fetch lpb_generations: ${error.message}`);

  const reliableByProject = new Map();
  for (const gen of generations) {
    if (reliableByProject.has(gen.project_id)) continue;
    if (!gen.stage || UNRELIABLE_STAGES.has(gen.stage)) continue;
    reliableByProject.set(gen.project_id, gen);
  }

  const htmlGenIds = [...reliableByProject.entries()].filter(([, gen]) => !gen.bridge_response).map(([id]) => id);
  if (!htmlGenIds.length) return [];

  const { data: projects, error: projError } = await supabase
    .from('lpb_projects')
    .select('id, company_name, github_repo, last_pushed_commit, logo_url, ga_measurement_id')
    .in('id', htmlGenIds)
    .order('id', { ascending: true });
  if (projError) throw new Error(`Failed to fetch lpb_projects: ${projError.message}`);

  return projects.filter((p) => p.github_repo); // nothing to migrate for a project never actually pushed
}

async function migrateOneProject(project) {
  const result = {
    id: project.id,
    cannotMigrate: null,
    cleanPages: [],
    driftedPages: [],
    structureNotFoundPages: [],
    alreadyMigratedPages: [],
    committed: false,
    commitSha: null,
  };

  const [org, repoName] = project.github_repo.split('/');

  let siteDir;
  try {
    siteDir = await ensureSiteFilesOnDisk({ projectId: project.id, org, repoName, ref: project.last_pushed_commit || 'main' });
    await fs.access(path.join(siteDir, 'index.html'));
  } catch (err) {
    result.cannotMigrate = `could not load site files from GitHub: ${err.message}`;
    return result;
  }

  let chrome;
  try {
    const raw = await fs.readFile(path.join(genConfig.runDir(project.id), 'shared-chrome.json'), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed?.navFragment || !parsed?.footerFragment) throw new Error('missing navFragment/footerFragment');
    chrome = { navFragment: parsed.navFragment, footerFragment: parsed.footerFragment };
  } catch (err) {
    result.cannotMigrate = `no shared-chrome.json found locally (server/gen/runs/${project.id}/shared-chrome.json): ${err.message}`;
    return result;
  }

  const logoOptions = { logoUrl: project.logo_url || null, companyName: project.company_name || null };
  const canonical = buildChromePartialContent(chrome, logoOptions);

  let fileNames;
  try {
    fileNames = (await fs.readdir(siteDir)).filter((f) => f.toLowerCase().endsWith('.html'));
  } catch (err) {
    result.cannotMigrate = `could not list pages in ${siteDir}: ${err.message}`;
    return result;
  }

  for (const fileName of fileNames) {
    const filePath = path.join(siteDir, fileName);
    const html = await fs.readFile(filePath, 'utf8');

    if (hasChromeMarkers(html)) {
      result.alreadyMigratedPages.push(fileName);
      continue;
    }

    const current = extractCurrentChromeFragments(html);
    if (!current.header || !current.footer) {
      result.structureNotFoundPages.push({ fileName, reason: 'could not find <nav id="nav">/<footer id="footer"> in the expected position' });
      continue;
    }

    const normCurrentHeader = normalizeHtmlForCompare(current.header);
    const normCanonicalHeader = normalizeHtmlForCompare(canonical.header);
    const normCurrentFooter = normalizeHtmlForCompare(current.footer);
    const normCanonicalFooter = normalizeHtmlForCompare(canonical.footer);
    const headerDrift = normCurrentHeader !== normCanonicalHeader;
    const footerDrift = normCurrentFooter !== normCanonicalFooter;
    if (headerDrift || footerDrift) {
      result.driftedPages.push({
        fileName,
        headerDrift,
        footerDrift,
        header: headerDrift ? diffWindow(normCurrentHeader, normCanonicalHeader) : null,
        footer: footerDrift ? diffWindow(normCurrentFooter, normCanonicalFooter) : null,
      });
      continue;
    }

    // Clean — the live page's current chrome already matches
    // shared-chrome.json (mod whitespace), so wrapping it in markers via
    // the EXACT same functions every other code path uses is a safe,
    // byte-equivalent (visually) change: existing content, now marked.
    const marked = injectAnalyticsSnippet(injectSharedChrome(html, chrome, logoOptions), project.ga_measurement_id || null);
    result.cleanPages.push({ fileName, filePath, newContent: marked });
  }

  if (!result.cleanPages.length) return result; // nothing safe to migrate for this project

  if (DRY_RUN) return result; // report only — no disk writes, no commit

  const headContent = buildHeadPartialContent('', project.ga_measurement_id || null);
  const filesToCommit = [
    { path: 'partials/header.html', content: canonical.header + '\n' },
    { path: 'partials/footer.html', content: canonical.footer + '\n' },
    { path: 'partials/head.html', content: headContent },
    ...result.cleanPages.map((p) => ({ path: p.fileName, content: p.newContent })),
  ];

  for (const p of result.cleanPages) {
    await fs.writeFile(p.filePath, p.newContent, 'utf8');
  }
  await fs.mkdir(path.join(siteDir, 'partials'), { recursive: true });
  await fs.writeFile(path.join(siteDir, 'partials', 'header.html'), canonical.header + '\n', 'utf8');
  await fs.writeFile(path.join(siteDir, 'partials', 'footer.html'), canonical.footer + '\n', 'utf8');
  await fs.writeFile(path.join(siteDir, 'partials', 'head.html'), headContent, 'utf8');

  const sha = await runExclusiveForProject(project.id, () =>
    commitFilesToRepo(org, repoName, 'main', filesToCommit, 'Add header/footer/head partials for shared chrome (migration)')
  );
  await supabase.from('lpb_projects').update({ last_pushed_commit: sha }).eq('id', project.id);
  result.committed = true;
  result.commitSha = sha;

  return result;
}

function printProjectReport(project, result) {
  console.log(`\n=== ${project.id} (${project.company_name || 'untitled'}) ===`);
  if (result.cannotMigrate) {
    console.log(`  CANNOT AUTO-MIGRATE — ${result.cannotMigrate}`);
    return;
  }
  console.log(`  clean (safe to migrate): ${result.cleanPages.length} — ${result.cleanPages.map((p) => p.fileName).join(', ') || '(none)'}`);
  console.log(`  already migrated (markers present, skipped): ${result.alreadyMigratedPages.length} — ${result.alreadyMigratedPages.join(', ') || '(none)'}`);
  if (result.driftedPages.length) {
    console.log(`  DRIFT DETECTED — left untouched, not migrated: ${result.driftedPages.length}`);
    for (const d of result.driftedPages) {
      console.log(`    - ${d.fileName}`);
      if (d.headerDrift) {
        console.log(`        header diverges at normalized char ${d.header.charOffset}:`);
        console.log(`          current:   ${d.header.current}`);
        console.log(`          canonical: ${d.header.canonical}`);
      }
      if (d.footerDrift) {
        console.log(`        footer diverges at normalized char ${d.footer.charOffset}:`);
        console.log(`          current:   ${d.footer.current}`);
        console.log(`          canonical: ${d.footer.canonical}`);
      }
    }
  }
  if (result.structureNotFoundPages.length) {
    console.log(`  structure not found — left untouched: ${result.structureNotFoundPages.length}`);
    for (const s of result.structureNotFoundPages) console.log(`    - ${s.fileName}: ${s.reason}`);
  }
  if (!result.cleanPages.length) {
    console.log('  Nothing safe to migrate for this project — no commit.');
    return;
  }
  if (DRY_RUN) {
    console.log('  DRY RUN — would write partials/header.html, partials/footer.html, partials/head.html and commit+push the above clean page(s). No writes made.');
  } else {
    console.log(result.committed ? `  Committed and pushed — new commit ${result.commitSha}` : '  Commit FAILED — see error above');
  }
}

async function main() {
  console.log(DRY_RUN ? '=== DRY RUN — no writes, no commits ===' : '=== LIVE RUN — will write partials/ and commit+push to each client repo ===');
  if (SITE_FILTER) console.log(`Filtering to --site=${SITE_FILTER}`);

  let projects = await findHtmlGenProjects();
  if (SITE_FILTER) projects = projects.filter((p) => p.id === SITE_FILTER);

  if (!projects.length) {
    console.log('\nNo matching HTML-gen project(s) found.');
    return;
  }
  console.log(`\nFound ${projects.length} HTML-gen project(s) to check.`);

  const cannotMigrateList = [];
  let totalCleanPages = 0;
  let totalDrifted = 0;
  let committedCount = 0;

  for (const project of projects) {
    let result;
    try {
      result = await migrateOneProject(project);
    } catch (err) {
      result = { cannotMigrate: `unexpected error: ${err.message}` };
    }
    printProjectReport(project, result);
    if (result.cannotMigrate) cannotMigrateList.push({ id: project.id, reason: result.cannotMigrate });
    totalCleanPages += result.cleanPages?.length || 0;
    totalDrifted += result.driftedPages?.length || 0;
    if (result.committed) committedCount++;
  }

  console.log('\n=== SUMMARY ===');
  console.log(`Projects checked: ${projects.length}`);
  console.log(`Pages safe to migrate (clean): ${totalCleanPages}`);
  console.log(`Pages flagged with drift (left untouched): ${totalDrifted}`);
  console.log(`Projects committed+pushed: ${committedCount}${DRY_RUN ? ' (dry run — always 0)' : ''}`);
  console.log(`Projects that cannot auto-migrate (no shared-chrome.json or load failure): ${cannotMigrateList.length}`);
  for (const c of cannotMigrateList) console.log(`  - ${c.id}: ${c.reason}`);
}

main().catch((err) => {
  console.error('FAILED:', err.message);
  console.error(err.stack);
  process.exit(1);
});
