// Mirrors server/gen/intentSchema.js's presetIntents exactly — duplicated
// here (not imported) since that file lives outside this Vite project's
// root in a separate Node-only runtime. Keep both lists in sync by hand if
// either changes. Single source of truth on the frontend side: NewProject.jsx
// (the form that writes `intent`) and any read-only display of it (project
// cards) both import this instead of keeping their own copies.
export const INTENT_PRESETS = [
  { value: 'marketing', label: 'Marketing site' },
  { value: 'lead-generation', label: 'Lead generation' },
  { value: 'export-business', label: 'Export business' },
  { value: 'ecommerce', label: 'Ecommerce' },
  { value: 'saas-product', label: 'SaaS product' },
  { value: 'services-firm', label: 'Services firm' },
  { value: 'portfolio', label: 'Portfolio' },
  { value: 'other', label: 'Other' },
];

// Read-only lookup for displaying a saved landingpage_projects.intent value (e.g. on
// a project card) — 'other' and an unrecognized/legacy/null value both
// render as nothing rather than a confusing label.
export function intentLabel(value) {
  if (!value || value === 'other') return null;
  return INTENT_PRESETS.find((p) => p.value === value)?.label || null;
}
