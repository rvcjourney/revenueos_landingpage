// The blog/insights posts array — read by app/insights/page.jsx. This
// structure is PSEO-load-bearing, mirroring the live pipeline's own
// existing convention (CREATE_PROMPT's BLOG / INSIGHTS SECTION, CLAUDE.md
// §8): a downstream SEO pipeline later detects and appends real posts to
// this exact array, so the field names below must never be renamed and the
// array must stay a plain top-level export, never nested inside an object
// or restructured into a map keyed by slug.
//
// Empty by default — a real generated site's pipeline run populates this
// with real posts (or leaves it empty until the SEO pipeline starts
// publishing); no placeholder/lorem-ipsum entries are seeded here.
//
// Each entry: { slug, title, excerpt, date, category, readTime, image }.
export const posts = [];
