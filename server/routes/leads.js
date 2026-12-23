import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { Resend } from 'resend';
import { supabase } from '../lib/supabase.js';
import { logger } from '../lib/logger.js';
// Reuses leadHealthCheck.js's own deduped alert mechanism rather than a
// second one — this creates a real circular import (leadHealthCheck.js
// imports `resend`/`LEADS_FROM_ADDRESS` back from this file, just below),
// which resolves cleanly for the same reason CLAUDE.md documents for
// validate.js <-> githubSync.js: both sides only reference the other
// module's export inside a function body, never at module top-level.
import { sendAlert } from '../lib/leadHealthCheck.js';
import { isPlatformHostname } from '../lib/platformDomain.js';

// Deliberately optional, not in env.js's REQUIRED_ENV_VARS — same
// "degrade, don't crash boot" convention as GEMINI_API_KEY (CLAUDE.md §4).
// Lead delivery not being configured yet shouldn't stop the whole server
// from starting; POST /api/leads just 500s with a clear reason until it is.
// Exported so a future health-check module (CLAUDE.md's lead-form
// health-check investigation) can reuse this exact same client/address to
// send its own alert email, rather than constructing a second Resend
// client from the same env var — initialization itself is unchanged.
export const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;
// Sender address for lead emails — must be on a domain verified in the
// Resend account behind RESEND_API_KEY, or Resend refuses every send.
export const LEADS_FROM_ADDRESS = process.env.LEADS_FROM_ADDRESS?.trim() || 'hello@motm.tech';

// This route is called directly from every generated site's own domain
// (every <slug>.<platform domain> subdomain — forgegrowth.agency now,
// b2botix.ai still accepted transitionally, see lib/platformDomain.js —
// plus any custom domain a project has connected, CLAUDE.md §15) — a
// materially broader set of origins than
// the main app's own ALLOWED_ORIGINS allow-list (server/index.js), which is
// scoped to this app's own frontend only. Scoped to THIS route alone so the
// main app's CORS policy is never loosened.
//
// Accepts BOTH `active` and `dns_verified` rows, not `active` only —
// `dns_verified` already means a real DNS lookup (server/lib/dnsVerify.js)
// confirmed the domain points here, which is sufficient trust for accepting
// a public lead POST. The dns_verified -> active transition only happens
// via Caddy's on-demand-TLS "ask" callback firing for a real HTTPS request
// (server/routes/domains.js's askHandler) — fragile/dependent on external
// infra timing, not something a lead form's CORS check should be gated on.
// This widening does NOT change how/when `active` itself gets set anywhere.
async function isKnownServingCustomDomain(hostname) {
  const { data, error } = await supabase
    .from('landingpage_custom_domains')
    .select('id')
    .eq('domain', hostname)
    .in('status', ['active', 'dns_verified'])
    .maybeSingle();
  if (error) {
    logger.error(`[leads] custom-domain CORS lookup failed for "${hostname}": ${error.message}`);
    return false;
  }
  return Boolean(data);
}

export const leadsCors = cors({
  origin: async (origin, callback) => {
    // No Origin header at all (a same-origin request, curl, server-to-server,
    // etc.) — nothing to check against, allow it through same as the rest of
    // this app's own request handling does implicitly.
    if (!origin) return callback(null, true);
    let hostname;
    try {
      hostname = new URL(origin).hostname;
    } catch {
      return callback(null, false);
    }
    if (isPlatformHostname(hostname)) {
      return callback(null, true);
    }
    const allowed = await isKnownServingCustomDomain(hostname);
    callback(null, allowed);
  },
});

// Exempts requests from THIS SAME MACHINE — specifically the lead-form
// health-check's own dry-run probes (server/lib/leadHealthCheck.js), which
// hit this route over loopback at http://127.0.0.1:<PORT>/api/leads —
// from the rate limit below. Without this, a sweep over enough live sites
// could trip the SAME limiter real public traffic is metered by, producing
// a false "lead path" failure that has nothing to do with the site being
// checked. Checked against req.ip directly, not a header: this app
// currently listens directly with no reverse proxy in front of it (no
// `trust proxy` configured anywhere in index.js), so req.ip already
// reflects the real, unspoofable remote address of whatever opened the TCP
// connection — a request that didn't originate on this same machine cannot
// make req.ip read as loopback. `::ffff:127.0.0.1` (IPv4-mapped IPv6) is
// included alongside the plain forms since Node's dual-stack sockets can
// report loopback in that shape depending on how the connection came in.
// If this app is ever deployed behind a reverse proxy (CLAUDE.md §5.7,
// not yet done), `trust proxy` must be configured correctly at that point
// for req.ip to keep meaning "the real client's IP" for EXTERNAL traffic —
// a standard prerequisite for correct IP-based rate limiting behind any
// proxy, unrelated to and unaffected by this skip check either way: a
// genuine loopback call never passes through the proxy, so it keeps
// reading as 127.0.0.1/::1 regardless of how trust proxy is set.
function isLoopback(req) {
  return req.ip === '127.0.0.1' || req.ip === '::1' || req.ip === '::ffff:127.0.0.1';
}

// Generous enough for real visitor traffic on any one site, tight enough to
// blunt a basic spam-bot loop hitting this one public, unauthenticated
// endpoint. Keyed by IP (express-rate-limit's default), not per-project —
// a determined abuser could still spread requests across many projects, but
// that's a materially bigger effort than a naive retry loop. Unchanged for
// every non-loopback request — skip only ever exempts the internal
// health-check's own traffic, never real public submissions.
export const leadsRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  skip: isLoopback,
  message: { error: 'Too many submissions from this address — please try again later' },
});

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const FIELD_LABELS = { name: 'Name', email: 'Email', phone: 'Phone', company: 'Company', message: 'Message' };

function formatFields(fields) {
  return Object.entries(fields)
    .filter(([, value]) => value)
    .map(([key, value]) => ({ label: FIELD_LABELS[key] || key, value: String(value) }));
}

// "Never lose a lead again" — every REAL (non-dryRun) submission is
// persisted to landingpage_leads BEFORE anything can reject/fail it, so a lead is
// recoverable even when the projectId sent is wrong or Resend fails. A
// health-check's dryRun probe never creates a row — see MAX_LENGTHS/
// truncate() and insertLeadRow()/updateLeadRow() below.
const MAX_LENGTHS = { short: 300, message: 5000, error: 1000 };

function truncate(value, max) {
  return typeof value === 'string' ? value.slice(0, max) : value;
}

// Inserts the initial 'received' row for a real submission. Returns the
// new row's id, or null on ANY failure (a thrown error or a Supabase
// `error` result) — callers never throw or branch on this, they just treat
// a null id as "nothing to update," so a DB problem here can never affect
// the email send or the response the visitor gets (the FAIL-SAFE this
// whole feature is built around).
async function insertLeadRow(fields) {
  try {
    const { data, error } = await supabase.from('landingpage_leads').insert(fields).select('id').single();
    if (error) {
      logger.error(`[leads] landingpage_leads insert failed: ${error.message}`);
      return null;
    }
    return data.id;
  } catch (err) {
    logger.error(`[leads] landingpage_leads insert threw: ${err?.message || err}`);
    return null;
  }
}

// Updates a previously-inserted row — a no-op if insertLeadRow() above
// never got a real id (DB was down, etc.). Same never-throws, log-and-
// continue contract as insertLeadRow().
async function updateLeadRow(leadId, fields) {
  if (!leadId) return;
  try {
    const { error } = await supabase.from('landingpage_leads').update(fields).eq('id', leadId);
    if (error) logger.error(`[leads] landingpage_leads update (id=${leadId}) failed: ${error.message}`);
  } catch (err) {
    logger.error(`[leads] landingpage_leads update (id=${leadId}) threw: ${err?.message || err}`);
  }
}

// Never the lead's own name/email/phone/message — only the reason, the
// raw (possibly wrong) projectId, and the Origin.
function logLeadFailure(kind, reason, rawProjectId, origin) {
  logger.error(`[leads] ${kind}: ${reason} "${rawProjectId}" origin=${origin || '-'}`);
}

// One deduped alert (via leadHealthCheck.js's own sendAlert(), with custom
// wording so it doesn't read like a health-check-sweep result — see that
// function's own comment) — same no-PII rule as logLeadFailure(): reason,
// raw_project_id, origin, and the landingpage_leads row id only, so govinda@motm.tech
// can look the rest up directly in the table rather than carrying it here.
async function alertLeadFailure({ kind, reason, rawProjectId, projectId, origin, leadId }) {
  try {
    const subject = kind === 'rejected' ? `Lead REJECTED on ${rawProjectId}` : `Lead SEND FAILED on ${projectId || rawProjectId}`;
    const intro =
      `Reason: ${reason}\n` +
      `Raw projectId sent: ${rawProjectId}\n` +
      `Origin: ${origin || '-'}\n` +
      `landingpage_leads row id: ${leadId || '-'}\n\n` +
      `Recover the lead from landingpage_leads in Supabase.`;
    await sendAlert({ id: rawProjectId, live_url: null }, [{ type: kind, detail: reason }], { subject, intro });
  } catch (err) {
    // sendAlert() is already designed to never throw — this is only
    // defense-in-depth, same convention as everywhere else in this file.
    logger.error(`[leads] alertLeadFailure's sendAlert() threw: ${err?.message || err}`);
  }
}

// log + alert together, for the 4 pre-existing rejection/send-failure
// points below (a real projectId was at least present). The newly-added
// "missing projectId entirely" case further down calls these two
// separately instead, since it only alerts when an Origin header is
// present (filters out the bare bot/server-to-server noise that has
// neither) but should still always be logged.
// Alerts only when an Origin header is present: a real site's form always
// sends one, while scripts/scanners (no Origin) could otherwise trigger an
// email per request.
async function reportLeadFailure({ kind, reason, rawProjectId, projectId, origin, leadId }) {
  logLeadFailure(kind, reason, rawProjectId, origin);
  if (origin) await alertLeadFailure({ kind, reason, rawProjectId, projectId, origin, leadId });
}

// Same shape makeProjectId() (lib/slug.js) produces: lowercase letters,
// digits, single hyphens. Anything else can't be a real site's id.
const PROJECT_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// Public — no requireAuth, mounted ahead of that gate in index.js, same
// convention as routes/domains.js's askHandler. Payload comes straight from
// a generated site's own contact form/CTA, keyed by project slug (its
// landingpage_projects.id) rather than any auth this codebase can't ask a site
// visitor to carry.
export async function handleLeadSubmission(req, res) {
  const { projectId, name, email, phone, company, message, dryRun } = req.body || {};
  const origin = req.headers.origin || null;
  const referer = req.headers.referer || null;
  const userAgent = req.headers['user-agent'] || null;
  const isReal = dryRun !== true; // the health-check's own dryRun probes must never create a row

  if (!projectId || typeof projectId !== 'string') {
    if (isReal) {
      const leadId = await insertLeadRow({
        raw_project_id: null,
        project_id: null,
        name: truncate(name, MAX_LENGTHS.short),
        email: truncate(email, MAX_LENGTHS.short),
        phone: truncate(phone, MAX_LENGTHS.short),
        company: truncate(company, MAX_LENGTHS.short),
        message: truncate(message, MAX_LENGTHS.message),
        origin: truncate(origin, MAX_LENGTHS.short),
        referer: truncate(referer, MAX_LENGTHS.short),
        user_agent: truncate(userAgent, MAX_LENGTHS.short),
        status: 'rejected',
        error: 'missing projectId',
      });
      logLeadFailure('rejected', 'missing projectId', null, origin);
      // Only alert when an Origin header is present — a real browser's
      // fetch() for a cross-origin POST like this always sends one; a bare
      // bot/server-to-server probe with no projectId and no Origin either
      // is exactly the noise this filter exists to drop.
      if (origin) {
        await alertLeadFailure({ kind: 'rejected', reason: 'missing projectId', rawProjectId: null, origin, leadId });
      }
    }
    return res.status(400).json({ error: 'projectId is required' });
  }

  let leadId = null;
  if (isReal) {
    leadId = await insertLeadRow({
      raw_project_id: truncate(projectId, MAX_LENGTHS.short),
      project_id: null, // filled in below once/if a real project is matched
      name: truncate(name, MAX_LENGTHS.short),
      email: truncate(email, MAX_LENGTHS.short),
      phone: truncate(phone, MAX_LENGTHS.short),
      company: truncate(company, MAX_LENGTHS.short),
      message: truncate(message, MAX_LENGTHS.message),
      origin: truncate(origin, MAX_LENGTHS.short),
      referer: truncate(referer, MAX_LENGTHS.short),
      user_agent: truncate(userAgent, MAX_LENGTHS.short),
      status: 'received',
    });
  }

  // Junk id (quotes, spaces, %00, ...): reject without a database lookup or
  // an alert. The row above still keeps the submission, so nothing is lost.
  if (projectId.length > 63 || !PROJECT_ID_RE.test(projectId)) {
    await updateLeadRow(leadId, { status: 'rejected', error: 'invalid projectId' });
    logLeadFailure('rejected', 'invalid projectId', projectId, origin);
    return res.status(400).json({ error: 'This site is not configured to receive leads' });
  }

  const { data: project, error: projectError } = await supabase
    .from('landingpage_projects')
    .select('company_name, lead_email')
    .eq('id', projectId)
    .maybeSingle();
  if (projectError) {
    logger.error(`[leads] project lookup failed for "${projectId}": ${projectError.message}`);
    await updateLeadRow(leadId, { status: 'rejected', error: truncate(`project lookup failed: ${projectError.message}`, MAX_LENGTHS.error) });
    if (isReal) await reportLeadFailure({ kind: 'rejected', reason: `project lookup failed: ${projectError.message}`, rawProjectId: projectId, origin, leadId });
    return res.status(500).json({ error: 'Could not process this submission' });
  }
  if (!project || !project.lead_email) {
    const reason = !project ? 'unknown projectId' : 'no lead_email';
    // Genuinely a 400, not a 500 — this is a configuration gap on the
    // project (no lead_email set), not a failure of the request itself.
    await updateLeadRow(leadId, { status: 'rejected', error: reason, project_id: project ? projectId : null });
    if (isReal) await reportLeadFailure({ kind: 'rejected', reason, rawProjectId: projectId, origin, leadId });
    return res.status(400).json({ error: 'This site is not configured to receive leads' });
  }

  // From here on, the projectId is confirmed real — every subsequent
  // update() call only needs to touch status/error/resend_id.
  await updateLeadRow(leadId, { project_id: projectId });

  if (!resend) {
    logger.error('[leads] RESEND_API_KEY not set — cannot deliver lead email');
    await updateLeadRow(leadId, { status: 'send_failed', error: 'RESEND_API_KEY not set' });
    if (isReal) await reportLeadFailure({ kind: 'send_failed', reason: 'RESEND_API_KEY not set', rawProjectId: projectId, projectId, origin, leadId });
    return res.status(500).json({ error: 'Lead delivery is not configured' });
  }

  // Dry-run stops HERE — every validation above (projectId present, project
  // exists, lead_email configured, Resend configured) has already run
  // exactly as a real submission would; only the send itself is skipped, so
  // a health-check gets identical coverage to a real lead without emailing
  // the client. Checked with === true, not truthiness, so an accidental
  // dryRun: "false" (a string) or dryRun: 1 from a careless caller can never
  // silently swallow what should have been a real send. No row was ever
  // inserted for this request (isReal is false), so there's nothing to
  // update either.
  if (dryRun === true) {
    return res.status(200).json({ ok: true, dryRun: true });
  }

  const fields = formatFields({ name, email, phone, company, message });
  const text = fields.length ? fields.map((f) => `${f.label}: ${f.value}`).join('\n') : '(no fields submitted)';
  const html = fields.length
    ? `<p>${fields.map((f) => `<strong>${escapeHtml(f.label)}:</strong> ${escapeHtml(f.value)}`).join('<br>')}</p>`
    : '<p>(no fields submitted)</p>';

  try {
    const { data: sendData, error: sendError } = await resend.emails.send({
      from: LEADS_FROM_ADDRESS,
      to: project.lead_email,
      replyTo: typeof email === 'string' && email ? email : undefined,
      subject: `New enquiry from ${project.company_name} website`,
      text,
      html,
    });
    if (sendError) {
      const reason = sendError.message || JSON.stringify(sendError);
      logger.error(`[leads] Resend send failed for project "${projectId}": ${reason}`);
      await updateLeadRow(leadId, { status: 'send_failed', error: truncate(reason, MAX_LENGTHS.error) });
      await reportLeadFailure({ kind: 'send_failed', reason, rawProjectId: projectId, projectId, origin, leadId });
      return res.status(500).json({ error: 'Could not send this enquiry — please try again' });
    }
    await updateLeadRow(leadId, { status: 'sent', resend_id: sendData?.id || null });
  } catch (err) {
    logger.error(`[leads] Resend send threw for project "${projectId}": ${err.message}`);
    await updateLeadRow(leadId, { status: 'send_failed', error: truncate(err.message, MAX_LENGTHS.error) });
    await reportLeadFailure({ kind: 'send_failed', reason: err.message, rawProjectId: projectId, projectId, origin, leadId });
    return res.status(500).json({ error: 'Could not send this enquiry — please try again' });
  }

  // `success` too: AI-written contact forms sometimes check data.success
  // instead of response.ok, and showed an error for a lead that was sent.
  res.json({ ok: true, success: true });
}
