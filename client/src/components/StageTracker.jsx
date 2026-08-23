import { Check, X } from 'lucide-react';
import { STAGES, stageDisplayStatus, formatElapsed } from '../hooks/useGenerationProgress.js';

// Same per-stage status logic (pending/running/done/failed) as before —
// only the visual presentation changed, to a vertical timeline (connected
// nodes + a line) instead of a flat list with a right-aligned icon.
function StageNode({ status }) {
  if (status === 'done') {
    return (
      <span className="relative z-10 flex items-center justify-center w-6 h-6 rounded-full bg-accent-600 shrink-0">
        <Check className="w-3.5 h-3.5 text-white" strokeWidth={3} />
      </span>
    );
  }
  if (status === 'failed') {
    return (
      <span className="relative z-10 flex items-center justify-center w-6 h-6 rounded-full bg-red-600 shrink-0">
        <X className="w-3.5 h-3.5 text-white" strokeWidth={3} />
      </span>
    );
  }
  if (status === 'running') {
    return (
      <span className="relative z-10 flex items-center justify-center w-6 h-6 rounded-full bg-accent-50 ring-2 ring-accent-500 shrink-0">
        <span className="w-2 h-2 rounded-full bg-accent-600 animate-pulse" />
      </span>
    );
  }
  return <span className="relative z-10 w-6 h-6 rounded-full border-2 border-slate-200 bg-white shrink-0" />;
}

export default function StageTracker({ progress, now }) {
  return (
    <div>
      {STAGES.map((s, i) => {
        const st = stageDisplayStatus(s.key, progress);
        const isLast = i === STAGES.length - 1;
        // HTML-gen only — the Replit path never writes subStage (see
        // generate.js's runHtmlGenBuild()/generations.js's GET /:id), so
        // progress.subStage is always null/undefined for a Replit-path row
        // and this line never renders there; a plain label is shown exactly
        // as before this change. Only shown for the currently-running row —
        // a done/pending stage has nothing live to report.
        const showSubStage = st === 'running' && progress?.subStage;
        return (
          <div key={s.key} className="flex gap-3">
            <div className="flex flex-col items-center">
              <StageNode status={st} />
              {!isLast && <div className={`w-px flex-1 my-0.5 ${st === 'done' ? 'bg-accent-200' : 'bg-slate-200'}`} />}
            </div>
            <div className={`min-w-0 flex-1 ${isLast ? '' : 'pb-4'}`}>
              <div className="flex items-center justify-between gap-2 pt-0.5">
                <span
                  className={`text-sm transition-colors ${
                    st === 'pending' ? 'text-slate-400' : st === 'failed' ? 'text-red-600' : 'text-slate-800'
                  } ${st === 'running' ? 'font-medium' : ''}`}
                >
                  {s.label}
                </span>
                {st === 'running' && (
                  <span className="text-xs text-slate-400 tabular-nums shrink-0">
                    {formatElapsed(now - new Date(progress.updatedAt).getTime())}
                  </span>
                )}
              </div>
              {showSubStage && (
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
