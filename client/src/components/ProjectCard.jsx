import { Link } from 'react-router-dom';
import { ExternalLink, Pencil } from 'lucide-react';
import Badge from './ui/Badge.jsx';
import { getProjectStatus } from '../lib/projectStatus.js';
import { intentLabel } from '../lib/intents.js';
import { formatDate } from '../lib/format.js';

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

// A single <Link> can't wrap the whole card AND contain a second, separately
// clickable "Update" link — nested <a> tags are invalid HTML and browsers
// handle the clicks unpredictably. Two sibling Links (thumbnail/name, and
// the explicit Update affordance) both point at the same project detail
// page instead, which is where the update flow already lives.
export default function ProjectCard({ project }) {
  const status = getProjectStatus(project);
  const created = formatDate(project.created_at);
  const intent = intentLabel(project.intent);
  return (
    <div className="group bg-white rounded-2xl border border-slate-200/80 shadow-card overflow-hidden hover:shadow-card-hover hover:border-slate-300 transition-all duration-200">
      <Link
        to={`/projects/${project.id}`}
        className="block h-36 bg-slate-50 border-b border-slate-100 flex items-center justify-center relative overflow-hidden"
      >
        {project.thumbnailUrl ? (
          <img src={project.thumbnailUrl} alt="" className="w-full h-full object-cover" />
        ) : (
          <span className="w-12 h-12 rounded-full bg-accent-600 flex items-center justify-center text-sm font-semibold text-white">
            {initials(project.company_name)}
          </span>
        )}
      </Link>
      <div className="p-4">
        <div className="flex items-start justify-between gap-2 mb-2">
          <Link to={`/projects/${project.id}`} className="min-w-0">
            <h3 className="font-medium text-slate-900 truncate group-hover:text-accent-700 transition-colors">
              {project.company_name}
            </h3>
          </Link>
          <Badge tone={status.tone} className="shrink-0">
            {status.label}
          </Badge>
        </div>
        <div className="flex items-center justify-between gap-2">
          {project.live_url ? (
            <span className="flex items-center gap-1 text-sm text-slate-500 truncate min-w-0">
              {project.live_url.replace(/^https?:\/\//, '')} <ExternalLink className="w-3 h-3 shrink-0" />
            </span>
          ) : (
            <span className="text-sm text-slate-400">Not deployed yet</span>
          )}
          <Link
            to={`/projects/${project.id}`}
            className="shrink-0 flex items-center gap-1 text-xs font-medium text-accent-600 hover:text-accent-700"
          >
            <Pencil className="w-3.5 h-3.5" /> Update
          </Link>
        </div>
        {(created || intent) && (
          <div className="flex items-center gap-1.5 mt-2.5 pt-2.5 border-t border-slate-100 text-xs text-slate-400">
            {created && <span>Created {created}</span>}
            {created && intent && <span aria-hidden="true">·</span>}
            {intent && <span className="truncate">{intent}</span>}
          </div>
        )}
      </div>
    </div>
  );
}
