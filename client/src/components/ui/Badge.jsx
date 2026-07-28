const TONES = {
  live: 'bg-emerald-100 text-emerald-700',
  failed: 'bg-red-100 text-red-700',
  running: 'bg-amber-100 text-amber-700',
  neutral: 'bg-slate-100 text-slate-600',
  // Added for PSEO entry statuses (CLAUDE.md §14) — approved doesn't map
  // cleanly onto any existing tone's meaning, so it gets its own.
  approved: 'bg-indigo-100 text-indigo-700',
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
