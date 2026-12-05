import { supabase } from '../lib/supabase.js';
import { createRouter } from '../lib/asyncHandler.js';
import { validateDomain } from '../lib/domain.js';
import { verifyDomainDns } from '../lib/dnsVerify.js';
import { updateDomainMapping, removeDomainMapping, reconcileAllMappings, saveLastError } from '../lib/customDomainMapping.js';
import { triggerCaddyRegen } from '../lib/deploy.js';
import { isAdminUser } from '../lib/admin.js';
import { logger } from '../lib/logger.js';

const router = createRouter();

const STATUSES_THAT_PASS_ASK = new Set(['dns_verified', 'active']);

// How long the ask endpoint below will wait on the Supabase lookup before
// giving up and denying — Caddy's on_demand_tls consults this endpoint
// before every new certificate issuance/renewal, so a hung DB connection
// must never leave Caddy (and the visitor's TLS handshake) hanging too.
const ASK_TIMEOUT_MS = 3000;

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve({ data: null, error: new Error('timeout') }), ms)),
  ]);
}

// Strips exactly ONE leading "www." — no other wildcard/pattern matching —
// returning the apex, or null if `domain` doesn't start with it.
function wwwApexOf(domain) {
  const match = /^www\.(.+)$/.exec(domain);
  return match ? match[1] : null;
}

// Fallback for a `www.<apex>` host with no row of its own (the common
// case — a non-technical user connects an apex domain and expects `www`
// to just work): approves cert issuance if-and-only-if the exact apex is
// dns_verified/active. Never creates a mapping/symlink for the www host
// itself — vps-deploy-service/custom-domains.caddy's own header_regexp-
// based redirect serves it as a 301 to the apex, driven entirely by the
// apex's own already-existing mapping. `client` defaults to the real
// supabase singleton; overridable for server/test-www-redirect.js, which
// exercises this against a fake client rather than real rows.
export async function isWwwOfVerifiedApex(domain, client = supabase) {
  const apex = wwwApexOf(domain);
  if (!apex) return false;
  const { data, error } = await withTimeout(client.from('landingpage_custom_domains').select('status').eq('domain', apex).maybeSingle(), ASK_TIMEOUT_MS);
  if (error || !data) return false;
  return STATUSES_THAT_PASS_ASK.has(data.status);
}

// GET /api/domains/ask?domain=<domain> — Caddy's On-Demand TLS "ask"
// callback (see server/index.js for why this is registered directly on
// `app`, ahead of the requireAuth gate, rather than through this router:
// Caddy calls this, not a signed-in user, so it must never require auth).
// Deliberately NOT run through createRouter()'s wrapHandler — this handler
// is already fully self-contained (its own try/catch, always responds,
// never calls next()) specifically so it can guarantee it NEVER returns a
// 500: Caddy retries on 5xx, and a 500 here is exactly the kind of "maybe
// try again" signal that could be abused to hammer Let's Encrypt's rate
// limits for a domain that was never actually going to verify. A 403 is
// the correct "not now" response for every failure mode — unknown domain,
// not yet DNS-verified, a DB error, or a timeout alike.
export async function askHandler(req, res) {
  const domain = String(req.query.domain || '')
    .trim()
    .toLowerCase();

  if (!domain) {
    return res.status(403).end();
  }

  try {
    const { data, error } = await withTimeout(
      supabase.from('landingpage_custom_domains').select('id, status, project_id').eq('domain', domain).maybeSingle(),
      ASK_TIMEOUT_MS
    );

    if (error) {
      logger.warn(`[domain:ask] lookup failed for domain=${domain} — denying:`, error.message);
      return res.status(403).end();
    }
    if (!data || !STATUSES_THAT_PASS_ASK.has(data.status)) {
      // No row (or a wrong-status row) for this EXACT domain — the one
      // remaining thing worth checking before denying is whether this is
      // `www.<apex>` for an apex that IS verified (isWwwOfVerifiedApex
      // above). Never reached when the exact lookup already passed, so
      // an exact `www.<domain>` row registered on its own (the "serve it
      // normally, don't redirect" exception) keeps going through the
      // unchanged branch below exactly as any other domain always has.
      if (await isWwwOfVerifiedApex(domain)) {
        logger.info(`[domain:ask] approving ${domain} for cert issuance — its apex is verified (custom-domains.caddy redirects it, no mapping created for the www host itself)`);
        return res.status(200).end();
      }
      return res.status(403).end();
    }

    // Mapping is attempted FIRST, before anything else — this is also the
    // point where the Host->folder symlink mapping (server/lib/
    // customDomainMapping.js) gets created — Caddy's real content-serving
    // request for this hostname only happens AFTER this same ask call
    // approves the TLS handshake, so creating the mapping synchronously
    // here, before responding, guarantees it already exists by the time
    // that follow-up request arrives.
    //
    // ORDERING FIX (real production incident, growthtorque.com/
    // motm-technologies): the status flip to 'active' and the redirect
    // regen (triggerCaddyRegen — rewrites the project's OWN subdomain
    // snippet to a pure redirect, which also happens to remove the `root
    // *` line getSlugServeDir() used to depend on) used to run BEFORE the
    // mapping was even attempted. A failed mapping still flipped the
    // domain to 'active' and still redirected real traffic into it — a
    // 404, invisible to the ask endpoint (which only cares that the
    // domain is verified, not that it's actually being served). Now:
    // mapping success is a hard gate for both.
    const mappingResult = await updateDomainMapping(domain, data.project_id).catch((err) => ({
      ok: false,
      error: err?.message || String(err),
    }));

    if (mappingResult.ok) {
      // Status flip is its OWN update call, deliberately never combined
      // with last_error in one payload — see saveLastError()'s own comment
      // below for why: this must succeed (and triggerCaddyRegen must
      // fire) even if the last_error COLUMN doesn't exist yet on this
      // Supabase project (schema.sql not yet applied).
      const isNewlyVerified = data.status === 'dns_verified';
      if (isNewlyVerified) {
        const { error: statusError } = await supabase.from('landingpage_custom_domains').update({ status: 'active' }).eq('id', data.id);
        if (statusError) {
          logger.warn(`[domain:ask] approved ${domain}, mapping ok, but failed to flip status to active:`, statusError.message);
        } else {
          // Fire-and-forget — a full redeploy, must not block this response
          // (Caddy's TLS handshake is waiting on it). Regenerates the
          // project's own subdomain Caddy snippet as a redirect to this
          // domain; see CLAUDE.md's custom-domains section. Only on the
          // genuine dns_verified -> active transition, not every renewal
          // ask for an already-active domain.
          triggerCaddyRegen(data.project_id);
        }
      }
      await saveLastError(data.id, null);
    } else {
      // Mapping failed — NEVER flip to active, NEVER trigger the redirect.
      // The domain stays exactly as it was (dns_verified stays
      // dns_verified, never falsely promoted); the error is saved so the
      // dashboard can show "Setup failed" instead of a silent, invisible
      // 404. domainVerifyJob.js's background sweep retries this
      // automatically every ~4 minutes until it succeeds.
      logger.warn(`[domain:ask] approved ${domain} but mapping failed — NOT flipping status or triggering redirect:`, mappingResult.error);
      await saveLastError(data.id, mappingResult.error);
    }

    // Still a 200 regardless of mappingResult — the domain IS
    // dns_verified/active per the DB (checked above), which is the ONLY
    // thing Caddy's on_demand_tls cares about for issuing/RENEWING a
    // certificate. A mapping hiccup must never turn into a 403 here, or
    // every one of the existing working custom domains would stop
    // renewing its cert the moment one transient mapping write failed.
    // Mapping success only ever gates the status flip + the redirect
    // regen above, never the cert itself.
    return res.status(200).end();
  } catch (err) {
    // Absolute last-resort safety net — see the function comment above for
    // why this must never become a 500.
    logger.error(`[domain:ask] unexpected error for domain=${domain} — denying:`, err?.stack || err);
    return res.status(403).end();
  }
}

// POST /api/domains — body { projectId, domain }. Validates + classifies
// the domain (server/lib/domain.js), inserts as `pending`, and returns the
// DNS instructions the user needs to set at their registrar.
router.post('/', async (req, res) => {
  const { projectId, domain } = req.body;
  if (!projectId || !domain) return res.status(400).json({ error: 'projectId and domain are required' });

  // Scoped to the caller's own project — same convention as every other
  // project-scoped route in this codebase.
  const { data: project, error: projectError } = await supabase
    .from('landingpage_projects')
    .select('id')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) {
    return res.status(404).json({ error: 'project not found' });
  }

  const result = validateDomain(domain, project.id);
  if (!result.valid) {
    return res.status(400).json({ error: result.error });
  }

  const { data, error } = await supabase
    .from('landingpage_custom_domains')
    .insert({
      project_id: projectId,
      user_id: req.user.id,
      domain: result.normalized,
      is_apex: result.isApex,
      status: 'pending',
      dns_target: result.dnsTarget,
    })
    .select()
    .single();
  if (error) {
    // Postgres unique_violation — this exact domain is already connected
    // to a project (this user's or someone else's, since `domain` is
    // globally unique) — a clear 409, not a generic 500.
    if (error.code === '23505') {
      return res.status(409).json({ error: 'This domain is already connected to a project' });
    }
    console.error('Supabase insert into landingpage_custom_domains failed:', error);
    return res.status(500).json({ error: error.message });
  }

  res.json({
    domain: data,
    // What the user needs to paste into their registrar/DNS provider —
    // apex domains need an A record at the zone root ("@"); subdomains
    // need a CNAME at their own leftmost label (e.g. "www" for
    // www.mycompany.com).
    instructions: {
      type: result.isApex ? 'A' : 'CNAME',
      name: result.isApex ? '@' : result.normalized.split('.')[0],
      value: result.dnsTarget,
    },
  });
});

// GET /api/domains/:projectId — every custom domain attached to a project.
router.get('/:projectId', async (req, res) => {
  const { projectId } = req.params;

  const { data: project, error: projectError } = await supabase
    .from('landingpage_projects')
    .select('id')
    .eq('id', projectId)
    .eq('user_id', req.user.id)
    .single();
  if (projectError || !project) {
    return res.status(404).json({ error: 'project not found' });
  }

  const { data, error } = await supabase
    .from('landingpage_custom_domains')
    .select('*')
    .eq('project_id', projectId)
    .eq('user_id', req.user.id)
    .order('created_at', { ascending: false });
  if (error) {
    console.error('Supabase select from landingpage_custom_domains failed:', error);
    return res.status(500).json({ error: error.message });
  }

  res.json(data);
});

// DELETE /api/domains/:id — user-scoped; an id belonging to another user
// 404s exactly like a nonexistent one, same convention as everywhere else.
router.delete('/:id', async (req, res) => {
  const { id } = req.params;

  const { data, error } = await supabase
    .from('landingpage_custom_domains')
    .delete()
    .eq('id', id)
    .eq('user_id', req.user.id)
    .select()
    .maybeSingle();
  if (error) {
    console.error('Supabase delete from landingpage_custom_domains failed:', error);
    return res.status(500).json({ error: error.message });
  }
  if (!data) return res.status(404).json({ error: 'domain not found' });

  // Best-effort — the DB row is already gone regardless, and a leftover
  // symlink pointing at a still-real directory is harmless (nothing routes
  // traffic to it anymore, since Caddy's own on_demand_tls ask gate would
  // now deny this domain going forward) rather than dangerous; logged so a
  // filesystem-permission problem is still visible.
  try {
    await removeDomainMapping(data.domain);
  } catch (err) {
    logger.error(`Failed to remove file mapping for deleted domain ${data.domain}:`, err?.message || err);
  }

  res.json({ ok: true });
});

// POST /api/domains/:id/verify — triggers an immediate DNS check
// (server/lib/dnsVerify.js) for one domain, user-scoped.
router.post('/:id/verify', async (req, res) => {
  const { id } = req.params;

  const { data: record, error } = await supabase
    .from('landingpage_custom_domains')
    .select('*')
    .eq('id', id)
    .eq('user_id', req.user.id)
    .single();
  if (error || !record) {
    return res.status(404).json({ error: 'domain not found' });
  }

  const result = await verifyDomainDns(record);
  const now = new Date().toISOString();
  const updates = { last_checked_at: now };
  const isNewlyVerified = result.verified && record.status === 'pending';
  if (result.verified) {
    updates.status = 'dns_verified';
    updates.verified_at = now;
  }
  // A failed check deliberately leaves `status` untouched otherwise — an
  // already-`active`/`dns_verified` domain that fails one re-check (a
  // transient DNS blip, a TTL-expired cache, etc.) shouldn't be demoted
  // back to `pending` off a single failed lookup; and a still-`pending`
  // domain simply stays `pending`. Automatically escalating repeated
  // failures to `failed` would need an attempt-count column this table
  // doesn't have (Part 1's schema is exactly as specified) — `failed`
  // remains a valid status value for later/manual use, just nothing sets
  // it automatically yet.

  const { data: updated, error: updateError } = await supabase
    .from('landingpage_custom_domains')
    .update(updates)
    .eq('id', id)
    .select()
    .single();
  if (updateError) {
    console.error('Supabase update to landingpage_custom_domains failed:', updateError);
    return res.status(500).json({ error: updateError.message });
  }

  // Fire-and-forget — only on a genuine pending->dns_verified transition, not
  // a repeat check of an already-verified domain. See triggerCaddyRegen().
  if (isNewlyVerified) triggerCaddyRegen(record.project_id);

  res.json({ domain: updated, dnsCheck: result });
});

// POST /api/domains/reconcile-mappings — admin-only. Rebuilds the ENTIRE
// on-disk Host->folder symlink mapping from landingpage_custom_domains (every
// dns_verified/active row gets its symlink recreated; anything stale under
// CUSTOM_DOMAINS_ROOT that no longer corresponds to one is removed). No
// project scoping makes sense here — this is a system-wide filesystem
// operation, not something tied to any one user's project — so it's gated
// behind isAdminUser(), same convention as the PSEO module's admin-only
// POST /api/pseo/run-scheduler (CLAUDE.md §14).
router.post('/reconcile-mappings', async (req, res) => {
  if (!isAdminUser(req.user.id)) {
    return res.status(403).json({ error: 'admin only' });
  }
  logger.info(`[domain:mapping] reconcile manually triggered by userId=${req.user.id}`);
  const result = await reconcileAllMappings(supabase);
  if (!result.ok) {
    return res.status(500).json({ error: result.error });
  }
  res.json(result);
});

export default router;
