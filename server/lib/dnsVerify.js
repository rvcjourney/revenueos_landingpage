import dns from 'node:dns/promises';
import { logger } from './logger.js';

const LOG = '[domain:dns-verify]';
const DEFAULT_VPS_PUBLIC_IP = '72.60.99.90';

function getVpsPublicIp() {
  return process.env.VPS_PUBLIC_IP || DEFAULT_VPS_PUBLIC_IP;
}

function stripTrailingDot(name) {
  return name.toLowerCase().replace(/\.$/, '');
}

// Real DNS lookup against a landingpage_custom_domains row — apex domains must
// resolve (A) to the VPS IP; subdomains are expected to CNAME to
// <slug>.<platform domain> (lib/platformDomain.js's BASE_DOMAIN — the
// record's own dns_target already carries the right value, computed by
// lib/domain.js), falling back to a direct A record at the VPS IP for
// setups where a CNAME isn't used/available at that name. Never throws —
// a lookup failure (NXDOMAIN, timeout, no records at all) is the NORMAL,
// expected outcome for a domain the user hasn't finished configuring yet,
// not a bug; every path here resolves to a plain { verified, checkedRecords,
// detail } result so the caller (POST /:id/verify in routes/domains.js)
// never needs its own try/catch around this.
export async function verifyDomainDns(record) {
  const domain = record?.domain;
  const isApex = Boolean(record?.is_apex);
  const dnsTarget = record?.dns_target;

  try {
    if (isApex) {
      const addresses = await dns.resolve4(domain);
      const matched = addresses.includes(dnsTarget);
      return {
        verified: matched,
        checkedRecords: addresses,
        detail: matched ? null : `A record(s) [${addresses.join(', ') || 'none'}] do not include ${dnsTarget}`,
      };
    }

    // Subdomain — CNAME is the recommended setup, but some DNS
    // providers/plans don't support CNAME at every name, so a direct A
    // record pointed straight at the VPS IP is also accepted.
    let cnames = [];
    try {
      cnames = await dns.resolveCname(domain);
    } catch {
      // No CNAME record at this name at all (ENODATA/ENOTFOUND) — not a
      // failure in itself, just means "check for a direct A record instead."
    }
    const cnameMatched = cnames.some((c) => stripTrailingDot(c) === stripTrailingDot(dnsTarget));
    if (cnameMatched) {
      return { verified: true, checkedRecords: cnames, detail: null };
    }

    const vpsIp = getVpsPublicIp();
    const addresses = await dns.resolve4(domain).catch(() => []);
    const aMatched = addresses.includes(vpsIp);
    return {
      verified: aMatched,
      checkedRecords: cnames.length ? cnames : addresses,
      detail: aMatched ? null : `No CNAME to ${dnsTarget} and no A record to ${vpsIp} found`,
    };
  } catch (err) {
    logger.warn(`${LOG} lookup failed for ${domain}:`, err?.message || err);
    return { verified: false, checkedRecords: [], detail: `DNS lookup failed: ${err?.message || err}` };
  }
}
