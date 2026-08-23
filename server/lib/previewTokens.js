import crypto from 'node:crypto';

// In-memory only — same "ephemeral, fine to lose on a restart" convention
// as buildPoller.js's own activePolls Map (CLAUDE.md §5.6, the only other
// cross-request in-memory state in this codebase). A token lost to a
// restart just means the preview iframe needs a fresh one, which
// ProjectDetail.jsx re-fetches automatically the next time it renders —
// nothing worth persisting for something this short-lived and low-stakes.
const TOKEN_TTL_MS = 30 * 60 * 1000; // 30 minutes

const tokens = new Map(); // token -> { projectId, userId, expiresAt }

// Piggybacks on real usage (called every time a token is issued) rather
// than a dedicated setInterval — this is a low-volume, best-effort cleanup,
// not something that needs its own timer registered in server/index.js.
function sweepExpired() {
  const now = Date.now();
  for (const [token, entry] of tokens) {
    if (entry.expiresAt <= now) tokens.delete(token);
  }
}

// Issues a fresh, random, project-scoped token. Ownership itself is
// verified by the CALLER (server/routes/preview.js's authenticated
// GET /api/preview-token/:projectId, behind the normal Bearer/requireAuth
// gate) before this is ever called — this function only records the grant.
export function issuePreviewToken(projectId, userId) {
  sweepExpired();
  const token = crypto.randomBytes(24).toString('hex');
  const expiresAt = Date.now() + TOKEN_TTL_MS;
  tokens.set(token, { projectId, userId, expiresAt });
  return { token, expiresAt };
}

// Called on every raw preview-file request (server/routes/preview.js's
// GET /api/preview/:projectId/:token/*, deliberately unauthenticated — see
// that file's own comment for why). Returns { ok: false } for a missing,
// expired, or wrong-project token — the caller always responds 404 either
// way, never distinguishing which, so a wrong/expired/guessed token can't
// be used to probe whether a project id exists.
export function verifyPreviewToken(projectId, token) {
  const entry = tokens.get(token);
  if (!entry) return { ok: false };
  if (entry.expiresAt <= Date.now()) {
    tokens.delete(token);
    return { ok: false };
  }
  if (entry.projectId !== projectId) return { ok: false };
  return { ok: true, userId: entry.userId };
}
