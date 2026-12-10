import './env.js'; // must be the first import — routes below read process.env at module load time
import express from 'express';
import cors from 'cors';
import projectsRouter from './routes/projects.js';
import generateRouter from './routes/generate.js';
import replitAppsRouter from './routes/replitApps.js';
import generationsRouter from './routes/generations.js';
import meRouter from './routes/me.js';
import adminRouter from './routes/admin.js';
import creditsRouter from './routes/credits.js';
import { getPlansHandler } from './routes/plans.js';
import pseoRouter from './pseo/pseoRoutes.js';
import domainsRouter, { askHandler } from './routes/domains.js';
import previewTokenRouter, { servePreviewFile } from './routes/preview.js';
import revenueosRouter from './routes/revenueos.js';
import { handleLeadSubmission, leadsCors, leadsRateLimit } from './routes/leads.js';
import { githubWebhookHandler } from './routes/webhooks.js';
import { resumeInterruptedPolls } from './lib/buildPoller.js';
import { requireAuth } from './lib/auth.js';
import { runScheduledPublishes } from './pseo/scheduler.js';
import { runDomainVerificationSweep } from './lib/domainVerifyJob.js';
import { runHealthCheckSweep } from './lib/leadHealthCheck.js';
import { runStageWatchdogSweep } from './lib/stageWatchdog.js';
import { wrapHandler } from './lib/asyncHandler.js';
import { logger } from './lib/logger.js';

// Registered as the first executable statements after the import block —
// ES module imports are hoisted and always run before any other top-level
// code regardless of source order, so this is as early as these can
// possibly be registered in this file. They won't catch a throw during
// another module's own import-time evaluation (an inherent ESM ordering
// constraint, not something worth working around here), but they do catch
// everything from here on: every route handler, every background job tick,
// every timer callback.
//
// uncaughtException means the process is in an unknown state — some
// invariant Node/V8 itself expects has already been violated — so logging
// and continuing would risk serving requests from a corrupted process.
// Logs loudly, then exits; systemd (Restart=on-failure on this app's own
// unit, same convention as vps-deploy-service.service, CLAUDE.md §5.7)
// restarts the process automatically, so a brief restart is safer than
// staying up broken.
process.on('uncaughtException', (err) => {
  logger.error('UNCAUGHT EXCEPTION — exiting so systemd can restart the process cleanly:', err?.stack || err);
  process.exit(1);
});

// A rejected promise with no .catch() anywhere. Logged loudly but NOT
// treated as fatal — unlike uncaughtException, this doesn't necessarily mean
// the process itself is corrupted (most often a single missed .catch() on a
// background/fire-and-forget call), and every request-handling route in
// this app already forwards its own rejections to the Express error handler
// below via createRouter() (lib/asyncHandler.js), so a route-level failure
// should never reach this listener in the first place — if this DOES fire,
// it's almost certainly from something outside a request (e.g. a stray
// unguarded promise in a background job), worth knowing about but not worth
// taking the whole server down over.
process.on('unhandledRejection', (reason) => {
  logger.error('UNHANDLED REJECTION:', reason instanceof Error ? reason.stack : reason);
});

const app = express();

// Minimal request logging — one line per request (method, path, status,
// response time), at info level. Registered as the very first middleware,
// before anything else (including the /api/leads block and the global CORS
// policy below), so it covers every request no matter how early something
// else terminates the response — a 401 from requireAuth, an OPTIONS
// preflight ended by cors() itself, all of it. Listens for the response's
// 'finish' event (fires once the response has actually been sent) rather
// than logging before the handler runs, since status/duration aren't known
// yet at that point. Deliberately never logs the request body — it can
// carry prompts, company data, or tokens, and this is for high-level
// traffic visibility, not full request auditing.
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    logger.info(`${req.method} ${req.originalUrl} ${res.statusCode} ${Date.now() - start}ms`);
  });
  next();
});

// Lead delivery (server/routes/leads.js) — called directly from every
// generated site's own contact form/CTA, from that site's own domain
// (every <slug>.<platform domain> subdomain — see lib/platformDomain.js —
// plus any connected custom domain).
// Registered here, as close to first as possible and BEFORE the global,
// frontend-only CORS policy below, for two reasons: (1) same reason as the
// domains "ask" callback further down — a site visitor has no Supabase
// session to present, so this must never require auth; (2) confirmed as a
// real production bug otherwise — cors() unconditionally ENDS an OPTIONS
// preflight once it's decided how to answer it, regardless of whether the
// request's origin actually matched. With the global cors({origin:
// allowedOrigins}) middleware registered first (as it used to be here), it
// would intercept and terminate EVERY OPTIONS preflight app-wide — including
// this route's — using the main app's frontend-only allow-list, missing the
// Access-Control-Allow-Origin header for any real generated-site origin
// before leadsCors ever got a chance to run. leadsCors is a SEPARATE, more
// permissive CORS policy scoped to only this one route (app.use so it also
// covers the OPTIONS preflight, which it now handles itself before the
// global policy ever sees it) — the main app's own allowedOrigins policy
// below is untouched, and still governs every other route unchanged. This
// route's POST handler carries its own express.json() rather than relying
// on the shared one below, so its body-parsing never depends on relative
// middleware order either.
app.use('/api/leads', leadsCors);
app.post('/api/leads', express.json(), leadsRateLimit, wrapHandler(handleLeadSubmission));

// GitHub's push-event webhook (server/routes/webhooks.js) — auto-redeploys
// a client-<slug> site whenever its repo's main branch is pushed to
// directly. Registered here, before requireAuth AND before the global
// express.json() below, for two reasons: (1) same reason as /api/leads and
// the domains "ask" callback further down — GitHub is not a signed-in
// user, this must never require auth; (2) the handler authenticates via an
// HMAC-SHA256 signature (X-Hub-Signature-256) computed over the RAW
// request body — once express.json() parses a body into an object, the
// original bytes are gone and the signature can no longer be verified
// against them. express.raw() here is this route's OWN dedicated body
// parser, scoped to only this one path via app.post()'s own middleware
// argument (same "route-local parser ahead of the global one" pattern
// /api/leads already uses one line up, just raw() instead of json()) — the
// shared express.json() below is completely untouched, and no other route
// is affected. `type: 'application/json'` matches the Content-Type GitHub
// actually sends for a webhook delivery; `limit: '5mb'` is generous for a
// push-event payload (a few KB typically, even with many commits) while
// still bounding worst-case request size. Not wrapped in
// lib/asyncHandler.js's wrapHandler() — githubWebhookHandler is
// self-contained and guarantees its own response, same convention as
// askHandler just below.
app.post('/api/webhooks/github', express.raw({ type: 'application/json', limit: '5mb' }), githubWebhookHandler);

// Auth rides in an Authorization header, not a cookie, so no credentials:
// true is needed here — just an explicit allow-list instead of the old
// wide-open cors() default. ALLOWED_ORIGINS is optional, comma-separated;
// defaults to the Vite dev server's own origin. Never reached by /api/leads
// (registered above) — see that block's own comment for why.
const allowedOrigins = (process.env.ALLOWED_ORIGINS || 'http://localhost:5173').split(',').map((o) => o.trim());
app.use(cors({ origin: allowedOrigins }));
app.use(express.json());

// Caddy's On-Demand TLS "ask" callback (server/lib domain.js/dnsVerify.js,
// routes/domains.js) — registered here, BEFORE the requireAuth gate below,
// specifically so it's reached and fully responds before that middleware
// ever runs. Caddy calls this, not a signed-in user; it must never require
// auth. Deliberately mounted directly on `app`, not through domainsRouter
// (which IS behind requireAuth, for the user-facing CRUD endpoints below) —
// registration ORDER is what keeps this one public, not its path.
app.get('/api/domains/ask', askHandler);

// HTML-gen preview file-serving (server/routes/preview.js, CLAUDE.md's
// preview-publish decoupling) — same reasoning as the domains "ask"
// callback above: this URL is loaded by the BROWSER directly (the preview
// iframe's own src navigation, plus every relative sub-resource request
// the previewed page itself makes), none of which can attach a bearer
// token. Auth is instead handled entirely inside servePreviewFile itself,
// via the opaque per-project token issued by the AUTHENTICATED
// /api/preview-token router mounted below (behind requireAuth, like every
// other route past this point) — registration ORDER is what keeps this one
// public, not its path. Two routes: one for the bare directory ("" ->
// index.html), one with the wildcard tail for every sub-path.
app.get('/api/preview/:projectId/:token', servePreviewFile);
app.get('/api/preview/:projectId/:token/*', servePreviewFile);

// Public plan catalog (server/routes/plans.js) — read by the logged-out
// marketing page's pricing section as well as the signed-in Billing page,
// so it has to work without a session. Same registration-order-not-path
// pattern as the two public routes above.
app.get('/api/plans', getPlansHandler);

// RevenueOS platform / Brain integration (server/routes/revenueos.js) —
// authenticated by its OWN X-RevenueOS-Key header, not a signed-in user, so it
// MUST be mounted before the requireAuth gate below (same registration-order
// pattern as /api/leads, the GitHub webhook and the domains "ask" callback). It
// runs after the global express.json() above, so its JSON bodies are parsed.
app.use('/api/v1/integrations/revenueos', revenueosRouter);

// Every /api/* route requires a valid Supabase session — mounted once, here,
// ahead of every route below, rather than per-route.
app.use('/api', requireAuth);

app.use('/api/projects', projectsRouter);
app.use('/api/generate', generateRouter);
app.use('/api/replit-apps', replitAppsRouter);
app.use('/api/generations', generationsRouter);
app.use('/api/me', meRouter);
app.use('/api/admin', adminRouter);
app.use('/api/credits', creditsRouter);
// PSEO pages are switched off for this tool unless PSEO_ENABLED is exactly
// "true" (CLAUDE.md §4) — /api/pseo/* then 404s like any unknown route. The
// auto-publish scheduler below has its own, separate flag.
if (process.env.PSEO_ENABLED === 'true') app.use('/api/pseo', pseoRouter);
app.use('/api/domains', domainsRouter);
app.use('/api/preview-token', previewTokenRouter);

// Global error-handling middleware — MUST be registered LAST, after every
// route/router above, and MUST take exactly 4 args (err, req, res, next)
// for Express to recognize it as an error handler rather than a normal
// middleware. Catches anything that reaches next(err), which every route in
// this app now does automatically (sync or async) via createRouter()
// (lib/asyncHandler.js) instead of Express's plain Router(). Logs the full
// error (stack, method, path) via the logger, and always responds with a
// generic message — NEVER the real error message/stack — so an unexpected
// bug never leaks internal details (file paths, query text, dependency
// versions) to a client, in production or otherwise.
app.use((err, req, res, next) => {
  logger.error(`Unhandled error on ${req.method} ${req.originalUrl}:`, err?.stack || err?.message || err);
  if (res.headersSent) return next(err); // let Express's own default handler close out a response that already started
  res.status(500).json({ error: 'Internal server error' });
});

const port = process.env.PORT || 3001;
app.listen(port, () => logger.info(`Server listening on :${port}`));

resumeInterruptedPolls().catch((err) => logger.error('Failed to resume interrupted builds:', err?.stack || err));

// PSEO auto-publish scheduler (CLAUDE.md §14) — Scheduler only runs when
// PSEO_SCHEDULER_ENABLED=true — intended for the always-on VPS deployment,
// not local dev. It is deliberately NOT the default: every tick that finds
// due work triggers real publishes (git commits + deploys) against
// customer projects, which a local dev/test server should never do just by
// being left running. Checking on-demand instead: POST /api/pseo/run-scheduler
// (admin-only, pseoRoutes.js) calls runScheduledPublishes() directly,
// independent of this flag, for testing without waiting for a tick.
if (process.env.PSEO_SCHEDULER_ENABLED === 'true') {
  const intervalMs = Number(process.env.PSEO_SCHEDULER_INTERVAL_MS) || 30 * 60 * 1000; // 30 min default
  logger.info(`[pseo:scheduler] enabled — checking for due auto-publish schedules every ${intervalMs}ms`);
  setInterval(() => {
    runScheduledPublishes().catch((err) => logger.error('[pseo:scheduler] unhandled error in interval tick:', err?.stack || err));
  }, intervalMs);
} else {
  logger.info('[pseo:scheduler] disabled — set PSEO_SCHEDULER_ENABLED=true (on the VPS) to activate the timer');
}

// Custom-domains background verification sweep (CLAUDE.md §15, Part 4) — a
// SEPARATE setInterval from the PSEO scheduler above, deliberately: this one
// just runs real DNS lookups + DB status updates, no publishing, no Caddy
// changes, no GitHub/deploy side effects at all — so unlike the PSEO
// scheduler it's safe to leave on by default everywhere, including local
// dev, rather than opt-in. `DOMAIN_VERIFY_ENABLED` still exists as an escape
// hatch (set to the literal string "false" to disable) in case it's ever
// needed, but the default is ON. Same "first check only after one full
// interval, not immediately at boot" pattern as the PSEO scheduler, so a
// restart doesn't itself trigger an immediate burst of DNS lookups.
if (process.env.DOMAIN_VERIFY_ENABLED !== 'false') {
  const domainVerifyIntervalMs = Number(process.env.DOMAIN_VERIFY_INTERVAL_MS) || 4 * 60 * 1000; // 4 min default
  logger.info(`[domains:sweep] enabled — checking pending custom domains every ${domainVerifyIntervalMs}ms`);
  setInterval(() => {
    runDomainVerificationSweep().catch((err) => logger.error('[domains:sweep] unhandled error in interval tick:', err?.stack || err));
  }, domainVerifyIntervalMs);
} else {
  logger.info('[domains:sweep] disabled via DOMAIN_VERIFY_ENABLED=false');
}

// Lead-form health-check sweep (server/lib/leadHealthCheck.js) — a THIRD,
// separate setInterval from the two above: dry-run-tests every live
// project's lead path (POST .../api/leads with dryRun: true, never a real
// email) and checks its site is reachable, emailing govinda@motm.tech on
// failure (deduped per project+failure-type, see leadHealthCheck.js's own
// sendAlert()). Same "side-effect-free, safe to leave on by default" case
// as the domain-verify sweep above — a dry-run sends nothing to any real
// client, and an alert only ever goes to one internal address — so unlike
// the PSEO scheduler this is opt-OUT, not opt-in. `HEALTH_CHECK_ENABLED`
// still exists as an escape hatch (set to the literal string "false" to
// disable), same convention as DOMAIN_VERIFY_ENABLED. Interval defaults to
// 6 hours — matching leadHealthCheck.js's own ALERT_DEDUP_WINDOW_MS, so a
// sweep is never more frequent than an alert for the same failure could
// actually be re-sent. Same "first check only after one full interval, not
// immediately at boot" pattern as the other two sweeps above, so a restart
// doesn't itself trigger an immediate burst of dry-run probes/live checks.
if (process.env.HEALTH_CHECK_ENABLED !== 'false') {
  const healthCheckIntervalMs = Number(process.env.HEALTH_CHECK_INTERVAL_MS) || 6 * 60 * 60 * 1000; // 6h default
  logger.info(`[leads:healthcheck] enabled — sweeping live sites' lead paths every ${healthCheckIntervalMs}ms`);
  setInterval(() => {
    runHealthCheckSweep().catch((err) => logger.error('[leads:healthcheck] unhandled error in interval tick:', err?.stack || err));
  }, healthCheckIntervalMs);
} else {
  logger.info('[leads:healthcheck] disabled via HEALTH_CHECK_ENABLED=false');
}

// Stuck-generation-stage watchdog sweep (server/lib/stageWatchdog.js) — a
// FOURTH, separate setInterval from the three above: auto-recovers any
// landingpage_generations row stuck at stage_status='running' well past its stage's
// own safe threshold (STAGE_THRESHOLDS_MS in that file), marking it failed
// with an honest message so the UI unsticks and the user can retry.
// Investigated read-only first (CLAUDE.md's watchdog ground-mapping pass)
// specifically because no automatic recovery of this kind existed anywhere
// before this: only a manual POST /:id/resume and a boot-time-only recovery
// scoped to site_building (buildPoller.js's resumeInterruptedPolls()).
//
// Opt-in, same as the PSEO scheduler above — deliberately NOT the
// domain-verify/health-check sweeps' default-on pattern, because this is the
// only one of the four that writes DESTRUCTIVE state: it marks a real
// landingpage_generations row 'failed'. The other three only read/verify or send an
// internal-only alert, so a wrong call there is cheap; a threshold picked
// too tight here could wrongly kill a job that was still genuinely running.
// Thresholds in stageWatchdog.js are deliberately generous to make that
// unlikely, but "unlikely" isn't "safe by default everywhere" — so, same as
// PSEO_SCHEDULER_ENABLED, this only runs once WATCHDOG_ENABLED is explicitly
// set to the literal string "true" (intended for the always-on VPS
// deployment once its thresholds have been trusted in practice, not local
// dev). `WATCHDOG_INTERVAL_MS` (default 5 min) controls the check frequency;
// same "first check only after one full interval, not immediately at boot"
// pattern as the three sweeps above, so a restart doesn't itself trigger an
// immediate recovery burst.
if (process.env.WATCHDOG_ENABLED === 'true') {
  const watchdogIntervalMs = Number(process.env.WATCHDOG_INTERVAL_MS) || 5 * 60 * 1000; // 5 min default
  logger.info(`[watchdog] enabled — sweeping stuck generation stages every ${watchdogIntervalMs}ms`);
  setInterval(() => {
    runStageWatchdogSweep().catch((err) => logger.error('[watchdog] unhandled error in interval tick:', err?.stack || err));
  }, watchdogIntervalMs);
} else {
  logger.info('[watchdog] disabled — set WATCHDOG_ENABLED=true (on the VPS) to activate the timer');
}
