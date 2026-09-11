import crypto from 'node:crypto';
import { supabase } from '../lib/supabase.js';
import { deployViaVpsService } from '../lib/deploy.js';
import { checkOneSite, sendAlert } from '../lib/leadHealthCheck.js';
import { logger } from '../lib/logger.js';

// Same DOMAIN_SUFFIX literal as lib/deploy.js/pseo/publishPage.js — each
// keeps its own copy rather than sharing one (CLAUDE.md §10's "own file
// only if shared" threshold isn't met by a single 12-char string constant).
const DOMAIN_SUFFIX = 'b2botix.ai';

// Verifies GitHub's HMAC-SHA256 signature (X-Hub-Signature-256) against the
// RAW request body — must run before req.body is ever parsed as JSON,
// since the signature covers the exact bytes GitHub sent, not a
// re-serialized object (whitespace/key-order differences would break the
// HMAC). Same timing-safe comparison convention as routes/domains.js's
// isAuthorized(): length-checked first (Buffers of different length throw
// in timingSafeEqual), then a constant-time compare. Only ever called
// after the caller has already confirmed GITHUB_WEBHOOK_SECRET is set.
function verifySignature(req) {
  const signatureHeader = req.headers['x-hub-signature-256'];
  if (typeof signatureHeader !== 'string' || !signatureHeader.startsWith('sha256=')) return false;
  const expectedHex = crypto.createHmac('sha256', process.env.GITHUB_WEBHOOK_SECRET).update(req.body).digest('hex');
  const expected = Buffer.from(`sha256=${expectedHex}`);
  const provided = Buffer.from(signatureHeader);
  if (provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(provided, expected);
}

// POST /api/webhooks/github — GitHub's push-event delivery callback for a
// client-<slug> repo. Triggers the exact same VPS redeploy the main
// pipeline/PSEO publish already use (lib/deploy.js's deployViaVpsService())
// whenever main is pushed to directly — e.g. a developer hand-editing the
// generated site's code outside this app's own pipeline — closing the loop
// CLAUDE.md's CI/CD investigation mapped: repo push -> auto-redeploy,
// with no manual VPS/curl step required.
//
// Deliberately NOT run through lib/asyncHandler.js's createRouter()/
// wrapHandler() — same reasoning as routes/domains.js's askHandler: this
// handler is fully self-contained (its own try/catch, always responds,
// never calls next()) specifically so it can guarantee it never returns a
// 500. GitHub retries a webhook delivery that times out or 5xxs, and a
// retry storm over a delivery that already succeeded (or a project that
// will never resolve) is worse than one logged, swallowed failure.
//
// Mounted directly on `app` in index.js, BEFORE requireAuth AND before the
// global express.json() — GitHub is not a signed-in user (must never
// require auth), and this handler needs the RAW body bytes for the HMAC
// check above (once express.json() parses a body, the original bytes are
// gone) — see index.js's own comment at the mount point for the dedicated
// express.raw() parser this route uses instead.
export async function githubWebhookHandler(req, res) {
  try {
    if (!process.env.GITHUB_WEBHOOK_SECRET) {
      // Same "degrade, don't crash boot" convention as the optional
      // RESEND_API_KEY/GEMINI_API_KEY (CLAUDE.md §4) — GITHUB_WEBHOOK_SECRET
      // is deliberately not in env.js's required-vars list, so a server
      // that hasn't had it configured yet still boots cleanly; this route
      // just refuses every delivery until the secret is set.
      logger.error('[webhook:github] GITHUB_WEBHOOK_SECRET is not set — refusing all deliveries until it is configured');
      return res.status(503).json({ error: 'webhook not configured' });
    }

    if (!verifySignature(req)) {
      logger.warn('[webhook:github] signature verification failed — rejecting');
      return res.status(401).json({ error: 'invalid signature' });
    }

    // Only safe to parse as JSON AFTER the signature above has already
    // verified these exact bytes — signature verification must come first,
    // before anything else here even looks at the payload's contents.
    let payload;
    try {
      payload = JSON.parse(req.body.toString('utf8'));
    } catch (err) {
      logger.warn(`[webhook:github] signature valid but body was not valid JSON — ignoring: ${err.message}`);
      return res.status(200).json({ ok: true, ignored: 'invalid JSON body' });
    }

    const eventType = req.headers['x-github-event'];
    if (eventType !== 'push') {
      logger.info(`[webhook:github] ignoring non-push event: ${eventType}`);
      return res.status(200).json({ ok: true, ignored: `event type ${eventType}` });
    }

    if (payload.ref !== 'refs/heads/main') {
      logger.info(`[webhook:github] ignoring push to non-main ref: ${payload.ref}`);
      return res.status(200).json({ ok: true, ignored: `ref ${payload.ref}` });
    }

    const repoFullName = payload.repository?.full_name;
    if (!repoFullName) {
      logger.warn('[webhook:github] push event had no repository.full_name — ignoring');
      return res.status(200).json({ ok: true, ignored: 'no repository.full_name in payload' });
    }

    const { data: project, error } = await supabase
      .from('lpb_projects')
      .select('id, app_dir, is_static, lead_email')
      .eq('github_repo', repoFullName)
      .maybeSingle();
    if (error) {
      // Same "log clearly, still 200" principle as a deploy-call failure
      // below — a transient DB error here is our own problem to see and
      // fix, not something retrying THIS webhook delivery would help.
      logger.error(`[webhook:github] lpb_projects lookup failed for repo=${repoFullName}: ${error.message}`);
      return res.status(200).json({ ok: true, error: 'lookup failed, logged' });
    }
    if (!project) {
      // Could be an unrelated repo under the same org, or a repo whose
      // project row was never created/was deleted — not an error, just
      // nothing to do.
      logger.info(`[webhook:github] unknown repo, ignoring: ${repoFullName}`);
      return res.status(200).json({ ok: true, ignored: 'unknown repo' });
    }

    // Responds NOW — the deploy itself (clone+build+Caddy reload on the
    // VPS) can take well past GitHub's own ~10s webhook delivery timeout;
    // awaiting it here would make GitHub consider this delivery failed and
    // retry it, the exact retry-storm risk this handler exists to avoid.
    // Fire-and-forget from here, same "must never block the response"
    // convention as buildPoller.js's startBuildPoll()/generate.js's
    // runHtmlGenBuild(). The deploy service's own per-slug `inFlight` lock
    // (vps-deploy-service/server.js) already makes a second concurrent
    // push-triggered deploy for the same project safe to queue behind this
    // one rather than racing it.
    res.status(200).json({ ok: true, deploying: project.id });

    const subdomain = `${project.id}.${DOMAIN_SUFFIX}`;
    logger.info(
      `[webhook:github] push to main on ${repoFullName} — triggering redeploy of ${project.id} (static=${Boolean(project.is_static)}, appDir=${project.app_dir || '(repo root)'})`
    );
    deployViaVpsService({
      repoFullName,
      slug: project.id,
      subdomain,
      appDir: project.app_dir || '',
      static: Boolean(project.is_static),
    })
      .then((result) => {
        if (!result.ok) {
          logger.error(`[webhook:github] deploy failed for ${project.id}: ${result.detail}`);
          return;
        }
        logger.info(`[webhook:github] deploy succeeded for ${project.id} — ${result.liveUrl}`);

        // Post-deploy lead-form health check — fire-and-forget, same as the
        // deploy call above it: this .then() already runs well after the
        // webhook's own HTTP response was sent (line 126 above), so there's
        // nothing left to block, and a health-check failure here must never
        // affect a deploy that already completed successfully. Uses
        // result.liveUrl (the URL the deploy service just confirmed
        // success for) rather than re-selecting lpb_projects.live_url —
        // that's a fresher, already-in-hand value at this exact point, not
        // a second DB round-trip for something we already have.
        // checkOneSite()/sendAlert() (server/lib/leadHealthCheck.js) are
        // both designed to never throw, but wrapped in try/catch anyway as
        // defense-in-depth, same convention as this chain's own outer
        // .catch() below — an unexpected throw here is only ever logged,
        // never re-thrown, never able to reach the deploy flow.
        const deployedProject = { id: project.id, live_url: result.liveUrl };
        checkOneSite(deployedProject)
          .then((healthResult) => {
            // No lead_email configured — same "not a failure, just not set
            // up for leads" distinction runHealthCheckSweep() itself draws
            // (it skips such a project's checkOneSite() call entirely in
            // its own sweep). A lead_path failure is never actionable for a
            // project that was never configured to receive leads, so it's
            // dropped here rather than alerted on; the site_up result still
            // applies either way — a deploy can still be genuinely broken
            // (site unreachable) even with no lead_email configured.
            const failures = project.lead_email
              ? healthResult.failures
              : healthResult.failures.filter((f) => f.type !== 'lead_path');
            if (!project.lead_email && healthResult.failures.some((f) => f.type === 'lead_path')) {
              logger.info(`[webhook:github] post-deploy check for ${project.id} — ignoring lead-path result (no lead_email configured)`);
            }

            if (!failures.length) {
              logger.info(`[webhook:github] post-deploy health check passed for ${project.id}`);
              return;
            }
            logger.error(
              `[webhook:github] post-deploy health check failed for ${project.id}: ${failures.map((f) => `${f.type} — ${f.detail}`).join('; ')}`
            );
            return sendAlert(deployedProject, failures);
          })
          .catch((err) => {
            logger.error(`[webhook:github] post-deploy health check threw for ${project.id}: ${err?.stack || err}`);
          });
      })
      .catch((err) => {
        // deployViaVpsService() itself already catches its own fetch
        // failures and resolves { ok: false, detail } rather than
        // rejecting — this .catch() is defense-in-depth only, not a path
        // expected to fire in practice.
        logger.error(`[webhook:github] deploy call threw for ${project.id}: ${err?.stack || err}`);
      });
  } catch (err) {
    // Absolute last-resort safety net — see this function's own top
    // comment for why this must never become a 500.
    logger.error(`[webhook:github] unexpected error: ${err?.stack || err}`);
    if (!res.headersSent) res.status(200).json({ ok: true, error: 'unexpected error, logged' });
  }
}
