const LOG = '[pseo:competitor]';
const SERPAPI_URL = 'https://serpapi.com/search.json';
const TOP_ORGANIC_COUNT = 8;
// SerpAPI returned HTTP 429 once despite quota remaining — a burst-rate
// throttle, not an out-of-searches error, so a short backoff and retry is
// the right response. Only 429 gets this treatment; every other error
// (bad key, malformed query, network failure) fails immediately, same as
// before.
const RETRY_DELAYS_MS = [2000, 5000];

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Lets steps 3-7 (and anyone testing this one) be built/tested without
// spending a real SerpAPI search on every call. Deliberately includes a
// People-Also-Ask list and a featured snippet — richer than the live query
// used to develop this step actually returned — so downstream code gets
// exercised against the fuller shape, not just the empty-arrays case.
// Content is a synthetic B2B/manufacturing example (CNC machining), not
// scraped from any real search or site — every URL uses the .example TLD
// reserved for exactly this purpose (RFC 2606).
function buildFixtureResult(keyword) {
  return {
    keyword,
    topOrganic: [
      {
        position: 1,
        title: 'Precision CNC Machining Services | Apex Manufacturing Co.',
        link: 'https://www.apexmanufacturingco.example/cnc-machining',
        snippet:
          'Apex Manufacturing Co. delivers precision CNC machining for aerospace, medical, and industrial clients. ISO 9001 certified, rapid quoting, tolerances to +/-0.001 in.',
      },
      {
        position: 2,
        title: 'Custom CNC Machining | Ironclad Fabrication',
        link: 'https://www.ironcladfabrication.example/services/cnc',
        snippet:
          'Ironclad Fabrication offers 3-axis and 5-axis CNC milling and turning for low-volume and production runs. Get an instant quote today.',
      },
      {
        position: 3,
        title: 'What Is CNC Machining? A Complete Guide',
        link: 'https://www.mfgknowledgebase.example/guides/cnc-machining',
        snippet:
          'CNC machining is a subtractive manufacturing process that uses computer-controlled tools to remove material from a workpiece to create precise parts.',
      },
      {
        position: 4,
        title: 'CNC Machining Services - Summit Manufacturing Group',
        link: 'https://www.summitmfggroup.example/cnc-machining-services',
        snippet:
          'Summit Manufacturing Group provides on-demand CNC machining with same-day quotes and parts shipped in as fast as 3 days.',
      },
      {
        position: 5,
        title: 'Top 10 CNC Machining Companies in the US (2026)',
        link: 'https://www.industrycompare.example/top-cnc-machining-companies',
        snippet:
          'We compare the leading CNC machining providers by capacity, materials, certifications, and lead times to help you find the right manufacturing partner.',
      },
      {
        position: 6,
        title: 'CNC Machining Materials Guide: Metals & Plastics',
        link: 'https://www.mfgknowledgebase.example/guides/cnc-materials',
        snippet:
          'Explore the most common materials used in CNC machining, including aluminum, stainless steel, titanium, and engineering plastics.',
      },
      {
        position: 7,
        title: 'On-Demand CNC Machining | Precision Machine Works',
        link: 'https://www.precisionmachineworks.example/on-demand-cnc',
        snippet: 'Upload your CAD file and get an instant quote for CNC machined parts. No minimum order quantities, fast turnaround.',
      },
      {
        position: 8,
        title: 'CNC Machining Tolerances Explained',
        link: 'https://www.mfgknowledgebase.example/guides/cnc-tolerances',
        snippet: 'Understanding standard and tight tolerances in CNC machining and how they affect part cost and lead time.',
      },
    ],
    peopleAlsoAsk: [
      {
        question: 'What is the difference between CNC milling and CNC turning?',
        snippet:
          'CNC milling uses rotating cutting tools to remove material from a stationary workpiece, while CNC turning rotates the workpiece against a stationary cutting tool.',
      },
      {
        question: 'How much does CNC machining cost per part?',
        snippet:
          'CNC machining costs typically range from $10 to $500+ per part depending on material, complexity, tolerances, and order volume.',
      },
      {
        question: 'What materials can be CNC machined?',
        snippet:
          'Common CNC machining materials include aluminum, stainless steel, brass, titanium, and engineering plastics like ABS, nylon, and PEEK.',
      },
      {
        question: 'How long does CNC machining take?',
        snippet:
          'Lead times for CNC machined parts typically range from 3 to 10 business days depending on part complexity and order volume.',
      },
    ],
    featuredSnippet: {
      type: 'organic_result',
      title: 'What Is CNC Machining? A Complete Guide',
      answer:
        'CNC machining is a subtractive manufacturing process that uses computer-controlled tools to remove material from a solid block, or workpiece, to produce a custom-designed part or product.',
      link: 'https://www.mfgknowledgebase.example/guides/cnc-machining',
    },
    rawResultCount: 8,
    errors: [],
  };
}

// Same shape every time, whatever went wrong — a downstream caller never has
// to guard against a missing key, only against empty arrays/null within it.
function emptyResult(keyword, errors) {
  return {
    keyword,
    topOrganic: [],
    peopleAlsoAsk: [],
    featuredSnippet: null,
    rawResultCount: 0,
    errors,
  };
}

// Researches what's currently ranking for a keyword via SerpAPI's Google
// Search endpoint (serpapi.com — NOT Serper.dev, a different, easily-confused
// service, see CLAUDE.md §4/§14) so later pipeline steps can plan a page that
// beats the current competition. Snippets only, deliberately — this does not
// fetch/scrape any competitor page itself (may be added as a later step).
// Never throws — every failure mode (missing key, request error, malformed
// response, empty results) degrades to the same fixed shape with the problem
// recorded in `errors`, the same convention as readSite.js's readSiteProfile()
// and this codebase's other best-effort extraction steps (§6/§7/§14).
export async function researchCompetitors(keyword) {
  const errors = [];
  console.log(`${LOG} starting — keyword="${keyword}"`);

  if (!keyword || typeof keyword !== 'string' || !keyword.trim()) {
    console.error(`${LOG} no keyword provided`);
    return emptyResult(keyword || '', ['No keyword provided']);
  }

  // Deliberately optional and undocumented in env.js/.env.example — this is
  // a local development convenience, not a real deployment setting, so it's
  // not part of the required-vars contract.
  if (process.env.PSEO_RESEARCH_FIXTURE === 'true') {
    console.log(`${LOG} FIXTURE MODE — no real search spent (keyword="${keyword}")`);
    return buildFixtureResult(keyword);
  }

  const apiKey = process.env.SERPAPI_API_KEY;
  if (!apiKey) {
    console.error(`${LOG} SERPAPI_API_KEY is not set`);
    return emptyResult(keyword, ['SERPAPI_API_KEY is not set']);
  }

  const url = `${SERPAPI_URL}?engine=google&q=${encodeURIComponent(keyword)}&api_key=${apiKey}`;

  let data;
  try {
    let res;
    for (let attempt = 0; ; attempt++) {
      console.log(`${LOG} querying SerpAPI${attempt > 0 ? ` (retry ${attempt}/${RETRY_DELAYS_MS.length})` : ''}`);
      res = await fetch(url);
      if (res.status !== 429 || attempt >= RETRY_DELAYS_MS.length) break;
      const waitMs = RETRY_DELAYS_MS[attempt];
      console.log(`${LOG} SerpAPI HTTP 429 (rate limited) — waiting ${waitMs}ms before retry ${attempt + 1}/${RETRY_DELAYS_MS.length}`);
      await delay(waitMs);
    }

    const text = await res.text();
    if (!res.ok) {
      // SerpAPI's error responses are themselves JSON with an `error` string
      // (e.g. {"error":"Your account has run out of searches."}) — surface
      // that instead of just the bare status whenever it's parseable.
      let serpApiError = null;
      try {
        serpApiError = JSON.parse(text)?.error || null;
      } catch {
        // non-JSON error body — fall through to the generic message below
      }
      const message = serpApiError
        ? `SerpAPI error (HTTP ${res.status}): ${serpApiError}`
        : `SerpAPI request failed: HTTP ${res.status}${res.status === 429 ? ' (rate limited, retries exhausted)' : ''}`;
      console.error(`${LOG} ${message}`);
      errors.push(message);
      return emptyResult(keyword, errors);
    }
    try {
      data = JSON.parse(text);
    } catch (err) {
      console.error(`${LOG} failed to parse SerpAPI response as JSON:`, err);
      errors.push(`Failed to parse SerpAPI response: ${err.message}`);
      return emptyResult(keyword, errors);
    }
  } catch (err) {
    console.error(`${LOG} SerpAPI request threw:`, err);
    errors.push(`SerpAPI request failed: ${err.message}`);
    return emptyResult(keyword, errors);
  }

  // SerpAPI sometimes signals a problem (bad key, out of searches, malformed
  // query) with an HTTP 200 and an `error` string field, not a non-2xx status
  // — the same "don't trust the transport status alone" gotcha this codebase
  // already knows from the MCP bridge's isError/.result inconsistency (§5).
  if (data?.error) {
    console.error(`${LOG} SerpAPI returned an error field: ${data.error}`);
    errors.push(`SerpAPI error: ${data.error}`);
    return emptyResult(keyword, errors);
  }

  const organicResults = Array.isArray(data?.organic_results) ? data.organic_results : [];
  if (!organicResults.length) errors.push('No organic_results in SerpAPI response');

  const topOrganic = organicResults.slice(0, TOP_ORGANIC_COUNT).map((r) => ({
    position: typeof r?.position === 'number' ? r.position : null,
    title: r?.title || null,
    link: r?.link || null,
    snippet: r?.snippet || null,
  }));

  const relatedQuestions = Array.isArray(data?.related_questions) ? data.related_questions : [];
  const peopleAlsoAsk = relatedQuestions
    .map((q) => ({ question: q?.question || null, snippet: q?.snippet || null }))
    .filter((q) => q.question); // a "People Also Ask" entry with no question text isn't useful downstream

  // answer_box shape varies a lot by query type (a plain snippet, a list, a
  // table, a unit converter, ...) — pull the handful of fields that exist
  // across most variants rather than trying to model every shape.
  let featuredSnippet = null;
  if (data?.answer_box && typeof data.answer_box === 'object') {
    const box = data.answer_box;
    featuredSnippet = {
      type: box.type || null,
      title: box.title || null,
      answer: box.answer || box.snippet || null,
      link: box.link || null,
    };
  }

  // The count of organic results SerpAPI actually returned (before slicing to
  // the top 8 above) — deliberately not Google's own `search_information.
  // total_results` estimate, which can be in the millions and says nothing
  // useful about how much real competition exists on the results page itself.
  const rawResultCount = organicResults.length;

  const result = { keyword, topOrganic, peopleAlsoAsk, featuredSnippet, rawResultCount, errors };
  console.log(
    `${LOG} done — organic=${topOrganic.length} paa=${peopleAlsoAsk.length} ` +
      `featuredSnippet=${featuredSnippet ? 'yes' : 'no'} rawResultCount=${rawResultCount} errors=${errors.length}`
  );
  return result;
}
