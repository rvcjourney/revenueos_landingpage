import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchGenerationProgress } from '../api.js';

// Mirrors server/lib/stages.js's STAGES — every stage is implemented.
export const STAGES = [
  { key: 'scraping', label: 'Scraping website' },
  { key: 'prompt_compilation', label: 'Compiling prompt' },
  { key: 'site_building', label: 'Building your site' },
  { key: 'image_manifest', label: 'Preparing images' },
  { key: 'image_generation', label: 'Generating images' },
  { key: 'image_injection', label: 'Placing images' },
  // HTML-gen path only — the generation stops here (stage_status 'done')
  // until a separate, user-triggered "Publish" action pushes/deploys it (a
  // later step). The Replit path never sets this stage (see
  // server/lib/stages.js's own comment on the exact same insertion point).
  { key: 'preview_ready', label: 'Ready to preview' },
  { key: 'github_sync', label: 'Syncing to GitHub' },
  { key: 'validation', label: 'Validating' },
  { key: 'image_verification', label: 'Verifying images' },
  { key: 'deployment', label: 'Deploying' },
  { key: 'live', label: 'Live' },
];

const FINAL_STAGE_KEY = STAGES[STAGES.length - 1].key;

// User-facing labels for non-admins — the real STAGES list above exposes
// internal architecture (Replit, GitHub, validation checks) that regular
// users must never see (admin-only, via ProjectDetail's isAdmin check).
// Each real stage maps to one of these four friendly phases.
export const FRIENDLY_PHASES = ['Setting up your site', 'Building', 'Almost ready', 'Live!'];

const FRIENDLY_PHASE_BY_STAGE = {
  scraping: 0,
  prompt_compilation: 0,
  site_building: 1,
  image_manifest: 1,
  image_generation: 1,
  image_injection: 1,
  // Mapped into the same "Almost ready" bucket as the push/deploy stages
  // for now, purely so the coarse 4-phase view has something reasonable to
  // show and the poll can stop cleanly — this is a resting/waiting-for-you
  // state, not really "almost ready" in the automated sense the other
  // stages in this bucket mean. Worth revisiting once the actual publish UI
  // (a later step) exists — non-admins may need their own explicit
  // "waiting for you to publish" messaging rather than sharing this bucket.
  preview_ready: 2,
  github_sync: 2,
  validation: 2,
  image_verification: 2,
  deployment: 2,
  live: 3,
};

// A generation written before this rename can still hold the old stage
// name until the one-time DB migration runs (see CLAUDE.md's own note on
// this rename) — every place below that compares progress.stage's
// IDENTITY against STAGES/the friendly-phase map routes through this
// first, so neither the admin StageTracker nor the non-admin SimpleStatus
// regresses to "all pending"/phase-0 for an unmigrated row.
export function normalizeStageKey(stage) {
  return stage === 'replit_building' ? 'site_building' : stage;
}

export function friendlyPhaseIndex(stageKey) {
  return FRIENDLY_PHASE_BY_STAGE[normalizeStageKey(stageKey)] ?? 0;
}

export function isPipelineFinished(data) {
  return (
    (data.stage === FINAL_STAGE_KEY && data.stage_status === 'done') ||
    // preview_ready/done is a deliberate resting state for the HTML-gen
    // path (server/lib/stages.js) — the generation is genuinely over for
    // now, awaiting a separate "Publish" action, not still running. Without
    // this, the poll below would never stop (the row never reaches `live`
    // on its own from here) and the elapsed-time ticker would run forever.
    (data.stage === 'preview_ready' && data.stage_status === 'done') ||
    data.stage_status === 'failed'
  );
}

// Pre-filter only — the server (POST /:id/resume) is the real source of
// truth and will reject a bad guess with a clear 4xx; this just decides
// whether to show the button at all, mirroring the investigation's
// resumability map (server/routes/generations.js's /resume switch) without
// duplicating its internals.
export function isResumable(progress) {
  if (!progress?.stage) return false;
  const stage = normalizeStageKey(progress.stage);
  const { stage_status } = progress;

  if (stage === 'scraping' || stage === 'prompt_compilation') return false;

  // The free-recovery trap: a generation stuck at site_building/done
  // never shows up as stage_status==='failed' (isPipelineFinished() above
  // doesn't even stop polling for it) — this stage gets its OWN condition,
  // checked before the general failed-only rule below, or the button would
  // never appear for exactly the case this endpoint was built to fix.
  if (stage === 'site_building') return stage_status === 'done';

  if (stage_status !== 'failed') return false;

  // Replit-legacy-only stage names — an HTML-gen row's bridgeResponse is
  // always falsy (never set for that path), so this structurally never
  // fires for a modern generation.
  if (stage === 'image_manifest' || stage === 'image_generation' || stage === 'image_injection') {
    return !!progress.bridgeResponse;
  }

  // github_sync / validation / image_verification / deployment / live —
  // each one's prerequisite (github_repo, etc.) is guaranteed already set
  // once the stage was ever reached at all, per the investigation. An
  // explicit allowlist, not a bare fallback — a stage name not in this
  // list (an unrecognized one, or e.g. preview_ready/failed, which the
  // real pipeline never sets but the backend's /resume switch also has no
  // case for) must read as not resumable, not silently fall through to
  // true. Found by the offline predicate test suite: the original
  // unconditional `return true;` here incorrectly returned true for any
  // failed stage not explicitly excluded above, not just these five.
  if (stage === 'github_sync' || stage === 'validation' || stage === 'image_verification' || stage === 'deployment' || stage === 'live') {
    return true;
  }
  return false;
}

export function stageDisplayStatus(stageKey, progress) {
  if (!progress?.stage) return 'pending';
  const currentIdx = STAGES.findIndex((s) => s.key === normalizeStageKey(progress.stage));
  const idx = STAGES.findIndex((s) => s.key === stageKey);
  if (idx < currentIdx) return 'done';
  if (idx > currentIdx) return 'pending';
  return progress.stage_status;
}

// Extracted from the original single-file App.jsx's inline polling effect —
// same behavior, just reusable now that ProjectDetail needs it too: polls
// every 5s, fetches immediately rather than waiting for the first tick,
// stops only once the FINAL stage reaches 'done' or any stage 'failed'
// (every intermediate stage also passes through 'done' on its way to the
// next one, so stopping on any 'done' would go silent mid-run).
//
// Also exposes `refetch` (one immediate fetch, e.g. right after an action
// whose result you need NOW rather than on the next tick) and
// `ensurePolling` (restarts the 5s interval if it isn't already running).
// Both exist for a real gap found while wiring the preview-refresh fix:
// once a generation reaches ANY resting state isPipelineFinished()
// recognizes (preview_ready/done, live/done, failed), the poll stops
// itself and NOTHING restarts it afterward unless `generationId` itself
// changes — which it doesn't for either Publish or an edit on an existing
// project (same generation throughout). Without ensurePolling(), clicking
// Publish from a resting state would silently never show progress in the
// UI at all; without refetch(), a just-completed edit's fresh
// hasUnpublishedEdits flag wouldn't reach the component until the next
// unrelated poll tick, if the poll was even still running.
export function useGenerationProgress(generationId) {
  const [progress, setProgress] = useState(null);
  const [now, setNow] = useState(Date.now());
  const intervalRef = useRef(null);

  const poll = useCallback(async () => {
    if (!generationId) return null;
    try {
      const data = await fetchGenerationProgress(generationId);
      setProgress(data);
      if (isPipelineFinished(data) && intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
      return data;
    } catch {
      // transient poll/refetch error — try again next tick (or let the
      // caller decide whether to retry a manual refetch)
      return null;
    }
  }, [generationId]);

  const ensurePolling = useCallback(() => {
    if (intervalRef.current || !generationId) return;
    intervalRef.current = setInterval(poll, 5000);
  }, [generationId, poll]);

  useEffect(() => {
    if (!generationId) return undefined;
    setProgress(null);
    poll();
    intervalRef.current = setInterval(poll, 5000);
    return () => {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
    };
  }, [generationId, poll]);

  // Ticks once a second so elapsed-time displays update live, independent of
  // the 5s poll cadence.
  useEffect(() => {
    if (!generationId || !progress || isPipelineFinished(progress)) return;
    const tickId = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tickId);
  }, [generationId, progress]);

  return { progress, now, refetch: poll, ensurePolling };
}

export function formatElapsed(ms) {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}
