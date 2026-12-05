// One-off backfill for landingpage_projects.is_static on rows created BEFORE that
// column existed (see supabase/schema.sql's own comment on it, and
// server/lib/validate.js's options.static branch, which now sets it going
// forward for every new/resumed HTML-gen build). Every row already defaults
// to `false` (the schema's own default) — this script only needs to find
// and correct the ones that should actually be `true`.
//
// Mirrors server/routes/generations.js's own isHtmlGen derivation EXACTLY
// (`const isHtmlGen = !gen.bridge_response;`), including its documented
// caveat about which generation row is safe to trust: a generation whose
// `stage` is still `scraping`/`prompt_compilation` has no bridge_response
// for EITHER pipeline (both run those two stages inline, before either one
// has ever touched the MCP bridge) — so that absence proves nothing about
// which pipeline built the project. Only a generation that reached
// `site_building` or later is a reliable signal, same as that file's own
// comment. Per project, this uses the MOST RECENT such generation.
//
// A project with no generation that ever reached a reliable stage (e.g. one
// where every attempt died during scraping) is left untouched at its
// current value and reported separately — there's nothing reliable to
// derive there.
//
// Usage (from the server/ directory, or anywhere — paths below are
// resolved relative to this file, not cwd):
//   node backfill-is-static.js            — PREVIEW ONLY, writes nothing
//   node backfill-is-static.js --apply    — writes the changes shown above
//
// Reads SUPABASE_URL/SUPABASE_KEY from server/.env directly (not
// server/env.js's full required-vars gate — this script has no need for
// GITHUB_TOKEN/MCP_BRIDGE_TOKEN/etc., only these two).
//
// NOT yet run against the live DB. NOT committed. Review the preview output
// carefully before ever passing --apply.

import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '.env') });

const REQUIRED_ENV_VARS = ['SUPABASE_URL', 'SUPABASE_KEY'];
const missing = REQUIRED_ENV_VARS.filter((key) => !process.env[key]);
if (missing.length) {
  console.error(`Missing required env var(s): ${missing.join(', ')} — set in server/.env`);
  process.exit(1);
}

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

// Same reasoning as routes/generations.js's own isHtmlGen comment — these
// two stages run inline in POST /api/generate before EITHER pipeline has
// ever called the bridge, so bridge_response is null for both regardless
// of which one is building — not a usable signal at those stages.
const UNRELIABLE_STAGES = new Set(['scraping', 'prompt_compilation']);

async function main() {
  const apply = process.argv.includes('--apply');
  console.log(apply ? '=== APPLY MODE — will write changes ===\n' : '=== PREVIEW MODE (default) — no writes; pass --apply to actually update rows ===\n');

  const { data: projects, error: projectsError } = await supabase
    .from('landingpage_projects')
    .select('id, company_name, is_static')
    .order('id', { ascending: true });
  if (projectsError) {
    console.error('Failed to fetch landingpage_projects:', projectsError.message);
    process.exit(1);
  }

  const { data: generations, error: generationsError } = await supabase
    .from('landingpage_generations')
    .select('id, project_id, stage, bridge_response, created_at')
    .not('project_id', 'is', null)
    .order('created_at', { ascending: false });
  if (generationsError) {
    console.error('Failed to fetch landingpage_generations:', generationsError.message);
    process.exit(1);
  }

  // generations[] is already sorted newest-first, so the first (reliable)
  // match per project_id is the most recent one — exactly what we want.
  const relevantGenByProject = new Map();
  for (const gen of generations) {
    if (relevantGenByProject.has(gen.project_id)) continue;
    if (!gen.stage || UNRELIABLE_STAGES.has(gen.stage)) continue;
    relevantGenByProject.set(gen.project_id, gen);
  }

  const toUpdate = [];
  const skippedNoReliableGen = [];
  let alreadyCorrectCount = 0;

  for (const project of projects) {
    const gen = relevantGenByProject.get(project.id);
    if (!gen) {
      skippedNoReliableGen.push(project);
      continue;
    }
    const derivedIsStatic = !gen.bridge_response;
    if (Boolean(project.is_static) === derivedIsStatic) {
      alreadyCorrectCount++;
      continue;
    }
    toUpdate.push({ project, derivedIsStatic, genId: gen.id, genStage: gen.stage });
  }

  console.log(`Projects total: ${projects.length}`);
  console.log(`Already correct: ${alreadyCorrectCount}`);
  console.log(`Skipped — no generation reached a reliable stage (site_building or later): ${skippedNoReliableGen.length}`);
  console.log(`Would change: ${toUpdate.length}\n`);

  if (skippedNoReliableGen.length) {
    console.log('--- SKIPPED (left at current value — nothing reliable to derive from) ---');
    for (const p of skippedNoReliableGen) {
      console.log(`  ${p.id} (${p.company_name || 'untitled'}) — current is_static=${p.is_static}`);
    }
    console.log('');
  }

  if (toUpdate.length) {
    console.log('--- WOULD CHANGE ---');
    for (const { project, derivedIsStatic, genId, genStage } of toUpdate) {
      console.log(
        `  ${project.id} (${project.company_name || 'untitled'}): is_static ${project.is_static} -> ${derivedIsStatic}  (based on generation ${genId}, stage=${genStage})`
      );
    }
    console.log('');
  }

  if (!apply) {
    console.log('Preview only — no changes written. Re-run with --apply to write these changes.');
    return;
  }

  console.log('Applying changes...');
  let succeeded = 0;
  let failed = 0;
  for (const { project, derivedIsStatic } of toUpdate) {
    const { error } = await supabase.from('landingpage_projects').update({ is_static: derivedIsStatic }).eq('id', project.id);
    if (error) {
      console.error(`  FAILED ${project.id}: ${error.message}`);
      failed++;
    } else {
      console.log(`  OK ${project.id} -> is_static=${derivedIsStatic}`);
      succeeded++;
    }
  }
  console.log(`\nDone — ${succeeded} updated, ${failed} failed.`);
}

main().catch((err) => {
  console.error('FAILED:', err.message);
  console.error(err.stack);
  process.exit(1);
});
