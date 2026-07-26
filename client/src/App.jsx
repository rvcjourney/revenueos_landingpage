import { useEffect, useState } from 'react';

async function fetchProjects() {
  const res = await fetch('/api/projects');
  if (!res.ok) throw new Error('Failed to load projects');
  return res.json();
}

async function generate(formData) {
  const res = await fetch('/api/generate', { method: 'POST', body: formData });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Generation failed');
  return data;
}

async function fetchReplitApps() {
  const res = await fetch('/api/replit-apps');
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to sync from Replit');
  return data.apps || [];
}

async function importReplitApp(replId, title) {
  const res = await fetch('/api/replit-apps/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ replId, title }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Import failed');
  return data.project;
}

async function fetchGenerationProgress(id) {
  const res = await fetch(`/api/generations/${id}`);
  return res.json();
}

async function markGenerationComplete(id) {
  await fetch(`/api/generations/${id}/complete`, { method: 'POST' });
}

// Mirrors server/lib/stages.js's STAGES — every stage is implemented.
const STAGES = [
  { key: 'scraping', label: 'Scraping website' },
  { key: 'prompt_compilation', label: 'Compiling prompt' },
  { key: 'replit_building', label: 'Building on Replit' },
  { key: 'image_manifest', label: 'Retrieving image manifest' },
  { key: 'image_generation', label: 'Generating images' },
  { key: 'image_injection', label: 'Injecting images' },
  { key: 'github_sync', label: 'Syncing to GitHub' },
  { key: 'validation', label: 'Validating' },
  { key: 'deployment', label: 'Deploying' },
  { key: 'live', label: 'Live' },
];

function stageDisplayStatus(stageKey, progress) {
  if (!progress?.stage) return 'pending';
  const currentIdx = STAGES.findIndex((s) => s.key === progress.stage);
  const idx = STAGES.findIndex((s) => s.key === stageKey);
  if (idx < currentIdx) return 'done';
  if (idx > currentIdx) return 'pending';
  return progress.stage_status;
}

const FINAL_STAGE_KEY = STAGES[STAGES.length - 1].key;
const ACTIVE_GENERATION_KEY = 'lpb_active_generation_id';

function isPipelineFinished(data) {
  return (data.stage === FINAL_STAGE_KEY && data.stage_status === 'done') || data.stage_status === 'failed';
}

function formatElapsed(ms) {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

export default function App() {
  const [mode, setMode] = useState('new');
  const [projects, setProjects] = useState([]);
  const [projectId, setProjectId] = useState('');
  const [companyName, setCompanyName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [companyData, setCompanyData] = useState('');
  const [websiteUrl, setWebsiteUrl] = useState('');
  const [theme, setTheme] = useState('default');
  const [mediaLinks, setMediaLinks] = useState([]);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [showRaw, setShowRaw] = useState(false);
  const [replitApps, setReplitApps] = useState(null);
  const [syncLoading, setSyncLoading] = useState(false);
  const [importingReplId, setImportingReplId] = useState('');
  const [generationId, setGenerationId] = useState(null);
  const [progress, setProgress] = useState(null);
  const [showManifest, setShowManifest] = useState(false);
  const [showRawStage, setShowRawStage] = useState(false);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    fetchProjects().then(setProjects).catch(() => {});
  }, []);

  // Resume tracking a generation across a page reload — otherwise a refresh
  // mid-pipeline loses all visibility into a run that's still going.
  useEffect(() => {
    const saved = localStorage.getItem(ACTIVE_GENERATION_KEY);
    if (saved) setGenerationId(saved);
  }, []);

  useEffect(() => {
    if (generationId) localStorage.setItem(ACTIVE_GENERATION_KEY, generationId);
    else localStorage.removeItem(ACTIVE_GENERATION_KEY);
  }, [generationId]);

  useEffect(() => {
    if (!generationId) return;
    let intervalId;
    const poll = async () => {
      try {
        const data = await fetchGenerationProgress(generationId);
        setProgress(data);
        // Only the FINAL stage reaching 'done' means the whole pipeline is
        // finished — 'done' also happens once per intermediate stage on the
        // way there, so stopping on any 'done' would end polling as soon as
        // e.g. scraping finishes, going silent while the run continues
        // invisibly behind it. Any stage 'failed' does mean stop, though.
        if (isPipelineFinished(data)) clearInterval(intervalId);
      } catch {
        // transient poll error — try again next tick
      }
    };
    poll(); // fetch immediately rather than waiting for the first 5s tick
    intervalId = setInterval(poll, 5000);
    return () => clearInterval(intervalId);
  }, [generationId]);

  // Ticks once a second so elapsed-time displays update live, independent of
  // the 5s poll cadence — this is what makes a stalled "running" stage look
  // different from a normally-progressing one.
  useEffect(() => {
    if (!generationId || !progress || isPipelineFinished(progress)) return;
    const tickId = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tickId);
  }, [generationId, progress]);

  async function handleMarkComplete() {
    await markGenerationComplete(generationId);
    setProgress((prev) => (prev ? { ...prev, stage_status: 'done' } : prev));
  }

  async function handleSync() {
    setSyncLoading(true);
    setError('');
    try {
      const apps = await fetchReplitApps();
      setReplitApps(apps);
    } catch (err) {
      setError(err.message);
    } finally {
      setSyncLoading(false);
    }
  }

  async function handleImport(app) {
    setImportingReplId(app.replId);
    setError('');
    try {
      const project = await importReplitApp(app.replId, app.title);
      setProjects((prev) => [project, ...prev]);
      setProjectId(project.id);
      setReplitApps((prev) => prev.filter((a) => a.replId !== app.replId));
    } catch (err) {
      setError(err.message);
    } finally {
      setImportingReplId('');
    }
  }

  function addMediaLink() {
    setMediaLinks((prev) => [...prev, { type: 'video', url: '' }]);
  }

  function updateMediaLink(index, patch) {
    setMediaLinks((prev) => prev.map((m, i) => (i === index ? { ...m, ...patch } : m)));
  }

  function removeMediaLink(index) {
    setMediaLinks((prev) => prev.filter((_, i) => i !== index));
  }

  async function handleSubmit(e) {
    e.preventDefault();
    setLoading(true);
    setError('');
    setResult(null);
    setGenerationId(null);
    setProgress(null);

    const formData = new FormData();
    formData.append('prompt', prompt);
    formData.append('companyData', companyData);
    formData.append('mode', mode);
    if (mode === 'update') {
      formData.append('projectId', projectId);
    } else {
      formData.append('companyName', companyName);
      formData.append('websiteUrl', websiteUrl);
      formData.append('theme', theme);
      formData.append('mediaLinks', JSON.stringify(mediaLinks.filter((m) => m.url.trim())));
    }

    try {
      const data = await generate(formData);
      setResult(data);
      setGenerationId(data.generationId || null);
      if (data.project && mode === 'new') {
        setProjects((prev) => [data.project, ...prev]);
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="min-h-screen bg-gray-50 py-10 px-4">
      <div className="max-w-xl mx-auto bg-white rounded-lg shadow p-6 space-y-5">
        <h1 className="text-xl font-semibold">Landing Page Builder</h1>

        <div className="flex gap-4">
          <label className="flex items-center gap-2">
            <input type="radio" checked={mode === 'new'} onChange={() => setMode('new')} />
            New Project
          </label>
          <label className="flex items-center gap-2">
            <input type="radio" checked={mode === 'update'} onChange={() => setMode('update')} />
            Update Existing Project
          </label>
        </div>

        {mode === 'update' && (
          <div className="space-y-2">
            <button
              type="button"
              onClick={handleSync}
              disabled={syncLoading}
              className="text-blue-600 underline text-sm disabled:opacity-50"
            >
              {syncLoading ? 'Syncing…' : 'Sync from Replit'}
            </button>
            {replitApps && (
              <div className="border rounded p-2 space-y-1 text-sm max-h-40 overflow-auto">
                {replitApps.filter((a) => !projects.some((p) => p.repl_id === a.replId)).length === 0 ? (
                  <p className="text-gray-500">No new apps to import.</p>
                ) : (
                  replitApps
                    .filter((a) => !projects.some((p) => p.repl_id === a.replId))
                    .map((a) => (
                      <div key={a.replId} className="flex items-center justify-between gap-2">
                        <span>{a.title}</span>
                        <button
                          type="button"
                          onClick={() => handleImport(a)}
                          disabled={importingReplId === a.replId}
                          className="text-blue-600 underline disabled:opacity-50"
                        >
                          {importingReplId === a.replId ? 'Importing…' : 'Import'}
                        </button>
                      </div>
                    ))
                )}
              </div>
            )}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          {mode === 'update' ? (
            <select
              className="w-full border rounded px-3 py-2"
              value={projectId}
              onChange={(e) => setProjectId(e.target.value)}
              required
            >
              <option value="">Select a project…</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.company_name} ({p.id})
                </option>
              ))}
            </select>
          ) : (
            <input
              className="w-full border rounded px-3 py-2"
              placeholder="Company name"
              value={companyName}
              onChange={(e) => setCompanyName(e.target.value)}
              required
            />
          )}

          <textarea
            className="w-full border rounded px-3 py-2"
            rows={5}
            placeholder="Describe the landing page you want…"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            required
          />

          <textarea
            className="w-full border rounded px-3 py-2"
            rows={4}
            placeholder="Company data (optional)"
            value={companyData}
            onChange={(e) => setCompanyData(e.target.value)}
          />

          {mode === 'new' && (
            <>
              <input
                className="w-full border rounded px-3 py-2"
                placeholder="Company website URL (optional)"
                value={websiteUrl}
                onChange={(e) => setWebsiteUrl(e.target.value)}
              />

              <select
                className="w-full border rounded px-3 py-2"
                value={theme}
                onChange={(e) => setTheme(e.target.value)}
              >
                <option value="default">Default (match my website)</option>
                <option value="dark">Dark</option>
                <option value="warm">Warm</option>
                <option value="light">Light</option>
              </select>

              <div className="space-y-2">
                <p className="text-sm font-medium">Media links (optional)</p>
                {mediaLinks.map((m, i) => (
                  <div key={i} className="flex gap-2">
                    <select
                      className="border rounded px-2"
                      value={m.type}
                      onChange={(e) => updateMediaLink(i, { type: e.target.value })}
                    >
                      <option value="video">Video</option>
                      <option value="image">Image</option>
                      <option value="logo">Logo</option>
                    </select>
                    <input
                      className="flex-1 border rounded px-2"
                      placeholder="URL"
                      value={m.url}
                      onChange={(e) => updateMediaLink(i, { url: e.target.value })}
                    />
                    <button type="button" onClick={() => removeMediaLink(i)} className="text-red-600 px-2">
                      ✕
                    </button>
                  </div>
                ))}
                <button type="button" onClick={addMediaLink} className="text-blue-600 underline text-sm">
                  + Add media link
                </button>
              </div>
            </>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full bg-black text-white rounded py-2 disabled:opacity-50"
          >
            {loading ? 'Generating…' : 'Generate'}
          </button>
        </form>

        {error && <p className="text-red-600 text-sm">{error}</p>}

        {result && (
          <div className="border rounded p-4 space-y-2 text-sm">
            <p>
              Status:{' '}
              <span className={result.status === 'success' ? 'text-green-600' : 'text-red-600'}>
                {result.status}
              </span>
            </p>
            {result.project?.repl_id && <p>Repl ID: {result.project.repl_id}</p>}
            {result.project?.id && <p>Project ID: {result.project.id}</p>}
            {result.bridgeResponse?.structuredContent?.replUrl && (
              <p>
                <a
                  href={result.bridgeResponse.structuredContent.replUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-blue-600 underline"
                >
                  Open app
                </a>
              </p>
            )}
            {result.mediaBridgeResponse && (
              <p>
                Media wiring:{' '}
                <span className={result.mediaBridgeResponse.isError ? 'text-red-600' : 'text-green-600'}>
                  {result.mediaBridgeResponse.isError ? 'error' : 'success'}
                </span>
              </p>
            )}
            {result.warnings?.length > 0 && (
              <div className="text-amber-600 space-y-1">
                {result.warnings.map((w, i) => (
                  <p key={i}>⚠ {w}</p>
                ))}
              </div>
            )}
            {result.supabaseError && (
              <p className="text-red-600">
                Supabase error (not saved to the database): {result.supabaseError}
              </p>
            )}
            <button
              type="button"
              className="text-blue-600 underline"
              onClick={() => setShowRaw((v) => !v)}
            >
              {showRaw ? 'Hide' : 'Show'} raw response
            </button>
            {showRaw && (
              <pre className="bg-gray-100 p-2 rounded overflow-auto max-h-64">
                {JSON.stringify(
                  result.mediaBridgeResponse
                    ? { create: result.bridgeResponse, media: result.mediaBridgeResponse }
                    : result.bridgeResponse,
                  null,
                  2
                )}
              </pre>
            )}
          </div>
        )}

        {generationId && (
          <div className="border rounded p-4 space-y-1 text-sm">
            <p className="font-medium">
              Build progress
              {progress?.createdAt && (
                <span className="text-gray-400 font-normal">
                  {' '}
                  · {formatElapsed(now - new Date(progress.createdAt).getTime())} elapsed
                </span>
              )}
            </p>
            <p className="text-xs text-gray-500 break-all">
              Generation: {generationId}
              {progress?.projectId && <> · Project: {progress.projectId}</>}
            </p>
            {progress?.replId && (
              <p className="text-xs text-gray-500">
                Repl: {progress.replId}
                {progress.replUrl && (
                  <>
                    {' '}
                    ·{' '}
                    <a href={progress.replUrl} target="_blank" rel="noreferrer" className="underline text-blue-600">
                      Open app
                    </a>
                  </>
                )}
              </p>
            )}
            {STAGES.map((s) => {
              const st = stageDisplayStatus(s.key, progress);
              return (
                <div key={s.key} className="flex items-center justify-between">
                  <span className={st === 'pending' ? 'text-gray-400' : ''}>{s.label}</span>
                  <span
                    className={
                      st === 'failed'
                        ? 'text-red-600'
                        : st === 'done'
                        ? 'text-green-600'
                        : st === 'running'
                        ? 'text-amber-600 font-medium'
                        : ''
                    }
                  >
                    {st === 'pending' && '–'}
                    {st === 'running' && `● ${formatElapsed(now - new Date(progress.updatedAt).getTime())}`}
                    {st === 'done' && '✓'}
                    {st === 'failed' && '✗'}
                  </span>
                </div>
              );
            })}
            {progress?.error && (
              <p className={progress.stage_status === 'failed' ? 'text-red-600' : 'text-amber-600'}>
                {progress.error}
              </p>
            )}
            {progress?.stage === 'replit_building' && progress?.stage_status === 'running' && (
              <button
                type="button"
                onClick={handleMarkComplete}
                className="text-blue-600 underline text-sm"
              >
                Mark as complete
              </button>
            )}
            {progress?.imageManifest?.length > 0 && (
              <div className="pt-2 mt-2 border-t">
                <p>Image manifest: {progress.imageManifest.length} entries</p>
                <button
                  type="button"
                  onClick={() => setShowManifest((v) => !v)}
                  className="text-blue-600 underline text-sm"
                >
                  {showManifest ? 'Hide' : 'Show'} image prompts
                </button>
                {showManifest && (
                  <ul className="mt-1 space-y-1 max-h-48 overflow-auto">
                    {progress.imageManifest.map((m) => (
                      <li key={m.id}>
                        <strong>{m.id}:</strong> {m.prompt}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
            {progress?.generatedImages?.length > 0 && (
              <div className="pt-2 mt-2 border-t">
                <p>
                  Generated images: {progress.generatedImages.filter((g) => g.storage_url).length}/
                  {progress.generatedImages.length}
                </p>
                <div className="mt-1 flex flex-wrap gap-2">
                  {progress.generatedImages
                    .filter((g) => g.storage_url)
                    .map((g) => (
                      <img
                        key={g.id}
                        src={g.storage_url}
                        alt={g.id}
                        loading="lazy"
                        className="w-16 h-16 object-cover rounded border"
                      />
                    ))}
                </div>
              </div>
            )}
            {progress?.githubRepo && (
              <p className="pt-2 mt-2 border-t">
                Repo:{' '}
                <a
                  href={`https://github.com/${progress.githubRepo}`}
                  target="_blank"
                  rel="noreferrer"
                  className="underline text-blue-600"
                >
                  github.com/{progress.githubRepo}
                </a>
              </p>
            )}
            {progress?.validationResult && (
              <div className="pt-2 mt-2 border-t">
                <p className={progress.validationResult.passed ? 'text-green-600' : 'text-red-600'}>
                  Validation: {progress.validationResult.passed ? 'passed' : 'failed'}
                </p>
                {!progress.validationResult.passed && (
                  <ul className="list-disc list-inside text-red-600">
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
              </div>
            )}
            {progress?.liveUrl && (
              <div className="pt-2 mt-2 border-t">
                <a
                  href={progress.liveUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-block px-4 py-2 bg-green-600 text-white rounded font-medium"
                >
                  Live: {progress.liveUrl}
                </a>
              </div>
            )}
            {(progress?.bridgeResponse || progress?.validationResult || progress?.deployResult) && (
              <div className="pt-2 mt-2 border-t">
                <button
                  type="button"
                  onClick={() => setShowRawStage((v) => !v)}
                  className="text-blue-600 underline text-sm"
                >
                  {showRawStage ? 'Hide' : 'Show'} raw stage data
                </button>
                {showRawStage && (
                  <pre className="mt-1 bg-gray-100 p-2 rounded overflow-auto max-h-64">
                    {JSON.stringify(
                      {
                        bridgeResponse: progress.bridgeResponse,
                        validationResult: progress.validationResult,
                        deployResult: progress.deployResult,
                      },
                      null,
                      2
                    )}
                  </pre>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
