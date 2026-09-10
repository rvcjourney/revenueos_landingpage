import { ChevronDown } from 'lucide-react';

const CONTROL_CLASSES =
  'w-full rounded-lg border-slate-200 bg-white text-sm text-slate-900 placeholder:text-slate-400 shadow-soft transition-colors focus:border-accent-500 focus:ring-accent-500/30 disabled:bg-slate-50 disabled:text-slate-400';

// Labeled input/textarea/select with optional helper text — replaces the
// repeated <label>+<input> blocks that used to be hand-written in every
// form. `as="textarea"` renders a <textarea>, `as="select"` renders a
// <select> (children are the <option>s, same as a plain <select>) styled
// identically to every other control instead of the browser default —
// everything else (value, onChange, placeholder, rows, required, disabled,
// ...) passes straight through to the underlying control.
export default function Field({ label, helperText, as = 'input', className = '', children, ...props }) {
  const labelNode = label && (
    <span className="block text-sm font-medium text-slate-700 mb-1.5">
      {label}
      {props.required && <span className="text-red-500 ml-0.5">*</span>}
    </span>
  );

  if (as === 'select') {
    return (
      <label className="block">
        {labelNode}
        <span className="relative block">
          <select className={`${CONTROL_CLASSES} appearance-none pr-9 ${className}`} {...props}>
            {children}
          </select>
          <ChevronDown className="w-4 h-4 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
        </span>
        {helperText && <span className="block text-xs text-slate-400 mt-1.5">{helperText}</span>}
      </label>
    );
  }

  const Control = as === 'textarea' ? 'textarea' : 'input';
  return (
    <label className="block">
      {labelNode}
      <Control className={`${CONTROL_CLASSES} ${className}`} {...props} />
      {helperText && <span className="block text-xs text-slate-400 mt-1.5">{helperText}</span>}
    </label>
  );
}
