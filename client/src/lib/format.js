// Plain, dependency-free date formatting for a Postgres timestamptz string
// (landingpage_projects.created_at, etc.) — no date library, matching this
// project's own minimal-dependency convention.
export function formatDate(iso) {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}
