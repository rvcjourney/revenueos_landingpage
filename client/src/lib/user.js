// Shared Supabase Auth user display helpers — previously inline only in
// Dashboard.jsx's own displayName(); now also used by Sidebar.jsx for the
// account block, so a user's name/initials read the same everywhere.
// Google sign-in auto-populates full_name/name; email/password sign-up
// collects an optional name (Login.jsx); anyone with neither still gets a
// real value derived from their email instead of nothing.
export function displayName(user) {
  const metaName = user?.user_metadata?.full_name || user?.user_metadata?.name;
  if (metaName) return metaName.split(' ')[0];
  return user?.email?.split('@')[0] || 'there';
}

export function userInitials(user) {
  const metaName = user?.user_metadata?.full_name || user?.user_metadata?.name;
  const source = metaName || user?.email?.split('@')[0] || '?';
  const parts = source.trim().split(/\s+/);
  const initials = parts
    .slice(0, 2)
    .map((p) => p[0])
    .join('');
  return initials.toUpperCase();
}
