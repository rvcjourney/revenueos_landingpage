export function makeProjectId(companyName) {
  const base =
    (companyName || 'project')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'project';
  const suffix = Math.random().toString(36).slice(2, 6);
  return `${base}-${suffix}`;
}
