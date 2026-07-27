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
        return (
          <div key={s.key} className="flex items-center justify-between py-1.5">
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
        );
      })}
    </div>
  );
}
