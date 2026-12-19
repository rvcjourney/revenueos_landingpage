// Generates real image files for a run's manifest.json (produced by
// run-design.js) — adapted from server/lib/imagePipeline.js's Gemini+sharp
// approach, NOT imported: this pipeline's manifest shape and destination
// differ enough (filenames already baked verbatim into generated JSX, a
// per-run public/images/ output dir rather than Supabase Storage) that a
// straight import wouldn't fit, same "adapt, don't import" pattern
// crawler.js/scraper.js and designAgent.js/the 10k-websites skill already
// followed elsewhere in server/gen.

import { GoogleGenAI } from '@google/genai';
import sharp from 'sharp';
import fs from 'node:fs/promises';
import path from 'node:path';
import { recordUsage } from '../lib/usage.js';

// Gemini's imageConfig.aspectRatio only accepts this fixed enum — a
// manifest entry's free-text "aspect" field can fall outside it, and Gemini
// rejects the whole call rather than rounding (confirmed as a real failure
// in server/lib/imagePipeline.js). width/height (not "aspect") are what
// sharp's resize below actually guarantees, so snapping only changes what
// Gemini is ASKED for, never the final output dimensions.
const GEMINI_ALLOWED_ASPECTS = ['1:1', '1:4', '1:8', '2:3', '3:2', '3:4', '4:1', '4:3', '4:5', '5:4', '8:1', '9:16', '16:9', '21:9'];
const GEMINI_ASPECT_VALUES = GEMINI_ALLOWED_ASPECTS.map((label) => {
  const [w, h] = label.split(':').map(Number);
  return { label, value: w / h };
});

function snapToNearestGeminiAspect(width, height) {
  const target = width && height ? width / height : 1;
  let best = GEMINI_ASPECT_VALUES[0];
  let bestDiff = Infinity;
  for (const candidate of GEMINI_ASPECT_VALUES) {
    const diff = Math.abs(candidate.value - target);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = candidate;
    }
  }
  return best.label;
}

// Gemini's SDK throws an ApiError whose .message is itself a JSON string —
// unwrap it so a recorded failure is the real quota/auth/validation reason,
// not a wall of raw JSON. Same technique server/lib/imagePipeline.js uses.
function extractErrorMessage(err) {
  if (!err) return 'unknown error';
  const raw = err?.message || String(err);
  let text = raw;
  try {
    const parsed = JSON.parse(raw);
    text = parsed?.error?.message || raw;
  } catch {
    // not JSON — use raw as-is
  }
  return text.length > 500 ? `${text.slice(0, 500)}…` : text;
}

const IMAGE_DELAY_MS = 3000; // small delay between Gemini calls, same as the live pipeline, to respect rate limits

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// imageConfig.imageSize support is not re-detected here the way server/lib/
// imagePipeline.js does (an installed-@google/genai-version check) —
// server/gen resolves the SAME server/node_modules/@google/genai install
// (server/package.json pins ^2.13.0), and imagePipeline.js already
// confirmed directly against that exact installed package that this
// version supports it. Re-deriving an already-established fact for the
// same dependency install would be pure duplication.
async function generateOneImage(ai, entry, model, resolution) {
  const aspect = snapToNearestGeminiAspect(entry.width, entry.height);
  const response = await ai.models.generateContent({
    model,
    contents: entry.prompt,
    config: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: aspect, imageSize: resolution } },
  });
  const part = response.candidates?.[0]?.content?.parts?.find((p) => p.inlineData);
  if (!part) throw new Error('No image data in Gemini response');
  return Buffer.from(part.inlineData.data, 'base64');
}

// Deliberately DIFFERENT from server/lib/imagePipeline.js here: that
// pipeline always force-converts to .webp and hands the corrected filename
// forward to whatever consumes it next. Here, the filename was already
// decided upstream by designAgent.js and is already baked verbatim into a
// page component's own `<img src="/images/<filename>">` JSX before this
// stage ever runs (see run-design.js) — silently renaming the extension
// here without also patching that already-written JSX text would just
// produce a 404. Respecting manifest.json's given extension exactly keeps
// "manifest filename == file on disk == what the JSX already references"
// true with zero other files needing to change.
function formatFromFilename(filename) {
  const ext = (filename.split('.').pop() || '').toLowerCase();
  if (ext === 'png') return 'png';
  if (ext === 'webp') return 'webp';
  return 'jpeg'; // .jpg/.jpeg, and the safe fallback for anything unrecognized
}

async function resizeAndEncode(buffer, width, height, format) {
  // No withoutEnlargement + higher quality (webp 90, jpeg 92): always fill the
  // exact slot so the browser never upscales a too-small image into blur.
  const pipeline = sharp(buffer).resize(width, height, { fit: 'cover' });
  if (format === 'png') return pipeline.png({ quality: 90 }).toBuffer();
  if (format === 'webp') return pipeline.webp({ quality: 90 }).toBuffer();
  return pipeline.jpeg({ quality: 92 }).toBuffer();
}

// manifest: the array shape run-design.js writes to runs/<name>/manifest.json
// — each entry has id/filename/prompt/aspect/width/height/section/alt/page.
// outDir: the site's public/images/ directory to write real files into
// (caller creates the run's site/ tree via assembleSite() — this function
// only needs outDir to exist, which it creates itself if not). Sequential,
// not parallel, to respect rate limits, same as server/lib/imagePipeline.js;
// one retry per entry; a failed entry is recorded and skipped, never fails
// the rest of the run. Never throws — a missing GEMINI_API_KEY degrades
// every entry to a clearly-labeled failure instead, same "optional,
// degrade gracefully" convention as the live pipeline.
export async function generateImages(manifest, outDir, config, usageContext = {}) {
  if (!process.env.GEMINI_API_KEY) {
    for (const entry of manifest) {
      recordUsage({
        ...usageContext,
        action: usageContext.action || 'new_site',
        step: 'image',
        provider: 'google',
        model: config?.images?.model || 'gemini-3-pro-image',
        images: 0,
        meta: { manifest_id: entry.id, page: entry.page, error: 'GEMINI_API_KEY not set — image generation skipped' },
      });
    }
    return manifest.map((entry) => ({
      id: entry.id,
      filename: entry.filename,
      status: 'failed',
      error: 'GEMINI_API_KEY not set — image generation skipped',
    }));
  }

  const model = config?.images?.model || 'gemini-3-pro-image';
  const resolution = config?.images?.resolution || '2K';
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

  await fs.mkdir(outDir, { recursive: true });

  const results = [];
  for (const entry of manifest) {
    let buffer = null;
    let lastError = null;
    try {
      buffer = await generateOneImage(ai, entry, model, resolution);
    } catch (err) {
      lastError = err;
      await delay(IMAGE_DELAY_MS);
      try {
        buffer = await generateOneImage(ai, entry, model, resolution);
      } catch (err2) {
        lastError = err2;
      }
    }

    if (!buffer) {
      const errMsg = extractErrorMessage(lastError);
      results.push({ id: entry.id, filename: entry.filename, status: 'failed', error: errMsg });
      recordUsage({
        ...usageContext,
        action: usageContext.action || 'new_site',
        step: 'image',
        provider: 'google',
        model,
        images: 0,
        meta: { manifest_id: entry.id, page: entry.page, error: errMsg },
      });
      await delay(IMAGE_DELAY_MS);
      continue;
    }

    try {
      const format = formatFromFilename(entry.filename);
      const optimized = await resizeAndEncode(buffer, entry.width, entry.height, format);
      await fs.writeFile(path.join(outDir, entry.filename), optimized);
      results.push({ id: entry.id, filename: entry.filename, status: 'generated' });
      recordUsage({
        ...usageContext,
        action: usageContext.action || 'new_site',
        step: 'image',
        provider: 'google',
        model,
        images: 1,
        meta: { manifest_id: entry.id, page: entry.page },
      });
    } catch (err) {
      const errMsg = extractErrorMessage(err);
      results.push({ id: entry.id, filename: entry.filename, status: 'failed', error: errMsg });
      recordUsage({
        ...usageContext,
        action: usageContext.action || 'new_site',
        step: 'image',
        provider: 'google',
        model,
        images: 0,
        meta: { manifest_id: entry.id, page: entry.page, error: errMsg },
      });
    }

    await delay(IMAGE_DELAY_MS);
  }

  return results;
}

// ==== post-generation verification ====
//
// Confirms two directions of consistency between manifest.json (what
// designAgent.js said it needed) and the real generated output — a run
// that "succeeds" per generateImages() above can still 404 in the browser
// if a JSX page references a filename that never made it to disk (a failed
// entry, or a manifest/JSX spelling mismatch that slipped past
// designAgent.js's own instructions), or if a generated file sits unused
// because no page actually references it (wasted spend, and a signal
// something drifted). Catches this at generation time, in the terminal,
// rather than as a silent <img> 404 once the site is actually served.

const IMG_SRC_RE = /src=["']\/images\/([^"'{}]+)["']/g;

// Recursively finds every .jsx file under a run's site/ tree that could
// plausibly contain an <img>/MotionImage reference — page components live
// both as run-design.js's original FLAT output (runs/<name>/site/<route>/
// page.jsx) and, once assembleSite() has run, ALSO copied under
// site/app/<route>/page.jsx; scanning the whole tree (components/ included)
// rather than guessing which shape is present today means this
// verification works correctly whether run-images.js is invoked before or
// after run-assemble.js — the same order-independence run-images.js's own
// header comment already documents. public/ is skipped (it holds the
// generated binary images themselves, not JSX), as is node_modules if ever
// present. Never throws — an unreadable directory/file is simply skipped,
// same "one bad entry never blocks the report" convention as
// generateImages() above.
async function findJsxFiles(dir) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === 'public') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await findJsxFiles(full)));
    } else if (entry.isFile() && entry.name.endsWith('.jsx')) {
      files.push(full);
    }
  }
  return files;
}

// Returns Map<filename, absoluteJsxFilePath[]> — every /images/<filename>
// referenced by any <img>/MotionImage src across every .jsx file found,
// with the list of files that reference it (a filename referenced by more
// than one page is legitimate, e.g. a shared hero image reused across
// pages, so this is a list, not a single path).
async function scanJsxImageReferences(siteDir) {
  const jsxFiles = await findJsxFiles(siteDir);
  const referencedBy = new Map();
  for (const file of jsxFiles) {
    let text;
    try {
      text = await fs.readFile(file, 'utf8');
    } catch {
      continue;
    }
    IMG_SRC_RE.lastIndex = 0;
    let match;
    while ((match = IMG_SRC_RE.exec(text))) {
      const filename = match[1];
      if (!referencedBy.has(filename)) referencedBy.set(filename, []);
      referencedBy.get(filename).push(file);
    }
  }
  return referencedBy;
}

// { manifest, outDir, siteDir } — manifest is the full array from
// manifest.json (every entry, not just ones generateImages() reported as
// "generated" — this checks the real filesystem independently, a second
// source of truth rather than trusting that array alone). outDir is the
// site's public/images/ directory; siteDir is the run's site/ root (the
// tree scanned for .jsx page references). Never throws; only ever reports —
// callers decide what, if anything, to do with a non-ok result.
export async function verifyImages({ manifest, outDir, siteDir }) {
  const onDisk = new Set();
  for (const entry of manifest) {
    try {
      await fs.access(path.join(outDir, entry.filename));
      onDisk.add(entry.filename);
    } catch {
      // not present on disk — falls into missingOnDisk below
    }
  }

  const referencedBy = await scanJsxImageReferences(siteDir);
  const referencedFilenames = new Set(referencedBy.keys());

  const missingOnDisk = manifest.map((e) => e.filename).filter((f) => !onDisk.has(f));
  const referencedButMissing = [...referencedFilenames]
    .filter((f) => !onDisk.has(f))
    .map((filename) => ({ filename, referencedBy: referencedBy.get(filename) }));
  const generatedButUnreferenced = [...onDisk].filter((f) => !referencedFilenames.has(f));

  return {
    totalManifestEntries: manifest.length,
    presentOnDisk: onDisk.size,
    missingOnDisk,
    referencedButMissing,
    generatedButUnreferenced,
    ok: referencedButMissing.length === 0,
  };
}
