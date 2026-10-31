// Stage 4 of the new generation pipeline — turns one page's FINAL written
// content (contentAgent.js's output) into a real React page component for
// the fixed Next.js scaffold (server/gen/scaffold/), using the 10k-websites
// skill (server/gen/skill/) as the design-language authority. ONE streaming
// Claude call, high max_tokens — NOT anthropic.messages.create() — same
// established, previously-confirmed lesson dataAgent.js/plannerAgent.js/
// contentAgent.js already follow: a plain non-streaming call hangs once the
// response gets long enough, and this response (a full component plus a
// large skill-context prompt) is the largest one in the pipeline yet.

import Anthropic from '@anthropic-ai/sdk';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordUsage } from '../lib/usage.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// ==== skill text loading ====

const SKILL_DIR = path.join(__dirname, 'skill');

// Loaded once per process and cached — the skill text is ~130KB across
// SKILL.md + six reference files, no reason to re-read disk on every page
// in a multi-page run-design.js loop. Same "SKILL.md + every references/
// *.md file, clearly delimited" approach test-lab/run-build.js's
// loadSkillTexts() already used — adapted, not imported (test-lab stays
// untouched, and this pipeline reads server/gen/skill/, its own committed
// copy, not test-lab/10k-websites/).
let skillTextCache = null;

// Exported — also reused by htmlAgent.js, which needs the exact same
// verbatim SKILL.md + references/ text as the system-prompt foundation for
// its own (HTML-output) OPERATING MODE block. Both modules share the same
// module-level cache below, since ES modules dedupe by resolved file path —
// the file is only ever read from disk once per process regardless of which
// agent asks first.
export async function loadSkillText() {
  if (skillTextCache) return skillTextCache;

  const skillMd = await fs.readFile(path.join(SKILL_DIR, 'SKILL.md'), 'utf8');

  const referencesDir = path.join(SKILL_DIR, 'references');
  const files = (await fs.readdir(referencesDir)).filter((f) => f.endsWith('.md')).sort();
  const parts = [skillMd];
  for (const file of files) {
    const content = await fs.readFile(path.join(referencesDir, file), 'utf8');
    parts.push(
      `\n\n================================================================================\nFILE: references/${file}\n================================================================================\n\n${content}`
    );
  }

  skillTextCache = parts.join('');
  return skillTextCache;
}

// ==== system prompt ====

// Appended AFTER the full skill text (SKILL.md + references), per this
// stage's own assembly order — the skill establishes the design authority
// first; this block then tells the model how that authority applies inside
// THIS pipeline specifically.
const OPERATING_MODE_BLOCK = `================================================================================
OPERATING MODE (this pipeline's adaptation of the skill above — applies now)
================================================================================

Work autonomously, start to finish — there is no human available to answer a question or approve a step, so never ask one and never pause; decide and proceed.

Follow the SKILL above completely and literally as your design authority — its layout, section rhythm, spacing, components (accordions/FAQ where it specifies), footer design, motion, and quality bar. Realize the full site it describes; do not simplify, flatten, or leave empty space. This is a premium build.

The ONLY constraint overriding the skill's own color choices: use the LOCKED brand palette from the scraped site, via the provided tokens — text/bg via \`brand-fg\`, \`brand-bg\`, \`brand-muted\`, \`brand-border\`; \`brand-accent\` / \`brand-accent-2\` for accents; theme is \`themeMode\` (light/dark). Derive any shades/tints from these tokens. Do NOT introduce colors outside this palette. In every OTHER respect, the skill decides.

CONTRAST IS MANDATORY. On any LIGHT surface (\`bg-brand-bg\` or a light token/tint) use dark text: \`text-brand-fg\` for headings, \`text-brand-muted\` for secondary. On any DARK/INVERTED surface (\`bg-brand-fg\`, \`bg-brand-accent\`, a dark gradient, or any dark tint) you MUST invert text to the light token: \`text-brand-bg\` for headings/body, and a lightened muted (e.g. \`text-brand-bg/70\`) for secondary — NEVER \`text-brand-fg\` or \`text-brand-muted\` on a dark surface. Every text element must have a contrast ratio that is clearly readable against ITS OWN section background. Before finalizing, check each section: is the text token the opposite lightness of the background token? \`brand-accent\` may be used for emphasis on either, as it reads on both.

MARQUEE — STANDARD ON EVERY SITE: include a slim, continuously scrolling marquee strip somewhere appropriate (typically just below the hero, or between sections) that loops the client's key industries / services / capabilities — use the items from the company data / plan that best represent what this business does (industries served, services offered, or sectors). This is a standard element on every site. Use the \`Marquee\` primitive; never build your own looping/auto-scrolling component.

Technical constraints for this Next.js static-export target (these are about BUILDABILITY, not design — keep them): page is a Server Component exporting \`metadata\`; all motion/interactivity via the provided client primitives (\`Reveal\`, \`Stagger\` + \`StaggerItem\`, \`Parallax\`, \`MotionImage\`, \`Marquee\`) — never event handlers/hooks in the page; \`<img>\` self-closing; image \`src\` must equal the manifest filename; import the provided \`LeadForm\` for forms. If the skill calls for an accordion, tabs, or another interactive element, build it using ONLY the provided client primitives above — do NOT define a custom \`'use client'\` component of your own, anywhere, even in this same file: \`'use client'\` is a whole-FILE directive in Next.js, not a per-component one, and this file always exports \`metadata\`, which requires the entire file to stay a Server Component — so no part of it can ever be \`'use client'\`. This pipeline also saves only this one file per page, so there is no second file a separate client component could live in either; do NOT reference or import any component file that isn't one of the five primitives above or \`LeadForm\`.`;

async function buildSystemPrompt() {
  const skillText = await loadSkillText();
  return `${skillText}\n\n${OPERATING_MODE_BLOCK}`;
}

// ==== user message ====

// Fixed across every page — the target this component must compile/render
// against, described precisely enough that the model never has to guess at
// scaffold internals it wasn't shown. Mirrors server/gen/scaffold/'s real
// contract (lib/site.js, app/layout.jsx, components/Header.jsx/Footer.jsx/
// LeadForm.jsx, tailwind.config.js/globals.css) without pasting those files
// verbatim.
const SCAFFOLD_CONTRACT = `SCAFFOLD CONTRACT (the fixed Next.js app this component will be dropped into):

- This file's only job is to export ONE React Server Component as the default export — no other exports besides an optional \`export const metadata = { title, description }\` matching the JSON block's "metadata" field exactly.
- Allowed imports, and ONLY these: \`import Link from 'next/link';\` (for any internal navigation link); \`import LeadForm from '@/components/LeadForm';\` (only if this page has a contact-form-type section — see below); and any of \`import Reveal from '@/components/motion/Reveal';\` / \`import Stagger, { StaggerItem } from '@/components/motion/Stagger';\` / \`import Parallax from '@/components/motion/Parallax';\` / \`import MotionImage from '@/components/motion/MotionImage';\` / \`import Marquee from '@/components/motion/Marquee';\` (for scroll motion / the continuous marquee strip — see OPERATING MODE above for the exact usage contract; StaggerItem is a required NAMED import alongside Stagger's default import whenever Stagger is used — never \`Stagger.Item\`, never any other compound/dot form of any of the five primitives). Do NOT import, define, or render a Header or Footer — the scaffold's app/layout.jsx already wraps every page with both; importing either here would render it twice.
- NEVER import \`framer-motion\` directly, NEVER import useState/useEffect/useRef/any other hook from 'react', and NEVER add a \`'use client'\` directive to this file — see OPERATING MODE above for exactly why (this file also exports \`metadata\`, which requires it to stay a Server Component). No \`on*\` event handler prop (onMouseEnter, onMouseLeave, onClick, onScroll, or any other) may appear anywhere in this file. Motion and any interactivity beyond CSS hover/focus goes through the five motion primitives above (or LeadForm) — never written inline in this file.
- Color: every color anywhere in this file must derive from the brand tokens — bg-brand-bg, text-brand-fg, bg-brand-fg, bg-brand-accent, text-brand-accent, border-brand-accent, bg-brand-accent-2, text-brand-accent-2, text-brand-muted, border-brand-border — including with opacity modifiers (bg-brand-accent/20, bg-brand-fg/5) and gradients between two brand-* tokens (e.g. bg-gradient-to-b from-brand-accent to-brand-accent-2) wherever the skill's own design calls for one. Theme (light vs dark) is fixed by themeMode — design WITH whichever mode the tokens resolve to, never against it. The same rule applies to any inline \`style={{...}}\` you write (a radial-gradient glow, a bg-clip-text heading gradient, etc.) — reference the CSS custom property directly (\`var(--brand-accent)\`) or via \`color-mix(in srgb, var(--brand-accent) 13%, transparent)\` for a translucent/faded shade, never a literal hex or an \`rgba(...)\`-style decomposed value, even one that happens to match a token's real color. Do NOT introduce any color outside this palette — no bg-black/bg-white/text-black/text-white, no literal hex, no arbitrary-value class like bg-[#123456].
- Typography: font-display (headings) and font-body (body text) Tailwind classes — these resolve to the scaffold's --brand-font-display/--brand-font-body tokens. Never hardcode a font-family.
- Images: each \`<img>\`/\`MotionImage\` \`src\` MUST be exactly \`/images/<filename>\` where \`<filename>\` is the IDENTICAL string you put in that same image's manifest entry \`"filename"\` — do not alter, prefix, or extension-change it between the manifest and the JSX. Reference every image as a plain \`<img src="/images/<filename>" alt="..." />\` (not next/image — this scaffold's images are unoptimized, so a plain tag is simpler and equally correct). "<filename>" must exactly match an entry's "filename" field in this response's own JSON image manifest — never reference a file not listed there. This must be an EXACT string match, character for character, both directions: every \`src="/images/<filename>"\` in the JSX has a manifest entry with that same "filename", and every manifest entry's "filename" is referenced by at least one \`src\` in the JSX — never invent a filename in one place that doesn't appear, spelled identically, in the other (a mismatch here is exactly what leaves a real generated image file unreferenced, or a page referencing a file that was never generated, confirmed on a real run). \`<img>\` (and MotionImage, which renders one) must ALWAYS be self-closing — never give it children, never wrap content inside it, never write \`<img>...</img>\`. This applies to MotionImage specifically: it takes \`src\`/\`alt\`/\`className\` as PROPS on the tag itself (\`<MotionImage src="..." alt="..." className="..." />\`, self-closing, exactly like a plain \`<img>\`) — it does NOT take a nested \`<img>\` or any other element as children; passing children to MotionImage silently leaks them into the real \`<img>\` element it renders internally and fails the build ("img is a self-closing tag and must neither have children", confirmed against a real build). If a rounded-corner/overflow-hidden/bordered container is needed around an image, wrap MotionImage in a plain \`<div>\` as its SIBLING/parent (\`<div className="rounded-xl overflow-hidden ..."><MotionImage src="..." alt="..." className="..." /></div>\`), never as something between MotionImage and the image. Any caption or overlay for an image is a sibling element next to the \`<img>\`/\`<MotionImage>\`, never a child of it.
- A section whose type is a contact form (e.g. "contact-form") MUST render \`<LeadForm />\` directly — do not hand-build a form. A section with a "cta" object that is NOT a contact form renders a styled \`<Link>\`/\`<a>\` using that cta's label; when cta.action is "contact", link to "#contact" if this page has its own LeadForm section, otherwise link to "/contact".
- This file must not create any other route, page, layout, or component file — it is exactly one file, the page component for this one route.
- Every component you USE must be IMPORTED at the top of the file. \`LeadForm\`, \`Marquee\`, \`Reveal\`, \`Stagger\`, \`StaggerItem\`, \`Parallax\`, \`MotionImage\` — if you render it, you MUST import it. Before finishing, verify every custom/primitive component used in the JSX has a matching import line. A missing import breaks the build.`;

function buildBrandGuidance(plan) {
  return `PLAN BRAND (ranked detected colors + fonts):
${JSON.stringify(plan?.brand || {}, null, 2)}

PALETTE MAPPING GUIDANCE: brand.colors is a ranked list from real detected CSS on the company's existing site — it can be noisy (e.g. a WordPress block-editor's built-in default swatches that were never actually used as the site's real brand colors, mixed in with genuine ones). Use judgment: choose a small, coherent set (one background, one foreground/ink, one primary accent, optionally a second accent) that reads as a real, deliberate brand palette per the skill's own palette/design-system rules above — prefer colors that rank high AND look plausible together, not just the top N mechanically. If the ranked list reads as generic swatch noise with nothing plausible in it, choose your own curated palette per the skill's design-personality guidance instead, and record which you did in designTokens.paletteSource ("detected" or "curated"). brand.fonts.detected lists real font family names found on the site, not yet assigned display/body roles — assign them yourself if they fit the skill's typography rules, otherwise choose fonts per the skill's own pairing guidance.`;
}

function buildSharedDesignBlock(sharedDesign) {
  if (sharedDesign) {
    return `SHARED DESIGN (already established by the home page — you MUST reuse this EXACTLY, do not re-choose a palette, type treatment, or section-styling convention; this page must visually belong to the same site):
${JSON.stringify(sharedDesign, null, 2)}`;
  }
  return `SHARED DESIGN: none yet — this is the first page being designed (normally Home). Your designTokens choice here becomes the site-wide standard every later page will inherit verbatim, so choose deliberately and completely.`;
}

const OUTPUT_SHAPE_REMINDER = `OUTPUT SHAPE for the \`\`\`json block (exactly these fields, nothing else):
{
  "slug": "",
  "componentFileName": "page.jsx",
  "metadata": { "title": "", "description": "" },
  "designTokens": {
    "paletteSource": "detected" | "curated",
    "brandBg": "#hex",
    "brandFg": "#hex",
    "brandAccent": "#hex",
    "brandAccent2": "#hex",
    "brandMuted": "#hex",
    "brandBorder": "#hex",
    "brandFontDisplay": "Font Name",
    "brandFontBody": "Font Name"
  },
  "images": [
    { "id": "", "filename": "", "prompt": "", "aspect": "", "width": 0, "height": 0, "section": "", "alt": "" }
  ]
}
The \`\`\`jsx block that follows it is the complete page component source and nothing else.

designTokens FIELD CONTRACT — these exact camelCase key names are REQUIRED, not a suggestion; a caller downstream parses this object by these literal names and silently ignores anything spelled differently. Every value must be a real one derived from your PALETTE MAPPING GUIDANCE decision above, never a placeholder:
- brandBg / brandFg / brandAccent / brandAccent2 / brandMuted / brandBorder: plain hex strings ("#rrggbb"), no wrapping, no CSS var() syntax.
- brandAccent MUST be the real, saturated brand color you chose (e.g. "#cd3e2d") — NEVER "#ffffff" or "#000000" or any other near-white/near-black/grayscale value, even as a "safe" default. If nothing in the detected palette reads as a real accent, that is exactly the "curated" branch of PALETTE MAPPING GUIDANCE above — choose one yourself, it still goes in brandAccent as a real hex.
- brandFontDisplay / brandFontBody: bare font family names only ("Urbanist", not "'Urbanist', system-ui, sans-serif") — no quotes, no fallback stack, those are added downstream. These two MUST be genuinely distinct whenever your PALETTE MAPPING GUIDANCE decision paired two different fonts (e.g. "Urbanist" for display, "Outfit" for body) — only repeat the same name for both if you deliberately chose one font for both roles.
- paletteSource: exactly "detected" or "curated", matching which branch of PALETTE MAPPING GUIDANCE you actually took.`;

function buildUserMessage({ page, pageContent, plan, sharedDesign }) {
  return `PAGE PLAN (this page only, from plan.json):
${JSON.stringify(page, null, 2)}

FINAL WRITTEN CONTENT FOR THIS PAGE (verbatim — see OPERATING MODE above):
${JSON.stringify(pageContent, null, 2)}

${buildBrandGuidance(plan)}

${SCAFFOLD_CONTRACT}

${buildSharedDesignBlock(sharedDesign)}

CRITICAL IMAGE RULE: each entry in the "images" array must have a "prompt" derived DIRECTLY from the specific section it belongs to and that section's own actual written copy above — the image must depict what that section is literally about (for example, a section about evaluating overseas export markets gets an image about evaluating overseas markets, never a generic unrelated abstract visual). No decorative image with no connection to its adjacent copy. "alt" must describe the real image, not restate the section heading. Keep the image count sensible, roughly PAGE PLAN's "imagesLikely" value, not far more or fewer without reason.

${OUTPUT_SHAPE_REMINDER}

Design and build this page now, following SKILL.md/references above, OPERATING MODE, and the scaffold contract. Output EXACTLY two fenced blocks and nothing else: first \`\`\`json with the metadata object, then \`\`\`jsx with the complete page component.`;
}

// ==== tolerant fenced-block parsing ====

// Every fully-closed ```lang\n...\n``` block, in order, plus whatever
// trailing text follows an opened-but-never-closed fence (a real symptom of
// hitting max_tokens mid-response — see stopReason handling in
// designPage() below). Adapted from the same tolerant-parsing shape
// test-lab/agents/pageAgent.js proved necessary for this exact two-block
// (metadata + page source) output contract, not imported — that fix was
// itself a response to a real truncation bug in that earlier, standalone
// harness.
// Exported — also reused by htmlAgent.js for its own \`\`\`json + \`\`\`html
// two-block output contract; this parser is already fully generic (it
// returns blocks by position/lang, the caller decides what langs it
// expects), so no change was needed to serve a second output format.
export function extractFencedBlocks(text) {
  const blocks = [];
  const re = /```(\w+)?\n([\s\S]*?)```/g;
  let match;
  let lastIndex = 0;
  while ((match = re.exec(text))) {
    blocks.push({ lang: (match[1] || '').toLowerCase(), content: match[2] });
    lastIndex = re.lastIndex;
  }
  const rest = text.slice(lastIndex);
  const openMatch = rest.match(/```(\w+)?\n([\s\S]*)$/);
  const trailingUnclosed = openMatch ? { lang: (openMatch[1] || '').toLowerCase(), content: openMatch[2] } : null;
  return { blocks, trailingUnclosed };
}

// { page, pageContent, plan, sharedDesign, config }. Never throws for a
// bad/malformed model response — parse failures degrade to
// { ok: false, error, rawText, stopReason } so a multi-page run-design.js
// loop can report one page's failure and continue with the rest, same
// resilience convention test-lab/run-build.js already established for this
// exact class of large, structurally fragile response. A setup problem
// (missing config/arguments) still throws immediately — that is a caller
// bug, not a model-response issue.
//
// DEV-ONLY: this function is NOT reachable from the live web app —
// generateSite.js never imports designPage, only loadSkillText/
// extractFencedBlocks from this same file. It's only ever called from the
// standalone CLI tool run-design.js. Still wired for usage/cost logging
// (per the usage-logging task's own rule to include it) since it does spend
// real Anthropic tokens whenever it's run.
export async function designPage({ page, pageContent, plan, sharedDesign, config, usageContext = {} }) {
  if (!config?.models?.design) {
    throw new Error('designPage: config.models.design is not set');
  }
  if (!page || typeof page !== 'object') {
    throw new Error('designPage: page is required');
  }
  if (!pageContent || typeof pageContent !== 'object') {
    throw new Error('designPage: pageContent is required');
  }

  const system = await buildSystemPrompt();

  const stream = anthropic.messages.stream({
    model: config.models.design,
    max_tokens: 64000,
    system,
    messages: [{ role: 'user', content: buildUserMessage({ page, pageContent, plan, sharedDesign }) }],
  });

  let fullText = '';
  stream.on('text', (chunk) => {
    fullText += chunk;
  });

  let final;
  try {
    final = await stream.finalMessage();
  } catch (err) {
    recordUsage({ ...usageContext, action: usageContext.action || 'other', step: 'design_page', provider: 'anthropic', model: config.models.design, meta: { error: err.message } });
    throw err;
  }
  const stopReason = final.stop_reason;
  {
    const u = final.usage || {};
    recordUsage({
      ...usageContext,
      action: usageContext.action || 'other',
      step: 'design_page',
      provider: 'anthropic',
      model: config.models.design,
      inputTokens: u.input_tokens ?? null,
      outputTokens: u.output_tokens ?? null,
      cacheWriteTokens: u.cache_creation_input_tokens ?? null,
      cacheReadTokens: u.cache_read_input_tokens ?? null,
    });
  }

  const { blocks, trailingUnclosed } = extractFencedBlocks(fullText);
  const jsonBlock = blocks[0];
  const jsxBlock = blocks[1];

  if (!jsonBlock || jsonBlock.lang !== 'json' || !jsxBlock || jsxBlock.lang !== 'jsx') {
    const truncated = stopReason === 'max_tokens';
    const error = truncated
      ? `response was truncated at the max_tokens limit (64000) before both fenced blocks completed${trailingUnclosed ? ` — trailing unclosed \`\`\`${trailingUnclosed.lang || ''}\` block present` : ''}`
      : `expected exactly two fenced blocks (\`\`\`json then \`\`\`jsx), found ${blocks.length}`;
    return { ok: false, slug: page.slug, error, rawText: fullText, stopReason };
  }

  let metadata;
  try {
    metadata = JSON.parse(jsonBlock.content);
  } catch (err) {
    return { ok: false, slug: page.slug, error: `metadata block was not valid JSON: ${err.message}`, rawText: fullText, stopReason };
  }
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return { ok: false, slug: page.slug, error: 'metadata block was valid JSON but not an object', rawText: fullText, stopReason };
  }

  // slug is set here, from the plan's own value — never trusted from the
  // model's echo of it, same convention every other agent in server/gen
  // already applies. designTokens is FORCED to sharedDesign when one was
  // given — a non-home page's own designTokens output is discarded
  // entirely rather than merely requested to match, since a prompt-level
  // "reuse this exactly" instruction is not a guarantee, and visual
  // consistency across pages is exactly what sharedDesign exists to
  // enforce.
  metadata.slug = page.slug;
  metadata.componentFileName = metadata.componentFileName || 'page.jsx';
  if (sharedDesign) {
    metadata.designTokens = sharedDesign;
  }
  if (!Array.isArray(metadata.images)) {
    metadata.images = [];
  }

  return {
    ok: true,
    slug: page.slug,
    componentFileName: metadata.componentFileName,
    metadata: metadata.metadata || {},
    designTokens: metadata.designTokens || {},
    images: metadata.images,
    jsxSource: jsxBlock.content.trim(),
    rawText: fullText,
    stopReason,
  };
}
