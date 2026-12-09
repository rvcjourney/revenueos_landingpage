import { supabase } from './supabase.js';
import { setStage } from './stages.js';
import dns from 'node:dns/promises';
import { BASE_DOMAIN, isPlatformHostname } from './platformDomain.js';
import { saveLastError } from './customDomainMapping.js';
import { logger } from './logger.js';
const LIVE_CHECK_RETRIES = 3;
const LIVE_CHECK_DELAY_MS = 10000; // 3 tries over ~30s, covers DNS/Caddy propagation right after reload
// A brand-new subdomain's TLS certificate is issued on-demand, on its first
// HTTP-01 request (see vps-deploy-service/README.md's TLS section) — that
// provisioning round-trip can occasionally run longer than the ~30s budget
// above. Only the very first deploy of a project needs this wider window;
// every redeploy after that already has a valid cert, so it keeps the
// tighter default.
const FIRST_DEPLOY_LIVE_CHECK_RETRIES = 6; // 6 tries over ~60s

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Known duplicate/retry project slugs that share another, already-connected
// project's custom domain but never got their own landingpage_custom_domains row
// (globalsdo-2/globalsdo-3 are abandoned re-attempts of globalsdo-4, which
// IS connected to globalsdo.com) — 2026-10-30. A hardcoded map, not a
// company_name lookup: company_name is free text with no uniqueness
// constraint, so matching on it risks silently cross-wiring two unrelated
// clients that happen to share a name. Checked only when the slug's own
// domain lookup below comes back empty.
const SLUG_REDIRECT_OVERRIDES = {
  'globalsdo-2': 'globalsdo.com',
  'globalsdo-3': 'globalsdo.com',
};

// Our own marketing site ranks on Google under its b2botix.ai subdomain —
// never noindex it, custom domain or not. Hardcoded, not .env, per explicit
// instruction (2026-10-30).
const NOINDEX_EXEMPT_PREFIXES = ['motsb2b', 'company-motsb2b', 'motm-technologies'];
function isNoindexExempt(slug) {
  return NOINDEX_EXEMPT_PREFIXES.some((prefix) => slug.startsWith(prefix));
}

// Which domain (if any) this project's subdomain should redirect to instead
// of serving files itself — an `active` row in landingpage_custom_domains
// for this project, falling back to SLUG_REDIRECT_OVERRIDES above. Only
// `active`, never `dns_verified`: a domain only becomes active once
// activateCustomDomain() below has confirmed it really serves over HTTPS
// (real incident 2026-12-09: redirecting on dns_verified sent the .sites
// address to a domain with no certificate, taking the site offline).
async function resolveRedirectTarget(projectId) {
  const { data } = await supabase
    .from('landingpage_custom_domains')
    .select('domain')
    .eq('project_id', projectId)
    .eq('status', 'active')
    .order('is_apex', { ascending: false });
  if (data?.length) return data[0].domain;
  return SLUG_REDIRECT_OVERRIDES[projectId] || null;
}

function vpsPublicIp() {
  return process.env.VPS_PUBLIC_IP || '72.60.99.90';
}

// Does `host` resolve to this VPS? (A CNAME to the apex resolves through to
// the apex's own A record, so this covers both ways of setting up www.)
async function pointsAtVps(host) {
  const addresses = await dns.resolve4(host).catch(() => []);
  return addresses.includes(vpsPublicIp());
}

// The client domains the deploy service should serve this project's files
// on, as explicit Caddy site blocks (vps-deploy-service/caddyConfig.js) —
// Caddy then gets each certificate itself through normal automatic HTTPS,
// with no on_demand "ask" endpoint and no shared catch-all block. Every
// dns_verified/active row, plus `www.<apex>` for an apex that has no www row
// of its own but whose www DNS already points here (the deploy service turns
// that into a redirect to the apex). A www host that doesn't point here is
// left out — Caddy would only fail to get a certificate for it.
async function resolveCustomDomains(projectId) {
  const { data } = await supabase
    .from('landingpage_custom_domains')
    .select('domain, is_apex')
    .eq('project_id', projectId)
    .in('status', ['active', 'dns_verified']);
  const domains = (data || []).map((d) => d.domain).filter((d) => !isPlatformHostname(d));
  const listed = new Set(domains);
  for (const row of data || []) {
    const www = `www.${row.domain}`;
    if (row.is_apex && !listed.has(www) && (await pointsAtVps(www))) {
      domains.push(www);
      listed.add(www);
    }
  }
  return domains;
}

// ==== Deploy providers ====
// Swappable mechanism for actually landing the built site somewhere live.
// Selected by DEPLOY_PROVIDER (env, optional, default 'vps_service'; see
// CLAUDE.md §4/§7). Each provider takes { repoFullName, slug, subdomain,
// appDir } and returns { ok, liveUrl, detail } or throws — runDeployment()
// normalizes both, same pattern as githubSync.js's export providers.
// checkLive() below runs regardless of provider — a provider reporting ok is
// necessary but never sufficient for 'live', same principle as
// waitForPush() there.

// Exported for server/pseo/publishPage.js (CLAUDE.md §14, page-generation
// pipeline step 7) — a PSEO publish triggers the exact same VPS deploy
// service call as the main pipeline (it's a full site redeploy, not a
// page-only update; the new page just comes along for the ride since App.tsx
// now routes to it), so it reuses this rather than duplicating the request
// shape/error handling.
// `static` (optional, default false — every existing caller passes nothing,
// so the request body is byte-for-byte unchanged for them): the
// HTML-pipeline branch (server/routes/generate.js, USE_HTML_GEN) sets this
// so vps-deploy-service skips its npm/pnpm install+build step entirely and
// serves the cloned repo directly — a flat HTML export has no package.json
// to build in the first place.
export async function deployViaVpsService({ repoFullName, slug, subdomain, appDir, static: isStatic }) {
  try {
    const redirectTo = await resolveRedirectTarget(slug);
    const customDomains = await resolveCustomDomains(slug);
    // Subdomain-only (no redirect target) sites shouldn't get indexed in
    // their own right, except our own exempted marketing-site slugs above.
    const noindex = !redirectTo && !isNoindexExempt(slug);
    const res = await fetch(`${process.env.DEPLOY_SERVICE_URL}/deploy`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.DEPLOY_SERVICE_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        repo: repoFullName,
        slug,
        subdomain,
        appDir,
        ...(isStatic && { static: true }),
        ...(redirectTo ? { redirectTo } : {}),
        ...(noindex ? { noindex: true } : {}),
        ...(customDomains.length ? { customDomains } : {}),
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok) return { ok: true, liveUrl: data.liveUrl };
    return { ok: false, detail: data.error || `Deploy service HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, detail: `Deploy service request failed: ${err.message}` };
  }
}

// Regenerates a project's Caddy snippet without a full pipeline run — used
// when a custom domain's status changes (routes/domains.js,
// domainVerifyJob.js) so the subdomain switches from serving to redirecting
// (or picks up a newly-connected domain) without waiting for the project's
// next real deploy/edit. Goes through the exact same deployViaVpsService()
// call as any other deploy (which re-resolves the redirect target itself),
// fire-and-forget — same convention as routes/webhooks.js's own redeploy
// trigger. Never throws; a failure here just means the snippet catches up on
// the next real deploy instead.
export async function triggerCaddyRegen(projectId) {
  const { data: project, error } = await supabase
    .from('landingpage_projects')
    .select('github_repo, app_dir, is_static')
    .eq('id', projectId)
    .single();
  if (error || !project?.github_repo) {
    return { ok: false, detail: 'This site has not been published yet — publish it first.' };
  }
  const result = await deployViaVpsService({
    repoFullName: project.github_repo,
    slug: projectId,
    subdomain: `${projectId}.${BASE_DOMAIN}`,
    appDir: project.app_dir || '',
    static: Boolean(project.is_static),
  });
  if (!result.ok) console.error(`[domain] Caddy regen failed for ${projectId}: ${result.detail}`);
  return result;
}

// Takes a dns_verified custom domain live, in a fixed order so a visitor is
// never sent somewhere that doesn't work yet:
//   1. if https://<domain> doesn't already answer, regenerate the project's
//      Caddy file so the domain gets its own explicit block (Caddy fetches
//      the certificate right away) and wait for HTTPS to answer;
//   2. only then mark the domain `active`;
//   3. and only then regenerate again, so the .sites address redirects to it.
// A failure leaves the domain at dns_verified with a readable last_error;
// domainVerifyJob.js's sweep calls this again later. Regenerations for the
// same domain are spaced at least REGEN_COOLDOWN_MS apart, so a domain
// whose certificate keeps failing doesn't trigger a redeploy (and a fresh
// Let's Encrypt attempt) on every sweep. Never throws.
const ACTIVATION_LIVE_CHECK_RETRIES = 9; // ~90s for the first certificate
const REGEN_COOLDOWN_MS = 15 * 60 * 1000;
const activating = new Set();
const lastRegenAt = new Map();

export async function activateCustomDomain(row) {
  if (!row?.id || activating.has(row.id)) return;
  activating.add(row.id);
  const tag = `[domain:activate] ${row.domain}`;
  try {
    const url = `https://${row.domain}/`;
    let live = await checkLive(url, 1);
    if (!live) {
      const last = lastRegenAt.get(row.id) || 0;
      if (Date.now() - last < REGEN_COOLDOWN_MS) {
        logger.info(`${tag} — HTTPS not answering yet; waiting before trying again`);
        return;
      }
      lastRegenAt.set(row.id, Date.now());
      logger.info(`${tag} — adding the domain to the web server`);
      const regen = await triggerCaddyRegen(row.project_id);
      if (!regen?.ok) {
        await saveLastError(row.id, `Could not add the domain to the web server: ${regen?.detail || 'unknown error'}`);
        return;
      }
      live = await checkLive(url, ACTIVATION_LIVE_CHECK_RETRIES);
    }
    if (!live) {
      logger.warn(`${tag} — HTTPS still not answering after the wait`);
      await saveLastError(row.id, 'Waiting for the HTTPS certificate. This usually takes a few minutes; we keep retrying automatically.');
      return;
    }

    const { error } = await supabase.from('landingpage_custom_domains').update({ status: 'active' }).eq('id', row.id);
    if (error) {
      logger.error(`${tag} — serves over HTTPS but could not be marked active: ${error.message}`);
      return;
    }
    await saveLastError(row.id, null);
    lastRegenAt.delete(row.id);
    logger.info(`${tag} — live over HTTPS, marked active; switching the .sites address to redirect`);
    await triggerCaddyRegen(row.project_id);
  } catch (err) {
    logger.error(`${tag} — activation failed unexpectedly: ${err?.stack || err}`);
  } finally {
    activating.delete(row.id);
  }
}

// Placeholder, not built out — see CLAUDE.md §7 for how to switch
// (DEPLOY_PROVIDER=ssh).
async function deployViaSsh() {
  throw new Error('not implemented — SSH deploy provider, see CLAUDE.md');
}

const DEPLOY_PROVIDERS = { vps_service: deployViaVpsService, ssh: deployViaSsh };

// A provider reporting ok only proves Caddy reloaded, not that the site
// actually serves — DNS could be wrong, the build could be empty, Caddy
// could 502. 'live' is the one stage a human trusts without double-checking,
// so this is the safety net: a couple of retries over ~30s, independent of
// which provider ran.
// Exported for server/pseo/publishPage.js — same reasoning as
// deployViaVpsService above: one canonical live-check implementation
// (retry count/delay) shared by the main pipeline and PSEO publishing,
// rather than a second copy that could quietly drift out of sync.
export async function checkLive(liveUrl, retries = LIVE_CHECK_RETRIES) {
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const res = await fetch(liveUrl, { redirect: 'follow' });
      if (res.ok) return true;
    } catch {
      // not reachable yet — fall through to retry
    }
    if (attempt < retries - 1) await delay(LIVE_CHECK_DELAY_MS);
  }
  return false;
}

// Orchestration — mechanism-agnostic, doesn't change when providers are
// swapped. Only ever proceeds if validation has reached 'done' for this row,
// OR the row is already at 'deployment'/'live' (which can only happen if
// validation already passed to get there — this second case is what lets
// routes/generations.js's "resume" endpoint re-trigger a stuck deployment
// without needing to fake the row back to a 'validation'/'done' state).
// Checked here directly, not just enforced by where it's called from, so
// the gate holds even if this ever gets called from somewhere else later.
// `options.static` (default false — every existing caller passes nothing,
// so behavior is byte-for-byte unchanged for them) is forwarded straight to
// the deploy provider; see deployViaVpsService()'s own comment above for
// what it does on the VPS side.
export async function runDeployment(generationId, projectId, repoFullName, options = {}) {
  const { data: gen } = await supabase
    .from('landingpage_generations')
    .select('stage, stage_status')
    .eq('id', generationId)
    .single();
  const validationDone = gen?.stage === 'validation' && gen?.stage_status === 'done';
  // Added alongside the new image_verification stage (see imageVerify.js),
  // which now runs between validation and deployment and moves the row's
  // stage to 'image_verification' on success before calling this function —
  // without this, the gate below would no-op on every real generation once
  // that stage exists, since the row would no longer be sitting at
  // 'validation'/'done' by the time runDeployment() is actually invoked.
  const imagesVerified = gen?.stage === 'image_verification' && gen?.stage_status === 'done';
  const alreadyDeploying = gen?.stage === 'deployment' || gen?.stage === 'live';
  if (!validationDone && !imagesVerified && !alreadyDeploying) return;

  await setStage(generationId, 'deployment', 'running');

  const providerName = process.env.DEPLOY_PROVIDER || 'vps_service';
  const provider = DEPLOY_PROVIDERS[providerName];
  if (!provider) {
    await setStage(generationId, 'deployment', 'failed', `Unknown DEPLOY_PROVIDER: ${providerName}`);
    return;
  }

  const slug = projectId;
  const subdomain = `${slug}.${BASE_DOMAIN}`;

  // Whether this project has ever gone live before determines the live-check
  // budget below — a first deploy's subdomain needs room for on-demand cert
  // issuance, a redeploy's doesn't (see the constant's comment above).
  // app_dir is set by validate.js once it detects where the real Vite site
  // lives inside the pushed repo (the Agent's workspace is a pnpm monorepo,
  // not just the site itself) — '' (repo root) if never detected, which
  // keeps this backward-compatible with any repo shaped the simple way.
  const { data: projectBefore } = await supabase
    .from('landingpage_projects')
    .select('live_url, app_dir')
    .eq('id', projectId)
    .single();
  const isFirstDeploy = !projectBefore?.live_url;
  const appDir = projectBefore?.app_dir || '';

  let result;
  try {
    result = await provider({ repoFullName, slug, subdomain, appDir, static: Boolean(options.static) });
  } catch (err) {
    result = { ok: false, detail: err.message };
  }

  await supabase
    .from('landingpage_generations')
    .update({ deploy_result: { provider: providerName, ...result } })
    .eq('id', generationId);

  if (!result.ok) {
    await setStage(generationId, 'deployment', 'failed', result.detail || 'Deploy failed');
    return;
  }

  await setStage(generationId, 'deployment', 'done');

  const reachable = await checkLive(result.liveUrl, isFirstDeploy ? FIRST_DEPLOY_LIVE_CHECK_RETRIES : LIVE_CHECK_RETRIES);
  if (!reachable) {
    await setStage(generationId, 'live', 'failed', `Deployed but ${result.liveUrl} did not respond OK after retries`);
    return;
  }

  await supabase.from('landingpage_projects').update({ live_url: result.liveUrl, subdomain }).eq('id', projectId);
  await setStage(generationId, 'live', 'done');
}
