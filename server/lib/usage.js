import { supabase } from './supabase.js';

// Per-model pricing — $ per 1M tokens for text models, $ per image for
// Gemini image models.
//
// ⚠️ THESE MUST BE VERIFIED against Anthropic's and Google's own official
// pricing pages before trusting any cost figure this produces for real
// budgeting. Sourced from third-party pricing aggregators at the time this
// was written (not Anthropic's/Google's own pricing page directly) — see
// the investigation that preceded this file for the exact figures used:
// Claude Sonnet 4.6 $3/$15 per 1M in/out, cache write 1.25x input, cache
// read 0.1x input; Gemini 2.5 Flash Image ~$0.039/image.
export const PRICING = {
  'claude-sonnet-4-6': {
    provider: 'anthropic',
    inputPerM: 3,
    outputPerM: 15,
    cacheWritePerM: 3 * 1.25,
    cacheReadPerM: 3 * 0.1,
  },
  'gemini-2.5-flash-image': {
    provider: 'google',
    perImage: 0.039,
  },
};

export function computeCostUsd(model, { inputTokens, outputTokens, cacheWriteTokens, cacheReadTokens, images } = {}) {
  const p = PRICING[model];
  if (!p) return 0;
  if (p.perImage != null) return (Number(images) || 0) * p.perImage;
  return (
    ((Number(inputTokens) || 0) / 1e6) * p.inputPerM +
    ((Number(outputTokens) || 0) / 1e6) * p.outputPerM +
    ((Number(cacheWriteTokens) || 0) / 1e6) * (p.cacheWritePerM || 0) +
    ((Number(cacheReadTokens) || 0) / 1e6) * (p.cacheReadPerM || 0)
  );
}

// Inserts one row into lpb_usage_events. NEVER throws or rejects — every
// failure (unknown model, a Supabase error, a bad argument) is caught and
// logged as one warning line, so this is always safe to call without
// `await` from a hot path with no risk of an unhandled rejection. Cost is
// computed here, not by the caller, so pricing only ever lives in one
// place. A failed-call row (tokens all null) naturally computes to a cost
// of exactly 0, matching that convention without any special-casing.
// `attempt`/`retryReason` are top-level, not nested inside `meta`, purely
// so every call site can pass them alongside the rest of its context
// (projectId, generationId, ...) without hand-building a meta object each
// time — they're folded into the stored `meta` jsonb here, merged with any
// OTHER meta fields the caller also passed (e.g. `error`). `attempt`
// defaults to 1 (every call is attempt 1 unless a caller says otherwise);
// `retryReason` is only ever present from attempt 2 on.
export async function recordUsage({
  userId = null,
  projectId = null,
  generationId = null,
  action = null,
  step = null,
  provider = null,
  model = null,
  inputTokens = null,
  outputTokens = null,
  cacheWriteTokens = null,
  cacheReadTokens = null,
  images = null,
  attempt = 1,
  retryReason = null,
  meta = null,
} = {}) {
  try {
    const cost = computeCostUsd(model, { inputTokens, outputTokens, cacheWriteTokens, cacheReadTokens, images });
    const fullMeta = { attempt, ...(retryReason ? { retry_reason: retryReason } : {}), ...(meta || {}) };
    const { error } = await supabase.from('lpb_usage_events').insert({
      user_id: userId,
      project_id: projectId,
      generation_id: generationId,
      action,
      step,
      provider,
      model,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cache_write_tokens: cacheWriteTokens,
      cache_read_tokens: cacheReadTokens,
      images,
      cost_usd: Number.isFinite(cost) ? Number(cost.toFixed(5)) : 0,
      meta: fullMeta,
    });
    if (error) console.warn(`[usage] insert failed (${action}/${step}): ${error.message}`);
  } catch (err) {
    console.warn(`[usage] recordUsage threw (${action}/${step}): ${err.message}`);
  }
}

// Convenience for every STREAMING Claude call site in this codebase — all
// of them already do `for await (const event of stream) { accumulate
// fullText }`; call this right after that loop, with the same stream
// object, instead of hand-extracting usage at each of the ~10 call sites.
// stream.finalMessage() is the SDK's own documented way to get the fully-
// aggregated Message (including .usage) once a stream has been consumed —
// it resolves from already-buffered data, no extra network round trip, so
// awaiting it here costs no real latency. The actual DB write
// (recordUsage) is fire-and-forget (not awaited) by design — the caller of
// THIS function should also not await it, keeping the whole chain off the
// hot path. Never throws: if finalMessage() itself fails (a stream that
// errored before completing), still records a row with null tokens and
// the error in meta, same convention as a call that threw outright.
export async function recordClaudeStreamUsage(stream, { model, ...context }) {
  try {
    const finalMessage = await stream.finalMessage();
    const u = finalMessage?.usage || {};
    recordUsage({
      ...context,
      provider: 'anthropic',
      model,
      inputTokens: u.input_tokens ?? null,
      outputTokens: u.output_tokens ?? null,
      cacheWriteTokens: u.cache_creation_input_tokens ?? null,
      cacheReadTokens: u.cache_read_input_tokens ?? null,
    });
  } catch (err) {
    console.warn(`[usage] could not read stream usage (${context?.action}/${context?.step}): ${err.message}`);
    recordUsage({ ...context, provider: 'anthropic', model, meta: { ...(context.meta || {}), error: `usage unavailable: ${err.message}` } });
  }
}
