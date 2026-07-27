// ADMIN_USER_IDS is an optional, comma-separated list of Supabase user ids
// exempt from the one-project-per-user limit (server/routes/generate.js) —
// used for the project owner's own demo/test projects. Not in env.js's
// required-vars list since the app works fine with it unset (nobody's
// exempt, the limit just applies to everyone).
const ADMIN_USER_IDS = new Set(
  (process.env.ADMIN_USER_IDS || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean)
);

export function isAdminUser(userId) {
  return ADMIN_USER_IDS.has(userId);
}
