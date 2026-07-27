import { useEffect, useState } from 'react';
import { useParams, Link } from 'react-router-dom';
import { ArrowLeft, ExternalLink, Loader2, GitFork, ImageIcon } from 'lucide-react';
import { fetchProjects, fetchMe, generate, markGenerationComplete } from '../api.js';
import { useGenerationProgress, isPipelineFinished, formatElapsed } from '../hooks/useGenerationProgress.js';
import StageTracker from '../components/StageTracker.jsx';
import SimpleStatus from '../components/SimpleStatus.jsx';

export default function ProjectDetail() {
  const { id } = useParams();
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
          <Link to="/" className="text-indigo-600 font-medium hover:underline">
            Back to dashboard
          </Link>
        </div>
      </div>
    );
  }

  if (!project) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center">
        <Loader2 className="w-6 h-6 text-slate-400 animate-spin" />
      </div>
    );
  }

  const liveUrl = progress?.liveUrl || project.live_url;
  const busy = progress && !isPipelineFinished(progress);

  return (
    <div className="min-h-screen bg-slate-50">
      <header className="bg-white border-b border-slate-200">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 py-4 flex items-center gap-3">
          <Link to="/" className="text-slate-400 hover:text-slate-600">
            <ArrowLeft className="w-5 h-5" />
          </Link>
          <div className="flex-1 min-w-0">
            <h1 className="text-lg font-semibold text-slate-900 truncate">{project.company_name}</h1>
            <p className="text-xs text-slate-400">{project.id}</p>
          </div>
          {liveUrl && (
            <a
              href={liveUrl}
              target="_blank"
              rel="noreferrer"
              className="flex items-center gap-1.5 text-sm font-medium text-indigo-600 hover:text-indigo-700"
            >
              {liveUrl.replace(/^https?:\/\//, '')} <ExternalLink className="w-3.5 h-3.5" />
            </a>
          )}
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-4 sm:px-6 py-8 grid grid-cols-1 lg:grid-cols-5 gap-6">
        <div className="lg:col-span-3 space-y-6">
          <div className="bg-white rounded-2xl shadow-sm border border-slate-200 overflow-hidden">
            {liveUrl ? (
              <iframe title="Live site preview" src={liveUrl} className="w-full h-[32rem] border-0" />
            ) : (
              <div className="w-full h-[32rem] flex flex-col items-center justify-center text-slate-400 gap-2">
                <ImageIcon className="w-8 h-8" />
                <p className="text-sm">The live preview will appear here once deployment finishes.</p>
              </div>
            )}
          </div>

          <div className="bg-white rounded-2xl shadow-sm border border-slate-200 p-6">
            <h2 className="font-semibold text-slate-900 mb-3">Make changes</h2>
            <form onSubmit={handleMakeChanges} className="space-y-3">
              <textarea
                required
                rows={3}
                placeholder="Describe what you'd like to change…"
                value={changePrompt}
                onChange={(e) => setChangePrompt(e.target.value)}
                disabled={busy}
                className="w-full rounded-lg border-slate-300 text-sm focus:border-indigo-500 focus:ring-indigo-500 disabled:bg-slate-50"
              />
              <textarea
                rows={2}
                placeholder="Additional company data (optional)"
                value={changeCompanyData}
                onChange={(e) => setChangeCompanyData(e.target.value)}
                disabled={busy}
                className="w-full rounded-lg border-slate-300 text-sm focus:border-indigo-500 focus:ring-indigo-500 disabled:bg-slate-50"
              />
              {submitError && <p className="text-sm text-red-600">{submitError}</p>}
              <button
                type="submit"
                disabled={submitting || busy}
                className="flex items-center gap-2 bg-indigo-600 text-white rounded-lg px-4 py-2 text-sm font-medium hover:bg-indigo-700 disabled:opacity-50 transition-colors"
              >
                {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
                {busy ? 'A generation is already in progress…' : 'Submit change'}
              </button>
            </form>
          </div>
        </div>

        <div className="lg:col-span-2 space-y-6">
          <div className="bg-white rounded-2xl shadow-sm border border-slate-200 p-6">
            <div className="flex items-center justify-between mb-3">
              <h2 className="font-semibold text-slate-900">{isAdmin ? 'Build progress' : 'Status'}</h2>
              {isAdmin && progress?.createdAt && (
                <span className="text-xs text-slate-400">
                  {formatElapsed(now - new Date(progress.createdAt).getTime())} elapsed
                </span>
              )}
            </div>

            {progress ? (
              isAdmin ? (
                <>
                  <StageTracker progress={progress} now={now} />
                  {progress.error && (
                    <p className={`text-sm mt-2 ${progress.stage_status === 'failed' ? 'text-red-600' : 'text-amber-600'}`}>
                      {progress.error}
                    </p>
                  )}
                  {progress.stage === 'replit_building' && progress.stage_status === 'running' && (
                    <button
                      type="button"
                      onClick={handleMarkComplete}
                      className="text-sm text-indigo-600 font-medium hover:underline mt-2"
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
                    <ul className="list-disc list-inside text-sm text-red-600 mt-2">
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
          </div>
        </div>
      </main>
    </div>
  );
}
