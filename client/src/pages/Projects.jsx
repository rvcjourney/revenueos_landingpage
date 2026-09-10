import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Plus, Search, AlertCircle, FolderKanban } from 'lucide-react';
import { fetchProjects } from '../api.js';
import { getProjectStatus, STATUS_FILTERS } from '../lib/projectStatus.js';
import ProjectCard from '../components/ProjectCard.jsx';
import ProjectCardSkeleton from '../components/ProjectCardSkeleton.jsx';
import EmptyState from '../components/EmptyState.jsx';
import Button from '../components/ui/Button.jsx';

// Dedicated project-management view — same GET /api/projects data the
// Dashboard already fetches, just with real client-side search/filter on
// top and no 6-item cap. No new backend endpoint: search is a plain
// case-insensitive substring match on company_name, status filtering reuses
// getProjectStatus() so it can never disagree with the badge shown on each
// card.
export default function Projects() {
  const [projects, setProjects] = useState(null);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');

  useEffect(() => {
    fetchProjects()
      .then(setProjects)
      .catch((err) => setError(err.message));
  }, []);

  const filtered = useMemo(() => {
    if (!projects) return [];
    const q = query.trim().toLowerCase();
    return projects.filter((project) => {
      const matchesQuery = !q || (project.company_name || '').toLowerCase().includes(q);
      const matchesStatus = statusFilter === 'all' || getProjectStatus(project).tone === statusFilter;
      return matchesQuery && matchesStatus;
    });
  }, [projects, query, statusFilter]);

  const hasProjects = projects && projects.length > 0;
  const hasResults = filtered.length > 0;

  return (
    <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 py-8 sm:py-10">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-8">
        <div>
          <h1 className="text-2xl font-semibold text-slate-900 tracking-tight">Projects</h1>
          <p className="text-sm text-slate-500 mt-1">Every site you've generated, in one place.</p>
        </div>
        <Link to="/new" className="shrink-0">
          <Button>
            <Plus className="w-4 h-4" /> New Project
          </Button>
        </Link>
      </div>

      {error && (
        <div className="flex items-center gap-2 text-sm text-red-600 bg-red-50 border border-red-100 rounded-xl px-4 py-3 mb-6">
          <AlertCircle className="w-4 h-4 shrink-0" /> {error}
        </div>
      )}

      {!projects ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <ProjectCardSkeleton key={i} />
          ))}
        </div>
      ) : !hasProjects ? (
        <EmptyState
          accent
          icon={FolderKanban}
          title="No projects yet"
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
          <div className="flex flex-col sm:flex-row gap-3 mb-6">
            <div className="relative flex-1 min-w-0">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search by company name…"
                className="w-full rounded-lg border-slate-200 bg-white pl-9 pr-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 shadow-soft focus:border-accent-500 focus:ring-accent-500/30"
              />
            </div>
            <div className="flex flex-wrap gap-1.5">
              {STATUS_FILTERS.map((f) => (
                <button
                  key={f.value}
                  type="button"
                  onClick={() => setStatusFilter(f.value)}
                  className={`px-3 py-2 rounded-lg text-xs font-medium border transition-colors whitespace-nowrap ${
                    statusFilter === f.value
                      ? 'bg-accent-600 text-white border-accent-600'
                      : 'bg-white text-slate-600 border-slate-200 hover:border-slate-300'
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>

          {!hasResults ? (
            <EmptyState
              icon={Search}
              title="No matching projects"
              description="Try a different name or clear the status filter."
            />
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
              {filtered.map((project) => (
                <ProjectCard key={project.id} project={project} />
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
