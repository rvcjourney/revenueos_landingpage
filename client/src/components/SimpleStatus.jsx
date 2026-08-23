import { Check, Loader2 } from 'lucide-react';
import { FRIENDLY_PHASES, friendlyPhaseIndex } from '../hooks/useGenerationProgress.js';

// The non-admin view — no stage names, repo links, generation ids, or raw
// error text. Just four friendly phases and, on failure, one generic
// message. See CLAUDE.md for why: the full StageTracker exposes internal
// architecture (Replit, GitHub, validation) that regular users must not see.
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
    <div className="space-y-3">
      {FRIENDLY_PHASES.map((label, i) => {
        const state = i < currentIdx ? 'done' : i === currentIdx ? (isLive ? 'done' : 'active') : 'pending';
        return (
          <div key={label} className="flex items-start gap-2.5">
            {state === 'done' && <Check className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />}
            {state === 'active' && <Loader2 className="w-4 h-4 text-indigo-600 animate-spin shrink-0 mt-0.5" />}
            {state === 'pending' && <div className="w-4 h-4 rounded-full border-2 border-slate-200 shrink-0 mt-0.5" />}
            <div>
              <span className={`text-sm ${state === 'pending' ? 'text-slate-400' : 'text-slate-700'}`}>{label}</span>
              {/* HTML-gen only — always null for a Replit-path row (that path
                  never writes subStage), so this line simply never renders
                  there and every other phase is unchanged from before. */}
              {state === 'active' && progress?.subStage && (
                <p className="text-xs text-slate-400">{progress.subStage}</p>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
