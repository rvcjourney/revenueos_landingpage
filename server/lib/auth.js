import { supabase } from './supabase.js';

// Verifies the bearer token against Supabase Auth (supabase.auth.getUser())
// rather than verifying the JWT locally — no new dependency, no secret to
// manage, and this app's request volume doesn't justify the extra
// complexity. Attaches req.user = { id, email } on success.
export async function requireAuth(req, res, next) {
  const match = (req.headers.authorization || '').match(/^Bearer (.+)$/);
  if (!match) {
    return res.status(401).json({ error: 'missing bearer token' });
  }
  const { data, error } = await supabase.auth.getUser(match[1]);
  if (error || !data?.user) {
    // Logged so a 401 is diagnosable from `docker compose logs server`:
    // "Invalid API key" = SUPABASE_KEY wrong; a JWT/signature error = the UI
    // and server point at different Supabase projects; "expired" = normal.
    console.warn(`[auth] 401 on ${req.method} ${req.originalUrl}: ${error?.message || 'no user for token'}`);
    return res.status(401).json({ error: 'invalid or expired token' });
  }
  req.user = { id: data.user.id, email: data.user.email };
  next();
}
