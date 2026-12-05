import { supabase } from './supabase.js';

// Shared by server/routes/generate.js (initial upload, New Project form)
// and server/routes/generations.js (POST /:id/logo, the "Replace logo"
// action) — pulled out once a second caller needed it (CLAUDE.md §10's "own
// file only if shared across multiple files" rule).

// Never trusts the frontend's <input accept> alone. Keyed by the actual
// uploaded mimetype (not the original filename's extension, which could be
// spoofed) so the derived storage path always gets a real, matching
// extension.
export const ALLOWED_LOGO_MIME_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/svg+xml': 'svg' };
export const MAX_LOGO_SIZE_BYTES = 5 * 1024 * 1024;

// Validated up front, before any other work — an unsupported type or an
// oversized file is a clear 400 the user actually sees, not a silently
// swallowed `warnings` entry (uploadLogo() below still defends itself the
// same way, in case it's ever called from somewhere that skipped this).
export function validateLogoFile(file) {
  if (!ALLOWED_LOGO_MIME_TYPES[file.mimetype]) {
    return { ok: false, error: `Unsupported logo file type ("${file.mimetype}"). PNG, JPG, WEBP, or SVG only.` };
  }
  if (file.size > MAX_LOGO_SIZE_BYTES) {
    return { ok: false, error: `Logo file is too large (${(file.size / (1024 * 1024)).toFixed(1)}MB) — 5MB max.` };
  }
  return { ok: true };
}

// Uploads a logo to the shared public Storage bucket the Gemini image
// pipeline already uses (landingpage-images, see CLAUDE.md §7/§9), under a logos/
// prefix so it never collides with a generation's own per-id image paths.
// upsert: true makes this idempotent for a project id that already has a
// logo (the normal case for a "Replace logo" action). Never throws — an
// invalid file type or a Storage failure is recorded in `warnings` and the
// caller falls back to logo_url: null (the site falls back to a text
// wordmark), same "one failure never fails the whole request" convention as
// generate.js's extractUploadedFilesText()/scrapeWebsite().
export async function uploadLogo(file, projectId, warnings) {
  if (!file) return null;
  const ext = ALLOWED_LOGO_MIME_TYPES[file.mimetype];
  if (!ext) {
    warnings.push(`Logo upload skipped: unsupported file type "${file.mimetype}" — PNG, JPG, WEBP, or SVG only.`);
    return null;
  }
  const storagePath = `logos/${projectId}.${ext}`;
  // SVG-only hardening: an SVG can carry <script>/event-handler content that
  // executes if someone navigates directly to this public Storage URL
  // (rendered inline, in the storage domain's own security context) — the
  // same class of risk GitHub's raw-content hosting guards against for
  // user-uploaded SVGs. Content-Disposition: attachment is only honored by
  // browsers for a top-level navigation to the URL itself; it has no effect
  // on a subresource fetch like <img src="...">, so the generated site's own
  // usage (an <img> tag) is completely unaffected — only opening the raw URL
  // directly now downloads the file instead of rendering/executing it. Not
  // needed for PNG/JPG/WEBP (a raster image has no script-execution vector
  // when opened directly), so scoped to ext === 'svg' only.
  const uploadOptions = { contentType: file.mimetype, upsert: true };
  if (ext === 'svg') {
    uploadOptions.headers = { 'content-disposition': `attachment; filename="logo.svg"` };
  }
  const { error } = await supabase.storage.from('landingpage-images').upload(storagePath, file.buffer, uploadOptions);
  if (error) {
    console.error('Supabase Storage logo upload failed:', error);
    warnings.push(`Logo upload failed: ${error.message}`);
    return null;
  }
  const { data } = supabase.storage.from('landingpage-images').getPublicUrl(storagePath);
  return data.publicUrl;
}
