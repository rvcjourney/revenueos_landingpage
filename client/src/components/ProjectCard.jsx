import { Link } from 'react-router-dom';
import { ExternalLink } from 'lucide-react';

const STATUS_STYLES = {
  live: 'bg-emerald-100 text-emerald-700',
  failed: 'bg-red-100 text-red-700',
  running: 'bg-amber-100 text-amber-700',
  default: 'bg-slate-100 text-slate-600',
};

function statusLabel(project) {
  if (project.stageStatus === 'failed') return 'Failed';
  if (project.stage === 'live' && project.stageStatus === 'done') return 'Live';
  if (project.stage) return 'Building';
  return 'No builds yet';
}

function statusStyle(project) {
  if (project.stageStatus === 'failed') return STATUS_STYLES.failed;
  if (project.stage === 'live' && project.stageStatus === 'done') return STATUS_STYLES.live;
  if (project.stage) return STATUS_STYLES.running;
  return STATUS_STYLES.default;
}

// Company-initials placeholder used whenever no hero image has been
// generated yet — no separate screenshot/capture pipeline needed.
function initials(name) {
  return (name || '?')
    .split(/\s+/)
    .map((w) => w[0])
    .slice(0, 2)
    .join('')
    .toUpperCase();
}

export default function ProjectCard({ project }) {
  return (
    <Link
      to={`/projects/${project.id}`}
      className="group bg-white rounded-2xl border border-slate-200 overflow-hidden hover:shadow-md hover:border-slate-300 transition-all"
    >
      <div className="h-32 bg-gradient-to-br from-indigo-500 to-violet-600 flex items-center justify-center">
        {project.thumbnailUrl ? (
          <img src={project.thumbnailUrl} alt="" className="w-full h-full object-cover" />
        ) : (
          <span className="text-2xl font-semibold text-white/90">{initials(project.company_name)}</span>
        )}
      </div>
      <div className="p-4">
        <div className="flex items-start justify-between gap-2 mb-1.5">
          <h3 className="font-medium text-slate-900 truncate">{project.company_name}</h3>
          <span className={`shrink-0 text-xs font-medium px-2 py-0.5 rounded-full ${statusStyle(project)}`}>
            {statusLabel(project)}
          </span>
        </div>
        {project.live_url ? (
          <span className="flex items-center gap-1 text-sm text-slate-500 truncate">
            {project.live_url.replace(/^https?:\/\//, '')} <ExternalLink className="w-3 h-3 shrink-0" />
          </span>
        ) : (
          <span className="text-sm text-slate-400">Not deployed yet</span>
        )}
      </div>
    </Link>
  );
}
