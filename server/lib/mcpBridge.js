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
    return { ok: res.ok && data?.isError !== true, data };
  } catch (err) {
    return { ok: false, data: { error: err.message } };
  }
}

export function findReplId(data) {
  return data?.structuredContent?.replId || null;
}

export async function fetchImageManifest(replId) {
  const result = await callBridgeTool('ask_question', {
    replId,
    question:
      'Output the exact contents of the file image-manifest.json at the project root, verbatim, as raw JSON only — no explanation, no markdown formatting, just the JSON array itself.',
  });
  if (!result.ok) return { ok: false, error: result.data?.error || 'ask_question failed' };
  const raw = (result.data?.structuredContent?.response || '').trim();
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
