// Stage 2 of the new generation pipeline — turns compiled COMPANY DATA
// (dataAgent.js's output) + the site's INTENT + a crawl's SHAPE signal into
// a structural site plan (pages + sections), never written content. A later
// content stage (not built yet) writes the actual copy from this plan.
//
// ONE streaming Claude call — NOT anthropic.messages.create() — same
// established, previously-confirmed lesson dataAgent.js already follows
// (server/pseo/plannerAgent.js, server/pseo/pagePlanner.js): a plain
// non-streaming call hangs once the response gets long enough.

import Anthropic from '@anthropic-ai/sdk';
import { validate as validateIntent } from './intentSchema.js';

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const SYSTEM_PROMPT = `You are the planning stage of an automated website generation pipeline. Your job is to produce a structural site plan — pages and their sections — NOT written content. A later, separate content stage writes the actual copy from this plan.

Follow these precedence rules exactly — they are non-negotiable:

1. COMPANY DATA is the ONLY source of truth for what this site is ABOUT — its facts, services, positioning, proof, differentiators. Every page and section you plan must be groundable in COMPANY DATA. Never invent a fact, statistic, client, or proof point that is not present in COMPANY DATA.

2. INTENT sets the site's PURPOSE and its primary call-to-action. The intent's preset (and freeText, if given) determines what kind of site this is (marketing, lead-generation, ecommerce, etc.) and drives primaryCTA — never let the crawl shape signal or your own assumptions override this.

3. The CRAWL SHAPE SIGNAL you are given is numeric-only structural data (page count, average headings/paragraphs/CTAs per page) — it tells you roughly how many pages a site like this typically has and how densely each page tends to be sectioned. Use it ONLY for that: page count and section rhythm/shape. You have NOT been given the crawled site's actual page names, headings, or copy, and you must NEVER guess at or reconstruct them. The crawled site may belong to a completely different, unrelated company — copying its specific topics, page names, or marketing language would put someone else's business content on this site.

4. If COMPANY DATA is thin for a page the INTENT clearly implies is needed (for example, intent is "services-firm" but COMPANY DATA lists only one vague service), still plan that page — but give its sections sparse or empty sourceFacts and record the gap in "notes", rather than inventing services, numbers, or claims to fill it. A thin, honest page beats a fabricated one.

Page count and page shape are yours to decide from INTENT + COMPANY DATA + the crawl shape signal — never a fixed template; two different businesses with different intents should not default to the same page set. Always include a Home page (slug "/") and a Contact page. When includeBlog is true, always include the blog/insights listing page — it is load-bearing for a downstream SEO pipeline that later appends posts to it, so it must exist even when COMPANY DATA has no blog content of its own (plan it as a listing page; the content stage decides what goes on it).

Output STRICT JSON only — no prose, no markdown code fence, no commentary before or after it — matching exactly this shape:
{
  "siteName": "",
  "primaryCTA": { "label": "", "action": "contact" },
  "pages": [
    {
      "slug": "",
      "title": "",
      "navLabel": "",
      "goal": "",
      "sections": [
        { "id": "", "type": "", "purpose": "", "sourceFacts": [] }
      ],
      "imagesLikely": 0
    }
  ],
  "includeBlog": true,
  "contact": {},
  "brand": { "colors": [], "fonts": {}, "logo": "" },
  "notes": []
}

Field notes: "sourceFacts" on each section must list which COMPANY DATA field names (e.g. "services", "differentiators", "proof") that section's content should be written from — an empty array means the content stage will have nothing sourced to draw on there, which is exactly the kind of gap rule 4 asks you to record in "notes" instead of papering over. "imagesLikely" is a rough per-page estimate only — a later design stage makes the final call, so do not spend real effort on this number. The "contact" and "brand" fields in your output will be IGNORED and overwritten by the caller directly from the crawl — fill them with your best guess anyway so the JSON stays well-formed, but do not spend real effort on them either.`;

// Purely numeric — no page names, headings, or body text ever leave
// crawler.js's raw pages[] and reach this prompt. This is what makes rule 3
// above ("never copy the crawl's topics/page names/copy") a structural
// guarantee, not just a hoped-for instruction the model might ignore: the
// prompt is literally never shown that text in the first place.
function countOutlineSignals(outlineText) {
  const lines = (outlineText || '').split('\n').filter(Boolean);
  const counts = { headings: 0, paragraphs: 0, ctas: 0, sections: 0 };
  for (const line of lines) {
    const tagMatch = line.match(/<(\w+)/);
    if (!tagMatch) continue;
    const tag = tagMatch[1];
    if (/^h[1-6]$/.test(tag)) counts.headings++;
    else if (tag === 'p') counts.paragraphs++;
    else if (tag === 'a' || tag === 'button') counts.ctas++;
    else if (tag === 'section' || tag === 'article') counts.sections++;
  }
  return counts;
}

function average(values) {
  return values.length ? Math.round(values.reduce((sum, v) => sum + v, 0) / values.length) : 0;
}

function summarizeCrawlShape(crawl) {
  const pages = crawl?.pages || [];
  const perPage = pages.map((p) => countOutlineSignals(p.outlineText));
  return {
    pagesCrawled: crawl?.pagesCrawled ?? pages.length,
    avgSectionsPerPage: average(perPage.map((c) => c.sections)),
    avgHeadingsPerPage: average(perPage.map((c) => c.headings)),
    avgParagraphsPerPage: average(perPage.map((c) => c.paragraphs)),
    avgCtasPerPage: average(perPage.map((c) => c.ctas)),
  };
}

function buildUserMessage({ companyData, crawlShapeSignal, intent }) {
  return `INTENT:
${JSON.stringify(intent, null, 2)}

COMPANY DATA (the only source of truth for site content — see rule 1):
${JSON.stringify(companyData, null, 2)}

CRAWL SHAPE SIGNAL (numeric only — page names/headings/copy deliberately excluded, see rule 3):
${JSON.stringify(crawlShapeSignal, null, 2)}

Plan this site now, following the rules and output shape defined in the system prompt.`;
}

// Company data wins, crawl is only a fallback when company data has
// nothing — same precedence the system prompt sets for content in general,
// applied here in code rather than left to the model, and the same pattern
// test-lab/agents/pageAgent.js's own resolveContact() already established
// for this exact company-data-vs-crawl merge.
function resolveContact(companyData, crawl) {
  const cd = companyData?.contact || {};
  const cc = crawl?.contact || {};
  return {
    email: cd.email || cc.emails?.[0] || '',
    phone: cd.phone || cc.phones?.[0] || '',
    address: cd.address || cc.addresses?.[0] || '',
    social: cd.social?.length ? cd.social : (cc.social || []),
  };
}

// fonts is an object per the declared output shape (not a flat array) —
// wrapped as { detected: [...] } rather than guessing at role names
// (primary/secondary/display/body) this stage has no real basis to assign;
// that's a design-stage decision, not built yet. colors/logo are passed
// through from the crawl's own already-ranked/resolved values as-is.
function resolveBrand(crawl) {
  return {
    colors: crawl?.brand?.colors || [],
    fonts: { detected: crawl?.brand?.fonts || [] },
    logo: crawl?.brand?.logo || '',
  };
}

// { companyData, crawl, intent, config } — config is passed in explicitly
// (not imported directly) so a caller can override the model without
// editing config.js, same convention dataAgent.js's config import already
// implies is fine to deviate from when a caller wants to.
export async function planSite({ companyData, crawl, intent, config }) {
  const { ok, errors } = validateIntent(intent);
  if (!ok) {
    throw new Error(`planSite: invalid intent — ${errors.join('; ')}`);
  }
  if (!config?.models?.planner) {
    throw new Error('planSite: config.models.planner is not set');
  }

  const crawlShapeSignal = summarizeCrawlShape(crawl);

  const stream = anthropic.messages.stream({
    model: config.models.planner,
    max_tokens: 8192,
    system: SYSTEM_PROMPT,
    messages: [{ role: 'user', content: buildUserMessage({ companyData, crawlShapeSignal, intent }) }],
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
    throw new Error(`planSite: Claude response was not valid JSON: ${err.message}`);
  }
  // Deliberately does NOT degrade to a partial result on failure, unlike
  // dataAgent.js — a malformed plan isn't something a later content stage
  // can safely work around, same "throw on a bad blueprint" convention
  // server/pseo/pagePlanner.js already established for this exact kind of
  // structural-plan-not-content output.
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('planSite: Claude response was valid JSON but not an object');
  }
  if (!Array.isArray(parsed.pages)) {
    throw new Error('planSite: Claude response is missing a "pages" array');
  }

  // Resolved here, deterministically, from the crawl — never trusted from
  // the model's own contact/brand output, same "don't trust the LLM to
  // round-trip structured input" principle dataAgent.js already applies to
  // `intent`.
  parsed.contact = resolveContact(companyData, crawl);
  parsed.brand = resolveBrand(crawl);

  return parsed;
}
