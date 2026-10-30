import { supabase } from './supabase.js';
import { verifyDomainDns } from './dnsVerify.js';
import { triggerCaddyRegen } from './deploy.js';
import { logger } from './logger.js';

const LOG = '[domains:sweep]';

// Stops auto-checking a domain that's been stuck `pending` for this long —
// avoids hammering DNS forever for an abandoned/mistyped domain the user
// never actually finished configuring. Only affects THIS background sweep;
// the manual "Check now" button (POST /api/domains/:id/verify,
// routes/domains.js) is a separate code path and always works regardless.
const MAX_PENDING_AGE_DAYS = Number(process.env.DOMAIN_VERIFY_MAX_PENDING_AGE_DAYS) || 7;

// Only `pending` domains age out — a `dns_verified` one is already working
// correctly, there's nothing "abandoned" about it to stop checking.
function isTooOldToKeepChecking(row) {
  if (row.status !== 'pending') return false;
  const ageMs = Date.now() - new Date(row.created_at).getTime();
  return ageMs > MAX_PENDING_AGE_DAYS * 24 * 60 * 60 * 1000;
}

// Checks ONE domain and applies the exact same "never demote on failure"
// policy POST /api/domains/:id/verify already uses (routes/domains.js,
// Part 1): a failed check only refreshes last_checked_at — it never resets
// an already-`dns_verified` domain back down over one transient DNS blip
// (a TTL-expired cache, a momentary resolver hiccup). Returns whether this
// check passed, for the sweep's own summary counts below.
async function checkOneDomain(row) {
  const result = await verifyDomainDns(row);
  const now = new Date().toISOString();
  const updates = { last_checked_at: now };
  const isNewlyVerified = result.verified && row.status === 'pending';
  if (result.verified) {
    updates.status = 'dns_verified';
    updates.verified_at = now;
  }

  const { error } = await supabase.from('lpb_custom_domains').update(updates).eq('id', row.id);
  if (error) {
    logger.error(`${LOG} domain=${row.domain} — failed to save check result: ${error.message}`);
  } else if (isNewlyVerified) {
    // Fire-and-forget, same convention as routes/domains.js's own trigger —
    // a domain auto-verified by this background sweep (nobody watching the
    // dashboard) still gets its Caddy redirect regenerated promptly.
    triggerCaddyRegen(row.project_id);
  }
  return result.verified;
}

// Runs one background verification pass over every domain that isn't
// already `active` or `failed` — `pending` domains get a real shot at
// flipping to `dns_verified` on their own, even with nobody watching the
// dashboard page (Part 3's client-side re-check only runs while the page is
// open). Already-`dns_verified` domains are included too, purely to keep
// `last_checked_at` fresh — the `dns_verified` -> `active` transition itself
// only ever happens via the "ask" endpoint on a real certificate-issuance
// request (server/routes/domains.js's askHandler), never from this sweep.
//
// Never throws — every domain is individually try/caught, same "one bad row
// can't stop the rest" convention as runScheduledPublishes()
// (server/pseo/scheduler.js). Called by the setInterval wiring in
// server/index.js; also safe to call directly (e.g. from a Node REPL or a
// future manual-trigger endpoint) for on-demand testing.
export async function runDomainVerificationSweep() {
  logger.info(`${LOG} sweep starting`);

  const { data: domains, error } = await supabase
    .from('lpb_custom_domains')
    .select('*')
    .in('status', ['pending', 'dns_verified']);
  if (error) {
    logger.error(`${LOG} Supabase select from lpb_custom_domains failed — aborting this sweep: ${error.message}`);
    return;
  }
  if (!domains?.length) {
    logger.info(`${LOG} nothing to check — no pending/dns_verified domains`);
    return;
  }

  let checked = 0;
  let verified = 0;
  let stillPending = 0;
  let skippedTooOld = 0;

  for (const row of domains) {
    if (isTooOldToKeepChecking(row)) {
      skippedTooOld++;
      continue;
    }
    try {
      checked++;
      const ok = await checkOneDomain(row);
      if (ok) verified++;
      else stillPending++;
    } catch (err) {
      // verifyDomainDns()/the Supabase update above are both designed to
      // never throw — this is only a safety net for a genuinely unexpected
      // bug, same convention as every other sweep/route catch-all in this
      // codebase.
      stillPending++;
      logger.error(`${LOG} domain=${row.domain} — check failed unexpectedly: ${err?.stack || err}`);
    }
  }

  logger.info(
    `${LOG} sweep complete — checked ${checked}, verified ${verified}, still pending ${stillPending}` +
      (skippedTooOld ? `, skipped ${skippedTooOld} (pending > ${MAX_PENDING_AGE_DAYS}d old)` : '')
  );
}
