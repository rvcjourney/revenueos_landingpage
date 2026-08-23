import { Check } from 'lucide-react';
import { FRIENDLY_PHASES, friendlyPhaseIndex } from '../hooks/useGenerationProgress.js';

// The non-admin view — no stage names, repo links, generation ids, or raw
// error text. Just four friendly phases and, on failure, one generic
// message. See CLAUDE.md for why: the full StageTracker exposes internal
// architecture (Replit, GitHub, validation) that regular users must not see.
// Same connected-timeline presentation as StageTracker, simplified — no
// elapsed-time readout, since these four phases are coarse by design.
function PhaseNode({ state }) {
  if (state === 'done') {
    return (
      <span className="relative z-10 flex items-center justify-center w-6 h-6 rounded-full bg-accent-600 shrink-0">
        <Check className="w-3.5 h-3.5 text-white" strokeWidth={3} />
      </span>
    );
  }
  if (state === 'active') {
    return (
      <span className="relative z-10 flex items-center justify-center w-6 h-6 rounded-full bg-accent-50 ring-2 ring-accent-500 shrink-0">
        <span className="w-2 h-2 rounded-full bg-accent-600 animate-pulse" />
      </span>
    );
  }
  return <span className="relative z-10 w-6 h-6 rounded-full border-2 border-slate-200 bg-white shrink-0" />;
}

export default function SimpleStatus({ progress }) {
  if (progress?.stage_status === 'failed') {
    return (
      <p className="text-sm text-red-600">
        Something went wrong while building your site. We've been notified and are looking into it.
      </p>
    );
  }

  const currentIdx = progress?.stage ? friendlyPhaseIndex(progress.stage) : 0;
  const isLive = progress?.stage === 'live' && progress?.stage_status === 'done';

  return (
    <div>
      {FRIENDLY_PHASES.map((label, i) => {
        const state = i < currentIdx ? 'done' : i === currentIdx ? (isLive ? 'done' : 'active') : 'pending';
        const isLast = i === FRIENDLY_PHASES.length - 1;
        return (
          <div key={label} className="flex gap-3">
            <div className="flex flex-col items-center">
              <PhaseNode state={state} />
              {!isLast && <div className={`w-px flex-1 my-0.5 ${state === 'done' ? 'bg-accent-200' : 'bg-slate-200'}`} />}
            </div>
            <div className={`min-w-0 flex-1 ${isLast ? '' : 'pb-4'}`}>
              <span className={`text-sm pt-0.5 block ${state === 'pending' ? 'text-slate-400' : 'text-slate-800'} ${state === 'active' ? 'font-medium' : ''}`}>
                {label}
              </span>
              {/* HTML-gen only — always null for a Replit-path row (that path
                  never writes subStage), so this line simply never renders
                  there and every other phase is unchanged from before. */}
              {state === 'active' && progress?.subStage && (
                <p key={progress.subStage} className="text-xs text-accent-600 mt-1 animate-fade-in">
                  {progress.subStage}
                </p>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
