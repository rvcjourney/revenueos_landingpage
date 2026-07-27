import { GoogleGenAI } from '@google/genai';
import sharp from 'sharp';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { supabase } from './supabase.js';
import { callBridgeTool } from './mcpBridge.js';
import { setStage } from './stages.js';
import { runGithubSync } from './githubSync.js';

// Split out from buildPoller.js on purpose, despite this project's usual
// "own file only if shared across multiple files" rule — see the Code style
// section of CLAUDE.md for why readability won here even with one caller.
const GEMINI_MODEL = process.env.GEMINI_IMAGE_MODEL || 'gemini-2.5-flash-image';
const IMAGE_DELAY_MS = 3000; // small delay between Gemini calls (generation + retry) to respect rate limits
const BUCKET = 'lpb-images';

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

async function generateOneImage(ai, entry) {
  const response = await ai.models.generateContent({
    model: GEMINI_MODEL,
    contents: entry.prompt,
    config: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: entry.aspect || '1:1' } },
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
  await setStage(generationId, 'image_generation', 'running');
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  const results = [];
  for (const entry of manifest) {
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
      results.push({ id: entry.id, path: entry.path, storage_url: null, status: 'failed', error: extractErrorMessage(lastError) });
    } else {
      const webpPath = entry.path.replace(/\.\w+$/, '.webp');
      const optimized = await sharp(buffer)
        .resize(entry.width, entry.height, { fit: 'cover' })
        .webp({ quality: 82 })
        .toBuffer();
      await fs.writeFile(path.join(tempDir, `${entry.id}.webp`), optimized);
      results.push({ id: entry.id, path: webpPath, storage_url: null, status: 'generated' });
    }
    await supabase.from('lpb_generations').update({ generated_images: results }).eq('id', generationId);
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
      ? `${failed.length} of ${manifest.length} images failed to generate${sameError ? `: ${failed[0].error}` : ''}`
      : null;
  await setStage(generationId, 'image_generation', 'done', summary);
  return results;
}

function buildImageInjectionInstruction(uploaded) {
  const lines = uploaded.map((r) => `curl -L "${r.storage_url}" -o ${r.path}`);
  return `Images have been generated and uploaded. Wire them in:
${lines.join('\n')}

For each: download with curl into the exact path shown, update src/data/images.ts so that slot points at its local file, and remove the themed fallback panel for that slot since it now has a real image. Verify no 404s and no broken images remain.`;
}

// image_injection stage: upload every successfully-generated image to
// Supabase Storage (public bucket, see CLAUDE.md §9 for how it's created),
// then one bridge call telling the Agent to curl them all in.
async function injectImages(generationId, replId, results, tempDir) {
  const generated = results.filter((r) => r.status === 'generated');
  if (!generated.length) {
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
  await supabase.from('lpb_generations').update({ generated_images: updated }).eq('id', generationId);

  const uploaded = updated.filter((r) => r.status === 'uploaded');
  if (!uploaded.length) {
    await setStage(generationId, 'image_injection', 'failed', 'All uploads failed');
    return;
  }

  const bridgeResult = await callBridgeTool('update_app_using_prompt', {
    replId,
    changeDescription: buildImageInjectionInstruction(uploaded),
  });
  if (bridgeResult.ok) {
    await setStage(generationId, 'image_injection', 'done');
  } else {
    await setStage(generationId, 'image_injection', 'failed', bridgeResult.data?.error || 'Injection bridge call failed');
  }
}

// Entry point, called from buildPoller.js's storeImageManifest() right
// after image_manifest is stored. Owns the per-generation temp working dir
// end to end (created here, always cleaned up here).
export async function generateAndInjectImages(generationId, replId, manifest) {
  const tempDir = path.join(os.tmpdir(), 'lpb-images', generationId);
  await fs.mkdir(tempDir, { recursive: true });
  try {
    const results = await generateImages(generationId, manifest, tempDir);
    if (results.some((r) => r.status === 'generated')) {
      await injectImages(generationId, replId, results, tempDir);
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
