// Stage 3 of the new generation pipeline — writes the actual COPY for one
// page from a plan section list (plannerAgent.js's output), then checks its
// own work on two axes (grounding, richness). Two separate concerns, two
// separate exported functions, each ONE streaming Claude call — NOT
// anthropic.messages.create() — same established, previously-confirmed
// lesson dataAgent.js/plannerAgent.js already follow: a plain non-streaming
// call hangs once the response gets long enough.

import Anthropic from '@anthropic-ai/sdk';
import { recordUsage } from '../lib/usage.js';

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// ==== writePageContent ====

const CONTENT_SYSTEM_PROMPT = `You are the content-writing stage of an automated website generation pipeline. Your job is to write the actual COPY for ONE page — real sentences and lists a visitor will read — not code, not layout, not design decisions.

Follow these rules exactly — they are non-negotiable:

1. GROUNDING: write ONLY from the COMPANY DATA facts you are given for anything substantive — positioning, services, differentiators, pain points, target customers. Never invent a statistic, a client name, a testimonial, an award, a certification, or a track-record number that is not explicitly present in COMPANY DATA. If you need a number or claim to make a sentence sound complete and COMPANY DATA doesn't have one, write the sentence without it instead of inventing one.

2. OMISSION RULE: each section in PAGE PLAN below lists its own "sourceFacts" — the COMPANY DATA fields it should be written from. If a section's sourceFacts array is EMPTY and the section's type or purpose is about proof, testimonials, track record, credentials, awards, or case studies, you MUST omit it entirely: set "omitted": true and leave "heading" and "body" as empty strings, "items" as an empty array, and "cta" as null. Do not write a placeholder, an apology, or a "coming soon" sentence in its place — an omitted section renders nothing at all.

3. CONTACT AND BRAND EXCEPTION: RESOLVED CONTACT and RESOLVED BRAND below are NOT subject to rule 1 — they were already resolved from real, verified sources outside COMPANY DATA, and are always allowed to appear even when COMPANY DATA itself is empty or thin. A "contact-details" (or similarly contact-focused) section must ALWAYS render using RESOLVED CONTACT's actual values — never omit it under rule 2, and never invent contact information beyond what RESOLVED CONTACT provides.

4. RICHNESS: write with real depth and specificity — buyer-relevant detail, not filler, not vague reassurance. Never use these stock corporate words: leverage, seamless, empower, unlock, robust, actionable, solutions, cutting-edge. Never use an em dash (—) anywhere in written copy — use a period, comma, or parenthesis instead.

5. TONE: match TONE WANTED below if one is given. If none is given, write professional, direct, and credible copy, confident without being salesy.

6. SITE COHERENCE: use SHARED CONTEXT below (the site's established name, tagline, and key phrases from earlier pages, if any) so this page reads as part of the same site, not a disconnected one-off. Do not contradict or rename anything SHARED CONTEXT already established.

Write the sections for THIS page in the exact order given in PAGE PLAN, honoring each section's own "purpose" and "sourceFacts" — one output entry per plan section, same "id" and "type", never added, removed, dropped, or reordered (an intentionally omitted section per rule 2 still gets its own entry, with "omitted": true).

Output STRICT JSON only — no prose, no markdown code fence, no commentary before or after it — matching exactly this shape:
{
  "slug": "",
  "title": "",
  "metaDescription": "",
  "sections": [
    {
      "id": "",
      "type": "",
      "heading": "",
      "body": "",
      "items": [],
      "cta": { "label": "", "action": "contact" },
      "omitted": false
    }
  ]
}

Field notes: "body" is the section's written copy and may be multiple paragraphs (use \\n\\n between paragraphs). "items" is for sections that are lists, cards, or grids — an array of { "title": "", "text": "" } entries, one per list item/card; leave it as an empty array for a section that's just a heading and body. "cta" is only for a section whose purpose is specifically to drive an action (a cta-band, contact-form, or similarly conversion-focused section) — use PRIMARY CTA as a sensible default label/action when a section clearly needs one but nothing more specific fits; otherwise "cta" is null.`;

function buildContentUserMessage({ page, companyData, plan, sharedContext, revisionNotes }) {
  let message = `PAGE PLAN (this page only):
${JSON.stringify(page, null, 2)}

SITE NAME: ${plan?.siteName || ''}
PRIMARY CTA (site-wide default): ${JSON.stringify(plan?.primaryCTA || {})}

COMPANY DATA (the only source of truth for substantive content — see rule 1):
${JSON.stringify(companyData, null, 2)}

TONE WANTED: ${companyData?.toneWanted || '(none specified — default per rule 5)'}

RESOLVED CONTACT (real, verified — always allowed, see rule 3):
${JSON.stringify(plan?.contact || {}, null, 2)}

RESOLVED BRAND (real, verified — for reference only, not copy content):
${JSON.stringify(plan?.brand || {}, null, 2)}

SHARED CONTEXT (established by earlier pages on this same site, if any — see rule 6):
${sharedContext ? JSON.stringify(sharedContext, null, 2) : '(none yet — this is likely the first page written, e.g. Home)'}

Write this page's content now, following the rules and output shape defined in the system prompt.`;

  if (revisionNotes) {
    message += `\n\nREVISION NOTES FROM QUALITY CONTROL (this is a re-write of a page that already failed review — address every note below while still following every rule above):
${revisionNotes}`;
  }

  return message;
}

// { page, companyData, plan, sharedContext, config, revisionNotes? } —
// revisionNotes is optional, passed by run-content.js on the one allowed
// re-write after a "revise" verdict from validatePageContent() below.
export async function writePageContent({ page, companyData, plan, sharedContext, config, revisionNotes, usageContext = {} }) {
  if (!config?.models?.content) {
    throw new Error('writePageContent: config.models.content is not set');
  }
  if (!page || typeof page !== 'object') {
    throw new Error('writePageContent: page is required');
  }

  const stream = anthropic.messages.stream({
    model: config.models.content,
    max_tokens: 8192,
    system: CONTENT_SYSTEM_PROMPT,
    messages: [{ role: 'user', content: buildContentUserMessage({ page, companyData, plan, sharedContext, revisionNotes }) }],
  });

  let fullText = '';
  stream.on('text', (chunk) => {
    fullText += chunk;
  });

  let finalMessage;
  try {
    finalMessage = await stream.finalMessage();
  } catch (err) {
    recordUsage({ ...usageContext, action: usageContext.action || 'new_site', step: 'page_content', provider: 'anthropic', model: config.models.content, meta: { error: err.message } });
    throw err;
  }
  const u = finalMessage?.usage || {};
  recordUsage({
    ...usageContext,
    action: usageContext.action || 'new_site',
    step: 'page_content',
    provider: 'anthropic',
    model: config.models.content,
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
    throw new Error(`writePageContent: Claude response was not valid JSON: ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('writePageContent: Claude response was valid JSON but not an object');
  }
  if (!Array.isArray(parsed.sections)) {
    throw new Error('writePageContent: Claude response is missing a "sections" array');
  }

  // slug is set here, from the plan's own value — never trusted from the
  // model's echo of it, same "don't trust the LLM to round-trip structured
  // input" principle dataAgent.js/plannerAgent.js already apply elsewhere.
  parsed.slug = page.slug;

  return parsed;
}

// ==== validatePageContent ====

const VALIDATE_SYSTEM_PROMPT = `You are the quality-control stage of an automated website generation pipeline. You review ONE already-written page against the company's real facts and a richness bar. You report findings only — you never rewrite anything yourself.

Check exactly two axes:

1. GROUNDING (strict): read every sentence of the page's written copy and flag ANYTHING that asserts a number, statistic, client name, named result, credential, certification, or award that is NOT explicitly present in COMPANY DATA below. RESOLVED CONTACT and RESOLVED BRAND below (email, phone, address, social links, colors, logo) are EXEMPT from this check — they come from a separately verified source, not COMPANY DATA, and must never be flagged as invented. A vague, unquantified claim ("many exporters struggle with...") is NOT a grounding violation; a specific invented number, name, or credential ("we've helped 200+ exporters", "as trusted by Tata Motors", "ISO 9001 certified") that COMPANY DATA does not contain IS a violation.

2. RICHNESS: flag any section that reads as thin, generic, vague, or padded with filler rather than genuinely specific to this business. Also flag any use of these stock corporate words: leverage, seamless, empower, unlock, robust, actionable, solutions, cutting-edge, and any use of an em dash (—) anywhere in the copy. A section correctly marked "omitted": true is never a richness violation — an intentionally empty section is not the same as a thin one.

Output STRICT JSON only — no prose, no markdown code fence, no commentary before or after it — matching exactly this shape:
{
  "grounding": { "pass": true, "violations": [] },
  "richness": { "pass": true, "weakSections": [] },
  "verdict": "pass",
  "notes": ""
}

Field notes: "violations" is an array of short strings, each naming the specific invented claim and which section id it appears in (e.g. "home-hero: claims '200+ exporters served', not present in COMPANY DATA"). "weakSections" is an array of short strings naming the section id and why it's weak (e.g. "services-intro: generic, no specific detail from COMPANY DATA; uses the word 'seamless'"). "verdict" must be exactly "pass" when BOTH grounding.pass and richness.pass are true, or exactly "revise" otherwise. "notes" is one short sentence summarizing what needs to change; leave it an empty string when verdict is "pass".`;

function buildValidateUserMessage({ pageContent, companyData, plan }) {
  return `WRITTEN PAGE CONTENT (to review):
${JSON.stringify(pageContent, null, 2)}

COMPANY DATA (the ground truth for grounding checks — see rule 1):
${JSON.stringify(companyData, null, 2)}

RESOLVED CONTACT (exempt from grounding — see rule 1):
${JSON.stringify(plan?.contact || {}, null, 2)}

RESOLVED BRAND (exempt from grounding — see rule 1):
${JSON.stringify(plan?.brand || {}, null, 2)}

Review this page now, following the rules and output shape defined in the system prompt.`;
}

const VALID_VERDICTS = new Set(['pass', 'revise']);

// { pageContent, companyData, plan, config }. Deliberately throws on a
// malformed response rather than degrading to a default pass/revise — this
// is a QC gate run-content.js's re-write decision depends on directly;
// silently treating a broken validator response as "pass" would defeat the
// entire point of validating, same "throw on a bad structural output"
// convention plannerAgent.js's planSite() already applies.
export async function validatePageContent({ pageContent, companyData, plan, config, usageContext = {} }) {
  if (!config?.models?.content) {
    throw new Error('validatePageContent: config.models.content is not set');
  }
  if (!pageContent || typeof pageContent !== 'object') {
    throw new Error('validatePageContent: pageContent is required');
  }

  const stream = anthropic.messages.stream({
    model: config.models.content,
    max_tokens: 4096,
    system: VALIDATE_SYSTEM_PROMPT,
    messages: [{ role: 'user', content: buildValidateUserMessage({ pageContent, companyData, plan }) }],
  });

  let fullText = '';
  stream.on('text', (chunk) => {
    fullText += chunk;
  });

  let finalMessage;
  try {
    finalMessage = await stream.finalMessage();
  } catch (err) {
    recordUsage({ ...usageContext, action: usageContext.action || 'new_site', step: 'content_validation', provider: 'anthropic', model: config.models.content, meta: { error: err.message } });
    throw err;
  }
  const u = finalMessage?.usage || {};
  recordUsage({
    ...usageContext,
    action: usageContext.action || 'new_site',
    step: 'content_validation',
    provider: 'anthropic',
    model: config.models.content,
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
    throw new Error(`validatePageContent: Claude response was not valid JSON: ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('validatePageContent: Claude response was valid JSON but not an object');
  }
  if (!parsed.grounding || !parsed.richness || !VALID_VERDICTS.has(parsed.verdict)) {
    throw new Error('validatePageContent: Claude response is missing grounding/richness/a valid verdict');
  }

  return parsed;
}
