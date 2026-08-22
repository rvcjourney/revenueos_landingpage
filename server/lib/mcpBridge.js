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
    if (!res.ok || isError) console.error('[bridge-debug]', JSON.stringify(data));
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

// A real manifest entry always has these fields (see CREATE_PROMPT's
// MANDATORY FINAL STEP) — used to recognize an object-keyed manifest (an
// id -> entry map) and tell it apart from some other unrelated object shape
// (e.g. `{ error: "..." }`), which must still be rejected rather than
// silently coerced into a bogus single-entry array.
const MANIFEST_ENTRY_FIELDS = ['id', 'prompt', 'width', 'height', 'path'];

function looksLikeManifestEntry(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    MANIFEST_ENTRY_FIELDS.every((f) => value[f] !== undefined)
  );
}

// Confirmed as a real production case, not theoretical: despite
// CREATE_PROMPT's MANDATORY FINAL STEP explicitly asking for a JSON ARRAY,
// a real generation (motsb2b-3) had the Agent write image-manifest.json as
// a JSON OBJECT keyed by each entry's own id instead
// (`{ "hero-poster": {...}, "case-epc": {...}, ... }`) — every individual
// entry was otherwise well-formed. The strict array-only check below
// correctly rejected it, but rejecting it is exactly what silently produced
// an imageless deploy — the file existed the whole time. Coercing via
// Object.values() when every value looks like a real manifest entry turns
// that same file into 8 working entries instead. Exported so every other
// place that receives a manifest (fetchImageManifest below, the GitHub-file
// fallback in buildPoller.js, and the defensive check in imagePipeline.js's
// generateImages()) can apply the exact same tolerance rather than each
// re-implementing its own version of this check.
export function normalizeManifest(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === 'object') {
    const values = Object.values(parsed);
    if (values.length && values.every(looksLikeManifestEntry)) return values;
  }
  return null;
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
  let parsed;
  try {
    parsed = JSON.parse(stripped);
  } catch (err) {
    return { ok: false, error: `Failed to parse manifest JSON: ${err.message}` };
  }
  const manifest = normalizeManifest(parsed);
  if (!manifest) {
    return { ok: false, error: 'Manifest response was not a JSON array (or an object of manifest entries)' };
  }
  return { ok: true, manifest };
}
