import Anthropic from '@anthropic-ai/sdk';
import { recordUsage } from '../lib/usage.js';

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// PSEO is slow-burn by design (pages are meant to be published gradually,
// not dumped all at once) — capping the plan size keeps each planning call's
// Claude cost bounded regardless of how large a niche's keyword space is.
const MAX_ENTRIES = 50;

function buildPlannerPrompt({ companyName, companyData, scrapedText, liveUrl, monthIndex, existingKeywords }) {
  const priorKeywordsBlock =
    monthIndex > 1 && existingKeywords.length
      ? `Keywords already covered in prior months' plans for this company — do NOT repeat any of these:\n${existingKeywords.map((k) => `- ${k}`).join('\n')}`
      : 'This is the first month\'s plan for this company — no prior keywords to avoid yet.';

  return `You are a programmatic SEO (PSEO) strategist planning a content calendar for a company's website.

Company name: ${companyName || 'Not provided'}
Live site: ${liveUrl || 'Not yet live'}

Company data:
${companyData || 'None provided'}

Additional scraped website context:
${scrapedText || 'None provided'}

This is month ${monthIndex} of an ongoing PSEO strategy for this company.

${priorKeywordsBlock}

Your task: research this company's niche and produce a strategic content calendar of keyword-targeted pages optimized for three things at once:
1. SEO — traditional search-engine visibility (search intent, on-page targeting, internal linking opportunities).
2. GEO (Generative Engine Optimization) — being cited/quoted by generative AI answer tools (ChatGPT, Perplexity, Google AI Overviews) as a trustworthy source.
3. AEO (Answer Engine Optimization) — structured, directly-answerable content suited to featured snippets and voice/answer-engine results.

Rules:
- Produce a strategic mix of page types appropriate to the niche (e.g. blog, article, landing, comparison, guide) — you decide what best serves this company's niche and goals.
- Optimize for both immediate visibility (some quicker-win, lower-competition keywords) and long-term authority (some higher-value, more competitive keywords) — this is a long-term calendar, not just a quick-win list.
- Never invent facts about the company that aren't supported by the company data/scraped context above.
- Hard cap: produce AT MOST ${MAX_ENTRIES} entries. Do not exceed this under any circumstances — PSEO is intentionally slow-burn, and producing more than this wastes effort on pages that won't be published for a long time anyway.
- Keep each note field concise — 1 to 3 sentences, not a full paragraph.

Output STRICT JSON only — no prose before or after, no markdown code fences. The output must be a JSON array, where each element has exactly this shape:
{
  "keyword": "string — the target keyword/phrase",
  "topic": "string — the specific page topic/angle for this keyword",
  "page_type": "string — e.g. blog, article, landing, comparison, guide",
  "seo_notes": "string — traditional SEO reasoning for this entry",
  "geo_notes": "string — generative-engine-optimization reasoning for this entry",
  "aeo_notes": "string — answer-engine-optimization reasoning for this entry"
}`;
}

// Strips an accidental ``` or ```json fence Claude sometimes wraps JSON
// output in, despite being told not to — same defensive pattern already
// used for the Replit Agent's image-manifest responses (see
// server/lib/mcpBridge.js's fetchImageManifest()).
function stripCodeFence(text) {
  return text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/, '')
    .trim();
}

function parsePlanJson(text) {
  const cleaned = stripCodeFence(text);
  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    throw new Error(`Planner agent returned invalid JSON: ${err.message}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error('Planner agent did not return a JSON array');
  }
  return parsed;
}

// Pulls the project's stored context, asks Claude for a strategic PSEO
// content calendar, and returns the parsed entry array. Does NOT write
// anything to Supabase — the caller (pseoRoutes.js) owns persistence, same
// separation-of-concerns convention as buildCompanyDataPrompt()/callClaude()
// in server/routes/generate.js (prompt-building/Claude-calling stays
// separate from the route's own DB writes).
export async function generatePlan(project, monthIndex, existingKeywords = [], usageContext = {}) {
  // DIAGNOSTIC: confirms the key actually loaded into this process — never
  // logs the key itself, just whether it's present.
  console.log(`[pseo:planner] ANTHROPIC_API_KEY present: ${!!process.env.ANTHROPIC_API_KEY}`);

  const prompt = buildPlannerPrompt({
    companyName: project.company_name,
    companyData: project.company_data,
    scrapedText: project.scraped_text,
    liveUrl: project.live_url,
    monthIndex,
    existingKeywords,
  });

  // Streaming, not a plain messages.create() — confirmed root cause: a
  // non-streaming call hangs and never returns once the response is long
  // enough (this planner's output routinely is, up to 50 JSON entries), even
  // in isolation with nothing else in the process involved. Streaming avoids
  // whatever that non-streaming code path was hitting.
  let fullText = '';
  try {
    console.log(`[pseo:planner] calling Claude (streaming) — model=claude-sonnet-4-6 promptLength=${prompt.length}`);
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
    console.log(`[pseo:planner] Claude stream completed — fullText.length=${fullText.length}`);
    const final = await stream.finalMessage();
    const u = final?.usage || {};
    recordUsage({
      ...usageContext,
      action: usageContext.action || 'pseo_plan',
      step: 'plan',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      inputTokens: u.input_tokens ?? null,
      outputTokens: u.output_tokens ?? null,
      cacheWriteTokens: u.cache_creation_input_tokens ?? null,
      cacheReadTokens: u.cache_read_input_tokens ?? null,
    });
  } catch (err) {
    console.error('[pseo:planner] Claude call failed:', err);
    recordUsage({ ...usageContext, action: usageContext.action || 'pseo_plan', step: 'plan', provider: 'anthropic', model: 'claude-sonnet-4-6', meta: { error: err.message } });
    throw err;
  }

  const entries = parsePlanJson(fullText);

  // Belt-and-suspenders on top of the prompt instruction — never trust the
  // model alone to honor a hard limit, same principle as this codebase's
  // other provider-response gates (e.g. github_sync's commit poll being the
  // sole arbiter of success regardless of what the export provider reports).
  return entries.slice(0, MAX_ENTRIES);
}
