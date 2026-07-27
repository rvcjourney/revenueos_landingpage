export async function callBridgeTool(name, args) {
  try {
    const res = await fetch(`${process.env.MCP_BRIDGE_URL}/api/tools/call`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.MCP_BRIDGE_TOKEN}`,
      },
      body: JSON.stringify({ name, arguments: args }),
    });
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
    // The bridge can return HTTP 200 with a JSON body that still signals
    // failure via `isError: true` — treat that the same as a non-2xx.
    // Confirmed by a real response during testing: `isError` is subject to
    // the exact same `.result`-wrapper inconsistency as `structuredContent`
    // (see getStructuredContent() below) — a response shaped
    // `{ result: { isError: true, ... } }` has `data.isError === undefined`,
    // so a top-level-only check silently read it as `ok: true`. Check both.
    const isError = data?.result?.isError === true || data?.isError === true;
    return { ok: res.ok && !isError, data };
  } catch (err) {
    return { ok: false, data: { error: err.message } };
  }
}

// Confirmed from real stored data: the bridge's tool responses sometimes
// wrap the payload under an extra `.result` level
// (`bridge_response.result.structuredContent...`) and sometimes don't
// (`bridge_response.structuredContent...`) — this is genuinely
// inconsistent from one call to the next, not a one-off fluke. Every place
// that reads structuredContent must go through this so it's robust to
// either shape; a `.structuredContent`-only extraction silently returns
// null whenever the `.result` wrapper happens to be present, which is
// exactly what caused replId extraction to fail and the pipeline to stall
// with no visible error.
export function getStructuredContent(data) {
  return data?.result?.structuredContent || data?.structuredContent || null;
}

export function findReplId(data) {
  return getStructuredContent(data)?.replId || null;
}

export async function fetchImageManifest(replId) {
  const result = await callBridgeTool('ask_question', {
    replId,
    question:
      'Output the exact contents of the file image-manifest.json at the project root, verbatim, as raw JSON only — no explanation, no markdown formatting, just the JSON array itself.',
  });
  if (!result.ok) return { ok: false, error: result.data?.error || 'ask_question failed' };
  const raw = (getStructuredContent(result.data)?.response || '').trim();
  const stripped = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  let manifest;
  try {
    manifest = JSON.parse(stripped);
  } catch (err) {
    return { ok: false, error: `Failed to parse manifest JSON: ${err.message}` };
  }
  if (!Array.isArray(manifest)) {
    return { ok: false, error: 'Manifest response was not a JSON array' };
  }
  return { ok: true, manifest };
}
