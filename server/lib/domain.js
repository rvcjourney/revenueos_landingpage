import * as tldts from 'tldts';
import { BASE_DOMAIN } from './platformDomain.js';

// Public-suffix-aware parsing via `tldts` (chosen over `psl`): both parse
// the Public Suffix List, but tldts is the more actively maintained of the
// two, has a small dependency footprint (one sub-dependency, tldts-core),
// and its `parse()` result already gives exactly the fields this needs
// (`subdomain`, `domain`, `isIcann`) with no extra glue code. A naive
// "count the dots" apex/subdomain heuristic would misclassify a domain
// under a multi-label public suffix — e.g. "mycompany.co.uk" would look
// like a subdomain of "co.uk" — which is exactly the class of bug a
// PSL-aware library exists to prevent; confirmed directly against tldts:
// "mycompany.co.uk" -> subdomain "" (apex), "blog.mycompany.co.uk" ->
// subdomain "blog".

const DEFAULT_VPS_PUBLIC_IP = '72.60.99.90';

function getVpsPublicIp() {
  return process.env.VPS_PUBLIC_IP || DEFAULT_VPS_PUBLIC_IP;
}

// Crude but sufficient IPv4/IPv6-literal check — this only needs to catch
// "someone typed an IP instead of a domain," not achieve exhaustive RFC
// validation. A real hostname label never contains a colon, so that alone
// rules out every IPv6 literal.
const IPV4_RE = /^(\d{1,3}\.){3}\d{1,3}$/;
function looksLikeIp(value) {
  return IPV4_RE.test(value) || value.includes(':');
}

// Validates a bare domain string (no protocol, no path, not an IP,
// well-formed labels, a recognized public suffix) and classifies it
// apex vs. subdomain. `projectSlug` is required — the subdomain case's
// dnsTarget is that specific project's own <slug>.<BASE_DOMAIN>, not a
// global constant, so there's no meaningful result without it.
//
// Normalization is deliberately minimal: lowercase + trim only. No
// www-stripping, no reordering — "www.mycompany.com" is stored and
// validated as exactly that, never silently rewritten to
// "mycompany.com" or vice versa.
export function validateDomain(rawDomain, projectSlug) {
  const input = (rawDomain || '').trim().toLowerCase();

  if (!input) return { valid: false, error: 'Domain is required' };
  if (input.includes('://')) return { valid: false, error: 'Enter a bare domain, without http:// or https://' };
  if (input.includes('/')) return { valid: false, error: 'Enter a bare domain, without a path' };
  if (looksLikeIp(input)) return { valid: false, error: 'Enter a domain name, not an IP address' };
  if (input.length > 253) return { valid: false, error: 'Domain is too long' };

  const labels = input.split('.');
  if (labels.length < 2) return { valid: false, error: 'Enter a full domain, e.g. mycompany.com' };
  for (const label of labels) {
    if (!label || label.length > 63 || !/^[a-z0-9-]+$/.test(label) || label.startsWith('-') || label.endsWith('-')) {
      return { valid: false, error: `"${label}" is not a valid domain label` };
    }
  }

  const parsed = tldts.parse(input, { allowPrivateDomains: false });
  if (!parsed.isIcann || !parsed.domain) {
    return { valid: false, error: 'Domain does not have a recognized public suffix (e.g. .com, .co.uk)' };
  }

  // tldts reports '' for `subdomain` exactly when the input IS the
  // registrable domain itself (the apex) — non-empty for anything else
  // (www, blog, a.b.c, ...).
  const isApex = !parsed.subdomain;

  const dnsTarget = isApex ? getVpsPublicIp() : `${projectSlug}.${BASE_DOMAIN}`;

  return { valid: true, normalized: input, isApex, dnsTarget };
}
