import { Sparkles } from 'lucide-react';

// The one place the brand mark is defined — previously hand-repeated
// (with a heavier indigo-to-violet gradient) in both Login.jsx and
// Dashboard.jsx. Flat accent-600, not a gradient — the redesign's one
// accent color is meant to read as deliberate, not decorative.
export default function Logo({ size = 'md', withWordmark = true, className = '' }) {
  const box = size === 'sm' ? 'w-7 h-7 rounded-lg' : 'w-9 h-9 rounded-xl';
  return (
    <div className={`flex items-center gap-2.5 ${className}`}>
      <div className={`${box} bg-accent-600 flex items-center justify-center shrink-0`}>
        <Sparkles className="w-4 h-4 text-white" strokeWidth={2.25} />
      </div>
      {withWordmark && (
        <span className="font-semibold text-slate-900 tracking-tight">Landing Page Builder</span>
      )}
    </div>
  );
}
