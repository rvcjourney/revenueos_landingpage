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
// websiteUrl?, theme?, projectId? }. No media links — images are fully
// automated via Gemini now.
export async function generate({ mode, prompt, companyData, companyName, websiteUrl, theme, projectId }) {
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
