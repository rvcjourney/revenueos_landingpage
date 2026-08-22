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

Intent (how this site is meant to be used — context only, do not treat as a fact to verify against the raw input): preset="${intent.preset}"${intent.freeText ? `, freeText="${intent.freeText}"` : ''}

Raw company information:
${rawMarkdown || '(none provided)'}`;
}

// rawMarkdown: the user's free-text company description (whatever
// run-crawl.js read from runs/<name>/user-data.md — crawl facts are the
// caller's concern to fold in if it wants them, this function only compiles
// what it's handed). intent: { preset, freeText }, validated against
// intentSchema.js before the call is made — a caller passing an invalid
// intent gets a clear thrown error immediately, not a wasted Claude call.
export async function compileUserData(rawMarkdown, intent) {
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
  await stream.finalMessage();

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
