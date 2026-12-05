// One-off check for routes/leads.js's landingpage_leads persistence — run with
// `node test-leads-persistence.js`. Monkey-patches the real, already-
// constructed `supabase`/`resend` objects imported from this app's own
// modules (same object references handleLeadSubmission() itself uses —
// not a second mock client), so nothing here touches the real database or
// sends a real email. Set RESEND_API_KEY to a dummy value BEFORE importing
// anything, so `resend` constructs as a real (truthy) client whose
// .emails.send() we can then override — dotenv (env.js) never clobbers an
// already-set process.env value. A plain top-level `import` is hoisted
// ahead of any other top-level statement regardless of source order
// (CLAUDE.md's env.js note), so this uses a dynamic import AFTER setting
// the env var, not a static one.
process.env.RESEND_API_KEY = 'test-dummy-key';
await import('./env.js');
const { supabase } = await import('./lib/supabase.js');
const { handleLeadSubmission, resend } = await import('./routes/leads.js');

function assert(cond, label, extra) {
  console.log(`${cond ? 'PASS' : 'FAIL'} — ${label}${extra !== undefined ? ` (${JSON.stringify(extra)})` : ''}`);
  if (!cond) process.exitCode = 1;
}

// Fake req/res pair mirroring what Express actually passes.
function makeReqRes(body, headers = {}) {
  let statusCode = null;
  let jsonBody = null;
  const req = { body, headers };
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    json(body) {
      jsonBody = body;
      return this;
    },
  };
  return { req, res, result: () => ({ status: statusCode ?? 200, body: jsonBody }) };
}

// Installs a fake supabase.from() for exactly the two tables leads.js
// touches, and returns { inserts, updates } arrays recording every call so
// assertions can inspect what was actually written.
function installFakeSupabase({ projectRow, projectError = null, insertThrows = false, insertError = null }) {
  const inserts = [];
  const updates = [];
  const original = supabase.from;
  supabase.from = (table) => {
    if (table === 'landingpage_projects') {
      return {
        select() {
          return {
            eq() {
              return { maybeSingle: async () => ({ data: projectRow ?? null, error: projectError }) };
            },
          };
        },
      };
    }
    if (table === 'landingpage_leads') {
      return {
        insert(fields) {
          inserts.push(fields);
          return {
            select() {
              return {
                single: async () => {
                  if (insertThrows) throw new Error('simulated insert failure');
                  if (insertError) return { data: null, error: insertError };
                  return { data: { id: 'fake-lead-id' }, error: null };
                },
              };
            },
          };
        },
        update(fields) {
          updates.push(fields);
          return { eq: async () => ({ error: null }) };
        },
      };
    }
    throw new Error('unexpected table in test: ' + table);
  };
  return { inserts, updates, restore: () => { supabase.from = original; } };
}

async function main() {
  const BASE_BODY = { name: 'Asha Rao', email: 'asha@example.com', phone: '+91 1', company: 'ACME', message: 'hello' };
  const ORIGIN = 'https://lpwtpl.com';

  // (a) SENT — real project, lead_email set, Resend succeeds.
  {
    const fake = installFakeSupabase({ projectRow: { company_name: 'Leapworth', lead_email: 'owner@example.com' } });
    resend.emails.send = async () => ({ data: { id: 'resend-123' }, error: null });
    const { req, res, result } = makeReqRes({ projectId: 'leapworth-technologies-pvt-ltd', ...BASE_BODY }, { origin: ORIGIN });
    await handleLeadSubmission(req, res);
    const r = result();
    assert(r.status === 200 && r.body.ok === true, 'sent: visitor response unchanged (200 ok)', r);
    assert(fake.inserts.length === 1 && fake.inserts[0].status === 'received', 'sent: one row inserted with status "received"');
    assert(fake.inserts[0].raw_project_id === 'leapworth-technologies-pvt-ltd', 'sent: raw_project_id recorded');
    const statusUpdates = fake.updates.filter((u) => u.status);
    assert(statusUpdates.length === 1 && statusUpdates[0].status === 'sent' && statusUpdates[0].resend_id === 'resend-123', 'sent: row updated to status "sent" with resend_id', statusUpdates);
    fake.restore();
  }

  // (b) REJECTED — wrong-case projectId (the real leapworth incident).
  // Also captures the alert's own subject/body to confirm the custom
  // wording (not the health-check sweep's default "Live URL: null").
  {
    const fake = installFakeSupabase({ projectRow: null }); // .maybeSingle() finds nothing for the wrong-case id
    let alertArgs = null;
    resend.emails.send = async (args) => { alertArgs = args; return { data: { id: 'alert-1' }, error: null }; };
    const { req, res, result } = makeReqRes({ projectId: 'Leapworth-technologies-pvt-ltd', ...BASE_BODY }, { origin: ORIGIN });
    await handleLeadSubmission(req, res);
    const r = result();
    assert(r.status === 400 && r.body.error === 'This site is not configured to receive leads', 'rejected: visitor response unchanged (400)', r);
    assert(fake.inserts.length === 1, 'rejected: a row was still inserted despite the wrong id');
    const statusUpdates = fake.updates.filter((u) => u.status);
    assert(statusUpdates.length === 1 && statusUpdates[0].status === 'rejected' && statusUpdates[0].error === 'unknown projectId', 'rejected: row updated to status "rejected", error "unknown projectId"', statusUpdates);
    assert(alertArgs?.subject === 'Lead REJECTED on Leapworth-technologies-pvt-ltd', 'rejected: alert subject uses "Lead REJECTED on <raw_project_id>"', alertArgs?.subject);
    assert(alertArgs?.text.includes('Recover the lead from landingpage_leads in Supabase.') && !alertArgs.text.includes('Live URL: null'), 'rejected: alert body has the recovery line, not the health-check default wording', alertArgs?.text);
    fake.restore();
  }

  // (c) SEND_FAILED — real project, Resend errors.
  {
    const fake = installFakeSupabase({ projectRow: { company_name: 'ACME', lead_email: 'owner@example.com' } });
    let alertArgs = null;
    let callCount = 0;
    resend.emails.send = async (args) => {
      callCount++;
      if (callCount === 1) return { data: null, error: { message: 'simulated Resend failure' } }; // the real lead send
      alertArgs = args; // the alert that follows
      return { data: { id: 'alert-2' }, error: null };
    };
    const { req, res, result } = makeReqRes({ projectId: 'acme', ...BASE_BODY }, { origin: ORIGIN });
    await handleLeadSubmission(req, res);
    const r = result();
    assert(r.status === 500 && r.body.error === 'Could not send this enquiry — please try again', 'send_failed: visitor response unchanged (500)', r);
    const statusUpdates = fake.updates.filter((u) => u.status);
    assert(statusUpdates.length === 1 && statusUpdates[0].status === 'send_failed' && statusUpdates[0].error === 'simulated Resend failure', 'send_failed: row updated to status "send_failed" with the Resend error', statusUpdates);
    assert(alertArgs?.subject === 'Lead SEND FAILED on acme', 'send_failed: alert subject uses "Lead SEND FAILED on <project_id>"', alertArgs?.subject);
    fake.restore();
  }

  // (d) DRY RUN — never inserts, never updates, response unchanged.
  {
    const fake = installFakeSupabase({ projectRow: { company_name: 'ACME', lead_email: 'owner@example.com' } });
    const { req, res, result } = makeReqRes({ projectId: 'acme', ...BASE_BODY, dryRun: true }, { origin: ORIGIN });
    await handleLeadSubmission(req, res);
    const r = result();
    assert(r.status === 200 && r.body.ok === true && r.body.dryRun === true, 'dryRun: visitor response unchanged (200, dryRun:true)', r);
    assert(fake.inserts.length === 0, 'dryRun: no row was ever inserted');
    assert(fake.updates.length === 0, 'dryRun: no update was ever attempted');
    fake.restore();
  }

  // (e) DB INSERT THROWS — email must still send, response must be unchanged.
  {
    const fake = installFakeSupabase({ projectRow: { company_name: 'ACME', lead_email: 'owner@example.com' }, insertThrows: true });
    let sendWasCalled = false;
    resend.emails.send = async () => { sendWasCalled = true; return { data: { id: 'resend-999' }, error: null }; };
    const { req, res, result } = makeReqRes({ projectId: 'acme', ...BASE_BODY }, { origin: ORIGIN });
    await handleLeadSubmission(req, res);
    const r = result();
    assert(r.status === 200 && r.body.ok === true, 'insert throws: visitor response is still a normal success', r);
    assert(sendWasCalled === true, 'insert throws: the email was still sent despite the DB failure');
    assert(fake.updates.length === 0, 'insert throws: no update was attempted (there was never a row id to update)');
    fake.restore();
  }

  // (f) MISSING projectId entirely, Origin present -> still stored, and
  // alerted (a real browser's cross-origin fetch() always sends Origin).
  {
    const fake = installFakeSupabase({ projectRow: null });
    let sendCallCount = 0;
    let alertArgs = null;
    resend.emails.send = async (args) => { sendCallCount++; alertArgs = args; return { data: { id: 'alert-3' }, error: null }; };
    const bodyWithoutProjectId = { ...BASE_BODY };
    const { req, res, result } = makeReqRes(bodyWithoutProjectId, { origin: ORIGIN });
    await handleLeadSubmission(req, res);
    const r = result();
    assert(r.status === 400 && r.body.error === 'projectId is required', 'missing projectId: visitor response unchanged (400)', r);
    assert(
      fake.inserts.length === 1 && fake.inserts[0].raw_project_id === null && fake.inserts[0].status === 'rejected' && fake.inserts[0].error === 'missing projectId',
      'missing projectId: row inserted with raw_project_id null, status "rejected", error "missing projectId"',
      fake.inserts[0]
    );
    assert(sendCallCount === 1, 'missing projectId + Origin present: an alert was attempted');
    assert(alertArgs?.subject === 'Lead REJECTED on null', 'missing projectId: alert subject follows the same template', alertArgs?.subject);
    fake.restore();
  }

  // (g) MISSING projectId AND no Origin header -> still stored, but NOT
  // alerted (the bot/server-to-server filter).
  {
    const fake = installFakeSupabase({ projectRow: null });
    let sendCallCount = 0;
    resend.emails.send = async () => { sendCallCount++; return { data: { id: 'alert-4' }, error: null }; };
    const { req, res, result } = makeReqRes({ ...BASE_BODY }, {}); // no Origin header at all
    await handleLeadSubmission(req, res);
    const r = result();
    assert(r.status === 400 && r.body.error === 'projectId is required', 'missing projectId, no origin: visitor response unchanged (400)', r);
    assert(fake.inserts.length === 1, 'missing projectId, no origin: row is still inserted');
    assert(sendCallCount === 0, 'missing projectId, no origin: no alert attempted');
    fake.restore();
  }

  console.log(process.exitCode ? '\nSome checks FAILED.' : '\nAll checks passed.');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
