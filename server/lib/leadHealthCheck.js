import { supabase } from './supabase.js';
import { logger } from './logger.js';
// Reuses the SAME Resend client + from-address routes/leads.js already
// constructs, rather than a second Resend(...) instance reading the same
// RESEND_API_KEY — exported there specifically for this reuse (CLAUDE.md's
// lead-form health-check investigation, Piece 2). A lib/ file importing
// from routes/ is unusual direction for this codebase, but there's no
// dependency cycle (leads.js never imports this file) and this is exactly
// what was asked for — a second new Resend client here would just be the
// same config read twice for no benefit.
import { resend, LEADS_FROM_ADDRESS } from '../routes/leads.js';

const LOG = '[leads:healthcheck]';

// Same default PORT literal index.js itself uses — this module calls the
// app's OWN /api/leads over loopback rather than its public *.b2botix.ai
// URL, so a health check never depends on DNS/TLS/Caddy being healthy to
// exercise the lead path itself; the separate site-up check below is what
// actually exercises the public URL.
const PORT = process.env.PORT || 3001;
const LEADS_ENDPOINT = `http://127.0.0.1:${PORT}/api/leads`;

// Bounds how long a single check can hang — one unreachable/slow site must
// never stall the whole sweep. Generous enough for a real Supabase
// round-trip (the dry-run POST still does a real project lookup), same
// order of magnitude as vps-deploy-service's own checkLive() timeout.
const FETCH_TIMEOUT_MS = 10000;

const ALERT_TO_ADDRESS = 'govinda@motm.tech';

// Matches the `var PROJECT_ID = "...";` constant every generated site's
// isolated contact-form script hardcodes (CLAUDE.md's lead-capture section).
// Only the FIRST match is used — one page, one contact form, one id.
const PROJECT_ID_RE = /PROJECT_ID\s*=\s*["']([^"']+)["']/;

// Fetches the live page's HTML — following any redirect (e.g. to a
// connected custom domain), so `res.url`'s origin reflects whatever a real
// visitor's browser would actually see as the Origin, not just whatever
// project.live_url happened to be — and extracts the PROJECT_ID the page's
// OWN script sends. This is the fix for the real incident that motivated
// it: the previous version of checkLeadPath() below built its dry-run probe
// from the DB's own project.id, which can never catch a page that was
// hand-edited to send a different (e.g. wrong-case) id — it was structurally
// blind to exactly that failure. Never throws — a non-2xx response or a
// network error both resolve to { ok: false, detail }, same convention as
// every other check in this file.
async function fetchLivePageProjectId(liveUrl) {
  try {
    const res = await fetch(liveUrl, { redirect: 'follow', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) return { ok: false, detail: `HTTP ${res.status} fetching live page` };
    const html = await res.text();
    const match = html.match(PROJECT_ID_RE);
    if (!match) return { ok: false, detail: 'no PROJECT_ID found on the live page' };
    return { ok: true, projectId: match[1], origin: new URL(res.url).origin };
  } catch (err) {
    return { ok: false, detail: `request failed: ${err?.message || err}` };
  }
}

// Dedup window for sendAlert() below — 6 hours, per spec.
const ALERT_DEDUP_WINDOW_MS = 6 * 60 * 60 * 1000;

// In-memory only, keyed `${projectId}:${failureType}` — resets on a server
// restart, which only means a genuinely still-failing site gets one extra
// alert right after a restart rather than staying silently deduped against
// state that no longer exists anywhere to check. No persistence layer for
// this on purpose: the sweep already re-derives "is it still failing" from
// real checks every tick, so losing dedup history on restart is a cosmetic
// re-alert, never a missed real failure. Same "no new dependency for one
// small feature" discipline as the rest of this codebase (CLAUDE.md §10).
const lastAlertAt = new Map();

function alertKey(projectId, failureType) {
  return `${projectId}:${failureType}`;
}

function isAlertDue(projectId, failureType) {
  const last = lastAlertAt.get(alertKey(projectId, failureType));
  return !last || Date.now() - last >= ALERT_DEDUP_WINDOW_MS;
}

function markAlertSent(projectId, failureType) {
  lastAlertAt.set(alertKey(projectId, failureType), Date.now());
}

// Dry-run POST to this app's own /api/leads — exercises project lookup,
// lead_email configuration, and Resend readiness (routes/leads.js's
// handleLeadSubmission) without ever sending a real email, per the dryRun
// mode built for exactly this.
//
// Tests what the live page ACTUALLY sends, not the DB's own project.id —
// fetches the live page first (fetchLivePageProjectId(), above), and only
// if that extraction succeeds AND exactly matches project.id does it run
// the dry-run probe, using the page's own id and an Origin header set to
// the page's own resolved origin (so a custom-domain CORS gap is exercised
// too, not just the b2botix.ai subdomain). A missing/unparseable
// PROJECT_ID, or one that doesn't exactly (case-sensitive) match the DB
// id, is reported here rather than silently proceeding — the whole point
// is to surface exactly that mismatch instead of masking it. Never throws
// — every failure mode (a fetch/parse error, a mismatch, a non-200 dry-run
// response, a network error/timeout) resolves to { ok: false, detail }.
// Exported for server/test-leadHealthCheck.js only — same convention as
// routes/domains.js's isWwwOfVerifiedApex export.
export async function checkLeadPath(project) {
  const page = await fetchLivePageProjectId(project.live_url);
  if (!page.ok) {
    return { ok: false, detail: `live page check failed: ${page.detail}` };
  }
  if (page.projectId !== project.id) {
    return { ok: false, detail: `page sends "${page.projectId}", DB id is "${project.id}"` };
  }

  try {
    const res = await fetch(LEADS_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: page.origin },
      body: JSON.stringify({
        projectId: page.projectId,
        dryRun: true,
        name: 'healthcheck',
        email: 'healthcheck@motm.tech',
        message: 'automated health check',
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 200 && data?.ok === true && data?.dryRun === true) {
      return { ok: true };
    }
    return { ok: false, detail: `HTTP ${res.status}${data?.error ? ` — ${data.error}` : ' — unexpected response shape'}` };
  } catch (err) {
    return { ok: false, detail: `request failed: ${err?.message || err}` };
  }
}

// Plain reachability check against the site's real public URL — `res.ok`
// (fetch's own 200-299 check) after following redirects covers "2xx or a
// 3xx that resolves to 2xx", the same convention lib/deploy.js's own
// checkLive() and vps-deploy-service's checkLive() already use. Never
// throws — a non-2xx status or a connection error/timeout both resolve to
// { ok: false, detail }.
async function checkSiteUp(project) {
  try {
    const res = await fetch(project.live_url, { redirect: 'follow', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (res.ok) return { ok: true };
    return { ok: false, detail: `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, detail: `request failed: ${err?.message || err}` };
  }
}

// Runs both checks for one project row ({ id, live_url, ... } — only these
// two fields are actually read; a caller's row can carry whatever else it
// has, e.g. is_static/lead_email/github_repo from the sweep's own query, or
// a webhook's own differently-shaped row). Never throws — checkLeadPath()/
// checkSiteUp() already never throw on their own, and this wraps each in
// its own try/catch anyway as defense-in-depth, matching this codebase's
// general "don't trust a function you're calling never throws" caution
// (e.g. publishPage.js's own sitemap/hub blocks).
export async function checkOneSite(project) {
  const failures = [];
  let leadPathOk = false;
  let siteUpOk = false;

  try {
    const result = await checkLeadPath(project);
    leadPathOk = result.ok;
    if (!result.ok) failures.push({ type: 'lead_path', detail: result.detail });
  } catch (err) {
    failures.push({ type: 'lead_path', detail: `unexpected error: ${err?.message || err}` });
  }

  try {
    const result = await checkSiteUp(project);
    siteUpOk = result.ok;
    if (!result.ok) failures.push({ type: 'site_up', detail: result.detail });
  } catch (err) {
    failures.push({ type: 'site_up', detail: `unexpected error: ${err?.message || err}` });
  }

  return { projectId: project.id, leadPathOk, siteUpOk, failures };
}

// Emails govinda@motm.tech naming the site, its live_url, and exactly what
// failed — deduped per project+failure-type within ALERT_DEDUP_WINDOW_MS
// so a site stuck failing the same check doesn't spam an email every sweep
// tick. A project failing BOTH checks at once, where only ONE is still due
// (the other was already alerted recently), still sends one email covering
// just the due failure(s) rather than being suppressed entirely or
// re-alerting the already-covered one. Never throws — a missing `resend`
// client (RESEND_API_KEY unset) logs the alert instead of sending, same
// "degrade, don't crash" convention routes/leads.js's own send path uses.
export async function sendAlert(project, failures) {
  const dueFailures = failures.filter((f) => isAlertDue(project.id, f.type));
  if (!dueFailures.length) {
    logger.info(
      `${LOG} alert suppressed for ${project.id} — already alerted within the last ${ALERT_DEDUP_WINDOW_MS / 3600000}h for: ${failures.map((f) => f.type).join(', ')}`
    );
    return;
  }

  const failureLines = dueFailures.map((f) => `- ${f.type}: ${f.detail}`).join('\n');
  const subject = `Lead-form health check failed: ${project.id}`;
  const text = `Health check failed for project "${project.id}".\n\nLive URL: ${project.live_url}\n\nFailures:\n${failureLines}`;

  if (!resend) {
    logger.error(`${LOG} RESEND_API_KEY not set — cannot send alert, logging instead:\n${text}`);
    for (const f of dueFailures) markAlertSent(project.id, f.type);
    return;
  }

  try {
    const { error } = await resend.emails.send({
      from: LEADS_FROM_ADDRESS,
      to: ALERT_TO_ADDRESS,
      subject,
      text,
    });
    if (error) {
      // Not marked as sent — a genuinely failed delivery should be retried
      // on the next sweep tick, not silently suppressed by the dedup window
      // as if it had gone out.
      logger.error(`${LOG} alert email send failed for ${project.id}: ${error.message || JSON.stringify(error)}`);
      return;
    }
    logger.info(`${LOG} alert email sent for ${project.id}: ${dueFailures.map((f) => f.type).join(', ')}`);
    for (const f of dueFailures) markAlertSent(project.id, f.type);
  } catch (err) {
    logger.error(`${LOG} alert email threw for ${project.id}: ${err?.message || err}`);
  }
}

// Runs one sweep over every project with a live_url set — rows with no
// lead_email configured are skipped (not a failure, same "genuinely not
// configured for leads" distinction routes/leads.js's own 400 for this
// case already draws). Sequential, not concurrent — matches
// runDomainVerificationSweep()'s own sequential loop; the number of live
// sites this checks is not expected to be large enough to need
// concurrency, and sequential keeps this a straightforward mirror of that
// established pattern.
//
// Never throws — every project is individually try/caught, same "one bad
// row can't stop the rest" convention as runDomainVerificationSweep()
// (lib/domainVerifyJob.js) and runScheduledPublishes() (pseo/scheduler.js).
// Wired into index.js via its own setInterval (gated by HEALTH_CHECK_ENABLED,
// default on — see index.js's own comment at that call site and CLAUDE.md §4).
export async function runHealthCheckSweep() {
  logger.info(`${LOG} sweep starting`);

  const { data: projects, error } = await supabase
    .from('lpb_projects')
    .select('id, live_url, is_static, lead_email, github_repo')
    .not('live_url', 'is', null);
  if (error) {
    logger.error(`${LOG} Supabase select from lpb_projects failed — aborting this sweep: ${error.message}`);
    return;
  }
  if (!projects?.length) {
    logger.info(`${LOG} nothing to check — no live projects`);
    return;
  }

  let checked = 0;
  let healthy = 0;
  let failing = 0;
  let skippedNoLeadEmail = 0;

  for (const project of projects) {
    if (!project.lead_email) {
      skippedNoLeadEmail++;
      continue;
    }
    try {
      checked++;
      const result = await checkOneSite(project);
      if (result.failures.length) {
        failing++;
        await sendAlert(project, result.failures);
      } else {
        healthy++;
      }
    } catch (err) {
      // checkOneSite()/sendAlert() are both designed to never throw — this
      // is only a safety net for a genuinely unexpected bug.
      failing++;
      logger.error(`${LOG} project=${project.id} — health check failed unexpectedly: ${err?.stack || err}`);
    }
  }

  logger.info(
    `${LOG} sweep complete — checked ${checked}, healthy ${healthy}, failing ${failing}` +
      (skippedNoLeadEmail ? `, skipped ${skippedNoLeadEmail} (no lead_email configured)` : '')
  );
}
