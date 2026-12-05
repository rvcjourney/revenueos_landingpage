import { Check, AlertTriangle, Info, RefreshCw } from 'lucide-react';
import Button from './ui/Button.jsx';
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

// What went wrong, in plain language, and the one thing the user can do
// about it — driven by the server's `failure` object (server/routes/
// generations.js's describeFailure(): kind/title/message/action, never raw
// error text). Exported so the admin view can show the same recovery
// button under its technical tracker.
export function FailureNotice({ failure, onPublish, publishing, onRebuild, rebuilding }) {
  if (!failure) return null;
  // "Built, but can't publish here" isn't really an error for the user —
  // amber, not red, and no button.
  const soft = failure.kind === 'publish_unavailable';
  return (
    <div className={`rounded-xl border px-4 py-3 ${soft ? 'border-amber-200 bg-amber-50' : 'border-red-200 bg-red-50'}`}>
      <div className="flex items-start gap-2">
        {soft ? (
          <Info className="w-4 h-4 text-amber-600 mt-0.5 shrink-0" />
        ) : (
          <AlertTriangle className="w-4 h-4 text-red-600 mt-0.5 shrink-0" />
        )}
        <div className="min-w-0">
          <p className={`text-sm font-semibold ${soft ? 'text-amber-900' : 'text-red-800'}`}>{failure.title}</p>
          <p className={`text-sm mt-0.5 ${soft ? 'text-amber-800' : 'text-red-700'}`}>{failure.message}</p>
        </div>
      </div>
      {failure.action === 'publish' && onPublish && (
        <Button size="sm" className="mt-3" onClick={onPublish} loading={publishing} disabled={publishing}>
          <RefreshCw className="w-3.5 h-3.5" /> Try publishing again
        </Button>
      )}
      {/* Restarts THIS project's build from the details it was created
          with — the user never re-enters anything. */}
      {failure.action === 'rebuild' && onRebuild && (
        <Button size="sm" className="mt-3" onClick={onRebuild} loading={rebuilding} disabled={rebuilding}>
          <RefreshCw className="w-3.5 h-3.5" /> Rebuild website
        </Button>
      )}
    </div>
  );
}

export default function SimpleStatus({ progress, onPublish, publishing, onRebuild, rebuilding }) {
  if (progress?.stage_status === 'failed') {
    // Older servers don't send `failure` — keep a sensible fallback.
    const failure = progress.failure || {
      kind: 'build_failed',
      title: "We couldn't finish building your site",
      message: 'Please try again. If it happens again, contact support.',
      action: 'rebuild',
    };
    return (
      <FailureNotice failure={failure} onPublish={onPublish} publishing={publishing} onRebuild={onRebuild} rebuilding={rebuilding} />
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
