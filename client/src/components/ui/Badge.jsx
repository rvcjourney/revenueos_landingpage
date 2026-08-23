// Soft fill + inset ring, not a flat saturated pill — the Stripe/Linear
// "status chip" look. `approved` uses the app's own accent (previously
// indigo, now the accent-600 scale) since it doesn't map cleanly onto any
// of the other semantic tones.
const TONES = {
  live: 'bg-emerald-50 text-emerald-700 ring-1 ring-inset ring-emerald-600/15',
  failed: 'bg-red-50 text-red-700 ring-1 ring-inset ring-red-600/15',
  running: 'bg-amber-50 text-amber-700 ring-1 ring-inset ring-amber-600/15',
  neutral: 'bg-slate-100 text-slate-600 ring-1 ring-inset ring-slate-600/10',
  approved: 'bg-accent-50 text-accent-700 ring-1 ring-inset ring-accent-600/15',
};

// Generalizes the status-pill pattern that used to be inline in
// ProjectCard's own STATUS_STYLES map — reused there and on ProjectDetail's
// header. Callers derive `tone` from whatever shape their own status data
// happens to be in (the dashboard-list project object and the polled
// generation object use different field names for the same concept).
export default function Badge({ tone = 'neutral', children, className = '' }) {
  return (
    <span className={`inline-flex items-center text-xs font-medium px-2 py-0.5 rounded-full ${TONES[tone]} ${className}`}>
      {children}
    </span>
  );
}
