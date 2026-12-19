import { GoogleGenAI } from '@google/genai';
import sharp from 'sharp';
import fs from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { supabase } from './supabase.js';
import { callBridgeTool, normalizeManifest } from './mcpBridge.js';
import { setStage } from './stages.js';
import { runGithubSync } from './githubSync.js';
import { recordUsage } from './usage.js';

const require = createRequire(import.meta.url);

// Split out from buildPoller.js on purpose, despite this project's usual
// "own file only if shared across multiple files" rule — see the Code style
// section of CLAUDE.md for why readability won here even with one caller.
const GEMINI_MODEL = process.env.GEMINI_IMAGE_MODEL || 'gemini-3-pro-image';
const GEMINI_IMAGE_RESOLUTION = process.env.GEMINI_IMAGE_RESOLUTION || '2K';
const IMAGE_DELAY_MS = 3000; // small delay between Gemini calls (generation + retry) to respect rate limits
const BUCKET = 'landingpage-images';

// imageConfig.imageSize is confirmed present in @google/genai@2.13.0's own
// type definitions (checked directly against the installed package) —
// there's no live-API feature-detection available without an extra round
// trip, so an installed-version check is the deterministic proxy for
// "does this SDK support it." An older/unexpected installed version (or any
// failure reading its package.json) degrades to skipping the field and
// logging once at startup, rather than risking an unrecognized-field error
// from the API on every single image call.
const MIN_SDK_VERSION_FOR_IMAGE_SIZE = '2.13.0';

function compareVersions(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

// require('@google/genai/package.json') is blocked by that package's own
// "exports" map (subpath not defined) — so the installed version is instead
// found by resolving the package's real entry file and walking up the
// filesystem to its package.json, the same technique tools like
// read-pkg-up use. Confirmed directly against the installed package here.
function readGenaiPackageJson() {
  let dir = path.dirname(require.resolve('@google/genai'));
  for (let i = 0; i < 8; i++) {
    const candidate = path.join(dir, 'package.json');
    if (existsSync(candidate)) {
      const pkg = JSON.parse(readFileSync(candidate, 'utf8'));
      if (pkg.name === '@google/genai') return pkg;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break; // reached filesystem root without finding it
    dir = parent;
  }
  throw new Error('could not locate @google/genai package.json');
}

function detectImageSizeSupport() {
  try {
    const { version } = readGenaiPackageJson();
    const supported = compareVersions(version, MIN_SDK_VERSION_FOR_IMAGE_SIZE) >= 0;
    if (!supported) {
      console.warn(
        `[image-gen] @google/genai@${version} is older than ${MIN_SDK_VERSION_FOR_IMAGE_SIZE} — imageConfig.imageSize is not known to be supported, skipping GEMINI_IMAGE_RESOLUTION (requesting default resolution only)`
      );
    }
    return supported;
  } catch (err) {
    console.warn(`[image-gen] Could not determine @google/genai version — skipping imageConfig.imageSize: ${err.message}`);
    return false;
  }
}

const IMAGE_SIZE_SUPPORTED = detectImageSizeSupport();

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Gemini's SDK throws an ApiError whose .message is itself a JSON string
// (`{"error":{"code":...,"message":"..."}}`) — unwrap it so the stored/logged
// text is the actual quota/auth/validation reason, not a wall of raw JSON.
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

// Gemini's imageConfig.aspectRatio only accepts this fixed enum — a manifest
// entry's free-text "aspect" field (Claude's own wording, e.g. the standard
// "1.91:1" og-image convention) can easily fall outside it, and Gemini
// rejects the whole call rather than rounding. Confirmed as a real failure:
// og-image's manifest entry ({ width: 1200, height: 630, aspect: "1.91:1" })
// failed both attempts with "aspect_ratio must be one of '1:1', '1:4', ...".
const GEMINI_ALLOWED_ASPECTS = ['1:1', '1:4', '1:8', '2:3', '3:2', '3:4', '4:1', '4:3', '4:5', '5:4', '8:1', '9:16', '16:9', '21:9'];
const GEMINI_ASPECT_VALUES = GEMINI_ALLOWED_ASPECTS.map((label) => {
  const [w, h] = label.split(':').map(Number);
  return { label, value: w / h };
});

// Derives the aspect from width/height rather than trusting the manifest's
// own "aspect" string — width/height are always numeric and are already the
// authoritative target sharp resizes to afterward (fit: 'cover'), so
// snapping the Gemini REQUEST to the nearest valid enum changes nothing
// about the final image's dimensions/crop, it only stops Gemini rejecting
// the call outright for an aspect it doesn't support.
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

// Pure extraction of generateImages()'s own sharp step — same resize/webp
// call, now a named, reusable function instead of inline. width/height are
// enforced regardless of what Gemini actually returned; fit:'cover' crops
// to fill exactly, withoutEnlargement never upscales past the source.
export async function resizeAndOptimizeImage(buffer, width, height) {
  // quality 90 (was 82) and NO withoutEnlargement: the file is always sized to
  // the exact slot, so the browser never has to upscale a too-small image into
  // blur (a real softness cause). sharp's lanczos3 upscale beats a CSS stretch.
  return sharp(buffer)
    .resize(width, height, { fit: 'cover' })
    .webp({ quality: 90 })
    .toBuffer();
}

export async function generateOneImage(ai, entry) {
  const aspect = snapToNearestGeminiAspect(entry.width, entry.height);
  const imageConfig = { aspectRatio: aspect };
  if (IMAGE_SIZE_SUPPORTED) {
    imageConfig.imageSize = GEMINI_IMAGE_RESOLUTION;
  }
  const response = await ai.models.generateContent({
    model: GEMINI_MODEL,
    contents: entry.prompt,
    config: { responseModalities: ['IMAGE'], imageConfig },
  });
  const part = response.candidates?.[0]?.content?.parts?.find((p) => p.inlineData);
  if (!part) throw new Error('No image data in Gemini response');
  return Buffer.from(part.inlineData.data, 'base64');
}

// image_generation stage: sequential (not parallel) to respect rate limits,
// one retry per entry, a failed entry is recorded and skipped — never fails
// the whole loop. width/height are enforced by sharp regardless of what
// Gemini actually returns; `aspect` is only a hint to Gemini itself.
async function generateImages(generationId, manifest, tempDir) {
  if (!process.env.GEMINI_API_KEY) {
    await setStage(generationId, 'image_generation', 'failed', 'GEMINI_API_KEY not set — image generation skipped');
    return [];
  }
  // Defensive, not the primary fix: by the time this runs, `manifest` should
  // already be a real array — both storeImageManifest's ask_question path
  // and its GitHub-file fallback (buildPoller.js) already normalize before
  // storing it (see mcpBridge.js's normalizeManifest for the real incident
  // this guards against: a real generation had the Agent write
  // image-manifest.json as an object keyed by id instead of an array). This
  // only matters for a row written before this fix, or any other future
  // write path into image_manifest — coerces the same way, or fails clearly
  // instead of silently iterating zero entries via a `for...of` on a plain
  // object.
  const normalized = normalizeManifest(manifest);
  if (!normalized) {
    await setStage(
      generationId,
      'image_generation',
      'failed',
      'image_manifest was not a JSON array (or an object of manifest entries)'
    );
    return [];
  }
  await setStage(generationId, 'image_generation', 'running');
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  const results = [];
  for (const entry of normalized) {
    let buffer = null;
    let lastError = null;
    try {
      buffer = await generateOneImage(ai, entry);
    } catch (err) {
      lastError = err;
      console.error(`[image-gen:${generationId}] entry ${entry.id} attempt 1 failed: ${extractErrorMessage(err)}`);
      await delay(IMAGE_DELAY_MS);
      try {
        buffer = await generateOneImage(ai, entry);
      } catch (err2) {
        lastError = err2;
        console.error(`[image-gen:${generationId}] entry ${entry.id} attempt 2 failed: ${extractErrorMessage(err2)}`);
      }
    }
    if (!buffer) {
      const errMsg = extractErrorMessage(lastError);
      results.push({ id: entry.id, section: entry.section, path: entry.path, storage_url: null, status: 'failed', error: errMsg });
      recordUsage({ generationId, action: 'new_site', step: 'image', provider: 'google', model: GEMINI_MODEL, images: 0, meta: { manifest_id: entry.id, page: entry.section, error: errMsg } });
    } else {
      const webpPath = entry.path.replace(/\.\w+$/, '.webp');
      const optimized = await resizeAndOptimizeImage(buffer, entry.width, entry.height);
      await fs.writeFile(path.join(tempDir, `${entry.id}.webp`), optimized);
      results.push({ id: entry.id, section: entry.section, path: webpPath, storage_url: null, status: 'generated' });
      recordUsage({ generationId, action: 'new_site', step: 'image', provider: 'google', model: GEMINI_MODEL, images: 1, meta: { manifest_id: entry.id, page: entry.section } });
    }
    await supabase.from('landingpage_generations').update({ generated_images: results }).eq('id', generationId);
    await delay(IMAGE_DELAY_MS);
  }
  // stage_status stays 'done' even with partial failures (one bad image
  // doesn't fail the pipeline) — but a summary is still recorded so it's
  // visible without opening the generated_images JSON.
  const failed = results.filter((r) => r.status === 'failed');
  // If every failure shares the same underlying error (e.g. a quota block
  // that hits every entry identically), surface it directly in the stage
  // summary so the cause is visible without opening generated_images jsonb.
  const sameError = failed.length > 0 && failed.every((r) => r.error === failed[0].error);
  const summary =
    failed.length > 0
      ? `${failed.length} of ${normalized.length} images failed to generate${sameError ? `: ${failed[0].error}` : ''}`
      : null;
  await setStage(generationId, 'image_generation', 'done', summary);
  return results;
}

// Every uploaded entry carries `section` (from the manifest — e.g. "hero",
// "service", "industry", "proof", "article", "og") alongside `id`/`path`, so
// this instruction can tell the Agent exactly which visible part of the
// site each image belongs to, not just a bare file path. Confirmed in real
// use that a bare curl-list-plus-"update images.ts" instruction only
// reliably gets a subset of the images actually wired (the rest stay on
// their fallback panel even though images.ts may claim otherwise) — this is
// the fix: label every image, be explicit that ALL of them (not "some") must
// end up rendering, and add a FINAL VERIFICATION checklist in the same style
// CREATE_PROMPT itself already uses, since that checklist convention is what
// forces the Agent to actually re-check its own work before reporting done.
//
// `logoUrl` (optional) is a completely separate asset from the Gemini
// manifest images above — it's the company's own uploaded brand logo
// (server/routes/generate.js, landingpage_projects.logo_url), already sitting in
// Storage with a known public URL by the time this runs, never generated or
// uploaded by this pipeline. Builds its own dedicated section, independent
// of whether any manifest images exist at all — see buildLogoSection below
// for why this can't simply piggyback on the images-only path.
function getLogoExtension(logoUrl) {
  const match = /\.(png|svg)(?:[?#]|$)/i.exec(logoUrl || '');
  return match ? match[1].toLowerCase() : 'png';
}

// Deliberately public/logo.<ext> — NOT public/logos/ (plural), which
// CREATE_PROMPT's IMAGE & MEDIA DISCIPLINE already reserves for the trust-
// strip of CLIENT/partner logos. This is the company's own single brand
// mark, a different concept entirely; colliding the two paths would risk
// the Agent mixing them up.
function buildLogoSection(logoUrl) {
  const ext = getLogoExtension(logoUrl);
  const logoPath = `public/logo.${ext}`;
  return `BRAND LOGO — the company has uploaded their own real logo, which must replace the current text-based brand mark:
1. Download it: curl -L "${logoUrl}" -o ${logoPath}
2. Wire it as the site's brand mark in BOTH the header/navbar AND the footer, replacing whatever text-based brand mark treatment is there now in both places.
3. In the header, render it inside a FIXED-HEIGHT container (e.g. a fixed h-10 or h-12 box) using object-contain with width: auto, so the logo scales — up or down — to fit that fixed height exactly. The header's own height must NEVER change because of the logo, regardless of whether the logo is wide, tall, or square.
4. Use the exact same fixed-height, object-contain approach for the footer's own logo placement (its own fixed height, independent of the header's).
5. Render it at high quality — crisp, never blurry, stretched, or distorted. If it's an SVG, use it directly (it scales perfectly at any size). If it's a PNG, size its container so it always displays sharply.
6. Do NOT change or break the header's layout, navigation, spacing, or any existing structure — the logo occupies its bounded container only; nothing else may shift or resize because of it.`;
}

// Exported for server/lib/imageVerify.js's image_verification stage (self-
// healing re-injection of missing images) — reuses this exact instruction
// builder rather than a second copy.
export function buildImageInjectionInstruction(uploaded, logoUrl) {
  const sections = [];

  if (uploaded.length) {
    const count = uploaded.length;
    const lines = uploaded.map(
      (r, i) => `${i + 1}. [section: ${r.section || 'unspecified'} — id: ${r.id}] curl -L "${r.storage_url}" -o ${r.path}`
    );
    sections.push(`Images have been generated and uploaded — there are ${count} images below, and ALL ${count} of them must end up visibly rendering on the live site, not just some of them:
${lines.join('\n')}

For EACH image listed above:
1. Download it with curl into the exact path shown.
2. Update that image's own entry in src/data/images.ts (matched by its id) so that slot's source points at the new local file.
3. Confirm the specific component/section named in brackets (e.g. "hero", "service", "industry", "proof", "article", "og") actually renders this image now — not just that images.ts was edited. Remove that slot's themed fallback panel since it now has a real image.

Do not stop after wiring a handful of these — every one of the ${count} images above must be individually confirmed, not assumed to be done because images.ts was updated.`);
  }

  if (logoUrl) {
    sections.push(buildLogoSection(logoUrl));
  }

  const verificationParts = [];
  if (uploaded.length) {
    verificationParts.push(
      `for every one of the ${uploaded.length} manifest images: it is visibly rendering in its real section (not a fallback icon panel), the Network tab shows 200 for its path (zero 404s), and there are zero broken-image icons anywhere on the site`
    );
  }
  if (logoUrl) {
    verificationParts.push(
      `the real logo (not the previous text-based brand mark) renders crisply in both the header and footer, the header's height is unchanged from before, and the logo never appears stretched, blurry, or cut off at any viewport width`
    );
  }

  return `${sections.join('\n\n')}

FINAL VERIFICATION (mandatory before reporting done — claims without checks are failures): reload the app and confirm ${verificationParts.join('; and ')}. Fix anything not yet correct, then report done.`;
}

// image_injection stage: upload every successfully-generated image to
// Supabase Storage (public bucket, see CLAUDE.md §9 for how it's created),
// then one bridge call telling the Agent to curl them all in (plus the
// logo, if one exists — see buildImageInjectionInstruction above).
// `logoUrl` doesn't affect the upload loop at all (it's already uploaded,
// see generateAndInjectImages below) — it only affects whether this stage
// has SOMETHING to inject when there are zero successfully-generated
// manifest images (a real, currently-common case: Gemini billing isn't
// enabled in production today, so image_generation fails 100% of the time
// there — without this, an uploaded logo would never get a chance to be
// wired in at all).
async function injectImages(generationId, replId, results, tempDir, logoUrl) {
  const generated = results.filter((r) => r.status === 'generated');
  if (!generated.length && !logoUrl) {
    await setStage(generationId, 'image_injection', 'failed', 'No generated images to inject');
    return;
  }
  await setStage(generationId, 'image_injection', 'running');

  const updated = [...results];
  for (const entry of updated) {
    if (entry.status !== 'generated') continue;
    try {
      const fileBuffer = await fs.readFile(path.join(tempDir, `${entry.id}.webp`));
      const storagePath = `${generationId}/${entry.id}.webp`;
      const { error: uploadError } = await supabase.storage
        .from(BUCKET)
        .upload(storagePath, fileBuffer, { contentType: 'image/webp', upsert: true });
      if (uploadError) throw uploadError;
      const { data: urlData } = supabase.storage.from(BUCKET).getPublicUrl(storagePath);
      entry.storage_url = urlData.publicUrl;
      entry.status = 'uploaded';
    } catch (err) {
      console.error(`Upload failed for ${entry.id}:`, err);
      entry.status = 'upload_failed';
    }
  }
  await supabase.from('landingpage_generations').update({ generated_images: updated }).eq('id', generationId);

  const uploaded = updated.filter((r) => r.status === 'uploaded');
  if (!uploaded.length && !logoUrl) {
    await setStage(generationId, 'image_injection', 'failed', 'All uploads failed');
    return;
  }

  if (logoUrl) {
    console.log(`[image-injection:${generationId}] including brand logo in this run's injection instruction — ${logoUrl}`);
  }

  const bridgeResult = await callBridgeTool('update_app_using_prompt', {
    replId,
    changeDescription: buildImageInjectionInstruction(uploaded, logoUrl),
  });
  if (bridgeResult.ok) {
    await setStage(generationId, 'image_injection', 'done');
  } else {
    await setStage(generationId, 'image_injection', 'failed', bridgeResult.data?.error || 'Injection bridge call failed');
  }
}

// Looks up this generation's project and its uploaded logo (if any) — same
// "callers only have generationId/replId in scope, so this looks up
// project_id itself" pattern githubSync.js's runGithubSync() already uses,
// rather than threading project_id through buildPoller.js's own call chain
// just for this. Never throws — a lookup failure just means no logo gets
// injected this run, same as if none was ever uploaded.
async function fetchProjectLogoUrl(generationId) {
  const { data: gen, error: genError } = await supabase
    .from('landingpage_generations')
    .select('project_id')
    .eq('id', generationId)
    .single();
  if (genError || !gen?.project_id) return null;
  const { data: project, error: projectError } = await supabase
    .from('landingpage_projects')
    .select('logo_url')
    .eq('id', gen.project_id)
    .single();
  if (projectError) return null;
  return project?.logo_url || null;
}

// Entry point, called from buildPoller.js's storeImageManifest() right
// after image_manifest is stored. Owns the per-generation temp working dir
// end to end (created here, always cleaned up here).
export async function generateAndInjectImages(generationId, replId, manifest) {
  const tempDir = path.join(os.tmpdir(), 'landingpage-images', generationId);
  await fs.mkdir(tempDir, { recursive: true });
  const logoUrl = await fetchProjectLogoUrl(generationId);
  try {
    const results = await generateImages(generationId, manifest, tempDir);
    if (results.some((r) => r.status === 'generated') || logoUrl) {
      await injectImages(generationId, replId, results, tempDir, logoUrl);
    } else {
      await setStage(generationId, 'image_injection', 'failed', 'No generated images to inject');
    }
  } catch (err) {
    console.error(`Image pipeline error for generation ${generationId}:`, err);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
  // Runs whether the image stages produced anything or not — github_sync is
  // the next step regardless (see CLAUDE.md §7).
  await runGithubSync(generationId, replId);
}
