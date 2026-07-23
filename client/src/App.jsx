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

  useEffect(() => {
    fetchProjects().then(setProjects).catch(() => {});
  }, []);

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
      </div>
    </div>
  );
}
