// The "intent" field — what kind of site the user is actually trying to
// build (marketing site, lead-gen funnel, ecommerce storefront, ...). Kept
// as its own tiny module because it's consumed by both dataAgent.js (baked
// into the compiled COMPANY_DATA-equivalent output) and, later, the planner
// agent (not built yet — stage 1 is scaffold + crawler + data only).

// Deliberately a flat preset list, not a nested taxonomy — this only needs
// to steer prompt behavior later (planner/content/design stages). 'other' +
// freeText covers anything that doesn't fit cleanly. NOTE: siteType (below)
// is the one field on this object that DOES drive real branching logic
// downstream — a hard page-count rule in plannerAgent.js's planSite(), not
// just a prompt hint.
export const presetIntents = [
  'marketing',
  'lead-generation',
  'export-business',
  'ecommerce',
  'saas-product',
  'services-firm',
  'portfolio',
  'other',
];

// Documents the intent value's shape — { preset, freeText } — for anything
// that wants to introspect it (or for a human reading this file) rather
// than a runtime type to construct from. `preset` must be one of
// presetIntents above; `freeText` is optional elaboration in the user's own
// words (e.g. "an export catalog site targeting Gulf-region B2B buyers"),
// used as extra context, never validated against a fixed list.
export const shape = {
  preset: 'string — must be one of presetIntents',
  freeText: 'string — optional free-text elaboration, no format constraints',
  siteType:
    '"single" | "multi" | undefined — optional explicit page-count instruction. ' +
    '"single" forces exactly one page as a HARD rule (server/gen/plannerAgent.js\'s ' +
    'planSite(), with a retry-then-throw backstop) — not inferred from wording. ' +
    'undefined or "multi" leaves page count entirely to the planner\'s own judgment, ' +
    'unaffected by this field.',
};

// Validates an intent value against `shape` above. Never throws — returns
// { ok, errors } so a caller (e.g. run-crawl.js's CLI arg parsing) can
// surface a clear message instead of an uncaught exception.
export function validate(intent) {
  const errors = [];

  if (!intent || typeof intent !== 'object' || Array.isArray(intent)) {
    return { ok: false, errors: ['intent must be an object of shape { preset, freeText }'] };
  }

  const { preset, freeText, siteType } = intent;

  if (typeof preset !== 'string' || !preset) {
    errors.push('intent.preset is required and must be a non-empty string');
  } else if (!presetIntents.includes(preset)) {
    errors.push(`intent.preset must be one of: ${presetIntents.join(', ')} (got "${preset}")`);
  }

  if (freeText !== undefined && freeText !== null && typeof freeText !== 'string') {
    errors.push('intent.freeText must be a string if provided');
  }

  if (siteType !== undefined && siteType !== null && siteType !== 'single' && siteType !== 'multi') {
    errors.push(`intent.siteType must be "single" or "multi" if provided (got "${siteType}")`);
  }

  return { ok: errors.length === 0, errors };
}
