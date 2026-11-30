// Single source of truth for this platform's own domain(s) — introduced
// when b2botix.ai's DNS went dead (2026-11) and the platform moved to
// forgegrowth.agency. Every file that used to hardcode "b2botix.ai"/
// "studio.b2botix.ai"/"pseo.b2botix.ai" imports from here instead.
// Env-overridable with the new domain as the default, same "optional, sane
// default" convention as VPS_PUBLIC_IP/CADDY_SITES_DIR (CLAUDE.md §4) —
// none of these are in env.js's REQUIRED_ENV_VARS.
export const BASE_DOMAIN = process.env.BASE_DOMAIN || 'forgegrowth.agency';
export const STUDIO_URL = process.env.STUDIO_URL || 'https://studio.forgegrowth.agency';
export const PSEO_URL = process.env.PSEO_URL || 'https://pseo.forgegrowth.agency';
export const LEADS_ENDPOINT = `${STUDIO_URL}/api/leads`;

// Still accepted for CORS, transitionally, until every already-generated
// site (a separate, client-repo-by-client-repo migration) is updated off
// its old <slug>.b2botix.ai subdomain and lead-form endpoint. Never add to
// this list — it only ever shrinks as old sites get migrated.
const LEGACY_DOMAINS = ['b2botix.ai'];

export function isPlatformHostname(hostname) {
  return [BASE_DOMAIN, ...LEGACY_DOMAINS].some((d) => hostname === d || hostname.endsWith(`.${d}`));
}
