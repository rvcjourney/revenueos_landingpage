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
import { LEADS_ENDPOINT as PUBLIC_LEADS_URL } from './platformDomain.js';

const LOG = '[leads:healthcheck]';

// Same default PORT literal index.js itself uses — this module calls the
// app's OWN /api/leads over loopback rather than its public URL (whatever
// lib/platformDomain.js's STUDIO_URL resolves to), so a health check never
// depends on DNS/TLS/Caddy being healthy to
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

// The one real endpoint every generated site's lead form is meant to post
// to — imported above, aliased to this file's own existing name (its own
// local LEADS_ENDPOINT, above, means something different: the loopback
// URL this file calls). Found two different real-world shapes so far: a
// direct literal (`fetch('https://studio.forgegrowth.agency/api/leads',
// ...)`), and the far more common one — a `var`/`const` holding the
// literal, with the bare name passed to fetch() (e.g.
// `fetch(LEAD_ENDPOINT, ...)`) — same indirection projectId itself is sent
// through (below).
//
// LEGACY_PUBLIC_LEADS_URL is still accepted too — every site generated
// before the forgegrowth.agency migration still posts to the OLD
// studio.b2botix.ai endpoint until it's individually migrated (a separate,
// client-repo-by-client-repo effort); without this, this health check
// would start "correctly" alerting on every one of those still-unmigrated
// sites the moment the new domain became the default.
const LEGACY_PUBLIC_LEADS_URL = 'https://studio.b2botix.ai/api/leads';

// Matches `fetch(<token>` where <token> is either a quoted literal or a
// bare identifier — captures the raw token, unresolved. One-hop variable
// resolution (resolveToken(), below) is what turns a bare identifier into
// its actual value. Deeper indirection (a property access like
// `options.endpoint`, a destructured import, a template literal) is out of
// scope — "one-hop... in the same file" is the documented limit.
const FETCH_CALL_RE = /fetch\(\s*([A-Za-z_$][A-Za-z0-9_$]*|["'][^"']*["'])/g;

// The two real shapes seen for the id itself: a direct `PROJECT_ID = "..."`
// literal (leapworth, globalsdo-4 — CLAUDE.md's lead-capture section), and
// `projectId: <token>` inside the request body, where <token> can again be
// either a literal or a bare identifier (skkytop's `projectId: PROJECT`).
const PROJECT_ID_LITERAL_RE = /PROJECT_ID\s*=\s*["']([^"']+)["']/;
const PROJECT_ID_FIELD_RE = /projectId\s*:\s*([A-Za-z_$][A-Za-z0-9_$]*|["'][^"']*["'])/;

// Resolves a captured token to its actual string value, within ONE text
// blob (never across files — a bare identifier is only ever resolved
// against a declaration in the SAME file it was referenced in). A token
// that's already a quoted literal resolves to itself; a bare identifier is
// looked up via its own `var|let|const <name> = "...")` declaration
// elsewhere in the same text. Returns null if neither applies.
function resolveToken(token, text) {
  const literal = token.match(/^["']([^"']*)["']$/);
  if (literal) return literal[1] || null;
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const declMatch = text.match(new RegExp(`(?:var|let|const)\\s+${escaped}\\s*=\\s*["']([^"']+)["']`));
  return declMatch ? declMatch[1] : null;
}

// Looks for a fetch() call to our own leads endpoint (with a resolvable
// projectId) within ONE text blob — either the live page's own HTML, or
// one of its same-origin <script src> files (fetchLeadFormSources(),
// below). Returns 'own' only when BOTH the endpoint AND the id resolve in
// this same blob (CLAUDE.md's "one-hop... in the same file" scope); 'other'
// when a fetch() call to some different endpoint was found instead; 'none'
// when this blob has no fetch() call recognizable at all.
function analyzeBlobForLeadsCall(text) {
  const fetchTargets = [];
  let m;
  FETCH_CALL_RE.lastIndex = 0;
  while ((m = FETCH_CALL_RE.exec(text))) {
    const resolved = resolveToken(m[1], text);
    if (resolved) fetchTargets.push(resolved);
  }

  const isOwnEndpoint = (u) => u.startsWith(PUBLIC_LEADS_URL) || u.startsWith(LEGACY_PUBLIC_LEADS_URL);

  if (fetchTargets.some(isOwnEndpoint)) {
    let projectId = null;
    const directLiteral = text.match(PROJECT_ID_LITERAL_RE);
    if (directLiteral) projectId = directLiteral[1];
    if (!projectId) {
      const fieldMatch = text.match(PROJECT_ID_FIELD_RE);
      if (fieldMatch) projectId = resolveToken(fieldMatch[1], text);
    }
    if (projectId) return { kind: 'own', projectId };
  }

  const otherTarget = fetchTargets.find((u) => !isOwnEndpoint(u));
  if (otherTarget) return { kind: 'other', url: otherTarget };
  return { kind: 'none' };
}

// Collects every same-origin <script src> the live page links to, up to
// MAX_SCRIPT_FILES files / MAX_TOTAL_SCRIPT_BYTES combined — a real lead
// form's logic routinely lives in an external asset file rather than
// inline (skkytop's /assets/js/main.js), so checking the HTML alone misses
// it entirely. Same-origin only (never follows a third-party CDN script —
// nothing this app's own form logic would ever live in). Never throws —
// any one script's own fetch failure is skipped, not fatal to the sweep.
const MAX_SCRIPT_FILES = 10;
const MAX_TOTAL_SCRIPT_BYTES = 1024 * 1024;
const SCRIPT_SRC_RE = /<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi;

async function fetchLeadFormSources(html, pageUrl) {
  const pageOrigin = new URL(pageUrl).origin;
  const srcs = [];
  let m;
  SCRIPT_SRC_RE.lastIndex = 0;
  while ((m = SCRIPT_SRC_RE.exec(html)) && srcs.length < MAX_SCRIPT_FILES) {
    let resolved;
    try {
      resolved = new URL(m[1], pageUrl);
    } catch {
      continue;
    }
    if (resolved.origin === pageOrigin) srcs.push(resolved.href);
  }

  const texts = [];
  let totalBytes = 0;
  for (const src of srcs) {
    if (totalBytes >= MAX_TOTAL_SCRIPT_BYTES) break;
    try {
      const res = await fetch(src, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!res.ok) continue;
      const text = await res.text();
      totalBytes += text.length;
      texts.push(text);
    } catch {
      // One script failing to fetch never fails the whole extraction —
      // whatever else was fetched is still searched.
    }
  }
  return texts;
}

// Fetches the live page's HTML — following any redirect (e.g. to a
// connected custom domain), so `res.url`'s origin reflects whatever a real
// visitor's browser would actually see as the Origin, not just whatever
// project.live_url happened to be — then searches the HTML AND its
// same-origin scripts (fetchLeadFormSources(), above) for the id the
// page's own form actually sends to our leads endpoint (PUBLIC_LEADS_URL/
// LEGACY_PUBLIC_LEADS_URL, below).
//
// This is the fix for the real incident that motivated it: the original
// version of checkLeadPath() below built its dry-run probe from the DB's
// own project.id, which can never catch a page that was hand-edited to
// send a different (e.g. wrong-case) id — it was structurally blind to
// exactly that failure. Three outcomes: the id resolves (success); no id
// resolves but the page clearly posts somewhere else entirely (a distinct,
// more useful failure message — this site may just not use our pipeline at
// all); or nothing recognizable is found anywhere. Never throws — every
// failure mode resolves to { ok: false, detail }, same convention as every
// other check in this file.
async function fetchLivePageProjectId(liveUrl) {
  try {
    const res = await fetch(liveUrl, { redirect: 'follow', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) return { ok: false, detail: `HTTP ${res.status} fetching live page` };
    const html = await res.text();
    const origin = new URL(res.url).origin;

    const scriptTexts = await fetchLeadFormSources(html, res.url);
    let otherUrlFound = null;
    for (const blob of [html, ...scriptTexts]) {
      const result = analyzeBlobForLeadsCall(blob);
      if (result.kind === 'own') return { ok: true, projectId: result.projectId, origin };
      if (result.kind === 'other' && !otherUrlFound) otherUrlFound = result.url;
    }
    if (otherUrlFound) return { ok: false, detail: `form posts to ${otherUrlFound}, not /api/leads` };
    return { ok: false, detail: 'no PROJECT_ID found on the live page or its scripts' };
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
// too, not just the primary subdomain). A missing/unparseable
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
// `overrides` is optional and only ever changes the subject/intro text —
// the dedup key, the failures list, and everything else below is identical
// either way. Added specifically so routes/leads.js's per-submission
// rejection alerts can use wording that fits a single real lead (not a
// periodic sweep result) without a second alert-sending function: the
// health-check sweep's own callers (runHealthCheckSweep()/webhooks.js)
// never pass a 3rd argument, so their wording is untouched — re-verified
// directly: test-leadHealthCheck.js's existing assertions still pass
// unchanged.
// Master switch for every alert email this function sends (health check,
// lead rejections/send failures, post-deploy checks). Off unless exactly
// "true" — the failure is still logged either way.
const ALERTS_ENABLED = process.env.LEAD_ALERTS_ENABLED === 'true';

// Overall cap across ALL projects/failure types — the per-key dedup above
// can't stop a script that invents a new projectId on every request.
const ALERT_CAP_PER_HOUR = 5;
const recentAlertTimes = [];

function underHourlyCap() {
  const cutoff = Date.now() - 60 * 60 * 1000;
  while (recentAlertTimes.length && recentAlertTimes[0] < cutoff) recentAlertTimes.shift();
  return recentAlertTimes.length < ALERT_CAP_PER_HOUR;
}

export async function sendAlert(project, failures, overrides = {}) {
  if (!ALERTS_ENABLED) {
    logger.info(`${LOG} alert not sent for ${project.id} (LEAD_ALERTS_ENABLED is off): ${failures.map((f) => f.type).join(', ')}`);
    return;
  }
  if (!underHourlyCap()) {
    logger.warn(`${LOG} alert not sent for ${project.id} — hourly cap of ${ALERT_CAP_PER_HOUR} alerts reached`);
    return;
  }
  const dueFailures = failures.filter((f) => isAlertDue(project.id, f.type));
  if (!dueFailures.length) {
    logger.info(
      `${LOG} alert suppressed for ${project.id} — already alerted within the last ${ALERT_DEDUP_WINDOW_MS / 3600000}h for: ${failures.map((f) => f.type).join(', ')}`
    );
    return;
  }

  const failureLines = dueFailures.map((f) => `- ${f.type}: ${f.detail}`).join('\n');
  const subject = overrides.subject || `Lead-form health check failed: ${project.id}`;
  const intro = overrides.intro || `Health check failed for project "${project.id}".\n\nLive URL: ${project.live_url}`;
  const text = `${intro}\n\nFailures:\n${failureLines}`;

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
    recentAlertTimes.push(Date.now());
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
    .from('landingpage_projects')
    .select('id, live_url, is_static, lead_email, github_repo')
    .not('live_url', 'is', null);
  if (error) {
    logger.error(`${LOG} Supabase select from landingpage_projects failed — aborting this sweep: ${error.message}`);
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
