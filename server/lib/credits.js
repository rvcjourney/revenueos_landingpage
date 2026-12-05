import { randomUUID } from 'node:crypto';
import { supabase } from './supabase.js';

// LPB's own credit-charging wrapper. Shares the wallet (lpb_credit_accounts/
// lpb_credit_ledger/lpb_credit_reservations/lpb_credit_packs +
// credit_reserve/credit_use/credit_return/credit_grant) with QuickSEO, but
// NEVER reads or writes QuickSEO's own `lpb_credit_settings.mode` — LPB's
// switch is the separate `lpb_mode` column, read fresh on every call so an
// admin edit in the DB takes effect immediately, no restart needed. See
// CLAUDE.md's credit-system section for the full design writeup.
//
// Three modes:
//   'off'     — no-op. reserveCredits() returns a no-op handle; use/return
//               do nothing.
//   'shadow'  — NEVER calls the real (really-debiting — confirmed from a
//               real lpb_credit_ledger row with a negative balance_after —
//               see the investigation this was built from) credit_reserve/
//               credit_use/credit_return RPCs at all. Only reads the user's
//               available balance (balance - reserved) and writes one
//               landingpage_credit_shadow_log row per charge, recording what WOULD
//               have happened. would_block is computed here, locally, from
//               that balance — never from the shared RPCs' own would_block
//               output (which is driven by QuickSEO's global `mode`, not
//               LPB's).
//   'enforce' — the real reserve/use/return RPC flow. Built now; not yet
//               switched on (lpb_mode defaults to 'shadow' in the schema).
//               Deliberately does NOT add any "refuse the request" gate
//               anywhere in the route handlers — it only does the real
//               wallet bookkeeping (reserve/use/return). Whether an
//               insufficient-balance reservation should actually block a
//               user is a separate product decision, not made here.
//
// Every exported function NEVER throws and NEVER blocks the caller — same
// fire-and-forget-safe convention as lib/usage.js's recordUsage(). Callers
// always get back a plain handle object and never need their own
// mode-branching or try/catch.

async function getSettings() {
  const { data, error } = await supabase
    .from('lpb_credit_settings')
    .select('lpb_mode, lpb_action_credits')
    .eq('id', 1)
    .single();
  // Fail safe: if settings can't be read at all, behave as 'off' — never
  // guess a mode, never call a real debiting RPC on a read failure.
  if (error || !data) return { lpb_mode: 'off', lpb_action_credits: {} };
  return data;
}

async function getAvailableBalance(userId) {
  const { data, error } = await supabase
    .from('lpb_credit_accounts')
    .select('balance, reserved')
    .eq('user_id', userId)
    .maybeSingle();
  // No account row yet (most LPB users today, before any plan exists) —
  // treat as 0 available. In shadow mode this just means would_block=true
  // gets logged, which is accurate: they genuinely have no balance.
  if (error || !data) return 0;
  return (Number(data.balance) || 0) - (Number(data.reserved) || 0);
}

// `pages` only multiplies the price for 'edit' — theme/new_site/logo are
// flat regardless of how many pages a theme change happens to re-render.
function creditsForAction(actionCredits, action, pages) {
  const unit = Number(actionCredits?.[action]) || 0;
  return action === 'edit' ? unit * Math.max(1, Number(pages) || 1) : unit;
}

// Reserves credits for one charge attempt. Returns a handle to pass to
// useCredits()/returnCredits() below — its shape is deliberately opaque to
// callers (just pass it back unchanged).
//
// Idempotency key: `${generationId}:${action}` for new_site (one
// generationId is only ever reserved against once, at insert time, so
// that pair is already unique per request) — but generationId for
// edit/theme/logo is the STABLE landingpage_generations row id reused across every
// future edit/theme/logo call against that same generation (confirmed:
// POST /:id/edit never inserts a new row, only updates the existing one's
// stage_status), so those three actions take a `requestId` — a UUID the
// caller generates ONCE at the start of that request and passes to this
// single reserveCredits() call — appended as `${generationId}:${action}:
// ${requestId}`, guaranteeing a fresh key every time regardless of how
// many edits/theme-changes/logo-replaces already happened against this
// generation. Never regenerate requestId between reserve and use/return
// within the same request — there's only one reserve call per request, so
// passing the same requestId in is automatically satisfied as long as
// callers don't call reserveCredits() a second time for the same attempt.
export async function reserveCredits({ userId, projectId = null, generationId = null, action, pages = 1, requestId = null }) {
  // Master switch for this tool: credits are OFF unless LPB_CREDITS_ENABLED
  // is exactly "true" in server/.env. When off, nothing is reserved,
  // shadow-logged or debited, and the shared lpb_credit_settings row
  // (also used by QuickSEO) is never read or changed.
  if (process.env.LPB_CREDITS_ENABLED !== 'true') return { mode: 'off' };
  try {
    const settings = await getSettings();
    const mode = settings.lpb_mode || 'shadow';
    if (mode === 'off') return { mode: 'off' };

    const credits = creditsForAction(settings.lpb_action_credits, action, pages);

    if (mode === 'enforce') {
      const idempotencyKey = requestId ? `${generationId}:${action}:${requestId}` : `${generationId}:${action}`;
      const { data, error } = await supabase.rpc('credit_reserve', {
        p_user: userId,
        p_credits: credits,
        p_key: idempotencyKey,
        p_operation: action,
        p_entry: generationId,
        p_project: projectId,
      });
      if (error) {
        console.warn(`[credits] credit_reserve failed (${action}): ${error.message}`);
        return { mode: 'enforce', ok: false };
      }
      const row = Array.isArray(data) ? data[0] : data;
      const reservationId = row?.id ?? row?.reservation_id ?? (typeof row === 'string' ? row : null);
      return { mode: 'enforce', ok: Boolean(reservationId), reservationId, credits, pages };
    }

    // shadow (default)
    const available = await getAvailableBalance(userId);
    const wouldBlock = available < credits;
    const { data: logRow, error: logError } = await supabase
      .from('landingpage_credit_shadow_log')
      .insert({
        user_id: userId,
        project_id: projectId,
        generation_id: generationId,
        action,
        credits,
        pages,
        balance_at_time: available,
        would_block: wouldBlock,
        outcome: null,
      })
      .select('id')
      .single();
    if (logError) console.warn(`[credits] shadow log insert failed (${action}): ${logError.message}`);
    return { mode: 'shadow', logId: logRow?.id || null, credits, pages, wouldBlock };
  } catch (err) {
    console.warn(`[credits] reserveCredits threw (${action}): ${err.message}`);
    return { mode: 'error' };
  }
}

// Settles a reservation as used (the work succeeded). `finalPages`/
// `finalCredits` let a multi-page edit settle for fewer credits than it
// reserved (e.g. 3 of 5 pages actually succeeded) — mirrors credit_use's
// own p_final_credits parameter.
export async function useCredits(handle, { finalPages, finalCredits } = {}) {
  if (!handle || handle.mode === 'off' || handle.mode === 'error') return;
  try {
    if (handle.mode === 'enforce') {
      if (!handle.ok || !handle.reservationId) return;
      const { error } = await supabase.rpc('credit_use', {
        p_reservation: handle.reservationId,
        p_final_credits: finalCredits ?? null,
      });
      if (error) console.warn(`[credits] credit_use failed: ${error.message}`);
      return;
    }
    if (handle.mode === 'shadow' && handle.logId) {
      const { error } = await supabase
        .from('landingpage_credit_shadow_log')
        .update({
          outcome: 'success',
          pages: finalPages ?? handle.pages,
          credits: finalCredits ?? handle.credits,
        })
        .eq('id', handle.logId);
      if (error) console.warn(`[credits] shadow log update (use) failed: ${error.message}`);
    }
  } catch (err) {
    console.warn(`[credits] useCredits threw: ${err.message}`);
  }
}

// Settles a reservation as returned (the work failed — nothing charged).
export async function returnCredits(handle, { reason } = {}) {
  if (!handle || handle.mode === 'off' || handle.mode === 'error') return;
  try {
    if (handle.mode === 'enforce') {
      if (!handle.ok || !handle.reservationId) return;
      const { error } = await supabase.rpc('credit_return', {
        p_reservation: handle.reservationId,
        p_reason: reason || null,
      });
      if (error) console.warn(`[credits] credit_return failed: ${error.message}`);
      return;
    }
    if (handle.mode === 'shadow' && handle.logId) {
      const { error } = await supabase
        .from('landingpage_credit_shadow_log')
        .update({ outcome: 'failed', meta: reason ? { reason } : null })
        .eq('id', handle.logId);
      if (error) console.warn(`[credits] shadow log update (return) failed: ${error.message}`);
    }
  } catch (err) {
    console.warn(`[credits] returnCredits threw: ${err.message}`);
  }
}

// Recomputes credits for a different page count than the original
// reservation, using that reservation's own implied per-page rate —
// avoids a second lpb_credit_settings read just to settle a multi-page
// edit for fewer pages than it reserved (e.g. 3 of 5 succeeded).
export function creditsForPages(handle, pages) {
  if (!handle?.pages || !handle?.credits) return handle?.credits ?? 0;
  return (handle.credits / handle.pages) * Math.max(0, Number(pages) || 0);
}

// Used by the admin plan-assignment endpoint (server/routes/admin.js) — a
// REAL wallet change, never shadow-logged, regardless of lpb_mode (plan
// assignment is an explicit admin action, not a product-usage charge).
export async function grantCredits({ userId, credits, reason, actorUserId = null }) {
  const idempotencyKey = `grant:${userId}:${randomUUID()}`;
  const { error } = await supabase.rpc('credit_grant', {
    p_user: userId,
    p_credits: credits,
    p_kind: 'grant',
    p_reason: reason,
    p_actor: actorUserId,
    p_key: idempotencyKey,
  });
  if (error) throw new Error(`credit_grant failed: ${error.message}`);
}
