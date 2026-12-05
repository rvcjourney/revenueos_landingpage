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

// Saves or clears a project's GA4 measurement id (server/routes/projects.js's
// PATCH /:id). Pass null/'' to clear. Returns { ga_measurement_id }.
export async function updateProjectGA(projectId, gaId) {
  const res = await fetch(`/api/projects/${projectId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify({ ga_measurement_id: gaId }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to save Google Analytics ID');
  return data;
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
// leadEmail? (new-project mode only, required — where the generated site's
// contact-form/CTA leads get emailed, saved to landingpage_projects.lead_email),
// websiteUrl?, projectId?, files?, logo?, theme?, headingFontOverride?,
// bodyFontOverride?, primaryOverride?, secondaryOverride? }. No media links
// — images are fully automated via Gemini now. theme/headingFontOverride/
// bodyFontOverride/primaryOverride/secondaryOverride (new-project mode only,
// all optional) are explicit overrides for the HTML-gen pipeline's
// scraped-site defaults (see NewProject.jsx's Brand section) —
// server/gen/generateSite.js's own normalize*Override() functions treat an
// empty string identically to the field being absent entirely, so leaving
// any of them blank is byte-for-byte the same request the backend already
// handled before these fields existed. headingFontOverride/bodyFontOverride
// replace the old single fontOverride field — each independently controls
// its own role site-wide (see htmlAgent.js's resolveLockedFont()).
// `files` (optional, new-project mode only) is an array of File objects
// (PDF/DOCX/TXT) whose extracted text gets folded into COMPANY_DATA
// server-side (see generate.js). `logo` (optional, new-project mode only)
// is a single File object (PNG/SVG) uploaded to Storage and saved as
// landingpage_projects.logo_url — no logo is a valid, common case (falls back to a
// text wordmark). siteType (new-project mode only, optional, 'single' |
// 'multi') — see NewProject.jsx's Page structure toggle; forces exactly
// one page as a hard rule when 'single' (server/gen/plannerAgent.js),
// otherwise leaves page count to the planner exactly as before this field
// existed.
export async function generate({
  mode,
  prompt,
  companyData,
  companyName,
  leadEmail,
  websiteUrl,
  projectId,
  files,
  logo,
  intent,
  intentFreeText,
  siteType,
  theme,
  headingFontOverride,
  bodyFontOverride,
  primaryOverride,
  secondaryOverride,
}) {
  const formData = new FormData();
  formData.append('prompt', prompt);
  formData.append('companyData', companyData || '');
  formData.append('mode', mode);
  if (mode === 'update') {
    formData.append('projectId', projectId);
  } else {
    formData.append('companyName', companyName || '');
    formData.append('leadEmail', leadEmail || '');
    formData.append('websiteUrl', websiteUrl || '');
    formData.append('intent', intent || 'other');
    formData.append('intentFreeText', intentFreeText || '');
    // 'single' | 'multi' | '' — see NewProject.jsx's Page structure toggle.
    // An empty string here (defensive only — the toggle itself never sends
    // one) is treated identically to the field being absent, same
    // normalization convention as theme/font overrides already use.
    formData.append('siteType', siteType || '');
    formData.append('theme', theme || '');
    formData.append('headingFontOverride', headingFontOverride || '');
    formData.append('bodyFontOverride', bodyFontOverride || '');
    formData.append('primaryOverride', primaryOverride || '');
    formData.append('secondaryOverride', secondaryOverride || '');
    (files || []).forEach((file) => formData.append('files', file));
    if (logo) formData.append('logo', logo);
  }

  const res = await fetch('/api/generate', { method: 'POST', body: formData, headers: await authHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Generation failed');
  return data;
}

// Preview (HTML-gen only, the preview-publish decoupling — see
// CLAUDE.md/server/lib/stages.js's preview_ready stage) — issues a
// short-lived, project-scoped token for the UNAUTHENTICATED preview-file
// route (server/routes/preview.js) the iframe and its own sub-resources
// load directly by URL, which can't carry a bearer header. This call
// itself IS authenticated (the normal Bearer header, like every other call
// in this file) — only the resulting token, embedded in the returned
// preview URL, is what authorizes the iframe's own subsequent requests.
// Returns { token, expiresAt }.
export async function fetchPreviewToken(projectId) {
  const res = await fetch(`/api/preview-token/${projectId}`, { headers: await authHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to load preview');
  return data;
}

export async function fetchGenerationProgress(id) {
  const res = await fetch(`/api/generations/${id}`, { headers: await authHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to load generation status');
  return data;
}

export async function markGenerationComplete(id) {
  await fetch(`/api/generations/${id}/complete`, { method: 'POST', headers: await authHeaders() });
}

// Resumes a generation from whatever stage it's currently stuck on
// (server/routes/generations.js's POST /:id/resume — already built and
// tested; this is a thin caller only). No body — same request shape as
// markGenerationComplete() above, but (unlike that function) this DOES
// parse and throw on failure, since the caller needs the server's real
// error message to show the user. Returns { ok, resumedFrom, htmlGen,
// advancedTo? } on success.
export async function resumeGeneration(id) {
  const res = await fetch(`/api/generations/${id}/resume`, { method: 'POST', headers: await authHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to resume');
  return data;
}

// Publish (HTML-gen only, the preview-publish decoupling — see
// CLAUDE.md/server/lib/stages.js's preview_ready stage) — triggers the
// actual push + deploy for a generation currently sitting at preview_ready
// (or re-publish once already live). Fire-and-forget on the server side —
// this resolves once the request is accepted, not once publishing
// finishes; the caller keeps polling generation progress the normal way.
// "Rebuild website" — restarts this project's build from the details it
// was created with (server/routes/generate.js's POST /rebuild/:projectId).
// Returns { generationId } of the new build.
export async function rebuildProject(projectId) {
  const res = await fetch(`/api/generate/rebuild/${projectId}`, { method: 'POST', headers: await authHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to start the rebuild');
  return data;
}

export async function publishGeneration(id) {
  const res = await fetch(`/api/generations/${id}/publish`, { method: 'POST', headers: await authHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to publish');
  return data;
}

// "Replace logo" (server/routes/generations.js's POST /:id/logo) — uploads
// a new logo, re-stamps it onto every page's nav/footer, and pushes/deploys
// it live, same as publishGeneration() above. HTML-gen only — a project
// with no shared-chrome.json gets back a clear "not supported" error the
// UI can show as-is.
export async function replaceLogo(id, file) {
  const formData = new FormData();
  formData.append('logo', file);
  const res = await fetch(`/api/generations/${id}/logo`, {
    method: 'POST',
    body: formData,
    headers: await authHeaders(),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to replace logo');
  return data;
}

// Prompt-based section editing (HTML-gen only) — open-ended scope: this UI
// no longer asks which page, it just sends the free-text instruction, and
// the backend (server/gen/htmlAgent.js's resolveEditScope(), server/routes/
// generations.js's POST /:id/edit) figures out which page(s) it applies to
// and edits each one (editHtmlPage()), writing straight back to the same
// on-disk file(s). `page: ''` is sent explicitly (rather than omitted) to
// make it obvious this is deliberately triggering the backend's open-scope
// branch, not an accidentally-missing field — the backend still accepts a
// real page name too (an escape hatch kept for direct API use), this
// client just never sends one anymore. Synchronous — resolves once every
// resolved page has actually been edited (one or more Claude calls, not
// fire-and-forget), so the caller can reload the preview iframe right
// after. Never pushes/deploys anything itself — see publishGeneration()
// above for that. Returns { ok, results: [{ slug, fileName, ok, error? },
// ...] } — one entry per page actually touched, whether this resolved to
// one page or several.
export async function editGeneration(id, instruction) {
  const res = await fetch(`/api/generations/${id}/edit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify({ page: '', instruction }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to apply edit');
  return data;
}

// Cheap companion to editGeneration() above (server/routes/generations.js's
// POST /:id/edit/scope) — resolves which page(s) a free-text instruction
// would apply to WITHOUT actually editing anything, so the UI can show a
// real confirmation before spending the real per-page edit cost on a
// potentially site-wide change. Returns { pages: [{ slug, title, navLabel
// }, ...] }.
export async function previewEditScope(id, instruction) {
  const res = await fetch(`/api/generations/${id}/edit/scope`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify({ instruction }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to determine which page(s) this applies to');
  return data;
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

// Read-only listing of every published (+ scheduled) page for a project,
// across all its plans (server/pseo/pseoRoutes.js's GET /published-pages/
// :projectId, CLAUDE.md §14). No Claude calls — a plain DB read. Returns
// { pages: [...], total }.
export async function fetchPublishedPages(projectId) {
  const res = await fetch(`/api/pseo/published-pages/${projectId}`, { headers: await authHeaders() });
  if (!res.ok) throw new Error('Failed to load published pages');
  return res.json();
}

// Current auto-publish schedule for a project (server/pseo/pseoRoutes.js's
// GET /schedule/:projectId, CLAUDE.md §14) — always returns a full settings
// object, defaulting to auto-publish off if nothing's been saved yet.
export async function fetchPseoSchedule(projectId) {
  const res = await fetch(`/api/pseo/schedule/${projectId}`, { headers: await authHeaders() });
  if (!res.ok) throw new Error('Failed to load auto-publish schedule');
  return res.json();
}

// Saves (upserts) a project's auto-publish schedule (POST /api/pseo/schedule).
export async function savePseoSchedule(projectId, { autoPublishEnabled, pagesPerDay, publishHour }) {
  const res = await fetch('/api/pseo/schedule', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify({ projectId, autoPublishEnabled, pagesPerDay, publishHour }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to save auto-publish schedule');
  return data;
}

// Loads an entry's saved content for the page editor (server/pseo/
// pseoRoutes.js's GET /entry-content/:entryId, CLAUDE.md §14). Throws a clear
// message if the entry has no saved content yet (never been published).
export async function fetchEntryContent(entryId) {
  const res = await fetch(`/api/pseo/entry-content/${entryId}`, { headers: await authHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to load page content');
  return data;
}

// Saves an edited content object as a draft — does NOT publish (see
// rerenderPseoEntry below for that). Returns { ok, content }.
export async function savePseoEntryContent(entryId, content) {
  const res = await fetch(`/api/pseo/entry-content/${entryId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify({ content }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to save changes');
  return data;
}

// Regenerates ONE piece of an entry's content via AI — the only paid
// operation in the page editor (one section/lead/CTA/FAQ-answer per call,
// not a full-page regeneration). sectionId is one of "answerFirst", "cta",
// "section:<index>", or "faq:<index>". Saves the result server-side
// immediately; returns the updated piece plus the full merged content.
export async function regeneratePseoSection(entryId, sectionId, instruction) {
  const res = await fetch('/api/pseo/regenerate-section', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify({ entryId, sectionId, instruction }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to regenerate section');
  return data;
}

// Re-renders + re-publishes an entry from its already-saved content — never
// regenerates, never spends a Claude/SerpAPI call (POST /api/pseo/rerender).
// This is what the editor's "Publish changes" button calls.
export async function rerenderPseoEntry(projectId, entryId) {
  const res = await fetch('/api/pseo/rerender', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify({ projectId, entryId }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to publish changes');
  return data;
}

// Bulk-adds keywords to a project's plan from an uploaded CSV file — no
// Claude calls, just parsing + row inserts (server/pseo/pseoRoutes.js's
// POST /entries/upload, CLAUDE.md §14). Returns
// { added, skipped, duplicates, warnings, planId? }.
export async function uploadPseoKeywords(projectId, file) {
  const formData = new FormData();
  formData.append('projectId', projectId);
  formData.append('file', file);
  const res = await fetch('/api/pseo/entries/upload', {
    method: 'POST',
    body: formData,
    headers: await authHeaders(),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to upload keywords');
  return data;
}

// Master switch for every credit/billing/pricing surface in this UI. OFF
// unless VITE_CREDITS_ENABLED is exactly "true" in the root .env (mirrors
// LPB_CREDITS_ENABLED on the server).
export const CREDITS_ENABLED = import.meta.env.VITE_CREDITS_ENABLED === 'true';

// Master switch for the PSEO pages (Content plan / All pages / page editor).
// OFF unless VITE_PSEO_ENABLED is exactly "true" in the root .env (mirrors
// PSEO_ENABLED on the server).
export const PSEO_ENABLED = import.meta.env.VITE_PSEO_ENABLED === 'true';

// Credits & plans (server/routes/plans.js, credits.js, admin.js). Plan
// catalog is public (no session needed) — the request still sends
// whatever auth header is available (harmless either way), same as every
// other call in this file, so the one function works unchanged whether
// it's called from the signed-out marketing page or the signed-in Billing
// page.
export async function fetchPlans() {
  const res = await fetch('/api/plans', { headers: await authHeaders() });
  if (!res.ok) throw new Error('Failed to load plans');
  return res.json();
}

// The caller's own balance/plan (GET /api/credits/me). Returns
// { balance, reserved, available, plan: {...} | null, periodEnd }.
export async function fetchMyCredits() {
  const res = await fetch('/api/credits/me', { headers: await authHeaders() });
  if (!res.ok) throw new Error('Failed to load credits');
  return res.json();
}

// The shared top-up packs, for the Billing page's "Coming soon" row.
export async function fetchCreditPacks() {
  const res = await fetch('/api/credits/packs', { headers: await authHeaders() });
  if (!res.ok) throw new Error('Failed to load credit packs');
  return res.json();
}

// Admin-only (server enforces isAdminUser() independently — these just
// 403 for anyone else). Every plan, active or not, for the assign picker.
export async function fetchAdminPlans() {
  const res = await fetch('/api/admin/plans', { headers: await authHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to load plans');
  return data;
}

// Assigns a plan to a user by email + grants that plan's monthly credits
// (server/routes/admin.js's POST /plans/assign). Returns { ok, userPlan,
// grantedCredits }.
export async function assignPlan(email, planId) {
  const res = await fetch('/api/admin/plans/assign', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify({ email, planId }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to assign plan');
  return data;
}

// Custom domains (server/routes/domains.js, CLAUDE.md §15) — connecting a
// user's own domain (mycompany.com) to a generated site. All four are
// project/user-scoped server-side same as everything else in this file.

// Adds a domain to a project. Returns { domain: <row>, instructions: { type,
// name, value } } — the DNS record the user needs to set at their
// registrar. `instructions` is also re-derivable client-side from any
// domain row (is_apex/dns_target), so the UI doesn't need to hang on to
// this response specifically — see CustomDomainsSection.jsx.
export async function addCustomDomain(projectId, domain) {
  const res = await fetch('/api/domains', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify({ projectId, domain }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to add domain');
  return data;
}

// Every custom domain connected to a project.
export async function fetchCustomDomains(projectId) {
  const res = await fetch(`/api/domains/${projectId}`, { headers: await authHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to load custom domains');
  return data;
}

// Disconnects a domain entirely.
export async function deleteCustomDomain(id) {
  const res = await fetch(`/api/domains/${id}`, { method: 'DELETE', headers: await authHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to remove domain');
  return data;
}

// Triggers an immediate DNS check for one domain. Returns { domain: <updated
// row>, dnsCheck: { verified, checkedRecords, detail } }.
export async function verifyCustomDomain(id) {
  const res = await fetch(`/api/domains/${id}/verify`, { method: 'POST', headers: await authHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Failed to check domain');
  return data;
}
