import Anthropic from '@anthropic-ai/sdk';

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const LOG = '[pseo:content-writer]';
const MAX_TOKENS = 4000; // one section/FAQ-answer/answer-first block per call — plenty of headroom
const SECTION_RETRIES = 1; // "retry once, then degrade" per CLAUDE.md §14 — an error marker for a section, but a dropped item for FAQ (see the FAQ loop below)

// Word-budget control — confirmed in real testing the writer overshoots
// badly (~6,300 words) against a fixed word target without an explicit
// per-call length instruction; qualitative guidance alone wasn't enough.
// The target itself is now page-type-driven (a pillar guide and a
// comparison page warrant very different lengths), used to compute a live,
// shrinking per-section budget as the loop below actually writes content —
// not just a static pre-plan that ignores real overshoot.
const ANSWER_FIRST_WORD_BUDGET = 150; // matches the existing "~150 words" instruction already given to that block
const MIN_SECTION_WORD_BUDGET = 60; // floor so a many-section page never gets an unusably tiny instruction

// Absolute backstop, independent of pageType — even a pillar/guide page
// (the longest category below) must never be budgeted past this. Applied
// as a second, tighter ceiling on the remaining-budget math in the loop
// below, alongside the page-type target.
const MAX_TOTAL_WORDS = 3200;

// Matched by substring against the blueprint's pageType (Claude's own
// free-text wording from step 3, not a strict enum) — first match wins.
// Unmatched/unknown page types fall back to DEFAULT_RANGE, the same
// 1,500-2,000 range this used to be fixed at for every page.
const PAGE_TYPE_RANGES = [
  { pattern: /landing|pillar|guide/i, min: 2000, max: 3000 },
  { pattern: /article|blog/i, min: 1200, max: 1800 },
  { pattern: /comparison/i, min: 1000, max: 1500 },
];
const DEFAULT_RANGE = { min: 1500, max: 2000 };

function pickTargetRange(pageType) {
  if (typeof pageType === 'string') {
    const match = PAGE_TYPE_RANGES.find((r) => r.pattern.test(pageType));
    if (match) return { min: match.min, max: match.max };
  }
  return DEFAULT_RANGE;
}
// H2s are the page's main sections (the bulk of the substantive content);
// H1 is just the hero heading area (most of the "opening" content already
// lives in the separate answer-first block, so it needs little of its own);
// H3s are sub-points nested under an H2 (minor by definition). Heading level
// is the only "how important is this section" signal the blueprint actually
// gives us, so it's the weighting proxy.
const SECTION_LEVEL_WEIGHT = { h1: 0.6, h2: 1.3, h3: 0.8 };

function levelWeight(level) {
  return SECTION_LEVEL_WEIGHT[level] || 1;
}

// Strips an accidental ``` or ```html/```json fence — same defensive
// pattern as plannerAgent.js/readSite.js/pagePlanner.js.
function stripCodeFence(text) {
  return text
    .trim()
    .replace(/^```(?:html|json)?\s*/i, '')
    .replace(/```\s*$/, '')
    .trim();
}

async function streamClaudeText(prompt) {
  let fullText = '';
  const stream = await anthropic.messages.stream({
    model: 'claude-sonnet-4-6',
    max_tokens: MAX_TOKENS,
    messages: [{ role: 'user', content: prompt }],
  });
  for await (const event of stream) {
    if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
      fullText += event.delta.text;
    }
  }
  return fullText;
}

// One retry, never throws — the caller decides what to do with a failure
// (an error marker + continue, per this step's resilience requirement,
// unlike pagePlanner.js which deliberately throws on a bad blueprint).
async function callWithRetry(label, fn) {
  for (let attempt = 0; attempt <= SECTION_RETRIES; attempt++) {
    try {
      if (attempt > 0) console.log(`${LOG} retrying ${label} (attempt ${attempt + 1}/${SECTION_RETRIES + 1})`);
      const text = await fn();
      return { text, error: null };
    } catch (err) {
      const willRetry = attempt < SECTION_RETRIES;
      console.error(`${LOG} ${label} failed${willRetry ? ' — will retry' : ' — giving up after retry'}:`, err);
      if (!willRetry) return { text: null, error: err.message };
    }
  }
}

function countWords(html) {
  if (!html) return 0;
  return html
    .replace(/<[^>]+>/g, ' ')
    .split(/\s+/)
    .filter(Boolean).length;
}

function extractStatMarkers(html) {
  if (!html) return [];
  return [...html.matchAll(/\[STAT:\s*([^\]]+)\]/g)].map((m) => m[1].trim());
}

// Every real, known route on this site — "/" (the homepage) plus whatever
// siteProfile.existingPages lists. The single source of truth both
// validInternalLinks() and normalizeActionPath() check against, so a link
// can never be "valid" in one place and "invalid" in the other.
function buildValidPathSet(siteProfile) {
  return new Set(['/', ...(Array.isArray(siteProfile?.existingPages) ? siteProfile.existingPages.map((p) => p.path) : [])]);
}

// Defensive use of siteProfile: blueprint.internalLinks was resolved against
// siteProfile.existingPages back in step 3 (pagePlanner.js), but time may
// have passed since — re-validate here rather than trusting a link is still
// real, same "don't trust a prior step's output blindly" principle as this
// codebase's other pipeline gates (e.g. github_sync's commit poll).
function validInternalLinks(blueprintLinks, validPaths) {
  const links = Array.isArray(blueprintLinks) ? blueprintLinks : [];
  const valid = links.filter((l) => validPaths.has(l?.toPath));
  if (valid.length < links.length) {
    console.log(`${LOG} dropped ${links.length - valid.length} internal link(s) no longer present in the site profile`);
  }
  return valid;
}

// pagePlanner.js's blueprint.cta.primaryAction is an unconstrained free-text
// string — confirmed in testing it can come back as a real route, a button
// label, or a page anchor like "#contact" that doesn't correspond to any
// actual route. Internal links must always be real /-prefixed route paths,
// never anchors, so anything not found in validPaths falls back to the
// homepage rather than being passed through as-is.
function normalizeActionPath(rawPath, validPaths) {
  if (typeof rawPath === 'string' && validPaths.has(rawPath)) return rawPath;
  if (rawPath) console.log(`${LOG} CTA primaryAction "${rawPath}" is not a real route — falling back to "/"`);
  return '/';
}

// Shared by both buildSectionPrompt() and buildFaqAnswerPrompt() — same
// real-links-only, no-anchors instruction either way.
function formatInternalLinksBlock(internalLinks) {
  return internalLinks.length
    ? internalLinks.map((l) => `- ${l.toPath} — suggested anchor text: "${l.anchorText}"${l.rationale ? ` (${l.rationale})` : ''}`).join('\n')
    : 'None available for this page.';
}

function buildAnswerFirstPrompt({ blueprint, companyData }) {
  return `You are writing the opening "answer-first" block for a web page targeting the keyword "${blueprint?.primaryKeyword || 'Not specified'}".

Page type: ${blueprint?.pageType || 'Not specified'}
Meta title: ${blueprint?.metaTitle || 'Not specified'}

Guidance for what this opening should say (from the page's blueprint):
${blueprint?.answerFirst || 'Directly and conversationally answer the likely search intent behind this keyword in the opening.'}

Company data (never invent facts beyond this):
${companyData || 'None provided'}

Write a direct, conversational answer to the keyword's search intent, appropriate as the very first content on the page. Target approximately ${ANSWER_FIRST_WORD_BUDGET} words — do not significantly exceed this. As semantic HTML (one or two <p> tags only — no heading tag, no <html>/<body>, no markdown code fences, no commentary before/after).

If a statistic would strengthen this opening, NEVER invent a specific number or source — use neutral attributive phrasing (e.g. "according to industry research") and insert a literal inline marker in this exact format: [STAT: <describe precisely what statistic is needed here>].

Output ONLY the HTML.`;
}

function buildSectionPrompt({ section, blueprint, companyData, internalLinks, priorSummary, wordBudget, targetRange }) {
  const keyPointsBlock =
    Array.isArray(section?.keyPoints) && section.keyPoints.length
      ? section.keyPoints.map((k) => `- ${k}`).join('\n')
      : 'None specified.';

  const internalLinksBlock = formatInternalLinksBlock(internalLinks);

  return `You are writing ONE section of a web page's body content. Write only this section's inner HTML — no <h1>/<h2>/<h3> heading tag (the heading is rendered separately), no <html>/<body>/<head>, no JSX, no markdown code fences. Semantic HTML only: <p>, <ul>/<ol>/<li>, <strong>, <em>, etc.

Length budget for THIS section: approximately ${wordBudget} words. This is a real constraint, not a suggestion — this ${blueprint?.pageType || 'page'} is targeting a ${targetRange.min}-${targetRange.max} word total (hard ceiling: ${targetRange.ceiling} words — never exceed this regardless of page type), and every section running long is exactly why past pages have overshot badly (one recent page came in at ~6,300 words against a much smaller target). Stay close to this section's budget; do not pad with restated points or filler.

Page context:
- Page type: ${blueprint?.pageType || 'Not specified'}
- Meta title: ${blueprint?.metaTitle || 'Not specified'}
- Primary keyword: ${blueprint?.primaryKeyword || 'Not specified'}
- Secondary keywords: ${(blueprint?.secondaryKeywords || []).join(', ') || 'None'}
- Answer-first opening (already written, appears before every section including this one): ${blueprint?.answerFirst || 'Not provided'}

Company data (never invent facts beyond this):
${companyData || 'None provided'}

Sections already written before this one — do not repeat their content, build on them, and keep the page flowing coherently as one piece:
${priorSummary || 'This is the first section after the answer-first opening.'}

This section to write:
- Heading: "${section?.heading}" (level: ${section?.level})
- Purpose: ${section?.purpose || 'Not specified'}
- Key points to cover:
${keyPointsBlock}
- Data/example requirement: ${section?.dataOrExample || 'None specified for this section.'}

Available internal links (use naturally within this section's prose ONLY if genuinely relevant here, as <a href="toPath">anchor text</a> — never invent a path not in this list):
${internalLinksBlock}

Rules:
- Keep paragraphs short (2-4 sentences). Use bullet/numbered lists where the key points above are naturally list-like.
- Weave in the primary/secondary keywords naturally — never keyword-stuff.
- If the data/example requirement calls for a statistic, NEVER invent a specific number, percentage, or source URL/citation. Use neutral attributive phrasing (e.g. "according to industry research," "studies of B2B buyers suggest") and insert a literal inline marker in this exact format: [STAT: <describe precisely what statistic/data point is needed here>] — a later step will source and replace it. Do not fabricate a precise figure under any circumstances.
- If the data/example requirement calls for a real example or case study and the company data above doesn't supply one, describe the KIND of example that belongs here rather than inventing a specific fabricated client, project, or result.
- Output ONLY this section's inner HTML — no prose commentary, no code fences, no heading tag.`;
}

// One question per call, plain HTML out — deliberately NOT a batched JSON
// array anymore. Confirmed in real testing: a single batched call returning
// a JSON array of all answers is a genuine fragility source (one malformed
// array — "Expected ',' or ']' after array element" — poisoned every answer
// with the same error string, which then also leaked into the FAQPage
// JSON-LD, i.e. a page that would have shipped broken). Per-question plain
// text has no array-level JSON to break in the first place, and matches the
// same reliable pattern already used for section bodies and the
// answer-first block (stripCodeFence(), no JSON.parse at all).
function buildFaqAnswerPrompt({ faqItem, blueprint, companyData, internalLinks }) {
  const internalLinksBlock = formatInternalLinksBlock(internalLinks);
  return `You are writing the answer to ONE frequently-asked question for a web page about "${blueprint?.primaryKeyword || blueprint?.metaTitle || 'this topic'}".

Company data (never invent facts beyond this):
${companyData || 'None provided'}

Question: ${faqItem?.question}
Guidance: ${faqItem?.answerGuidance || 'Answer directly and concisely.'}

Write a concise, 2-3 sentence answer as semantic HTML (a single <p>, or a short <ul> if genuinely list-like) — snippet/voice-answer friendly, answering the question directly in the first sentence. Never invent a specific statistic/figure/source URL — use neutral attributive phrasing and an inline [STAT: <what's needed>] marker if a stat is genuinely needed (same rule as the rest of the page).

Available internal links (use naturally ONLY if genuinely relevant to this specific answer, as <a href="toPath">anchor text</a> — always a real, "/"-prefixed route path from this list, NEVER a page anchor like "#contact" and never an invented path):
${internalLinksBlock}

Output ONLY the HTML for this answer — no prose commentary, no code fences, no JSON, no restating the question.`;
}

// Turns a page blueprint (step 3) into full page content, section by
// section — step 4 of the page-generation pipeline (CLAUDE.md §14). Each
// outline section, each FAQ answer, and the answer-first block are all
// their own streaming Claude call (never a plain messages.create(), same
// confirmed-necessary reason as plannerAgent.js/pagePlanner.js) so a long
// overall run never looks hung and one bad piece can't take down the whole
// page. Never throws, and never writes an error string into content either
// (confirmed in real testing that a batched-FAQ parse failure did exactly
// that, leaking into the FAQPage JSON-LD too): a section or the
// answer-first block retries once and then degrades to an inline error
// marker for just that piece; a FAQ answer retries once and then is
// dropped entirely rather than degraded, since a missing FAQ item is
// harmless but a visibly broken one (in prose AND structured data) isn't.
export async function writePageContent({ blueprint, companyData, siteProfile }) {
  console.log(`${LOG} starting — pageType="${blueprint?.pageType}" primaryKeyword="${blueprint?.primaryKeyword}"`);

  const { min: targetMin, max: targetMax } = pickTargetRange(blueprint?.pageType);
  const targetWords = Math.round((targetMin + targetMax) / 2);
  const targetRange = { min: targetMin, max: targetMax, ceiling: MAX_TOTAL_WORDS };
  console.log(`${LOG} pageType=${blueprint?.pageType || 'unknown'} targetRange=${targetMin}-${targetMax} ceiling=${MAX_TOTAL_WORDS}`);

  const validPaths = buildValidPathSet(siteProfile);
  const internalLinks = validInternalLinks(blueprint?.internalLinks, validPaths);

  console.log(`${LOG} writing answer-first block`);
  const answerFirstAttempt = await callWithRetry('answer-first block', () =>
    streamClaudeText(buildAnswerFirstPrompt({ blueprint, companyData }))
  );
  const answerFirst = answerFirstAttempt.error
    ? `<p><em>[Answer-first generation failed: ${answerFirstAttempt.error}]</em></p>`
    : stripCodeFence(answerFirstAttempt.text);
  console.log(`${LOG} answer-first block ${answerFirstAttempt.error ? 'FAILED' : 'done'}`);

  const outline = Array.isArray(blueprint?.outline) ? blueprint.outline : [];
  const sections = [];
  const priorSummaryLines = [];
  // Tracks ACTUAL words written so far (not a static pre-plan) so each
  // section's budget adapts to real overshoot/undershoot from the ones
  // before it, rather than every section getting the same fixed number
  // regardless of how earlier sections actually turned out.
  let wordsUsedSoFar = countWords(answerFirst);

  for (let i = 0; i < outline.length; i++) {
    const section = outline[i];
    const remainingSections = outline.slice(i);
    const remainingWeight = remainingSections.reduce((sum, s) => sum + levelWeight(s.level), 0);
    // Bounded by whichever is tighter: the chosen page-type target, or the
    // absolute MAX_TOTAL_WORDS ceiling. Normally the target binds; once
    // actual overshoot pushes wordsUsedSoFar close to the ceiling, the
    // ceiling takes over and squeezes remaining sections harder than the
    // target alone would have.
    const remainingToTarget = Math.max(targetWords - wordsUsedSoFar, 0);
    const remainingToCeiling = Math.max(MAX_TOTAL_WORDS - wordsUsedSoFar, 0);
    const remainingBudget = Math.min(remainingToTarget, remainingToCeiling);
    const ceilingBound = remainingToCeiling < remainingToTarget;
    const wordBudget = Math.max(
      Math.round((remainingWeight > 0 ? remainingBudget / remainingWeight : remainingBudget) * levelWeight(section.level)),
      MIN_SECTION_WORD_BUDGET
    );

    console.log(
      `${LOG} writing section ${i + 1}/${outline.length}: "${section?.heading}" (budget ~${wordBudget} words${ceilingBound ? ', ceiling-bound' : ''})`
    );
    const attempt = await callWithRetry(`section "${section?.heading}"`, () =>
      streamClaudeText(
        buildSectionPrompt({ section, blueprint, companyData, internalLinks, priorSummary: priorSummaryLines.join('\n'), wordBudget, targetRange })
      )
    );

    const bodyHtml = attempt.error
      ? `<p><em>[Content generation failed for this section: ${attempt.error} — please regenerate.]</em></p>`
      : stripCodeFence(attempt.text);
    console.log(
      attempt.error
        ? `${LOG} section ${i + 1}/${outline.length} "${section?.heading}" FAILED after retry: ${attempt.error}`
        : `${LOG} section ${i + 1}/${outline.length} "${section?.heading}" done — ${bodyHtml.length} chars`
    );

    sections.push({ heading: section?.heading, level: section?.level, bodyHtml });
    priorSummaryLines.push(`- ${section?.heading} (${section?.level}): ${section?.purpose || 'no purpose specified'}`);
    wordsUsedSoFar += countWords(bodyHtml);
  }

  const faqItems = Array.isArray(blueprint?.faq) ? blueprint.faq : [];
  const faq = [];
  if (faqItems.length) {
    console.log(`${LOG} writing FAQ section — ${faqItems.length} questions, one call per question`);
    for (let i = 0; i < faqItems.length; i++) {
      const faqItem = faqItems[i];
      console.log(`${LOG} writing FAQ answer ${i + 1}/${faqItems.length}: "${faqItem?.question}"`);
      const attempt = await callWithRetry(`FAQ answer "${faqItem?.question}"`, () =>
        streamClaudeText(buildFaqAnswerPrompt({ faqItem, blueprint, companyData, internalLinks }))
      );
      if (attempt.error) {
        // Never write a generation-error string into content — it would
        // land in both the rendered FAQ AND the FAQPage JSON-LD (confirmed
        // this exact failure mode shipped broken in real testing). A page
        // with fewer good FAQs beats one with visible error strings in it,
        // so this question is dropped entirely rather than degraded.
        console.error(`${LOG} FAQ answer ${i + 1}/${faqItems.length} FAILED after retry — dropping this question: ${attempt.error}`);
        continue;
      }
      faq.push({ question: faqItem?.question, answerHtml: stripCodeFence(attempt.text) });
    }
    console.log(`${LOG} FAQ section done — ${faq.length}/${faqItems.length} answers generated`);
  } else {
    console.log(`${LOG} no FAQ items in blueprint — skipping FAQ generation`);
  }

  // Meta/CTA carried through from the blueprint unchanged (just reshaped to
  // the output field names/HTML wrapping below) — no Claude call needed for
  // either, per the task spec.
  const meta = {
    title: blueprint?.metaTitle || null,
    description: blueprint?.metaDescription || null,
    primaryKeyword: blueprint?.primaryKeyword || null,
    secondaryKeywords: Array.isArray(blueprint?.secondaryKeywords) ? blueprint.secondaryKeywords : [],
  };
  const cta = {
    headline: blueprint?.cta?.headline || null,
    bodyHtml: blueprint?.cta?.body ? `<p>${blueprint.cta.body}</p>` : null,
    primaryActionPath: normalizeActionPath(blueprint?.cta?.primaryAction, validPaths),
    downloadOffer: blueprint?.cta?.downloadOffer || null,
  };

  const allHtml = [answerFirst, ...sections.map((s) => s.bodyHtml), ...faq.map((f) => f.answerHtml)];
  const statMarkers = allHtml.flatMap(extractStatMarkers);
  const wordCountEstimate = allHtml.reduce((sum, html) => sum + countWords(html), 0);

  const result = { meta, answerFirst, sections, faq, cta, internalLinks, statMarkers, wordCountEstimate };
  console.log(
    `${LOG} done — sections=${sections.length} faq=${faq.length} statMarkers=${statMarkers.length} wordCountEstimate=${wordCountEstimate}`
  );
  return result;
}
