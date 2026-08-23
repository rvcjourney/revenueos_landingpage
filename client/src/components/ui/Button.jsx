import { Loader2 } from 'lucide-react';

// Flat accent, not a gradient — the redesign uses exactly one accent color
// throughout, so a gradient on the single most common element in the app
// would undercut the "restrained accent" brief. `active:scale-[0.98]` is
// the one micro-interaction every button gets, for free, everywhere.
const VARIANTS = {
  primary: 'bg-accent-600 text-white shadow-soft hover:bg-accent-700 active:bg-accent-800',
  secondary: 'bg-white text-slate-700 border border-slate-200 shadow-soft hover:bg-slate-50 hover:border-slate-300',
  ghost: 'text-slate-500 hover:text-slate-900 hover:bg-slate-100',
  danger: 'bg-white text-red-600 border border-red-200 hover:bg-red-50',
};

const SIZES = {
  sm: 'px-3 py-1.5 text-xs',
  md: 'px-4 py-2 text-sm',
  lg: 'px-5 py-3 text-sm',
};

// Shared primary/secondary/ghost/danger button — collapses the
// loading-spinner + disabled boilerplate that used to be hand-repeated in
// every form (Login, NewProject, ProjectDetail).
export default function Button({
  variant = 'primary',
  size = 'md',
  loading = false,
  disabled = false,
  fullWidth = false,
  className = '',
  children,
  ...props
}) {
  return (
    <button
      disabled={disabled || loading}
      className={`inline-flex items-center justify-center gap-2 rounded-lg font-medium transition-all duration-150 active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed disabled:active:scale-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-500/30 focus-visible:ring-offset-1 ${VARIANTS[variant]} ${SIZES[size]} ${fullWidth ? 'w-full' : ''} ${className}`}
      {...props}
    >
      {loading && <Loader2 className="w-4 h-4 animate-spin" />}
      {children}
    </button>
  );
}
