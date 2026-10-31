// One-off check for lib/credits.js's pure helper logic — run with
// `node test-credits.js`. Doesn't touch Supabase (creditsForPages is a
// pure function; reserve/use/return are exercised live via the shadow log
// once lpb_mode='shadow' is actually hit through the app, not unit-tested
// here against a real DB).
import './env.js'; // loads server/.env (read-only) so lib/supabase.js's client construction doesn't throw on import
import { creditsForPages } from './lib/credits.js';

function assertEqual(actual, expected, label) {
  const ok = actual === expected;
  console.log(`${ok ? 'PASS' : 'FAIL'} — ${label}: got ${actual}, expected ${expected}`);
  if (!ok) process.exitCode = 1;
}

assertEqual(creditsForPages({ pages: 5, credits: 60 }, 3), 36, 'settle 3 of 5 reserved pages (12/page)');
assertEqual(creditsForPages({ pages: 1, credits: 12 }, 1), 12, 'single page, full settle');
assertEqual(creditsForPages({ pages: 5, credits: 60 }, 0), 0, 'settle to zero pages');
assertEqual(creditsForPages(null, 3), 0, 'null handle never throws, costs 0');
assertEqual(creditsForPages({ pages: 0, credits: 100 }, 3), 100, 'zero-page handle falls back to its own credits, never divides by zero');

console.log(process.exitCode ? '\nSome checks FAILED.' : '\nAll checks passed.');
