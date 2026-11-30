// One-off check for lib/leadHealthCheck.js's new page-sourced checkLeadPath()
// — run with `node test-leadHealthCheck.js`. Starts a local fake /api/leads
// server on a free port (so this never depends on the real app running, and
// never touches server/.env / real Resend/Supabase), then exercises:
//   (a) the real leapworth live page (should now PASS — it sends the
//       corrected lowercase id)
//   (b) a local fake page serving a wrong-case PROJECT_ID (should ALERT —
//       i.e. checkLeadPath() returns ok: false with a mismatch detail)
import './env.js';
import http from 'node:http';

function assert(cond, label, extra) {
  console.log(`${cond ? 'PASS' : 'FAIL'} — ${label}${extra ? ` (${extra})` : ''}`);
  if (!cond) process.exitCode = 1;
}

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function main() {
  // Fake /api/leads — enough of the real dry-run contract to validate our
  // new logic (which id/origin it's called with), without any real
  // Resend/Supabase dependency.
  let lastLeadsRequest = null;
  const fakeLeadsServer = await startServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      lastLeadsRequest = { body: parsed, origin: req.headers.origin };
      if (parsed.dryRun === true && parsed.projectId) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, dryRun: true }));
      } else {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'bad test request' }));
      }
    });
  });
  const leadsPort = fakeLeadsServer.address().port;
  process.env.PORT = String(leadsPort); // leadHealthCheck.js reads this at import time to build LEADS_ENDPOINT

  const { checkLeadPath } = await import('./lib/leadHealthCheck.js');

  // (a) leapworth's REAL live page — read-only GET, no real lead sent
  // (checkLeadPath's own dry-run probe goes to our fake server above, not
  // the real /api/leads).
  const leapworthResult = await checkLeadPath({
    id: 'leapworth-technologies-pvt-ltd',
    live_url: 'https://leapworth-technologies-pvt-ltd.forgegrowth.agency',
  });
  assert(leapworthResult.ok === true, 'leapworth live page now passes checkLeadPath()', JSON.stringify(leapworthResult));
  assert(
    lastLeadsRequest?.body?.projectId === 'leapworth-technologies-pvt-ltd',
    'probe used the PAGE-extracted id, not a hardcoded DB id',
    lastLeadsRequest?.body?.projectId
  );
  // The platform subdomain actually redirects to the connected custom
  // domain (confirmed live) — so the resolved origin after following that
  // redirect is lpwtpl.com, not the subdomain itself. That's the exact
  // "follow redirects to the custom domain" behavior this was built for.
  assert(
    lastLeadsRequest?.origin === 'https://lpwtpl.com',
    'probe sent the real Origin header after following the redirect to the custom domain',
    lastLeadsRequest?.origin
  );

  // (b) a local fake page with a WRONG-CASE PROJECT_ID — includes a real
  // fetch() call to our own endpoint alongside it, same as the real
  // leapworth incident (a mis-typed id, not a page with no lead-form call
  // at all — see analyzeBlobForLeadsCall()'s own doc comment for why the
  // id and the matching fetch() call must resolve from the same blob).
  const fakePageServer = await startServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(
      '<html><script>var PROJECT_ID = "Wrong-Case-Id"; fetch(\'https://studio.b2botix.ai/api/leads\', { body: JSON.stringify({ projectId: PROJECT_ID }) });</script></html>'
    );
  });
  const fakePagePort = fakePageServer.address().port;

  lastLeadsRequest = null;
  const mismatchResult = await checkLeadPath({
    id: 'wrong-case-id',
    live_url: `http://127.0.0.1:${fakePagePort}/`,
  });
  assert(mismatchResult.ok === false, 'a wrong-case page id is reported as a failure (would alert)', JSON.stringify(mismatchResult));
  assert(
    mismatchResult.detail === 'page sends "Wrong-Case-Id", DB id is "wrong-case-id"',
    'failure detail names both the page id and the DB id',
    mismatchResult.detail
  );
  assert(lastLeadsRequest === null, 'the dry-run probe is never called when the page id mismatches');

  // (c) a page with NO extractable PROJECT_ID at all — fail-safe, never throws
  const noIdServer = await startServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html><body>no form here</body></html>');
  });
  const noIdPort = noIdServer.address().port;
  const noIdResult = await checkLeadPath({ id: 'some-project', live_url: `http://127.0.0.1:${noIdPort}/` });
  assert(noIdResult.ok === false, 'a page with no PROJECT_ID at all is reported as a failure, never throws', JSON.stringify(noIdResult));

  // (d) the live page is unreachable — fail-safe, never throws
  const unreachableResult = await checkLeadPath({ id: 'some-project', live_url: 'http://127.0.0.1:1/' });
  assert(unreachableResult.ok === false, 'an unreachable live page is reported as a failure, never throws', JSON.stringify(unreachableResult));

  // (e) skkytop's REAL live page — its form logic lives entirely in an
  // external same-origin script (/assets/js/main.js), not inline in the
  // HTML, and sends `projectId: PROJECT` (a bare identifier, not a
  // literal) to our leads endpoint. Exercises both new capabilities at
  // once: same-origin <script src> fetching, and one-hop variable
  // resolution for the id.
  lastLeadsRequest = null;
  const skkytopResult = await checkLeadPath({ id: 'skkytop', live_url: 'https://skkytop.forgegrowth.agency' });
  assert(skkytopResult.ok === true, 'skkytop live page passes checkLeadPath() (id in an external script, via a variable)', JSON.stringify(skkytopResult));
  assert(lastLeadsRequest?.body?.projectId === 'skkytop', 'resolved the one-hop `projectId: PROJECT` reference correctly', lastLeadsRequest?.body?.projectId);

  // (f) a fixture shaped like the OLD (pre-fix) signate: posts to a .php
  // file, not /api/leads, with no projectId concept at all. Simplified
  // from the real original code, which called `fetch(options.endpoint)` —
  // an extra level of property-access indirection beyond the documented
  // one-hop (bare identifier) scope — down to a direct literal fetch
  // target, which is the common/realistic shape this is meant to catch.
  const oldSignateHtmlServer = await startServer((req, res) => {
    if (req.url === '/assets/js/forms/contact-form.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end("fetch('/api/contact-handler.php', { method: 'POST', body: JSON.stringify({ name: 'x' }) });");
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html><script src="/assets/js/forms/contact-form.js"></script></html>');
  });
  const oldSignatePort = oldSignateHtmlServer.address().port;
  const oldSignateResult = await checkLeadPath({ id: 'signate', live_url: `http://127.0.0.1:${oldSignatePort}/` });
  assert(oldSignateResult.ok === false, 'old-signate-shaped fixture (posts to a .php file) is reported as a failure', JSON.stringify(oldSignateResult));
  assert(
    oldSignateResult.detail === 'live page check failed: form posts to /api/contact-handler.php, not /api/leads',
    'failure detail names the real target instead of claiming a missing id',
    oldSignateResult.detail
  );

  fakeLeadsServer.close();
  fakePageServer.close();
  noIdServer.close();
  oldSignateHtmlServer.close();

  console.log(process.exitCode ? '\nSome checks FAILED.' : '\nAll checks passed.');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
