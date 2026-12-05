// One-off check for routes/domains.js's www-of-apex ask-endpoint fallback
// — run with `node test-www-redirect.js`. Uses a fake Supabase-shaped
// client (injected via isWwwOfVerifiedApex's own second parameter) so
// this never touches the real database.
import './env.js'; // loads server/.env so lib/supabase.js's client construction doesn't throw on import
import fs from 'node:fs/promises';
import { isWwwOfVerifiedApex } from './routes/domains.js';

function assert(cond, label) {
  console.log(`${cond ? 'PASS' : 'FAIL'} — ${label}`);
  if (!cond) process.exitCode = 1;
}

// Fake client covering exactly the one chain isWwwOfVerifiedApex calls:
// .from('landingpage_custom_domains').select('status').eq('domain', apex).maybeSingle()
function fakeSupabase(rowsByDomain) {
  return {
    from() {
      return {
        select() {
          return {
            eq(_col, apex) {
              return { maybeSingle: async () => ({ data: rowsByDomain[apex] || null, error: null }) };
            },
          };
        },
      };
    },
  };
}

const client = fakeSupabase({
  'verified-apex.test': { status: 'active' },
  'dns-verified-apex.test': { status: 'dns_verified' },
  'pending-apex.test': { status: 'pending' },
  // 'unknown-apex.test' deliberately absent — no row at all.
});

async function main() {
  // (a) www of a verified (active) apex -> approved
  assert((await isWwwOfVerifiedApex('www.verified-apex.test', client)) === true, 'www of an active apex: approved');
  // dns_verified counts too (STATUSES_THAT_PASS_ASK includes both).
  assert((await isWwwOfVerifiedApex('www.dns-verified-apex.test', client)) === true, 'www of a dns_verified apex: approved');

  // (b) www of an unknown apex -> denied
  assert((await isWwwOfVerifiedApex('www.unknown-apex.test', client)) === false, 'www of an unknown apex: denied');

  // (c) www of a pending apex -> denied
  assert((await isWwwOfVerifiedApex('www.pending-apex.test', client)) === false, 'www of a pending apex: denied');

  // Only ONE leading "www." is ever stripped — no other wildcard matching.
  assert((await isWwwOfVerifiedApex('verified-apex.test', client)) === false, 'a bare apex (no www. prefix) never matches the fallback itself');
  assert((await isWwwOfVerifiedApex('www.www.verified-apex.test', client)) === false, 'only one leading "www." is stripped — "www.www.x" looks up "www.x", not "x"');
  assert((await isWwwOfVerifiedApex('notwww.verified-apex.test', client)) === false, 'a host merely containing "www" but not prefixed with it never matches');

  // (d) an exact www row -> existing (unchanged) behavior. This fallback
  // is only ever REACHED from askHandler inside the branch that already
  // failed the exact-domain lookup — confirmed by reading routes/
  // domains.js's own source here, rather than re-mocking the whole
  // Express/Supabase-backed askHandler: a www.<domain> that has its OWN
  // row with a passing status returns 200 via that unchanged primary
  // branch and never calls isWwwOfVerifiedApex at all.
  const source = await fs.readFile(new URL('./routes/domains.js', import.meta.url), 'utf8');
  const guardIdx = source.indexOf('if (!data || !STATUSES_THAT_PASS_ASK.has(data.status))');
  const fallbackIdx = source.indexOf('isWwwOfVerifiedApex(domain)');
  const nextBraceCloseIdx = source.indexOf('\n    }', guardIdx); // the enclosing if-block's closing brace
  assert(
    guardIdx !== -1 && fallbackIdx > guardIdx && fallbackIdx < nextBraceCloseIdx,
    'exact www row, existing behavior: the fallback call site sits strictly inside the "exact lookup failed" branch, never reached when an exact row already passed'
  );

  console.log(process.exitCode ? '\nSome checks FAILED.' : '\nAll checks passed.');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
