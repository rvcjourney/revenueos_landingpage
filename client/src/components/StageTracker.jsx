import { Check, X, CircleDot, Minus } from 'lucide-react';
import { STAGES, stageDisplayStatus, formatElapsed } from '../hooks/useGenerationProgress.js';

// Extracted from the original App.jsx's inline stage-list rendering — same
// per-stage status logic (pending/running/done/failed), now reusable icons
// (lucide) instead of literal Unicode glyphs.
export default function StageTracker({ progress, now }) {
  return (
    <div className="space-y-1">
      {STAGES.map((s) => {
        const st = stageDisplayStatus(s.key, progress);
        // HTML-gen only — the Replit path never writes subStage (see
        // generate.js's runHtmlGenBuild()/generations.js's GET /:id), so
        // progress.subStage is always null/undefined for a Replit-path row
        // and this line never renders there; a plain label is shown exactly
        // as before this change. Only shown for the currently-running row —
        // a done/pending stage has nothing live to report.
        const showSubStage = st === 'running' && progress?.subStage;
        return (
          <div key={s.key} className="py-1.5">
            <div className="flex items-center justify-between">
              <span className={`text-sm ${st === 'pending' ? 'text-slate-400' : 'text-slate-700'}`}>{s.label}</span>
              <span
                className={`flex items-center gap-1.5 text-sm ${
                  st === 'failed'
                    ? 'text-red-600'
                    : st === 'done'
                      ? 'text-emerald-600'
                      : st === 'running'
                        ? 'text-amber-600 font-medium'
                        : 'text-slate-300'
                }`}
              >
                {st === 'pending' && <Minus className="w-4 h-4" />}
                {st === 'running' && (
                  <>
                    <CircleDot className="w-4 h-4 animate-pulse" />
                    {formatElapsed(now - new Date(progress.updatedAt).getTime())}
                  </>
                )}
                {st === 'done' && <Check className="w-4 h-4" />}
                {st === 'failed' && <X className="w-4 h-4" />}
              </span>
            </div>
            {showSubStage && <p className="text-xs text-slate-400 mt-0.5">{progress.subStage}</p>}
          </div>
        );
      })}
    </div>
  );
}
