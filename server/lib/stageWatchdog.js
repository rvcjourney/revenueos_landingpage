import { supabase } from './supabase.js';
import { logger } from './logger.js';

const LOG = '[watchdog]';

// Per-stage staleness thresholds — how long a row can sit at
// stage_status='running' with no updated_at movement before the sweep below
// treats it as abandoned rather than still legitimately working. Read-only
// ground-mapping done first (CLAUDE.md's watchdog investigation) confirmed
// updated_at is unconditionally bumped by BOTH writers of stage/stage_status
// in this codebase — setStage() (./stages.js) and setEditStatus()
// (routes/generations.js) — no third writer exists — so "running AND
// updated_at older than a threshold" is a safe staleness signal, not a
// guess.
//
// Thresholds are deliberately generous and per-stage, not one flat value —
// real stage durations vary enormously in this pipeline. Too SHORT
// auto-fails a job that was always going to finish on its own (a real
// regression, not a recovery); too LONG just means a genuinely stuck row
// sits broken a little longer before this sweep catches it, which is the
// safer direction to err in. Every default below is env-overridable so a
// deployment can tighten/loosen without a code change.
const SITE_BUILDING_MS = Number(process.env.WATCHDOG_SITE_BUILDING_MS) || 3 * 60 * 60 * 1000; // 3h
const IMAGE_MS = Number(process.env.WATCHDOG_IMAGE_MS) || 30 * 60 * 1000; // 30min
const EDIT_MS = Number(process.env.WATCHDOG_EDIT_MS) || 45 * 60 * 1000; // 45min
const DEFAULT_MS = Number(process.env.WATCHDOG_DEFAULT_MS) || 20 * 60 * 1000; // 20min

// site_building is the pipeline's one genuinely multi-minute (HTML-gen can
// run well past that) stage with no finer-grained progress signal beyond
// sub_stage text — see that column's own schema comment. replit_building is
// an older synonym stage name for the same Replit-path step (seen in
// buildPoller.js's resumeInterruptedPolls() query and generations.js's
// /resume switch) — given the same generous threshold, not the short
// default, since a row using that name is doing the same kind of
// long-running work.
//
// image_manifest/image_generation/image_injection scale with how many
// images are in a project's manifest — sequential Gemini calls, one retry
// each, can run for a while on a large manifest.
//
// 'live' is the edit-flow case specifically: setEditStatus() intentionally
// leaves `stage` UNCHANGED while editing an already-live project (see the
// block comment on this in routes/generations.js), so a stuck multi-page
// edit shows up as stage='live', stage_status='running' — this is the exact
// incident this watchdog exists to catch. Its own longer-than-default
// threshold and distinct error message (buildErrorMessage() below) reflect
// that a stuck row here could mean a large multi-page edit was still
// genuinely in flight, and that auto-recovering it may leave some pages
// already edited and others not.
//
// Every other implemented stage (STAGES in ./stages.js, minus the three
// groups above) is comparatively short-lived in normal operation — a single
// API call or a small bounded poll — so they share the flat default.
const STAGE_THRESHOLDS_MS = {
  site_building: SITE_BUILDING_MS,
  replit_building: SITE_BUILDING_MS,
  image_manifest: IMAGE_MS,
  image_generation: IMAGE_MS,
  image_injection: IMAGE_MS,
  live: EDIT_MS,
  scraping: DEFAULT_MS,
  prompt_compilation: DEFAULT_MS,
  preview_ready: DEFAULT_MS,
  github_sync: DEFAULT_MS,
  validation: DEFAULT_MS,
  image_verification: DEFAULT_MS,
  deployment: DEFAULT_MS,
};

function getThresholdMs(stage) {
  return STAGE_THRESHOLDS_MS[stage] ?? DEFAULT_MS;
}

function buildErrorMessage(stage, stuckMinutes) {
  if (stage === 'live') {
    return 'Auto-recovered after timeout — your changes may have partially applied. Please re-check the affected pages and re-publish.';
  }
  return `Auto-recovered by watchdog: this step stopped responding after ${stuckMinutes} min (likely an interrupted process). Please try again.`;
}

// Marks ONE stale row failed. Writes stage_status/error_message/sub_stage/
// updated_at directly — the exact same write shape setStage() (./stages.js)
// and setEditStatus() (routes/generations.js) already use — rather than
// importing either of them, since both are local to their own module
// (setEditStatus is non-exported) or would pull in an unrelated file
// (setStage) for a one-line update this can just do inline against the
// already-shared supabase client. `stage` is deliberately left UNTOUCHED —
// same convention the edit flow itself already established, and for the
// same reason: changing it could make stageDisplayStatus()'s positional
// done/pending logic (client/src/hooks/useGenerationProgress.js) regress a
// stage that's actually still true (e.g. showing 'live' as pending again for
// a site that's still genuinely live).
//
// Guarded with .eq('stage_status', 'running') so a row that finished for
// real (by whatever process was actually running it) in the gap between
// this sweep's initial select and this write is left alone rather than
// incorrectly overwritten — a plain optimistic-concurrency check, not a
// transaction.
async function recoverOneRow(row) {
  const stuckMinutes = Math.round((Date.now() - new Date(row.updated_at).getTime()) / 60000);
  const message = buildErrorMessage(row.stage, stuckMinutes);

  const { data, error } = await supabase
    .from('landingpage_generations')
    .update({
      stage_status: 'failed',
      error_message: message,
      sub_stage: null,
      updated_at: new Date().toISOString(),
    })
    .eq('id', row.id)
    .eq('stage_status', 'running')
    .select('id');
  if (error) {
    logger.error(
      `${LOG} generation=${row.id} project=${row.project_id || '(none)'} stage=${row.stage} — failed to write recovery: ${error.message}`
    );
    return false;
  }
  if (!data?.length) {
    // Race: something else (the real process, or a concurrent sweep tick)
    // already moved this row off 'running' between the select below and
    // this write — not a bug, just lost the race harmlessly.
    logger.info(
      `${LOG} generation=${row.id} project=${row.project_id || '(none)'} stage=${row.stage} — skipped, no longer 'running' by the time of the write`
    );
    return false;
  }

  logger.info(
    `${LOG} recovered generation=${row.id} project=${row.project_id || '(none)'} stage=${row.stage} — stuck ${stuckMinutes} min, marked failed`
  );
  return true;
}

// Runs one background sweep over every generation currently sitting at
// stage_status='running', auto-failing any whose updated_at is older than
// its stage's own threshold (STAGE_THRESHOLDS_MS above). See CLAUDE.md's
// watchdog ground-mapping investigation for why this is safe: updated_at is
// reliably bumped on every real stage write, and no automatic recovery of
// this kind existed anywhere in the codebase before this file — only a
// manual POST /:id/resume (routes/generations.js) and a boot-time-only
// recovery scoped to site_building (buildPoller.js's resumeInterruptedPolls()).
//
// Never throws — every row is individually try/caught, same "one bad row
// can't stop the rest of the sweep" convention as runDomainVerificationSweep()
// (./domainVerifyJob.js) and runScheduledPublishes() (pseo/scheduler.js).
// Called by the setInterval wiring in server/index.js; also safe to call
// directly (e.g. a future manual-trigger endpoint, or a Node REPL) for
// on-demand testing.
export async function runStageWatchdogSweep() {
  logger.info(`${LOG} sweep starting`);

  const { data: rows, error } = await supabase
    .from('landingpage_generations')
    .select('id, project_id, stage, updated_at')
    .eq('stage_status', 'running');
  if (error) {
    logger.error(`${LOG} Supabase select from landingpage_generations failed — aborting this sweep: ${error.message}`);
    return;
  }
  if (!rows?.length) {
    logger.info(`${LOG} nothing to check — no generations currently running`);
    return;
  }

  let recovered = 0;

  for (const row of rows) {
    try {
      const staleMs = Date.now() - new Date(row.updated_at).getTime();
      const thresholdMs = getThresholdMs(row.stage);
      if (staleMs <= thresholdMs) continue;
      const didRecover = await recoverOneRow(row);
      if (didRecover) recovered++;
    } catch (err) {
      // recoverOneRow()'s own Supabase call already checks its error and
      // never throws — this is only a safety net for a genuinely unexpected
      // bug, same convention as every other sweep in this codebase.
      logger.error(`${LOG} generation=${row.id} — recovery check failed unexpectedly: ${err?.stack || err}`);
    }
  }

  logger.info(`${LOG} sweep complete — ${rows.length} running, ${recovered} recovered`);
}
