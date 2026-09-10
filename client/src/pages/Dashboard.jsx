import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Plus, LayoutGrid, Rocket, Hammer, AlertCircle } from 'lucide-react';
import { fetchProjects } from '../api.js';
import { useAuth } from '../hooks/useAuth.js';
import { displayName } from '../lib/user.js';
import { getProjectStatus } from '../lib/projectStatus.js';
import ProjectCard from '../components/ProjectCard.jsx';
import ProjectCardSkeleton from '../components/ProjectCardSkeleton.jsx';
import EmptyState from '../components/EmptyState.jsx';
import Button from '../components/ui/Button.jsx';

// Real, derived-from-fetched-data counts only — total/live/building/failed
// are plain reduces over the same `projects` array the grid below renders,
// never a separate metric endpoint. No growth %, no traffic, no page
// counts: none of that exists anywhere in this backend (see the inspection
// report) so none of it is shown here.
function summarize(projects) {
  return projects.reduce(
    (acc, project) => {
      acc.total += 1;
      const tone = getProjectStatus(project).tone;
      if (tone === 'live') acc.live += 1;
      else if (tone === 'running') acc.building += 1;
      else if (tone === 'failed') acc.failed += 1;
      return acc;
    },
    { total: 0, live: 0, building: 0, failed: 0 }
  );
}

function StatTile({ icon: Icon, label, value }) {
  return (
    <div className="bg-white rounded-2xl border border-slate-200/80 shadow-card px-5 py-4 flex items-center gap-3.5">
      <span className="w-9 h-9 rounded-lg bg-accent-50 flex items-center justify-center shrink-0">
        <Icon className="w-4 h-4 text-accent-600" />
      </span>
      <div className="min-w-0">
        <p className="text-xl font-semibold text-slate-900 leading-tight tabular-nums">{value}</p>
        <p className="text-xs text-slate-500 truncate">{label}</p>
      </div>
    </div>
  );
}

export default function Dashboard() {
  const { user } = useAuth();
  const [projects, setProjects] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    fetchProjects()
      .then(setProjects)
      .catch((err) => setError(err.message));
  }, []);

  const hasProjects = projects && projects.length > 0;
  const stats = hasProjects ? summarize(projects) : null;

  return (
    <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 py-8 sm:py-10">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-8">
        <div>
          <h1 className="text-2xl font-semibold text-slate-900 tracking-tight">Dashboard</h1>
          <p className="text-sm text-slate-500 mt-1">
            Welcome back, {displayName(user)}. {hasProjects ? "Here's what you've built." : "Let's get your first site live."}
          </p>
        </div>
        {hasProjects && (
          <Link to="/new" className="shrink-0">
            <Button>
              <Plus className="w-4 h-4" /> New Project
            </Button>
          </Link>
        )}
      </div>

      {error && (
        <div className="flex items-center gap-2 text-sm text-red-600 bg-red-50 border border-red-100 rounded-xl px-4 py-3 mb-6">
          <AlertCircle className="w-4 h-4 shrink-0" /> {error}
        </div>
      )}

      {!projects ? (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-8">
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="h-[4.25rem] rounded-2xl bg-slate-100 animate-pulse" />
            ))}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
            {[0, 1, 2].map((i) => (
              <ProjectCardSkeleton key={i} />
            ))}
          </div>
        </>
      ) : !hasProjects ? (
        <EmptyState
          accent
          icon={LayoutGrid}
          title="Create your first site"
          description="Describe your company in a couple of sentences and we'll design, build, and deploy a live website for you."
          action={
            <Link to="/new">
              <Button size="lg">
                <Plus className="w-4 h-4" /> Create your first site
              </Button>
            </Link>
          }
        />
      ) : (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-8">
            <StatTile icon={LayoutGrid} label="Total projects" value={stats.total} />
            <StatTile icon={Rocket} label="Live" value={stats.live} />
            <StatTile icon={Hammer} label="Building" value={stats.building} />
            <StatTile icon={AlertCircle} label="Failed" value={stats.failed} />
          </div>

          <div className="flex items-center justify-between mb-4">
            <h2 className="text-lg font-semibold text-slate-900 tracking-tight">Your projects</h2>
            <Link to="/projects" className="text-sm font-medium text-accent-600 hover:text-accent-700">
              View all
            </Link>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
            {projects.slice(0, 6).map((project) => (
              <ProjectCard key={project.id} project={project} />
            ))}
          </div>
        </>
      )}
    </div>
  );
}
