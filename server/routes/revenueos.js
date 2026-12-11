/**
 * API for RevenueOS: /api/v1/integrations/revenueos
 *
 * Protected by the X-RevenueOS-Key header, not by a login. client_reference (the project)
 * decides which account's landing-page data is used. Mounted ahead of the normal
 * `requireAuth` gate (server/index.js) because the caller is the RevenueOS platform /
 * Brain, not a signed-in user.
 *
 * Accounts are handled the same way Email / Calls / WhatsApp do it: the platform sends the
 * project's OWN email + password, and we ensure a Supabase auth user for it (create it on
 * first use, or link an existing one), recording the client_reference -> user_id link in
 * landingpage_accounts (supabase/revenueos_accounts.sql). Everything the tool stores is
 * already keyed by that user_id, so once linked, reads and builds are naturally scoped.
 *
 * Builds reuse the tool's OWN /api/generate pipeline unchanged: we mint a real user token
 * (sign in with the project's email+password) and call it over localhost. No duplication of
 * the scrape -> compile -> HTML-gen -> images -> publish pipeline, and no change to its code.
 */
import crypto from 'crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import { createClient } from '@supabase/supabase-js';
import { supabase } from '../lib/supabase.js';
import { issuePreviewToken } from '../lib/previewTokens.js';
import genConfig from '../gen/config.js';

const router = express.Router();

const MIN_KEY_LENGTH = 32;
const PROJECT_KEY = /^[a-zA-Z0-9_-]{1,120}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SELF_URL = `http://127.0.0.1:${process.env.PORT || 3001}`;

class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const sha = (v) => crypto.createHash('sha256').update(String(v)).digest();

const text = (v, max, label) => {
  if (v === undefined || v === null) return '';
  if (!['string', 'number'].includes(typeof v)) throw new ApiError(400, `${label} must be text`);
  const s = String(v).replace(/\0/g, '').trim();
  if (s.length > max) throw new ApiError(400, `${label} is too long (max ${max})`);
  return s;
};

const reqRef = (v) => {
  const ref = text(v, 120, 'client_reference');
  if (!PROJECT_KEY.test(ref)) throw new ApiError(400, 'client_reference is required (letters, numbers, _ and - only)');
  return ref;
};

const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
  if (!(e instanceof ApiError)) console.error('[RevenueOS/landing]', e);
  res.status(e instanceof ApiError ? e.status : 500).json({ error: e instanceof ApiError ? e.message : 'Internal error' });
});

// --- key auth -------------------------------------------------------------
router.use((req, res, next) => {
  const key = process.env.REVENUEOS_KEY || '';
  if (key.length < MIN_KEY_LENGTH) return res.status(503).json({ error: 'The RevenueOS API is not set up on this server' });
  if (!crypto.timingSafeEqual(sha(req.get('X-RevenueOS-Key') || ''), sha(key))) {
    return res.status(401).json({ error: 'Wrong or missing X-RevenueOS-Key' });
  }
  next();
});

// --- accounts -------------------------------------------------------------

// A throwaway client so signInWithPassword never pollutes the shared service client's state.
async function signIn(email, password) {
  const c = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await c.auth.signInWithPassword({ email, password });
  if (error || !data?.session) return null;
  return { userId: data.user.id, accessToken: data.session.access_token };
}

// Find an existing auth user by email (service_role admin). Paginates, matches case-insensitively.
async function findUserByEmail(email) {
  for (let page = 1; page <= 25; page++) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw new ApiError(500, `auth listUsers: ${error.message}`);
    const users = data?.users || [];
    const hit = users.find((u) => (u.email || '').toLowerCase() === email);
    if (hit) return hit;
    if (users.length < 200) break;
  }
  return null;
}

// Ensure the project's account exists and is linked to this client_reference.
// Mirrors the WhatsApp tool's /account: create on first use, link an existing match (only
// with the right password), refuse an email that already belongs to another account/project.
async function ensureAccount(ref, email, password) {
  const { data: map } = await supabase
    .from('landingpage_accounts')
    .select('user_id, email')
    .eq('client_reference', ref)
    .maybeSingle();
  if (map) return { userId: map.user_id, email: map.email };

  if (!email) throw new ApiError(400, 'No account yet: send email and password to create it');
  if (!EMAIL_RE.test(email)) throw new ApiError(400, 'Enter a valid email');
  if (!password || password.length < 8 || password.length > 200) {
    throw new ApiError(400, 'password must be 8–200 characters');
  }

  let userId = null;
  const signed = await signIn(email, password);
  if (signed) {
    userId = signed.userId;
  } else {
    const existing = await findUserByEmail(email);
    if (existing) throw new ApiError(403, 'An account with this email already exists, and this password does not open it');
    const { data: created, error } = await supabase.auth.admin.createUser({ email, password, email_confirm: true });
    if (error || !created?.user) throw new ApiError(500, `could not create account: ${error?.message || 'unknown error'}`);
    userId = created.user.id;
  }

  const { data: other } = await supabase
    .from('landingpage_accounts')
    .select('client_reference')
    .eq('user_id', userId)
    .maybeSingle();
  if (other && other.client_reference !== ref) throw new ApiError(409, 'This account is already linked to another project');

  const { error: upErr } = await supabase
    .from('landingpage_accounts')
    .upsert({ client_reference: ref, user_id: userId, email }, { onConflict: 'client_reference' });
  if (upErr) throw new ApiError(500, `link account: ${upErr.message}`);
  return { userId, email };
}

async function resolveAccount(ref) {
  const { data } = await supabase
    .from('landingpage_accounts')
    .select('user_id, email')
    .eq('client_reference', ref)
    .maybeSingle();
  if (!data) throw new ApiError(404, 'No account is linked to this client_reference');
  return { userId: data.user_id, email: data.email };
}

// One summary row per landing-page project, with its latest build's stage merged in — the
// same shape the dashboard's own /api/projects returns, scoped to the account's user_id.
async function projectSummary(userId) {
  const { data: projects, error } = await supabase
    .from('landingpage_projects')
    .select('id, company_name, live_url, github_repo, created_at')
    .eq('user_id', userId)
    .order('created_at', { ascending: false });
  if (error) throw new ApiError(500, `projects: ${error.message}`);

  const out = [];
  for (const p of projects || []) {
    const { data: gens } = await supabase
      .from('landingpage_generations')
      .select('id, stage, stage_status, error_message, created_at, updated_at')
      .eq('project_id', p.id)
      .order('created_at', { ascending: false })
      .limit(1);
    const g = gens?.[0] || null;
    out.push({
      id: p.id,
      company_name: p.company_name,
      live_url: p.live_url || null,
      github_repo: p.github_repo || null,
      created_at: p.created_at,
      stage: g?.stage ?? null,
      stage_status: g?.stage_status ?? null,
      error: g?.error_message ?? null,
      latest_generation_id: g?.id ?? null,
      updated_at: g?.updated_at ?? null,
    });
  }
  return out;
}

// POST /account — create or link the project's account (idempotent).
router.post('/account', wrap(async (req, res) => {
  const ref = reqRef(req.body?.client_reference);
  const email = text(req.body?.email, 254, 'email').toLowerCase();
  const password = String(req.body?.password || '');
  const acct = await ensureAccount(ref, email, password);
  const projects = await projectSummary(acct.userId);
  res.json({ exists: true, email: acct.email, project: projects[0] || null, projects });
}));

// GET /account — does this project have an account / a landing page yet?
router.get('/account', wrap(async (req, res) => {
  const ref = reqRef(req.query.client_reference);
  const acct = await resolveAccount(ref);
  const projects = await projectSummary(acct.userId);
  res.json({ exists: true, email: acct.email, project: projects[0] || null, projects });
}));

// POST /generate — build (or update) a landing page. Reuses /api/generate unchanged.
// Body: client_reference, email, password (to authorize the build), prompt, plus for a new
// site: companyName, leadEmail (defaults to email), optional companyData/websiteUrl/theme;
// for an update: projectId + prompt.
router.post('/generate', wrap(async (req, res) => {
  const ref = reqRef(req.body?.client_reference);
  const email = text(req.body?.email, 254, 'email').toLowerCase();
  const password = String(req.body?.password || '');
  const acct = await ensureAccount(ref, email, password); // first build also provisions the account
  if (!password) throw new ApiError(400, 'email and password are required to generate (used to authorize the build)');
  // Sign in as the account LINKED to this client_reference, never a different email from
  // the body — otherwise the build would land in another user's projects.
  const signed = await signIn(acct.email, password);
  if (!signed) throw new ApiError(403, 'email/password did not authenticate');

  const mode = (text(req.body?.mode, 10, 'mode') || 'new').toLowerCase();
  const prompt = text(req.body?.prompt, 8000, 'prompt');
  if (!prompt) throw new ApiError(400, 'prompt is required');

  const form = new FormData();
  form.set('mode', mode === 'update' ? 'update' : 'new');
  form.set('prompt', prompt);
  if (req.body?.companyData) form.set('companyData', text(req.body.companyData, 20000, 'companyData'));

  if (mode === 'update') {
    const pid = text(req.body?.projectId, 200, 'projectId');
    if (!pid) throw new ApiError(400, 'projectId is required for update mode');
    form.set('projectId', pid);
  } else {
    const companyName = text(req.body?.companyName, 200, 'companyName');
    if (!companyName) throw new ApiError(400, 'companyName is required for a new landing page');
    form.set('companyName', companyName);
    form.set('leadEmail', text(req.body?.leadEmail, 254, 'leadEmail') || email);
    if (req.body?.websiteUrl) form.set('websiteUrl', text(req.body.websiteUrl, 500, 'websiteUrl'));
    if (req.body?.theme) form.set('theme', text(req.body.theme, 20, 'theme'));
  }

  const r = await fetch(`${SELF_URL}/api/generate`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${signed.accessToken}` },
    body: form,
  });
  const payload = await r.json().catch(() => ({ error: 'generate did not return JSON' }));
  res.status(r.status).json(payload);
}));

// GET /generations/:id — pipeline-stage snapshot for one build, scoped to the account.
router.get('/generations/:id', wrap(async (req, res) => {
  const ref = reqRef(req.query.client_reference);
  const acct = await resolveAccount(ref);
  if (!UUID_RE.test(req.params.id)) throw new ApiError(404, 'No such generation');
  const { data: g, error } = await supabase
    .from('landingpage_generations')
    .select('id, project_id, user_id, stage, stage_status, error_message, created_at, updated_at')
    .eq('id', req.params.id)
    .maybeSingle();
  if (error) throw new ApiError(500, error.message);
  if (!g || g.user_id !== acct.userId) throw new ApiError(404, 'No such generation');

  let liveUrl = null;
  let githubRepo = null;
  if (g.project_id) {
    const { data: p } = await supabase
      .from('landingpage_projects')
      .select('live_url, github_repo')
      .eq('id', g.project_id)
      .maybeSingle();
    liveUrl = p?.live_url || null;
    githubRepo = p?.github_repo || null;
  }
  res.json({
    id: g.id,
    project_id: g.project_id,
    stage: g.stage,
    stage_status: g.stage_status,
    error: g.error_message,
    live_url: liveUrl,
    github_repo: githubRepo,
    created_at: g.created_at,
    updated_at: g.updated_at,
  });
}));

// POST /generations/:id/publish — push a built (preview_ready) page live. Reuses the tool's own
// /api/generations/:id/publish (GitHub push + deploy). Needs email + password to mint the user token,
// same as /generate. Returns the tool's publish response (which 400s if the server is in LOCAL_MODE).
router.post('/generations/:id/publish', wrap(async (req, res) => {
  const ref = reqRef(req.body?.client_reference);
  const email = text(req.body?.email, 254, 'email').toLowerCase();
  const password = String(req.body?.password || '');
  if (!UUID_RE.test(req.params.id)) throw new ApiError(404, 'No such generation');
  const acct = await resolveAccount(ref);
  if (!password) throw new ApiError(400, 'email and password are required to publish');
  const signed = await signIn(email, password);
  if (!signed || signed.userId !== acct.userId) throw new ApiError(403, 'email/password did not authenticate for this account');

  const r = await fetch(`${SELF_URL}/api/generations/${encodeURIComponent(req.params.id)}/publish`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${signed.accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  const payload = await r.json().catch(() => ({ error: 'publish did not return JSON' }));
  res.status(r.status).json(payload);
}));

// GET /projects/:projectId/preview — a short-lived, token-gated preview URL for a built
// (preview_ready+) page, served straight off the tool server's disk BEFORE it is published.
// The platform opens `${TOOL_URL}${path}` in the browser. Mirrors the tool's own
// /api/preview-token/:projectId (routes/preview.js), scoped here to the account's user_id.
router.get('/projects/:projectId/preview', wrap(async (req, res) => {
  const ref = reqRef(req.query.client_reference);
  const acct = await resolveAccount(ref);
  const projectId = req.params.projectId;
  if (!PROJECT_KEY.test(projectId)) throw new ApiError(404, 'No such project');
  const { data: project } = await supabase
    .from('landingpage_projects')
    .select('id')
    .eq('id', projectId)
    .eq('user_id', acct.userId)
    .maybeSingle();
  if (!project) throw new ApiError(404, 'No such project');

  const { token, expiresAt } = issuePreviewToken(projectId, acct.userId);
  // Whether this server actually holds the built site on disk — false when the page was
  // built on another machine, or a rebuild is mid-flight. Lets the platform explain that
  // instead of opening a bare 404 in a new tab.
  let available = true;
  try {
    await fs.access(path.join(genConfig.runDir(projectId), 'html-site', 'index.html'));
  } catch {
    available = false;
  }
  res.json({
    token,
    expiresAt,
    available,
    path: `/api/preview/${encodeURIComponent(projectId)}/${encodeURIComponent(token)}/`,
  });
}));

// GET /projects — the account's landing pages with their latest build stage.
router.get('/projects', wrap(async (req, res) => {
  const ref = reqRef(req.query.client_reference);
  const acct = await resolveAccount(ref);
  res.json({ projects: await projectSummary(acct.userId) });
}));

// --- custom domains -------------------------------------------------------
// Thin bridge to the tool's own /api/domains CRUD (routes/domains.js): add +
// verify + delete are proxied with a minted user token (they validate the
// domain, return DNS instructions, and trigger the Caddy activation that must
// not be duplicated here); the list is read straight from Supabase, scoped to
// the account, like /projects and /leads.

// Sign in as the account linked to this ref and return the user token — shared
// by the write endpoints below. Throws ApiError on any mismatch.
async function authForWrite(ref, email, password) {
  const acct = await resolveAccount(ref);
  if (!password) throw new ApiError(400, 'email and password are required');
  const signed = await signIn(email, password);
  if (!signed || signed.userId !== acct.userId) throw new ApiError(403, 'email/password did not authenticate for this account');
  return { acct, signed };
}

// POST /domains — connect a custom domain to a page. Returns the DNS record the
// customer must set at their registrar. Body: client_reference, email, password,
// projectId (the landing-page project), domain.
router.post('/domains', wrap(async (req, res) => {
  const ref = reqRef(req.body?.client_reference);
  const email = text(req.body?.email, 254, 'email').toLowerCase();
  const password = String(req.body?.password || '');
  const projectId = text(req.body?.projectId, 200, 'projectId');
  const domain = text(req.body?.domain, 253, 'domain').toLowerCase();
  if (!projectId) throw new ApiError(400, 'projectId is required');
  if (!domain) throw new ApiError(400, 'domain is required');
  const { signed } = await authForWrite(ref, email, password);

  const r = await fetch(`${SELF_URL}/api/domains`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${signed.accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectId, domain }),
  });
  const payload = await r.json().catch(() => ({ error: 'domains did not return JSON' }));
  res.status(r.status).json(payload);
}));

// GET /domains?client_reference=X&project_id=Y — custom domains for the account
// (optionally one page), straight from Supabase.
router.get('/domains', wrap(async (req, res) => {
  const ref = reqRef(req.query.client_reference);
  const acct = await resolveAccount(ref);
  let q = supabase
    .from('landingpage_custom_domains')
    .select('id, project_id, domain, status, is_apex, dns_target, verified_at, last_checked_at, created_at')
    .eq('user_id', acct.userId)
    .order('created_at', { ascending: false });
  const projectId = text(req.query.project_id, 200, 'project_id');
  if (projectId) q = q.eq('project_id', projectId);
  const { data, error } = await q;
  if (error) throw new ApiError(500, error.message);
  res.json({ domains: data || [] });
}));

// POST /domains/:id/verify — run an immediate DNS check; on success the tool
// activates HTTPS and flips the domain to active. Body: client_reference, email, password.
router.post('/domains/:id/verify', wrap(async (req, res) => {
  const ref = reqRef(req.body?.client_reference);
  const email = text(req.body?.email, 254, 'email').toLowerCase();
  const password = String(req.body?.password || '');
  if (!UUID_RE.test(req.params.id)) throw new ApiError(404, 'No such domain');
  const { signed } = await authForWrite(ref, email, password);

  const r = await fetch(`${SELF_URL}/api/domains/${encodeURIComponent(req.params.id)}/verify`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${signed.accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  const payload = await r.json().catch(() => ({ error: 'verify did not return JSON' }));
  res.status(r.status).json(payload);
}));

// DELETE /domains/:id — disconnect a custom domain. Body: client_reference, email, password.
router.delete('/domains/:id', wrap(async (req, res) => {
  const ref = reqRef(req.body?.client_reference);
  const email = text(req.body?.email, 254, 'email').toLowerCase();
  const password = String(req.body?.password || '');
  if (!UUID_RE.test(req.params.id)) throw new ApiError(404, 'No such domain');
  const { signed } = await authForWrite(ref, email, password);

  const r = await fetch(`${SELF_URL}/api/domains/${encodeURIComponent(req.params.id)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${signed.accessToken}`, 'Content-Type': 'application/json' },
  });
  const payload = await r.json().catch(() => ({ error: 'delete did not return JSON' }));
  res.status(r.status).json(payload);
}));

// GET /leads — contact-form leads captured by the account's live landing pages.
router.get('/leads', wrap(async (req, res) => {
  const ref = reqRef(req.query.client_reference);
  const acct = await resolveAccount(ref);
  const { data: projects } = await supabase
    .from('landingpage_projects')
    .select('id')
    .eq('user_id', acct.userId);
  const ids = (projects || []).map((p) => p.id);
  if (!ids.length) return res.json({ leads: [] });
  const { data: leads, error } = await supabase
    .from('landingpage_leads')
    .select('id, created_at, project_id, name, email, phone, company, message, status')
    .in('project_id', ids)
    .order('created_at', { ascending: false })
    .limit(200);
  if (error) throw new ApiError(500, error.message);
  res.json({ leads: leads || [] });
}));

// --- SEO pages (pSEO) -----------------------------------------------------
// Bridge the tool's own /api/pseo pipeline (server/pseo/pseoRoutes.js), which
// builds SEO pages INTO the project's existing generated site (the same
// client-<projectId> repo) and redeploys it. Scoped by the same user_id as
// everything else, so the account the Landing Page tab already created is
// reused as-is. Only the two write steps need the tool (plan + publish); reads
// (plans, entries, published pages) go straight to Supabase from the platform.

// POST /pseo/plan — generate a content plan (a batch of keyword entries) for one
// landing-page project. Body: client_reference, email, password, projectId.
router.post('/pseo/plan', wrap(async (req, res) => {
  const ref = reqRef(req.body?.client_reference);
  const email = text(req.body?.email, 254, 'email').toLowerCase();
  const password = String(req.body?.password || '');
  const projectId = text(req.body?.projectId, 200, 'projectId');
  if (!projectId) throw new ApiError(400, 'projectId is required');
  const { signed } = await authForWrite(ref, email, password);

  const r = await fetch(`${SELF_URL}/api/pseo/plans`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${signed.accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectId }),
  });
  const payload = await r.json().catch(() => ({ error: 'plan did not return JSON' }));
  res.status(r.status).json(payload);
}));

// POST /pseo/publish — generate + publish one planned entry live (LLM + GitHub
// push + redeploy). Body: client_reference, email, password, projectId, entryId,
// optional regenerate. Long-running: it returns when the page is live.
router.post('/pseo/publish', wrap(async (req, res) => {
  const ref = reqRef(req.body?.client_reference);
  const email = text(req.body?.email, 254, 'email').toLowerCase();
  const password = String(req.body?.password || '');
  const projectId = text(req.body?.projectId, 200, 'projectId');
  const entryId = text(req.body?.entryId, 200, 'entryId');
  if (!projectId || !entryId) throw new ApiError(400, 'projectId and entryId are required');
  const { signed } = await authForWrite(ref, email, password);

  const r = await fetch(`${SELF_URL}/api/pseo/publish`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${signed.accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectId, entryId, regenerate: req.body?.regenerate === true }),
  });
  const payload = await r.json().catch(() => ({ error: 'publish did not return JSON' }));
  res.status(r.status).json(payload);
}));

router.use((req, res) => res.status(404).json({ error: 'Not found' }));

export default router;
