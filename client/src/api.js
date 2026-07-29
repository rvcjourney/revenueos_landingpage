import { supabase } from './supabaseClient.js';

// Every request needs the current Supabase session's access token —
// req.user on the backend is derived entirely from this header (see
// server/lib/auth.js). Re-read on every call rather than cached, since
// Supabase's client refreshes the token in the background and a stale one
// would just 401.
async function authHeaders() {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export async function fetchProjects() {
  const res = await fetch('/api/projects', { headers: await authHeaders() });
  if (!res.ok) throw new Error('Failed to load projects');
  return res.json();
}

// { id, email, isAdmin } — isAdmin gates the full technical pipeline view
// (server/lib/admin.js); the backend enforces this independently in
// GET /api/generations/:id, not just via what the frontend renders.
export async function fetchMe() {
  const res = await fetch('/api/me', { headers: await authHeaders() });
  if (!res.ok) throw new Error('Failed to load account info');
  return res.json();
}

// mode: 'new' | 'update'. fields: { prompt, companyData, companyName?,
// websiteUrl?, theme?, projectId?, files? }. No media links — images are
// fully automated via Gemini now. `files` (optional, new-project mode only)
// is an array of File objects (PDF/DOCX/TXT) whose extracted text gets
// folded into COMPANY_DATA server-side (see generate.js).
export async function generate({ mode, prompt, companyData, companyName, websiteUrl, theme, projectId, files }) {
  const formData = new FormData();
  formData.append('prompt', prompt);
  formData.append('companyData', companyData || '');
  formData.append('mode', mode);
  if (mode === 'update') {
    formData.append('projectId', projectId);
  } else {
    formData.append('companyName', companyName || '');
    formData.append('websiteUrl', websiteUrl || '');
    formData.append('theme', theme || 'default');
    (files || []).forEach((file) => formData.append('files', file));
  }

  const res = await fetch('/api/generate', { method: 'POST', body: formData, headers: await authHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Generation failed');
  return data;
}

export async function fetchGenerationProgress(id) {
  const res = await fetch(`/api/generations/${id}`, { headers: await authHeaders() });
  return res.json();
}

export async function markGenerationComplete(id) {
  await fetch(`/api/generations/${id}/complete`, { method: 'POST', headers: await authHeaders() });
}

// PSEO (see CLAUDE.md §14) — phase 2 plan/entry viewing+editing. Returns []
// if no plan has ever been generated for this project yet.
export async function fetchPseoPlans(projectId) {
  const res = await fetch(`/api/pseo/plans/${projectId}`, { headers: await authHeaders() });
  if (!res.ok) throw new Error('Failed to load content plan');
  return res.json();
}

// Takes 2-4 minutes (a single large Claude call) — the caller is expected to
// show its own waiting state for the duration, there's no polling here.
export async function generatePseoPlan(projectId) {
  const res = await fetch('/api/pseo/plans', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify({ projectId }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to generate content plan');
  return data;
}

export async function updatePseoEntry(id, fields) {
  const res = await fetch(`/api/pseo/entries/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify(fields),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to update entry');
  return data;
}

export async function bulkUpdatePseoEntries(ids, status) {
  const res = await fetch('/api/pseo/entries/bulk', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify({ ids, status }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to bulk-update entries');
  return data;
}

// The full "keyword -> live page" pipeline (CLAUDE.md §14, POST
// /api/pseo/publish) — reuses this entry's saved generated_content when
// present (fast) or generates it fresh (2-4 minutes, same Claude-heavy chain
// as generatePseoPlan() above); the caller can't tell which in advance, so it
// should show the same kind of patient loading state either way. Returns
// { ok, liveUrl, commitSha, routePath, usedSavedContent } — not the updated
// entry row itself, so the caller merges liveUrl/routePath into its own
// local entry state after a successful call.
export async function publishPseoEntry(projectId, entryId) {
  const res = await fetch('/api/pseo/publish', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify({ projectId, entryId }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to publish page');
  return data;
}
