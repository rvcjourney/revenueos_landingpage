// Compiles a user's raw free-text company description (plus the site
// crawl's own facts, folded in by the caller — see run-crawl.js) into one
// structured JSON object. One Claude call, streaming — NOT
// anthropic.messages.create() — matching this codebase's own established,
// previously-confirmed lesson (server/pseo/plannerAgent.js,
// server/pseo/pagePlanner.js): a plain non-streaming call hangs once the
// response gets long enough, reproducible in isolation.

import Anthropic from '@anthropic-ai/sdk';
import config from './config.js';
import { validate as validateIntent } from './intentSchema.js';
import { recordUsage } from '../lib/usage.js';

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

function buildPrompt(rawMarkdown, intent) {
  return `Compile the raw company information below into a single structured JSON object describing this business. Use ONLY facts explicitly present in the input — never invent, infer, or pad a field with a plausible-sounding guess. Any field with no supporting fact in the input must be left empty (an empty string or empty array as appropriate) and its name added to missingInfo.

Output ONLY the JSON object — no prose, no markdown code fence, no commentary before or after it.

Required shape (exact field names):
{
  "companyName": string,
  "positioning": string,
  "services": string[],
  "targetCustomers": string[],
  "painPoints": string[],
  "differentiators": string[],
  "proof": string[],
  "contact": { "email": string, "phone": string, "address": string, "social": string[] },
  "toneWanted": string,
  "ctaGoal": string,
  "avoid": string[],
  "missingInfo": string[]
}

Intent (how this site is meant to be used): preset="${intent.preset}"${intent.freeText ? `, freeText="${intent.freeText}"` : ''}
If freeText names a CONCRETE audience segment (e.g. "targeting Gulf-region B2B buyers", "aimed at first-time homeowners") that the raw company information below doesn't already state, add that exact phrasing as a NEW entry APPENDED to "targetCustomers" — never remove, replace, or rewrite any existing targetCustomers entry, only add to the array. Use ONLY "targetCustomers" for this — never fold a freeText detail into "positioning" (a single string, not a list; overwriting it risks silently discarding a real positioning statement the raw input already gave you) or into any other field. This is the one narrow case where intent itself counts as a real fact; for everything else — services, statistics, clients, differentiators, proof, or any other factual claim — intent freeText is context only and the grounding rule above still applies without exception: never invent, infer, or pad those fields from intent alone, they must come exclusively from the raw company information below. A vague or generic freeText (e.g. a one-line restatement of the preset, with no concrete audience detail in it) has nothing to fold in — treat it as context only, exactly as before.
Separately: if "toneWanted" would otherwise be empty (no tone or voice signal anywhere in the raw company information below) and freeText states a concrete tone or voice preference (e.g. "warm and approachable", "bold and direct", "formal and authoritative") — set "toneWanted" to that exact phrasing as its entire value (a plain fill, never a concatenation, and never touching a tone the raw company information already supplied); a vague or generic freeText with no real tone/voice description leaves "toneWanted" exactly as the grounding rule above already determines it.

Raw company information:
${rawMarkdown || '(none provided)'}`;
}

// rawMarkdown: the user's free-text company description (whatever
// run-crawl.js read from runs/<name>/user-data.md — crawl facts are the
// caller's concern to fold in if it wants them, this function only compiles
// what it's handed). intent: { preset, freeText }, validated against
// intentSchema.js before the call is made — a caller passing an invalid
// intent gets a clear thrown error immediately, not a wasted Claude call.
// `usageContext` ({ projectId, generationId, userId, action, attempt,
// retryReason }, all optional) — this function has no projectId/
// generationId of its own, only what its caller (generateSite.js) passes
// through. `action` defaults to 'new_site' (this call's only real caller
// today) but stays overridable, same reasoning as every other usageContext
// parameter in this pipeline.
export async function compileUserData(rawMarkdown, intent, usageContext = {}) {
  const { ok, errors } = validateIntent(intent);
  if (!ok) {
    throw new Error(`compileUserData: invalid intent — ${errors.join('; ')}`);
  }

  const stream = anthropic.messages.stream({
    model: config.models.data,
    max_tokens: 8192,
    messages: [{ role: 'user', content: buildPrompt(rawMarkdown, intent) }],
  });

  let fullText = '';
  stream.on('text', (chunk) => {
    fullText += chunk;
  });

  let finalMessage;
  try {
    finalMessage = await stream.finalMessage();
  } catch (err) {
    recordUsage({ ...usageContext, action: usageContext.action || 'new_site', step: 'company_data', provider: 'anthropic', model: config.models.data, meta: { error: err.message } });
    throw err;
  }
  const u = finalMessage?.usage || {};
  recordUsage({
    ...usageContext,
    action: usageContext.action || 'new_site',
    step: 'company_data',
    provider: 'anthropic',
    model: config.models.data,
    inputTokens: u.input_tokens ?? null,
    outputTokens: u.output_tokens ?? null,
    cacheWriteTokens: u.cache_creation_input_tokens ?? null,
    cacheReadTokens: u.cache_read_input_tokens ?? null,
  });

  const stripped = fullText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

  let parsed;
  try {
    parsed = JSON.parse(stripped);
  } catch (err) {
    throw new Error(`compileUserData: Claude response was not valid JSON: ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('compileUserData: Claude response was valid JSON but not an object');
  }

  // intent is set here, from the caller's own validated value — never
  // trusted from the model's echo of it, same "don't trust the LLM to
  // accurately round-trip structured input" principle this codebase already
  // applies elsewhere (e.g. PROJECT_ID is computed in code, never asked of
  // Claude).
  parsed.intent = intent;

  return parsed;
}
