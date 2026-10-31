import Anthropic from '@anthropic-ai/sdk';
import { recordUsage } from '../lib/usage.js';

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const LOG = '[pseo:page-planner]';

function formatExistingPages(existingPages) {
  if (!Array.isArray(existingPages) || !existingPages.length) {
    return 'None found — treat "/" (homepage) as the only guaranteed internal link target.';
  }
  return existingPages.map((p) => `- ${p.path} — "${p.title}"`).join('\n');
}

function formatCompetitorInsights(competitorInsights) {
  if (!competitorInsights) {
    return 'No competitor research available for this keyword.';
  }
  const organic = Array.isArray(competitorInsights.topOrganic) ? competitorInsights.topOrganic : [];
  const paa = Array.isArray(competitorInsights.peopleAlsoAsk) ? competitorInsights.peopleAlsoAsk : [];
  const featured = competitorInsights.featuredSnippet;

  const organicBlock = organic.length
    ? organic
        .map((r) => `- [${r?.position ?? '?'}] "${r?.title || 'Untitled'}" — ${r?.snippet || 'no snippet'} (${r?.link || 'no link'})`)
        .join('\n')
    : 'No organic results captured.';

  const paaBlock = paa.length
    ? paa.map((q) => `- ${q?.question || 'Untitled question'}${q?.snippet ? ` — ${q.snippet}` : ''}`).join('\n')
    : 'None captured.';

  const featuredBlock = featured
    ? `Type: ${featured.type || 'unknown'}\nTitle: ${featured.title || 'none'}\nAnswer: ${featured.answer || 'none'}`
    : 'No featured snippet currently showing for this keyword.';

  return `Top currently-ranking organic results:\n${organicBlock}\n\nPeople Also Ask questions Google is already showing:\n${paaBlock}\n\nCurrent featured snippet:\n${featuredBlock}`;
}

// Bakes the full PSEO content spec in as explicit, numbered requirements the
// blueprint must satisfy — this is a spec Claude has to be held to, not a
// vague vibe, since a later step writes real page content straight from
// this blueprint's structure with no human review in between.
function buildPagePlannerPrompt({ entry, companyData, siteProfile, competitorInsights }) {
  return `You are a senior SEO/content strategist producing a detailed page BLUEPRINT — not the final written content — for one page in a company's programmatic SEO (PSEO) campaign. A later step will write the actual page content directly from this blueprint, so be specific and directive, not vague.

Target keyword: ${entry?.keyword || 'Not provided'}
Topic/angle: ${entry?.topic || 'Not provided'}
Page type: ${entry?.page_type || 'Not provided'}
Planner's SEO notes: ${entry?.seo_notes || 'None'}
Planner's GEO notes: ${entry?.geo_notes || 'None'}
Planner's AEO notes: ${entry?.aeo_notes || 'None'}

Company data:
${companyData || 'None provided'}

Existing pages on this site (for internal linking — link to these where relevant, plus always consider "/" the homepage):
${formatExistingPages(siteProfile?.existingPages)}

Competitor research for this keyword:
${formatCompetitorInsights(competitorInsights)}

Your task: produce a page blueprint that satisfies ALL of the following requirements:
1. Answer-first: "answerFirst" must be a direct, conversational answer to the keyword's search intent, written as it should appear within the first ~150 words of the page.
2. Target total length 1,500-2,000 words for the finished page — size the outline's sections so a writer following it lands in that range. This is a real constraint the next step will hold to, not a suggestion.
3. Consistent heading structure: exactly one H1 (the page's main heading), then H2 sections, with H3s nested under an H2 where a section needs sub-points. Every outline entry's "level" must be "h1", "h2", or "h3".
4. Explicitly mark where the page needs a statistic/data point or a real example/case study, via "dataOrExample" on the relevant outline entries — don't leave this implicit or skip it.
5. Identify one primaryKeyword and a short list of secondaryKeywords, and make sure outline entries' keyPoints show where they're used naturally (never keyword-stuffed).
6. Include a dedicated FAQ section: use the competitor "People Also Ask" questions above where they genuinely fit this page's topic, plus add your own where there's a real gap in what's already being asked — each with answerGuidance (guidance for the next step to write from, not a full written answer).
7. A strong CTA tied to the company's ACTUAL offer from the company data above — never invent an offer. Must include a download option (a guide, checklist, spec sheet, template, or whatever's plausible given the company data) alongside the primary action.
8. Internal links: point at specific existing pages from the list above where genuinely relevant, plus the homepage — each with real anchor text and a one-line rationale. Never invent a page path that isn't in the list above or "/".
9. External citations: for every claim in the outline that needs outside support to be credible/citable (this is for GEO — being cited by AI answer engines), note what kind of source would back it (e.g. "industry report", "government statistics", "peer-reviewed study") — a source TYPE, never a fabricated specific URL, publication, or study.
10. A keyword-rich metaTitle and metaDescription.
11. Use the competitor research above to find gaps or angles the current top-ranking pages are missing, so this page is built to beat them, not just match them — note that reasoning briefly in whichever outline entry's "purpose" it applies to.

Style rule for every text field in this blueprint (answerFirst, metaTitle, metaDescription, cta.headline, cta.body, and every outline/faq string): do NOT use em-dashes (—) or en-dashes (–). Use commas, periods, colons, or parentheses instead. Write in a natural, human style.

Never invent facts about the company beyond what's in the company data above.

Output STRICT JSON only — no prose before or after, no markdown code fences. The output must be a single JSON object with exactly this shape:
{
  "pageType": "string",
  "metaTitle": "string",
  "metaDescription": "string",
  "primaryKeyword": "string",
  "secondaryKeywords": ["string", ...],
  "answerFirst": "string — the direct answer-first opening, ~150 words",
  "outline": [
    { "heading": "string", "level": "h1"|"h2"|"h3", "purpose": "string", "keyPoints": ["string", ...], "dataOrExample": "string or null" }
  ],
  "faq": [
    { "question": "string", "answerGuidance": "string" }
  ],
  "internalLinks": [
    { "toPath": "string", "anchorText": "string", "rationale": "string" }
  ],
  "externalCitations": [
    { "claim": "string", "suggestedSourceType": "string" }
  ],
  "cta": {
    "headline": "string",
    "body": "string",
    "primaryAction": "string",
    "downloadOffer": "string"
  }
}`;
}

// Strips an accidental ``` or ```json fence Claude sometimes wraps JSON
// output in, despite being told not to — same defensive pattern as
// plannerAgent.js/readSite.js.
function stripCodeFence(text) {
  return text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/, '')
    .trim();
}

// Unlike readSite.js/competitorResearch.js, this deliberately does NOT
// degrade to a partial/empty result on failure — a malformed blueprint isn't
// something the next step (content writing) can safely work around, so this
// throws a clear error, same convention as plannerAgent.js's parsePlanJson().
function parseBlueprintJson(text) {
  const cleaned = stripCodeFence(text);
  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    throw new Error(`Page planner returned invalid JSON: ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Page planner did not return a JSON object');
  }
  return parsed;
}

// Turns a plan entry (keyword/topic/page_type + notes), the project's
// company data, the site profile (step 1), and competitor research (step 2)
// into a structured page blueprint — step 3 of the page-generation pipeline
// (CLAUDE.md §14). Does NOT write to Supabase itself, same
// separation-of-concerns convention as generatePlan()/readSiteProfile().
export async function planPage({ entry, companyData, siteProfile, competitorInsights, usageContext = {} }) {
  console.log(`${LOG} starting — keyword="${entry?.keyword}"`);

  const prompt = buildPagePlannerPrompt({ entry, companyData, siteProfile, competitorInsights });

  // Streaming, not messages.create() — same confirmed-necessary reason as
  // plannerAgent.js: a non-streaming call hangs once the response is long
  // enough, and this blueprint's outline/FAQ/citations easily qualify.
  let fullText = '';
  try {
    console.log(`${LOG} calling Claude (streaming) — model=claude-sonnet-4-6 promptLength=${prompt.length}`);
    const stream = await anthropic.messages.stream({
      model: 'claude-sonnet-4-6',
      max_tokens: 16000,
      messages: [{ role: 'user', content: prompt }],
    });
    for await (const event of stream) {
      if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
        fullText += event.delta.text;
      }
    }
    console.log(`${LOG} Claude stream completed — fullText.length=${fullText.length}`);
    const final = await stream.finalMessage();
    const u = final?.usage || {};
    recordUsage({
      ...usageContext,
      action: usageContext.action || 'pseo_page',
      step: 'page_plan',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      inputTokens: u.input_tokens ?? null,
      outputTokens: u.output_tokens ?? null,
      cacheWriteTokens: u.cache_creation_input_tokens ?? null,
      cacheReadTokens: u.cache_read_input_tokens ?? null,
    });
  } catch (err) {
    console.error(`${LOG} Claude call failed:`, err);
    recordUsage({ ...usageContext, action: usageContext.action || 'pseo_page', step: 'page_plan', provider: 'anthropic', model: 'claude-sonnet-4-6', meta: { error: err.message } });
    throw err;
  }

  const blueprint = parseBlueprintJson(fullText);
  console.log(
    `${LOG} blueprint parsed — outline=${Array.isArray(blueprint.outline) ? blueprint.outline.length : 'n/a'} ` +
      `faq=${Array.isArray(blueprint.faq) ? blueprint.faq.length : 'n/a'} ` +
      `internalLinks=${Array.isArray(blueprint.internalLinks) ? blueprint.internalLinks.length : 'n/a'} ` +
      `externalCitations=${Array.isArray(blueprint.externalCitations) ? blueprint.externalCitations.length : 'n/a'}`
  );
  return blueprint;
}
