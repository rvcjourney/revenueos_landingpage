import { useEffect, useRef, useState } from 'react';
import { Check, Copy, ExternalLink, Link2, Trash2 } from 'lucide-react';
import { fetchCustomDomains, addCustomDomain, deleteCustomDomain, verifyCustomDomain } from '../api.js';
import Card from './ui/Card.jsx';
import Field from './ui/Field.jsx';
import Button from './ui/Button.jsx';
import Badge from './ui/Badge.jsx';
import Skeleton from './ui/Skeleton.jsx';

// dns_verified reuses the "approved" tone (accent) — reads naturally as
// "confirmed, one step before fully live," same tone-reuse convention this
// app already uses elsewhere (PseoPlan.jsx's own STATUS_TONE map) rather
// than inventing a new one.
const STATUS_TONE = { pending: 'neutral', dns_verified: 'approved', active: 'live', failed: 'failed' };
const STATUS_LABEL = { pending: 'Pending', dns_verified: 'DNS Verified', active: 'Active', failed: 'Failed' };

// How often a still-pending domain is quietly re-checked in the background,
// so a user doesn't have to keep clicking "Check now" themselves while
// waiting on DNS propagation (which is genuinely slow — minutes to hours).
const AUTO_RECHECK_MS = 20000;

// Same shape the backend computes (server/lib/domain.js's validateDomain())
// — re-derived here from any domain row so instructions are always shown
// correctly for a domain loaded from GET, not just right after it's added.
function buildInstructions(row) {
  return {
    type: row.is_apex ? 'A' : 'CNAME',
    name: row.is_apex ? '@' : row.domain.split('.')[0],
    value: row.dns_target,
  };
}

function CopyButton({ value }) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard access can fail (permissions, insecure context) — not
      // worth surfacing an error for a convenience button; the value is
      // still shown as plain selectable text either way.
    }
  }

  return (
    <button
      type="button"
      onClick={handleCopy}
      title="Copy"
      className="inline-flex items-center text-slate-400 hover:text-accent-600 shrink-0"
    >
      {copied ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
    </button>
  );
}

function DnsInstructions({ row }) {
  const { type, name, value } = buildInstructions(row);
  return (
    <div className="mt-2 rounded-lg bg-slate-50 border border-slate-200 p-3 text-xs space-y-2">
      <p className="text-slate-600">
        Add a <strong>{type} record</strong> at your domain registrar (GoDaddy, Namecheap, Cloudflare, etc.):
      </p>
      <div className="grid grid-cols-[3rem_1fr_auto] gap-x-3 gap-y-1.5 items-center">
        <span className="text-slate-400">Type</span>
        <span className="font-mono text-slate-900">{type}</span>
        <span />
        <span className="text-slate-400">Name</span>
        <span className="font-mono text-slate-900 truncate">{name}</span>
        <CopyButton value={name} />
        <span className="text-slate-400">Value</span>
        <span className="font-mono text-slate-900 truncate">{value}</span>
        <CopyButton value={value} />
      </div>
      <p className="text-slate-500">
        Log in to your domain registrar, go to its DNS settings, and add the record above. It can take a few minutes
        to a few hours to take effect.
      </p>
    </div>
  );
}

function DomainRow({ row, hasOwnWww, onVerify, onRemove, verifying, removing, confirmingRemove, onStartRemove, onCancelRemove, rowError }) {
  const showInstructions = row.status === 'pending' || row.status === 'failed';
  const liveUrl = `https://${row.domain}`;

  return (
    <div className="py-3 border-b border-slate-100 last:border-0">
      <div className="flex items-center gap-3 flex-wrap">
        <span className="text-sm font-medium text-slate-900 truncate flex-1 min-w-0">{row.domain}</span>
        <Badge tone={STATUS_TONE[row.status] || 'neutral'} className="shrink-0">
          {STATUS_LABEL[row.status] || row.status}
        </Badge>
        <Button variant="secondary" size="md" loading={verifying} onClick={onVerify} className="shrink-0">
          Check now
        </Button>
        {!confirmingRemove ? (
          <button
            type="button"
            onClick={onStartRemove}
            title="Disconnect domain"
            className="text-slate-400 hover:text-red-600 shrink-0"
          >
            <Trash2 className="w-4 h-4" />
          </button>
        ) : (
          <span className="flex items-center gap-2 text-xs shrink-0">
            <span className="text-slate-500">Remove?</span>
            <button type="button" onClick={onRemove} disabled={removing} className="text-red-600 font-medium hover:underline">
              {removing ? 'Removing…' : 'Yes'}
            </button>
            <button type="button" onClick={onCancelRemove} className="text-slate-500 hover:underline">
              Cancel
            </button>
          </span>
        )}
      </div>

      {row.status === 'active' && !row.last_error && (
        <p className="text-sm text-emerald-600 mt-2">
          ✅ Your site is live at{' '}
          <a
            href={liveUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium hover:underline inline-flex items-center gap-1"
          >
            {row.domain} <ExternalLink className="w-3 h-3" />
          </a>
        </p>
      )}

      {showInstructions && <DnsInstructions row={row} />}

      {row.status === 'pending' && (
        <p className="text-xs text-slate-400 mt-1.5">
          DNS not detected yet — this can take time. We'll keep checking automatically.
        </p>
      )}
      {/* A verified/active domain can still have a failed file mapping
          (e.g. the site hasn't finished its first deploy yet) — last_error
          being set means the normal "DNS looks good"/"live" message above
          would be actively misleading, so this replaces it instead of
          just appending to it. Self-heals automatically within a few
          minutes (server/lib/domainVerifyJob.js); no action needed here. */}
      {(row.status === 'dns_verified' || row.status === 'active') && row.last_error && (
        <p className="text-xs text-amber-600 mt-1.5">Still setting up — we keep retrying automatically. {row.last_error}</p>
      )}
      {row.status === 'dns_verified' && !row.last_error && (
        <p className="text-xs text-slate-400 mt-1.5">
          DNS looks good — we're setting up HTTPS now. This usually takes a few minutes.
        </p>
      )}
      {/* www.<apex> already works automatically (it 301-redirects to the
          apex, vps-deploy-service/custom-domains.caddy) — this is just
          telling the user the ONE DNS record that makes it actually
          resolve, same instructions shape as DnsInstructions above.
          Suppressed once www is connected as its OWN domain (hasOwnWww) —
          at that point it's serving its own site, not redirecting, and
          this hint would be actively wrong. */}
      {row.is_apex && (row.status === 'active' || row.status === 'dns_verified') && !hasOwnWww && (
        <p className="text-xs text-slate-400 mt-1.5">
          Want <span className="font-mono">www.{row.domain}</span> to work too? Add a{' '}
          <strong>CNAME</strong> record: <span className="font-mono">www</span> → <span className="font-mono">{row.domain}</span> (or an{' '}
          <strong>A</strong> record to <span className="font-mono">{row.dns_target}</span>). Once it points here, it'll
          redirect to {row.domain} automatically (picked up within a few minutes, or the next time you publish).
        </p>
      )}
      {row.status === 'failed' && (
        <p className="text-xs text-red-600 mt-1.5">
          We couldn't verify this domain yet. Double-check the DNS record above, then click "Check now".
        </p>
      )}
      {rowError && <p className="text-xs text-red-600 mt-1.5">{rowError}</p>}
    </div>
  );
}

export default function CustomDomainsSection({ projectId }) {
  const [domains, setDomains] = useState(null); // null = still loading
  const [loadError, setLoadError] = useState('');
  const [newDomain, setNewDomain] = useState('');
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState('');
  const [verifyingId, setVerifyingId] = useState(null);
  const [removingId, setRemovingId] = useState(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState(null);
  const [rowErrors, setRowErrors] = useState({}); // { [domainId]: message }
  const pollRef = useRef(null);

  useEffect(() => {
    fetchCustomDomains(projectId)
      .then(setDomains)
      .catch((err) => setLoadError(err.message));
  }, [projectId]);

  // Quiet background re-check — see AUTO_RECHECK_MS's own comment above.
  // Re-arms itself after every `domains` change and stops entirely once
  // nothing is left `pending`/`dns_verified` (or the component unmounts).
  useEffect(() => {
    clearTimeout(pollRef.current);
    if (!domains?.some((d) => d.status === 'pending' || d.status === 'dns_verified')) return undefined;

    pollRef.current = setTimeout(async () => {
      // Pending rows get a real DNS re-check; dns_verified rows are only
      // re-read — the server is already taking them live (adding the domain
      // to the web server, waiting for HTTPS) and flips them to active
      // itself. Errors are silent: this is a background convenience check,
      // and the next tick (or a manual "Check now") simply tries again.
      for (const d of domains.filter((row) => row.status === 'pending')) {
        await verifyCustomDomain(d.id).catch(() => {});
      }
      try {
        setDomains(await fetchCustomDomains(projectId));
      } catch {
        setDomains((prev) => (prev ? [...prev] : prev)); // re-arm the next tick
      }
    }, AUTO_RECHECK_MS);

    return () => clearTimeout(pollRef.current);
  }, [domains]);

  async function handleAdd(e) {
    e.preventDefault();
    if (!newDomain.trim() || adding) return;
    setAdding(true);
    setAddError('');
    try {
      const result = await addCustomDomain(projectId, newDomain.trim());
      setDomains((prev) => [...(prev || []), result.domain]);
      setNewDomain('');
    } catch (err) {
      setAddError(err.message);
    } finally {
      setAdding(false);
    }
  }

  async function handleVerify(id) {
    setVerifyingId(id);
    setRowErrors((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    try {
      const result = await verifyCustomDomain(id);
      setDomains((prev) => prev.map((row) => (row.id === id ? result.domain : row)));
    } catch (err) {
      setRowErrors((prev) => ({ ...prev, [id]: err.message }));
    } finally {
      setVerifyingId(null);
    }
  }

  async function handleRemove(id) {
    setRemovingId(id);
    try {
      await deleteCustomDomain(id);
      setDomains((prev) => prev.filter((row) => row.id !== id));
      setConfirmRemoveId(null);
    } catch (err) {
      setRowErrors((prev) => ({ ...prev, [id]: err.message }));
    } finally {
      setRemovingId(null);
    }
  }

  return (
    <Card>
      <div className="flex items-center gap-2 mb-1">
        <Link2 className="w-4 h-4 text-accent-600" />
        <h2 className="font-semibold text-slate-900">Custom domain</h2>
      </div>
      <p className="text-sm text-slate-500 mb-4">
        Connect your own domain (like mycompany.com) so visitors see your brand instead of the default address.
      </p>

      {loadError && <p className="text-sm text-red-600 mb-3">{loadError}</p>}

      {domains === null && !loadError && (
        <div className="space-y-2 mb-4">
          <Skeleton className="h-10 rounded-lg" />
        </div>
      )}

      {domains !== null && domains.length > 0 && (
        <div className="mb-4">
          {domains.map((row) => (
            <DomainRow
              key={row.id}
              row={row}
              hasOwnWww={domains.some((d) => d.domain === `www.${row.domain}`)}
              verifying={verifyingId === row.id}
              removing={removingId === row.id}
              confirmingRemove={confirmRemoveId === row.id}
              onVerify={() => handleVerify(row.id)}
              onRemove={() => handleRemove(row.id)}
              onStartRemove={() => setConfirmRemoveId(row.id)}
              onCancelRemove={() => setConfirmRemoveId(null)}
              rowError={rowErrors[row.id]}
            />
          ))}
        </div>
      )}

      <form onSubmit={handleAdd} className="space-y-2">
        <Field
          label={domains?.length ? 'Connect another domain' : 'Your domain'}
          placeholder="e.g. mycompany.com or www.mycompany.com"
          value={newDomain}
          onChange={(e) => setNewDomain(e.target.value)}
          disabled={adding}
        />
        {addError && <p className="text-sm text-red-600">{addError}</p>}
        <Button type="submit" size="md" loading={adding} disabled={!newDomain.trim()}>
          Connect
        </Button>
      </form>
    </Card>
  );
}
