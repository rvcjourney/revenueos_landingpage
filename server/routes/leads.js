import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { Resend } from 'resend';
import { supabase } from '../lib/supabase.js';
import { logger } from '../lib/logger.js';

// Deliberately optional, not in env.js's REQUIRED_ENV_VARS — same
// "degrade, don't crash boot" convention as GEMINI_API_KEY (CLAUDE.md §4).
// Lead delivery not being configured yet shouldn't stop the whole server
// from starting; POST /api/leads just 500s with a clear reason until it is.
// Exported so a future health-check module (CLAUDE.md's lead-form
// health-check investigation) can reuse this exact same client/address to
// send its own alert email, rather than constructing a second Resend
// client from the same env var — initialization itself is unchanged.
export const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;
export const LEADS_FROM_ADDRESS = 'hello@motm.tech';

// This route is called directly from every generated site's own domain
// (every <slug>.b2botix.ai subdomain, plus any custom domain a project has
// connected — see CLAUDE.md §15) — a materially broader set of origins than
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
    .from('lpb_custom_domains')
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
    if (hostname === 'b2botix.ai' || hostname.endsWith('.b2botix.ai')) {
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

// Public — no requireAuth, mounted ahead of that gate in index.js, same
// convention as routes/domains.js's askHandler. Payload comes straight from
// a generated site's own contact form/CTA, keyed by project slug (its
// lpb_projects.id) rather than any auth this codebase can't ask a site
// visitor to carry.
export async function handleLeadSubmission(req, res) {
  const { projectId, name, email, phone, company, message, dryRun } = req.body || {};
  if (!projectId || typeof projectId !== 'string') {
    return res.status(400).json({ error: 'projectId is required' });
  }

  const { data: project, error: projectError } = await supabase
    .from('lpb_projects')
    .select('company_name, lead_email')
    .eq('id', projectId)
    .maybeSingle();
  if (projectError) {
    logger.error(`[leads] project lookup failed for "${projectId}": ${projectError.message}`);
    return res.status(500).json({ error: 'Could not process this submission' });
  }
  if (!project || !project.lead_email) {
    // Genuinely a 400, not a 500 — this is a configuration gap on the
    // project (no lead_email set), not a failure of the request itself.
    return res.status(400).json({ error: 'This site is not configured to receive leads' });
  }

  if (!resend) {
    logger.error('[leads] RESEND_API_KEY not set — cannot deliver lead email');
    return res.status(500).json({ error: 'Lead delivery is not configured' });
  }

  // Dry-run stops HERE — every validation above (projectId present, project
  // exists, lead_email configured, Resend configured) has already run
  // exactly as a real submission would; only the send itself is skipped, so
  // a health-check gets identical coverage to a real lead without emailing
  // the client. Checked with === true, not truthiness, so an accidental
  // dryRun: "false" (a string) or dryRun: 1 from a careless caller can never
  // silently swallow what should have been a real send.
  if (dryRun === true) {
    return res.status(200).json({ ok: true, dryRun: true });
  }

  const fields = formatFields({ name, email, phone, company, message });
  const text = fields.length ? fields.map((f) => `${f.label}: ${f.value}`).join('\n') : '(no fields submitted)';
  const html = fields.length
    ? `<p>${fields.map((f) => `<strong>${escapeHtml(f.label)}:</strong> ${escapeHtml(f.value)}`).join('<br>')}</p>`
    : '<p>(no fields submitted)</p>';

  try {
    const { error: sendError } = await resend.emails.send({
      from: LEADS_FROM_ADDRESS,
      to: project.lead_email,
      replyTo: typeof email === 'string' && email ? email : undefined,
      subject: `New enquiry from ${project.company_name} website`,
      text,
      html,
    });
    if (sendError) {
      logger.error(`[leads] Resend send failed for project "${projectId}": ${sendError.message || JSON.stringify(sendError)}`);
      return res.status(500).json({ error: 'Could not send this enquiry — please try again' });
    }
  } catch (err) {
    logger.error(`[leads] Resend send threw for project "${projectId}": ${err.message}`);
    return res.status(500).json({ error: 'Could not send this enquiry — please try again' });
  }

  res.json({ ok: true });
}
