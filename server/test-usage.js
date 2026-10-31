// One-off check for lib/usage.js's cost math — run with `node test-usage.js`.
// Pure-function test against computeCostUsd(); doesn't touch Supabase at all
// (recordUsage() itself is a thin wrapper around this + an insert, nothing
// else to unit-test in isolation without a real/mocked DB connection).

import './env.js'; // loads server/.env (read-only) so lib/supabase.js's client construction doesn't throw on import
import { computeCostUsd, PRICING } from './lib/usage.js';

const MODEL = 'claude-sonnet-4-6';
const IMAGE_MODEL = 'gemini-2.5-flash-image';

function assertClose(actual, expected, label) {
  const ok = Math.abs(actual - expected) < 1e-9;
  console.log(`${ok ? 'PASS' : 'FAIL'} — ${label}: got ${actual}, expected ${expected}`);
  if (!ok) process.exitCode = 1;
}

// 1. plain in/out tokens
{
  const cost = computeCostUsd(MODEL, { inputTokens: 1_000_000, outputTokens: 1_000_000 });
  assertClose(cost, PRICING[MODEL].inputPerM + PRICING[MODEL].outputPerM, 'plain in/out (1M+1M tokens)');
}

// 2. with cache write — no split given, falls back to the 5m rate (the
// pre-1h-TTL behavior, still exercised by every call site that doesn't
// read usage.cache_creation)
{
  const cost = computeCostUsd(MODEL, { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 1_000_000 });
  assertClose(cost, PRICING[MODEL].cacheWrite5mPerM, 'cache write, no split (1M tokens, falls back to 5m rate)');
}

// 2b. with the real 5m/1h split (e.g. one page build's cache write landing
// partly in a fresh 1h entry, partly topping up an existing 5m one)
{
  const cost = computeCostUsd(MODEL, { inputTokens: 0, outputTokens: 0, cacheWrite5mTokens: 1_000_000, cacheWrite1hTokens: 0 });
  assertClose(cost, PRICING[MODEL].cacheWrite5mPerM, 'cache write split, all 5m (1M tokens)');
}
{
  const cost = computeCostUsd(MODEL, { inputTokens: 0, outputTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 1_000_000 });
  assertClose(cost, PRICING[MODEL].cacheWrite1hPerM, 'cache write split, all 1h (1M tokens)');
}
{
  // split present but cacheWriteTokens (the old aggregate) ALSO given —
  // the split must win, never double-count by also adding the aggregate
  const cost = computeCostUsd(MODEL, { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 2_000_000, cacheWrite5mTokens: 1_000_000, cacheWrite1hTokens: 1_000_000 });
  assertClose(cost, PRICING[MODEL].cacheWrite5mPerM + PRICING[MODEL].cacheWrite1hPerM, 'cache write split wins over aggregate, no double-counting');
}

// 3. with cache read
{
  const cost = computeCostUsd(MODEL, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 1_000_000 });
  assertClose(cost, PRICING[MODEL].cacheReadPerM, 'cache read (1M tokens)');
}

// 4. one image
{
  const cost = computeCostUsd(IMAGE_MODEL, { images: 1 });
  assertClose(cost, PRICING[IMAGE_MODEL].perImage, 'one Gemini image');
}

// Bonus: a failed call (all tokens null) must compute to exactly 0, never NaN
{
  const cost = computeCostUsd(MODEL, { inputTokens: null, outputTokens: null });
  assertClose(cost, 0, 'failed call (null tokens) costs 0');
}

// Bonus: an unknown model must never throw, and costs 0
{
  const cost = computeCostUsd('some-unlisted-model', { inputTokens: 1_000_000 });
  assertClose(cost, 0, 'unknown model costs 0, does not throw');
}

console.log(process.exitCode ? '\nSome checks FAILED.' : '\nAll checks passed.');
