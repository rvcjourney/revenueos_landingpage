import { supabase } from './supabase.js';

// Leaves comfortable room for a "-NN" collision suffix while staying well
// under the 63-char DNS label limit that <slug>.<platform domain>
// (lib/deploy.js's BASE_DOMAIN) has to respect.
const MAX_BASE_LENGTH = 40;

// Lowercases, collapses every run of non-alphanumeric characters to a
// single hyphen, and trims leading/trailing hyphens — "MOTM Technologies"
// -> "motm-technologies", "MOTM" -> "motm". The second trim (after the
// length slice) cleans up a trailing hyphen the truncation can leave behind
// if it cuts right after a hyphen. Falls back to "project" only if nothing
// alphanumeric survives at all (e.g. a company name that's pure emoji/
// punctuation) — collision handling below still keeps that safe and unique
// ("project", "project-2", ...) rather than needing a separate edge case.
function slugifyBase(companyName) {
  const base = (companyName || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_BASE_LENGTH)
    .replace(/-+$/g, '');
  return base || 'project';
}

// Builds a clean, human-readable project id from the company name — no
// random hash suffix. landingpage_projects.id doubles as this project's subdomain
// (<id>.<platform domain>, lib/deploy.js/lib/platformDomain.js) and GitHub repo name suffix
// (client-<id>, lib/githubSync.js), so it must be globally unique across
// EVERY user's project, not just readable — checked directly against
// landingpage_projects (a global table, not scoped by user_id, since a subdomain is
// a global namespace regardless of who owns which project). Collisions get
// a short numeric suffix (motm-2, motm-3, ...), never a random one — the
// whole point of this rewrite.
export async function makeProjectId(companyName) {
  const base = slugifyBase(companyName);

  // Matches the base itself (LIKE's trailing % also matches zero
  // characters) plus every "<base>-<anything>" row — deliberately broader
  // than just numeric suffixes; the actual collision decision below only
  // ever checks exact-string membership (`${base}-2`, `${base}-3`, ...), so
  // an unrelated slug that merely shares the prefix (e.g. "motm-solutions"
  // when base is "motm") gets fetched but never mistaken for a collision.
  const { data: existing, error } = await supabase.from('landingpage_projects').select('id').like('id', `${base}%`);
  if (error) {
    // Same "don't let a Supabase hiccup block project creation" posture as
    // the rest of this codebase (e.g. generate.js's own insert-failure
    // fallback) — but returning the bare base unchecked here risks an
    // actual silent id collision (two projects, one subdomain), so this
    // falls back to the OLD random-suffix behavior instead, which is at
    // least still safe even though it's no longer clean.
    console.error('[slug] Supabase select from landingpage_projects failed — falling back to a random suffix:', error);
    return `${base}-${Math.random().toString(36).slice(2, 6)}`;
  }

  const existingIds = new Set((existing || []).map((p) => p.id));
  if (!existingIds.has(base)) return base;

  let n = 2;
  while (existingIds.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}
