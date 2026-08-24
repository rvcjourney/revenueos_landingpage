import { useEffect, useState } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { ArrowLeft, ExternalLink, GitFork, ImageIcon, Pencil, FileText, Globe, Rocket, Loader2, AlertTriangle } from 'lucide-react';
import {
  fetchProjects,
  fetchMe,
  generate,
  markGenerationComplete,
  fetchPreviewToken,
  publishGeneration,
  editGeneration,
} from '../api.js';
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
  const [changePage, setChangePage] = useState(''); // HTML-gen only — which page to edit
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');

  const [publishing, setPublishing] = useState(false);
  const [publishError, setPublishError] = useState('');

  const { progress, now, refetch, ensurePolling } = useGenerationProgress(activeGenerationId);

  const [previewToken, setPreviewToken] = useState(null);
  const [previewOpenError, setPreviewOpenError] = useState('');
  // Bumped after a successful edit to force the iframe to actually reload —
  // the underlying file changed on disk, but its URL didn't, so the browser
  // has no other reason to re-fetch it. Included in the iframe's own `key`
  // below, which forces a full remount rather than relying on a cache-
  // busting query string (which alone wouldn't be reliable here either —
  // see handleMakeChanges's own comment on why both are used together).
  const [previewReloadKey, setPreviewReloadKey] = useState(0);

  // HTML-gen only — fetches a short-lived preview token whenever there's
  // something to preview that ISN'T (yet) reflected by the live URL: either
  // nothing has ever been published (no liveUrl at all, and the build has
  // reached preview_ready), or the project IS live but has an edit pending
  // since the last publish (hasUnpublishedEdits — see the preview-vs-live
  // source logic further down for why liveUrl truthiness alone used to be
  // the wrong condition here). Reads progress/project directly rather than
  // the consts further down (computed after this component's early-return
  // guards) — hooks must run unconditionally in the same order every
  // render, so this has to sit up here with every other hook. Only fetches
  // once per token (guarded by `previewToken` in the dep list/condition) —
  // the existing token stays valid for its own TTL regardless of how many
  // times this effect re-runs for unrelated reasons. Silently no-ops on
  // failure (falls back to the existing "no preview yet" empty state) —
  // nothing new to surface as an error for a background nicety.
  useEffect(() => {
    const liveUrlNow = progress?.liveUrl || project?.live_url;
    const hasEdits = Boolean(progress?.hasUnpublishedEdits);
    const needsPreview = !liveUrlNow || hasEdits;
    if (!project?.id || !needsPreview || previewToken) return;
    let cancelled = false;
    fetchPreviewToken(project.id)
      .then((data) => {
        if (!cancelled) setPreviewToken(data.token);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [project?.id, progress?.liveUrl, project?.live_url, progress?.hasUnpublishedEdits, previewToken]);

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

  // HTML-gen only — pushes + deploys whatever is currently sitting in
  // preview (server/routes/generations.js's POST /:id/publish, which itself
  // just calls the existing pushHtmlSiteAndContinue()). `publishing` only
  // needs to cover the brief window between the click and the next 5s poll
  // picking up the stage change to github_sync — `busy` (derived from
  // `progress` further down) takes over as the real "in progress" signal
  // for the rest of the multi-minute chain, since the row's own `stage`
  // reflects that automatically. ensurePolling() matters here specifically
  // because a generation sitting at preview_ready/done or live/done (i.e.
  // any state Publish can actually be clicked from) already has its poll
  // STOPPED — isPipelineFinished() said so, and nothing restarts it on its
  // own since activeGenerationId never changes across a publish. Without
  // this, clicking Publish would silently show no progress at all until
  // some unrelated event happened to remount the page.
  async function handlePublish() {
    setPublishing(true);
    setPublishError('');
    try {
      await publishGeneration(activeGenerationId);
      ensurePolling();
    } catch (err) {
      setPublishError(err.message);
    } finally {
      setPublishing(false);
    }
  }

  // Branches on progress.isHtmlGen — fixes a real, confirmed bug: this used
  // to unconditionally send mode: 'update' to the Replit bridge, which for
  // an HTML-gen project means replId: null (HTML-gen rows never have a
  // Replit repl at all), silently misrouting every "make changes" attempt.
  // HTML-gen projects now call the new prompt-based edit endpoint instead;
  // Replit-path projects keep their exact original behavior, untouched.
  async function handleMakeChanges(e) {
    e.preventDefault();
    setSubmitting(true);
    setSubmitError('');
    try {
      if (progress?.isHtmlGen) {
        await editGeneration(activeGenerationId, changePage, changePrompt);
        // The edit is already fully done by the time this resolves (POST
        // /:id/edit is synchronous — see its own comment), so this needs
        // ONE fresh read of the row, not just "start polling" — refetch()
        // pulls the just-written hasUnpublishedEdits: true (and stage_status
        // back to 'done') immediately, rather than waiting on a 5s poll
        // tick that might not even be running (see useGenerationProgress's
        // own comment on why the poll can be stopped at this point). Once
        // `progress` reflects that, the preview-vs-live source logic below
        // correctly resolves to the preview URL on its own — bumping
        // previewReloadKey is what then forces the iframe to actually
        // reload that URL's content (same URL string as before, new file
        // on disk — nothing else would make the browser refetch it).
        await refetch();
        setPreviewReloadKey((k) => k + 1);
      } else {
        const data = await generate({
          mode: 'update',
          projectId: id,
          prompt: changePrompt,
          companyData: changeCompanyData,
        });
        setActiveGenerationId(data.generationId || null);
      }
      setChangePrompt('');
      setChangeCompanyData('');
      setChangePage('');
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
  const hasUnpublishedEdits = Boolean(progress?.hasUnpublishedEdits);
  // Preview-vs-live source logic (HTML-gen only) — this used to be just
  // `liveUrl || previewUrl`, which meant an already-live project's iframe
  // ALWAYS showed the live URL, even right after an edit had just changed
  // the on-disk preview files: the live site is what's actually deployed,
  // not what the user is currently editing, so an edit could never be seen
  // until a Re-publish. `showingPreview` is true whenever there's something
  // to show that live doesn't yet reflect — nothing has ever been
  // published (no liveUrl), or there is but an edit is pending since the
  // last publish (hasUnpublishedEdits, server/routes/generations.js's
  // POST /:id/edit). previewUrl no longer depends on liveUrl's absence —
  // it's just "do we have a token," independent of which source wins.
  const previewUrl = previewToken ? `/api/preview/${project.id}/${previewToken}/` : null;
  const showingPreview = !liveUrl || hasUnpublishedEdits;
  const previewSrc = showingPreview ? previewUrl : liveUrl;
  const busy = progress && !isPipelineFinished(progress);
  const status = deriveStatus(progress, project);

  // "Open in new tab" (Fix 2) — fetches a FRESH token on click rather than
  // reusing whatever's currently in state, so the link is always valid
  // regardless of how stale the component's own previewToken might be
  // (30-min TTL, in-memory on the server — see previewTokens.js — so it can
  // genuinely expire, or not survive a server restart, while this tab
  // stays open). window.open() is called SYNCHRONOUSLY first, before the
  // async fetch, specifically to stay inside the click's own user-gesture
  // context — popup blockers in some browsers (Safari in particular) treat
  // a window.open() called after an `await` as not originating from a
  // direct user action and silently block it. The blank tab's location is
  // then redirected once the fresh token arrives.
  async function handleOpenPreviewInNewTab() {
    setPreviewOpenError('');
    const newTab = window.open('about:blank', '_blank');
    try {
      const data = await fetchPreviewToken(project.id);
      const url = `/api/preview/${project.id}/${data.token}/`;
      if (newTab) {
        newTab.location.href = url;
      } else {
        // window.open() itself was blocked (returned null) — try a direct
        // navigation anyway so the browser's own "popup blocked" affordance
        // has something to point at, rather than silently doing nothing.
        window.open(url, '_blank');
      }
    } catch (err) {
      if (newTab) newTab.close();
      setPreviewOpenError(err.message);
    }
  }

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
            {previewSrc ? (
              <div>
                {/* A minimal fake browser toolbar — frames the iframe as a
                    real preview rather than a bare embed. Amber/"Unpublished
                    preview" whenever showingPreview is true — including an
                    already-live project with a pending edit, not just the
                    never-published case — green/real URL only once the
                    iframe is actually showing what's deployed. Keyed off
                    `showingPreview`, not raw `liveUrl` truthiness, so this
                    can never claim "live" while actually showing an edited,
                    unpublished preview. */}
                <div className="flex items-center gap-2 px-3.5 py-2.5 bg-slate-50 border-b border-slate-200">
                  <span className="w-2.5 h-2.5 rounded-full bg-slate-200" />
                  <span className="w-2.5 h-2.5 rounded-full bg-slate-200" />
                  <span className="w-2.5 h-2.5 rounded-full bg-slate-200" />
                  <div className="flex-1 min-w-0 flex items-center justify-center">
                    <span className="inline-flex items-center gap-1.5 text-xs text-slate-500 bg-white border border-slate-200 rounded-md px-2.5 py-1 max-w-full">
                      <span className={`w-1.5 h-1.5 rounded-full shrink-0 animate-pulse ${showingPreview ? 'bg-amber-500' : 'bg-emerald-500'}`} />
                      <span className="truncate">{showingPreview ? 'Unpublished preview' : liveUrl.replace(/^https?:\/\//, '')}</span>
                    </span>
                  </div>
                  {/* Understated icon button, right-aligned to mirror the
                      three dots on the left — same open-in-new-tab handler
                      as before, only the button's own position/appearance
                      changed here. */}
                  {showingPreview && previewUrl && (
                    <button
                      type="button"
                      onClick={handleOpenPreviewInNewTab}
                      title="Open preview in new tab"
                      aria-label="Open preview in new tab"
                      className="shrink-0 w-6 h-6 flex items-center justify-center rounded-md text-slate-400 hover:text-slate-600 hover:bg-slate-200/60 transition-colors"
                    >
                      <ExternalLink className="w-4 h-4" />
                    </button>
                  )}
                </div>
                <iframe
                  key={previewReloadKey}
                  title="Site preview"
                  src={previewSrc}
                  className="w-full h-[30rem] border-0 block"
                />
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

          {/* HTML-gen only — surfaces a page's content review flagging a
              claim (a stat, name, credential, etc.) it couldn't confirm
              against the real company data AND that survived the one
              automatic rewrite attempt (server/gen/generateSite.js +
              contentAgent.js's validatePageContent()). Placed directly
              under the preview and above the publish actions on purpose —
              this is exactly the "spot-check this before you publish"
              moment. Never blocks anything; it's informational only, and a
              flagged item can be a false positive. */}
          {progress?.contentWarnings?.length > 0 && (
            <div className="rounded-2xl border border-amber-200 bg-amber-50 px-5 py-4">
              <div className="flex items-start gap-3">
                <span className="w-8 h-8 rounded-lg bg-amber-100 flex items-center justify-center shrink-0">
                  <AlertTriangle className="w-4 h-4 text-amber-600" />
                </span>
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-amber-900">Double-check this before publishing</p>
                  <p className="text-xs text-amber-700 mt-0.5 mb-2">
                    Our review flagged something on{' '}
                    {progress.contentWarnings.length === 1 ? 'one page' : `${progress.contentWarnings.length} pages`} that
                    couldn't be automatically confirmed against your company data.
                  </p>
                  <ul className="space-y-1.5">
                    {progress.contentWarnings.map((w, i) => (
                      <li key={i} className="text-xs text-amber-800">
                        <span className="font-medium">{w.page === '/' ? 'Home' : w.page}:</span> {w.detail}
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            </div>
          )}

          {/* HTML-gen only — visible in exactly two states: prominent when
              there's a preview ready to go live for the first time, low-key
              once it's already live (re-publish, for after a future edit).
              Absent for every other state (still building, failed, no
              generation yet, or a Replit-path project). */}
          {progress?.stage === 'preview_ready' && progress?.stage_status === 'done' && !liveUrl && (
            <div className="flex items-center justify-between gap-3 rounded-2xl border border-accent-100 bg-accent-50/50 px-5 py-4">
              <div className="flex items-center gap-3 min-w-0">
                <span className="w-9 h-9 rounded-lg bg-accent-600 flex items-center justify-center shrink-0">
                  <Rocket className="w-4 h-4 text-white" />
                </span>
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-slate-900">Ready to publish</p>
                  <p className="text-xs text-slate-500">Happy with the preview? Push it live.</p>
                </div>
              </div>
              <Button onClick={handlePublish} loading={publishing || busy} disabled={publishing || busy} className="shrink-0">
                Publish
              </Button>
            </div>
          )}
          {liveUrl && progress?.isHtmlGen && (
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0">
                <p className="text-sm text-slate-500 truncate">
                  {hasUnpublishedEdits ? "You've made changes since this went live." : 'Made changes? Push the latest version live.'}
                </p>
                {hasUnpublishedEdits && (
                  <Badge tone="running" className="shrink-0">
                    Unpublished changes
                  </Badge>
                )}
              </div>
              <Button
                variant="secondary"
                onClick={handlePublish}
                loading={publishing || busy}
                disabled={publishing || busy}
                className="shrink-0"
              >
                Re-publish
              </Button>
            </div>
          )}
          {publishError && <p className="text-sm text-red-600">{publishError}</p>}
          {previewOpenError && <p className="text-sm text-red-600">{previewOpenError}</p>}

          <Card>
            <div className="flex items-center gap-2 mb-1">
              <Pencil className="w-4 h-4 text-accent-600" />
              <h2 className="font-semibold text-slate-900">Make changes</h2>
            </div>
            <p className="text-sm text-slate-500 mb-4">
              {progress?.isHtmlGen
                ? "Describe what you'd like different on a page — we'll apply just that change."
                : "Describe what you'd like different and we'll rebuild it."}
            </p>
            <form onSubmit={handleMakeChanges} className="space-y-3">
              {progress?.isHtmlGen && (
                <Field
                  label="Which page?"
                  placeholder="Home"
                  value={changePage}
                  onChange={(e) => setChangePage(e.target.value)}
                  disabled={busy}
                  helperText='e.g. "Home", "Services", "Contact" — leave blank for the home page.'
                />
              )}
              <Field
                as="textarea"
                label="What should change?"
                required
                rows={3}
                placeholder={
                  progress?.isHtmlGen
                    ? 'Make the hero headline punchier and swap the CTA button text…'
                    : 'Make the hero headline punchier and add a pricing section…'
                }
                value={changePrompt}
                onChange={(e) => setChangePrompt(e.target.value)}
                disabled={busy}
              />
              {!progress?.isHtmlGen && (
                <Field
                  as="textarea"
                  label="Additional company data (optional)"
                  rows={2}
                  value={changeCompanyData}
                  onChange={(e) => setChangeCompanyData(e.target.value)}
                  disabled={busy}
                />
              )}
              {submitError && <p className="text-sm text-red-600">{submitError}</p>}
              {submitting && progress?.isHtmlGen && (
                <p className="text-sm text-accent-600 flex items-center gap-1.5">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" /> Applying your changes…
                </p>
              )}
              <Button type="submit" loading={submitting} disabled={busy}>
                {busy ? 'A generation is already in progress…' : progress?.isHtmlGen ? 'Apply change' : 'Submit change'}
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
