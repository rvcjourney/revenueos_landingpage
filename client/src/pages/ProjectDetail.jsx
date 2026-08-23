import { useEffect, useState } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { ArrowLeft, ExternalLink, GitFork, ImageIcon, Pencil, FileText, Globe } from 'lucide-react';
import { fetchProjects, fetchMe, generate, markGenerationComplete } from '../api.js';
import { useGenerationProgress, isPipelineFinished, formatElapsed } from '../hooks/useGenerationProgress.js';
import StageTracker from '../components/StageTracker.jsx';
import SimpleStatus from '../components/SimpleStatus.jsx';
import EmptyState from '../components/EmptyState.jsx';
import CustomDomainsSection from '../components/CustomDomainsSection.jsx';
import Card from '../components/ui/Card.jsx';
import Field from '../components/ui/Field.jsx';
import Button from '../components/ui/Button.jsx';
import Badge from '../components/ui/Badge.jsx';
import Skeleton from '../components/ui/Skeleton.jsx';

// Mirrors ProjectCard's status logic — prefers the live-polled `progress`
// once it's loaded, falls back to the project's last-known stage/status
// from GET /api/projects so the header badge isn't blank on first paint.
function deriveStatus(progress, project) {
  const stage = progress?.stage ?? project?.stage;
  const stageStatus = progress?.stage_status ?? project?.stageStatus;
  if (!stage) return { tone: 'neutral', label: 'No builds yet' };
  if (stageStatus === 'failed') return { tone: 'failed', label: 'Failed' };
  if (stage === 'live' && stageStatus === 'done') return { tone: 'live', label: 'Live' };
  return { tone: 'running', label: 'Building' };
}

export default function ProjectDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [project, setProject] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [activeGenerationId, setActiveGenerationId] = useState(null);
  const [isAdmin, setIsAdmin] = useState(false);

  const [changePrompt, setChangePrompt] = useState('');
  const [changeCompanyData, setChangeCompanyData] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');

  const { progress, now } = useGenerationProgress(activeGenerationId);

  useEffect(() => {
    fetchProjects()
      .then((projects) => {
        const found = projects.find((p) => p.id === id);
        if (!found) {
          setLoadError('Project not found.');
          return;
        }
        setProject(found);
        setActiveGenerationId(found.latestGenerationId);
      })
      .catch((err) => setLoadError(err.message));
    // Only admin accounts (ADMIN_USER_IDS, server/lib/admin.js) see the full
    // technical stage tracker/repo/generation details — everyone else gets
    // SimpleStatus. Defaults to non-admin (the safe choice) if this fails.
    fetchMe()
      .then((me) => setIsAdmin(me.isAdmin))
      .catch(() => {});
  }, [id]);

  async function handleMarkComplete() {
    await markGenerationComplete(activeGenerationId);
  }

  async function handleMakeChanges(e) {
    e.preventDefault();
    setSubmitting(true);
    setSubmitError('');
    try {
      const data = await generate({
        mode: 'update',
        projectId: id,
        prompt: changePrompt,
        companyData: changeCompanyData,
      });
      setActiveGenerationId(data.generationId || null);
      setChangePrompt('');
      setChangeCompanyData('');
    } catch (err) {
      setSubmitError(err.message);
    } finally {
      setSubmitting(false);
    }
  }

  if (loadError) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center px-4">
        <div className="text-center">
          <p className="text-slate-600 mb-4">{loadError}</p>
          <Link to="/" className="text-accent-600 font-medium hover:underline">
            Back to dashboard
          </Link>
        </div>
      </div>
    );
  }

  if (!project) {
    return (
      <div className="min-h-screen bg-slate-50">
        <div className="bg-white border-b border-slate-200 h-16 flex items-center px-4 sm:px-6 max-w-6xl mx-auto w-full">
          <Skeleton className="h-5 w-40" />
        </div>
        <main className="max-w-6xl mx-auto px-4 sm:px-6 py-8 grid grid-cols-1 lg:grid-cols-5 gap-6">
          <Skeleton className="lg:col-span-3 h-[32rem] rounded-2xl" />
          <Skeleton className="lg:col-span-2 h-64 rounded-2xl" />
        </main>
      </div>
    );
  }

  const liveUrl = progress?.liveUrl || project.live_url;
  const busy = progress && !isPipelineFinished(progress);
  const status = deriveStatus(progress, project);

  return (
    <div className="min-h-screen bg-slate-50">
      <header className="sticky top-0 z-10 bg-white/80 backdrop-blur-sm border-b border-slate-200">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 h-16 flex items-center gap-3">
          <Link to="/" className="text-slate-400 hover:text-slate-600 shrink-0">
            <ArrowLeft className="w-5 h-5" />
          </Link>
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="text-base font-semibold text-slate-900 truncate">{project.company_name}</h1>
              <Badge tone={status.tone}>{status.label}</Badge>
            </div>
            <p className="text-xs text-slate-400 truncate">{project.id}</p>
          </div>
          <div className="hidden sm:flex items-center gap-2 shrink-0">
            <Button variant="secondary" size="sm" onClick={() => navigate(`/projects/${project.id}/pseo`)}>
              <FileText className="w-3.5 h-3.5" /> Content plan
            </Button>
            <Button variant="secondary" size="sm" onClick={() => navigate(`/projects/${project.id}/pseo/pages`)}>
              <Globe className="w-3.5 h-3.5" /> All pages
            </Button>
          </div>
          {liveUrl && (
            <a
              href={liveUrl}
              target="_blank"
              rel="noreferrer"
              className="flex items-center gap-1.5 text-sm font-medium text-accent-600 hover:text-accent-700 shrink-0"
            >
              <span className="hidden md:inline">{liveUrl.replace(/^https?:\/\//, '')}</span>
              <ExternalLink className="w-3.5 h-3.5" />
            </a>
          )}
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-4 sm:px-6 py-8 grid grid-cols-1 lg:grid-cols-5 gap-6">
        <div className="lg:col-span-3 space-y-6">
          <Card padding="none" className="overflow-hidden">
            {liveUrl ? (
              <div>
                {/* A minimal fake browser toolbar — frames the iframe as a
                    real preview of a live site rather than a bare embed. */}
                <div className="flex items-center gap-2 px-3.5 py-2.5 bg-slate-50 border-b border-slate-200">
                  <span className="w-2.5 h-2.5 rounded-full bg-slate-200" />
                  <span className="w-2.5 h-2.5 rounded-full bg-slate-200" />
                  <span className="w-2.5 h-2.5 rounded-full bg-slate-200" />
                  <div className="flex-1 min-w-0 flex items-center justify-center">
                    <span className="inline-flex items-center gap-1.5 text-xs text-slate-500 bg-white border border-slate-200 rounded-md px-2.5 py-1 max-w-full">
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0 animate-pulse" />
                      <span className="truncate">{liveUrl.replace(/^https?:\/\//, '')}</span>
                    </span>
                  </div>
                </div>
                <iframe title="Live site preview" src={liveUrl} className="w-full h-[30rem] border-0 block" />
              </div>
            ) : (
              <EmptyState
                bordered={false}
                className="h-[32rem]"
                icon={ImageIcon}
                title="Your live preview will appear here"
                description="Once deployment finishes, the deployed site shows up right on this page."
              />
            )}
          </Card>

          <Card>
            <div className="flex items-center gap-2 mb-1">
              <Pencil className="w-4 h-4 text-accent-600" />
              <h2 className="font-semibold text-slate-900">Make changes</h2>
            </div>
            <p className="text-sm text-slate-500 mb-4">Describe what you'd like different and we'll rebuild it.</p>
            <form onSubmit={handleMakeChanges} className="space-y-3">
              <Field
                as="textarea"
                label="What should change?"
                required
                rows={3}
                placeholder="Make the hero headline punchier and add a pricing section…"
                value={changePrompt}
                onChange={(e) => setChangePrompt(e.target.value)}
                disabled={busy}
              />
              <Field
                as="textarea"
                label="Additional company data (optional)"
                rows={2}
                value={changeCompanyData}
                onChange={(e) => setChangeCompanyData(e.target.value)}
                disabled={busy}
              />
              {submitError && <p className="text-sm text-red-600">{submitError}</p>}
              <Button type="submit" loading={submitting} disabled={busy}>
                {busy ? 'A generation is already in progress…' : 'Submit change'}
              </Button>
            </form>
          </Card>

          {/* Content-plan/all-pages links move down here on small screens,
              where the header hides them to keep the top bar uncluttered. */}
          <div className="flex sm:hidden gap-2">
            <Button variant="secondary" size="sm" fullWidth onClick={() => navigate(`/projects/${project.id}/pseo`)}>
              <FileText className="w-3.5 h-3.5" /> Content plan
            </Button>
            <Button variant="secondary" size="sm" fullWidth onClick={() => navigate(`/projects/${project.id}/pseo/pages`)}>
              <Globe className="w-3.5 h-3.5" /> All pages
            </Button>
          </div>
        </div>

        <div className="lg:col-span-2 space-y-6">
          <Card>
            <div className="flex items-center justify-between mb-4">
              <h2 className="font-semibold text-slate-900">{isAdmin ? 'Build progress' : 'Status'}</h2>
              {isAdmin && progress?.createdAt && (
                <span className="text-xs text-slate-400 tabular-nums">
                  {formatElapsed(now - new Date(progress.createdAt).getTime())} elapsed
                </span>
              )}
            </div>

            {progress ? (
              isAdmin ? (
                <>
                  <StageTracker progress={progress} now={now} />
                  {progress.error && (
                    <p className={`text-sm mt-3 pt-3 border-t border-slate-100 ${progress.stage_status === 'failed' ? 'text-red-600' : 'text-amber-600'}`}>
                      {progress.error}
                    </p>
                  )}
                  {progress.stage === 'replit_building' && progress.stage_status === 'running' && (
                    <button
                      type="button"
                      onClick={handleMarkComplete}
                      className="text-sm text-accent-600 font-medium hover:underline mt-3"
                    >
                      Mark as complete
                    </button>
                  )}
                  {progress.githubRepo && (
                    <a
                      href={`https://github.com/${progress.githubRepo}`}
                      target="_blank"
                      rel="noreferrer"
                      className="flex items-center gap-1.5 text-sm text-slate-500 hover:text-slate-700 mt-3 pt-3 border-t border-slate-100"
                    >
                      <GitFork className="w-4 h-4" /> {progress.githubRepo}
                    </a>
                  )}
                  {progress.validationResult && !progress.validationResult.passed && (
                    <ul className="list-disc list-inside text-sm text-red-600 mt-2 space-y-0.5">
                      {progress.validationResult.checks
                        .filter((c) => !c.pass)
                        .map((c) => (
                          <li key={c.name}>
                            {c.name}
                            {c.detail && `: ${c.detail}`}
                          </li>
                        ))}
                    </ul>
                  )}
                </>
              ) : (
                <SimpleStatus progress={progress} />
              )
            ) : (
              <p className="text-sm text-slate-400">No build history yet for this project.</p>
            )}
          </Card>

          <CustomDomainsSection projectId={project.id} />
        </div>
      </main>
    </div>
  );
}
