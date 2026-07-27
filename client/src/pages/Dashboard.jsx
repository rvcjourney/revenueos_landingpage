import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Plus, Sparkles, LogOut, LayoutGrid } from 'lucide-react';
import { fetchProjects } from '../api.js';
import { useAuth } from '../hooks/useAuth.js';
import ProjectCard from '../components/ProjectCard.jsx';
import ProjectCardSkeleton from '../components/ProjectCardSkeleton.jsx';
import EmptyState from '../components/EmptyState.jsx';
import Button from '../components/ui/Button.jsx';

// Google sign-in already populates full_name/name automatically; email/password
// sign-up collects an optional name (Login.jsx) — anyone with neither still
// gets a warm greeting from their email's local part instead of a raw address.
function displayName(user) {
  const metaName = user?.user_metadata?.full_name || user?.user_metadata?.name;
  if (metaName) return metaName.split(' ')[0];
  return user?.email?.split('@')[0] || 'there';
}

export default function Dashboard() {
  const { user, signOut } = useAuth();
  const [projects, setProjects] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    fetchProjects()
      .then(setProjects)
      .catch((err) => setError(err.message));
  }, []);

  const hasProjects = projects && projects.length > 0;

  return (
    <div className="min-h-screen bg-slate-50">
      <header className="bg-white border-b border-slate-200">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 py-4 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <div className="w-7 h-7 rounded-lg bg-gradient-to-br from-indigo-600 to-violet-600 flex items-center justify-center">
              <Sparkles className="w-4 h-4 text-white" />
            </div>
            <span className="font-semibold text-slate-900">Landing Page Builder</span>
          </div>
          <div className="flex items-center gap-4">
            <span className="text-sm text-slate-500 hidden sm:inline">{user?.email}</span>
            <Button variant="ghost" onClick={signOut}>
              <LogOut className="w-4 h-4" /> Sign out
            </Button>
          </div>
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-4 sm:px-6 py-10">
        <div className="mb-8">
          <h1 className="text-2xl font-semibold text-slate-900">
            Welcome back, {displayName(user)} <span aria-hidden>👋</span>
          </h1>
          <p className="text-sm text-slate-500 mt-1">
            {hasProjects ? "Here's what you've built." : "Let's get your first site live."}
          </p>
        </div>

        {error && <p className="text-red-600 text-sm mb-4">{error}</p>}

        {!projects ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
            {[0, 1, 2].map((i) => (
              <ProjectCardSkeleton key={i} />
            ))}
          </div>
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
            <div className="flex items-center justify-between mb-5">
              <h2 className="text-lg font-semibold text-slate-900">Your projects</h2>
              <Link to="/new">
                <Button>
                  <Plus className="w-4 h-4" /> New Project
                </Button>
              </Link>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
              {projects.map((project) => (
                <ProjectCard key={project.id} project={project} />
              ))}
            </div>
          </>
        )}
      </main>
    </div>
  );
}
