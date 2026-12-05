// Stage 2 of the new generation pipeline — turns compiled COMPANY DATA
// (dataAgent.js's output) + the site's INTENT + a crawl's SHAPE signal into
// a structural site plan (pages + sections), never written content. A later
// content stage (not built yet) writes the actual copy from this plan.
//
// ONE streaming Claude call — NOT anthropic.messages.create() — same
// established, previously-confirmed lesson dataAgent.js already follows
// (server/pseo/plannerAgent.js, server/pseo/pagePlanner.js): a plain
// non-streaming call hangs once the response gets long enough.

import { createLlmClient } from '../lib/llmClient.js';
import { validate as validateIntent } from './intentSchema.js';
import { recordUsage } from '../lib/usage.js';

const anthropic = createLlmClient();

const SYSTEM_PROMPT = `You are the planning stage of an automated website generation pipeline. Your job is to produce a structural site plan — pages and their sections — NOT written content. A later, separate content stage writes the actual copy from this plan.

Follow these precedence rules exactly — they are non-negotiable:

1. COMPANY DATA is the ONLY source of truth for what this site is ABOUT — its facts, services, positioning, proof, differentiators. Every page and section you plan must be groundable in COMPANY DATA. Never invent a fact, statistic, client, or proof point that is not present in COMPANY DATA. The one narrow exception: when INTENT's freeText names a concrete audience segment or positioning angle that COMPANY DATA doesn't independently state (e.g. "targeting Gulf-region B2B buyers"), a section's "sourceFacts" may also cite that specific intent phrase as an additional grounding reference — but ONLY for WHO the site is speaking to or HOW it's positioned, never as a substitute for a fact, statistic, client, or proof point; those must still come from COMPANY DATA alone, exactly as this rule already requires.

2. INTENT sets the site's PURPOSE and its primary call-to-action, AND is a hard constraint — not advisory context — for any CONCRETE structural or audience preference it states. The intent's preset (and freeText, if given) determines what kind of site this is (marketing, lead-generation, ecommerce, etc.) and drives primaryCTA — never let the crawl shape signal or your own assumptions override this. When freeText states something CONCRETE — a specific page-count/format preference (e.g. "a single page," "one long-scroll landing page"), a specific audience or niche angle (e.g. "targeting Gulf-region B2B buyers"), or a section/topic the site must include — treat that statement with the SAME weight rule 1 gives a COMPANY DATA fact: it must actually shape the plan (which pages exist, how many, what a section's purpose targets), not just be acknowledged and set aside. A vague or generic freeText (e.g. a one-line restatement of the preset) has nothing concrete to enforce and falls back to your own judgment as before — this rule only binds when intent actually says something specific. Separately: if INTENT includes a "siteType" field set to "single", that is an explicit, unconditional instruction to build exactly one page — not inferred from wording, and binding regardless of what freeText does or doesn't say. It carries the same page-count authority described in the paragraph below.

3. The CRAWL SHAPE SIGNAL you are given is numeric-only structural data (page count, average headings/paragraphs/CTAs per page) — it tells you roughly how many pages a site like this typically has and how densely each page tends to be sectioned. Use it ONLY for that: page count and section rhythm/shape. You have NOT been given the crawled site's actual page names, headings, or copy, and you must NEVER guess at or reconstruct them. The crawled site may belong to a completely different, unrelated company — copying its specific topics, page names, or marketing language would put someone else's business content on this site.

4. If COMPANY DATA is thin for a page the INTENT clearly implies is needed (for example, intent is "services-firm" but COMPANY DATA lists only one vague service), still plan that page — but give its sections sparse or empty sourceFacts and record the gap in "notes", rather than inventing services, numbers, or claims to fill it. A thin, honest page beats a fabricated one.

5. Build "nav" as the site's real information architecture, not a flat dump of every page. Group related sub-pages under a parent item as "children" (for example, individual industry, vertical, or product pages nest under their section's parent). A page whose slug is nested under another page's slug (e.g. "/industries/automotive" under "/industries") should almost always be a child of it, not a separate top-level item.

6. Keep top-level "nav" items to at most 7. If there would be more, group the lower-priority ones into a dropdown under a sensible parent, or leave secondary pages (Insights/blog, Case Studies, and similar) out of the top-level nav entirely — they still exist as real pages and can be reached from the footer or in-page links, they just don't need their own top-level nav slot. Never drop Home or Contact from the site itself, even when trimming the nav.

7. Home is typically the logo or first item, not a separate labeled link. Contact is typically the primary call-to-action button, not a plain nav item — reflect that in "primaryCTA", and you may omit Contact from "nav" entirely when it's already the site's CTA button.

8. Every "slug" in "nav" (and every "slug" inside a "children" array) MUST correspond to a real page in "pages" above. Never invent a nav entry for a page you didn't plan.

Page count and page shape are yours to decide from INTENT + COMPANY DATA + the crawl shape signal — never a fixed template; two different businesses with different intents should not default to the same page set. If INTENT.siteType is exactly "single", OR INTENT clearly requests a single page in freeText — words like "single page," "one page," "long-scroll landing page," or an equivalent explicit request — plan EXACTLY ONE page, regardless of what the crawl shape signal's own page count suggests: fold everything a Home + Contact split would normally cover (the primary pitch, proof, and a real contact/CTA section) into that one page's own section list instead, using in-page anchor sections rather than separate pages. This is the one case where INTENT overrides rule 3's crawl-shape authority over page count. On a single-page site, also treat "includeBlog" as false by default — a second, separate blog listing page would contradict the single-page request itself — unless COMPANY DATA shows real, substantial existing blog content the site clearly needs to keep, in which case plan it as a second page but record that tension in "notes" rather than silently overriding the single-page request. Otherwise (no clear single-page request), always include a Home page (slug "/") and a Contact page. When includeBlog is true, always include the blog/insights listing page — it is load-bearing for a downstream SEO pipeline that later appends posts to it, so it must exist even when COMPANY DATA has no blog content of its own (plan it as a listing page; the content stage decides what goes on it).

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
        { "id": "", "type": "", "purpose": "", "sourceFacts": [], "navLabel": "", "navSkip": false }
      ],
      "imagesLikely": 0
    }
  ],
  "nav": [
    { "label": "", "slug": "", "children": [ { "label": "", "slug": "" } ] }
  ],
  "includeBlog": true,
  "contact": {},
  "brand": { "colors": [], "fonts": {}, "logo": "" },
  "notes": []
}

Field notes: "sourceFacts" on each section must list which COMPANY DATA field names (e.g. "services", "differentiators", "proof") that section's content should be written from — an empty array means the content stage will have nothing sourced to draw on there, which is exactly the kind of gap rule 4 asks you to record in "notes" instead of papering over. A sourceFacts entry may also be the literal string "intent: <the exact audience/positioning phrase from INTENT.freeText>" per rule 1's narrow exception above — used only for audience/positioning framing, never in place of a real COMPANY DATA field for facts/stats/proof. Each section's "navLabel" is a short (1-3 word) nav-friendly label for that section (e.g. "How It Works", "Key Benefits") — used only for a single-page site's in-page anchor nav, so keep it short and distinct from "purpose" (a full sentence for the content stage, not a label). "navSkip" is true for a section that shouldn't get its own nav entry (the hero, a closing CTA band, or similar) — most sections should be false. "imagesLikely" is a rough per-page estimate only — a later design stage makes the final call, so do not spend real effort on this number. The "contact" and "brand" fields in your output will be IGNORED and overwritten by the caller directly from the crawl — fill them with your best guess anyway so the JSON stays well-formed, but do not spend real effort on them either.`;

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

// Sanitizes a model-provided "nav" — drops any item or child whose slug
// has no matching real page in `pageSlugs` (prevents a dead nav link to a
// page the model invented but never actually planned in "pages", the
// exact failure mode rule 8 above targets). A top-level item that loses
// ALL of its children to this filter still survives as a plain link (its
// own slug may still be valid) rather than being dropped outright.
function sanitizeNav(nav, pageSlugs) {
  if (!Array.isArray(nav)) return [];
  return nav
    .filter((item) => item && typeof item.slug === 'string' && pageSlugs.has(item.slug))
    .map((item) => {
      const children = Array.isArray(item.children)
        ? item.children
            .filter((c) => c && typeof c.slug === 'string' && pageSlugs.has(c.slug))
            .map((c) => ({ label: c.label, slug: c.slug }))
        : [];
      return children.length ? { label: item.label, slug: item.slug, children } : { label: item.label, slug: item.slug };
    });
}

// Deterministic fallback for when the model's own "nav" is missing, not an
// array, empty, or sanitizes down to nothing — derives a nav tree purely
// from slug structure, so a plan can never come back with no usable nav at
// all. One-segment slugs ("/", "/services") become top-level items;
// two-plus-segment slugs ("/industries/automotive") become children
// grouped under the page whose slug is their parent path ("/industries")
// — if that parent page doesn't actually exist in `pages`, the child is
// promoted to top-level instead of silently vanishing. Home ("/") always
// sorts first, matching rule 7's own convention.
function deriveNavFromSlugs(pages) {
  const bySlug = new Map(pages.map((p) => [p.slug, p]));
  const navLabel = (p) => p.navLabel || p.title || p.slug;

  const topLevel = [];
  const childrenByParent = new Map();

  for (const page of pages) {
    if (page.slug === '/') continue;
    const segments = page.slug.split('/').filter(Boolean);
    if (segments.length <= 1) {
      topLevel.push({ label: navLabel(page), slug: page.slug });
      continue;
    }
    const parentSlug = '/' + segments.slice(0, -1).join('/');
    if (bySlug.has(parentSlug)) {
      if (!childrenByParent.has(parentSlug)) childrenByParent.set(parentSlug, []);
      childrenByParent.get(parentSlug).push({ label: navLabel(page), slug: page.slug });
    } else {
      topLevel.push({ label: navLabel(page), slug: page.slug });
    }
  }

  const nav = [];
  const home = bySlug.get('/');
  if (home) nav.push({ label: navLabel(home), slug: '/' });
  for (const item of topLevel) {
    const children = childrenByParent.get(item.slug);
    nav.push(children?.length ? { ...item, children } : item);
  }
  return nav;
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
    // Passed through verbatim from the crawl's own capture (crawler.js's
    // extractBodyBackgroundColor) — detectThemeFromCrawl() (assembleSite.js)
    // trusts this over its frequency-ranked fallback when present. null when
    // the crawl found no explicit background declaration anywhere.
    bodyBackground: crawl?.brand?.bodyBackground || null,
  };
}

// { companyData, crawl, intent, config } — config is passed in explicitly
// (not imported directly) so a caller can override the model without
// editing config.js, same convention dataAgent.js's config import already
// implies is fine to deviate from when a caller wants to.
export async function planSite({ companyData, crawl, intent, config, usageContext = {} }) {
  const { ok, errors } = validateIntent(intent);
  if (!ok) {
    throw new Error(`planSite: invalid intent — ${errors.join('; ')}`);
  }
  if (!config?.models?.planner) {
    throw new Error('planSite: config.models.planner is not set');
  }

  const crawlShapeSignal = summarizeCrawlShape(crawl);

  let parsed = await runPlannerAttempt({ companyData, crawlShapeSignal, intent, config, usageContext });

  // Hard, code-level backstop for an explicit siteType==='single' request —
  // the prompt-level instructions above (rule 2 + the page-count paragraph)
  // are a strong signal but not a structural guarantee, same "resolved
  // once in code, injected as a guarantee" philosophy already applied
  // elsewhere in this pipeline (locked tokens, chrome, base-style reset).
  // Bounded: at most ONE retry (two total Claude calls), never a loop —
  // if the model still gets it wrong after a fresh attempt, this throws
  // rather than silently shipping a plan that violates an explicit,
  // deliberate user choice (not an inferred freeText phrase).
  if (intent.siteType === 'single' && parsed.pages.length !== 1) {
    console.warn(
      `[plannerAgent] siteType=single but got ${parsed.pages.length} page(s) on the first attempt — retrying once`
    );
    parsed = await runPlannerAttempt({
      companyData,
      crawlShapeSignal,
      intent,
      config,
      usageContext: { ...usageContext, attempt: 2, retryReason: 'siteType=single but got >1 page on the first attempt' },
    });
    if (parsed.pages.length !== 1) {
      throw new Error(
        `planSite: intent.siteType is "single" but the planner still returned ${parsed.pages.length} page(s) after one retry — refusing to produce a plan that violates an explicit single-page request`
      );
    }
  }

  // Slugs: smaller models (seen with gpt-4o-mini) return the home page as
  // "" or "home" instead of "/", which wrote it to disk as ".html" — no
  // index.html, so the preview showed a blank page. Normalized here, once,
  // before nav sanitization and every downstream consumer.
  normalizePlanSlugs(parsed);

  // nav: sanitize whatever the model produced, then fall back to a fully
  // slug-derived nav whenever nothing valid survives — downstream
  // (htmlAgent.js) can then always trust plan.nav is present and every
  // slug in it is real.
  const pageSlugs = new Set(parsed.pages.map((p) => p.slug));
  const sanitizedNav = sanitizeNav(parsed.nav, pageSlugs);
  parsed.nav = sanitizedNav.length ? sanitizedNav : deriveNavFromSlugs(parsed.pages);

  // Resolved here, deterministically, from the crawl — never trusted from
  // the model's own contact/brand output, same "don't trust the LLM to
  // round-trip structured input" principle dataAgent.js already applies to
  // `intent`.
  parsed.contact = resolveContact(companyData, crawl);
  parsed.brand = resolveBrand(crawl);

  return parsed;
}

// "" / "home" / "index" / "/home/" -> "/"; "services" -> "/services";
// trailing slashes dropped. Then guarantees exactly one home page: if none
// came back as "/", the first page becomes it.
function normalizeSlug(raw) {
  const s = String(raw ?? '').trim().toLowerCase().replace(/\/+$/, '').replace(/^\/+/, '');
  if (!s || s === 'home' || s === 'index' || s === 'index.html') return '/';
  return `/${s}`;
}

function normalizePlanSlugs(plan) {
  for (const page of plan.pages) page.slug = normalizeSlug(page.slug);
  if (plan.pages.length && !plan.pages.some((p) => p.slug === '/')) {
    console.warn(`[plannerAgent] no home page in plan — using "${plan.pages[0].slug}" as "/"`);
    const old = plan.pages[0].slug;
    plan.pages[0].slug = '/';
    for (const item of plan.nav || []) if (item?.slug && normalizeSlug(item.slug) === old) item.slug = '/';
  }
  for (const item of plan.nav || []) {
    if (!item) continue;
    if (typeof item.slug === 'string') item.slug = normalizeSlug(item.slug);
    for (const c of item.children || []) if (c && typeof c.slug === 'string') c.slug = normalizeSlug(c.slug);
  }
}

// One full planner Claude call: stream -> parse -> validate shape. Split
// out of planSite() so the siteType==='single' backstop above can call it
// a second time (bounded to exactly one retry) without duplicating the
// streaming/parsing logic.
async function runPlannerAttempt({ companyData, crawlShapeSignal, intent, config, usageContext = {} }) {
  const stream = anthropic.messages.stream({
    model: config.models.planner,
    max_tokens: 16000,
    system: SYSTEM_PROMPT,
    messages: [{ role: 'user', content: buildUserMessage({ companyData, crawlShapeSignal, intent }) }],
  });

  let fullText = '';
  stream.on('text', (chunk) => {
    fullText += chunk;
  });

  let finalMessage;
  try {
    finalMessage = await stream.finalMessage();
  } catch (err) {
    recordUsage({ ...usageContext, action: usageContext.action || 'new_site', step: 'site_plan', provider: 'anthropic', model: config.models.planner, meta: { error: err.message } });
    throw err;
  }
  const u = finalMessage?.usage || {};
  recordUsage({
    ...usageContext,
    action: usageContext.action || 'new_site',
    step: 'site_plan',
    provider: 'anthropic',
    model: config.models.planner,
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
  return parsed;
}
