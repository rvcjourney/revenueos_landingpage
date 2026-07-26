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
