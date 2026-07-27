const CONTROL_CLASSES =
  'w-full rounded-lg border-slate-300 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:ring-indigo-500 disabled:bg-slate-50 disabled:text-slate-400';

// Labeled input/textarea with optional helper text — replaces the repeated
// <label>+<input> blocks that used to be hand-written in every form.
// `as="textarea"` renders a <textarea> instead; everything else (value,
// onChange, placeholder, rows, required, disabled, ...) passes straight
// through to the underlying control.
export default function Field({ label, helperText, as = 'input', className = '', ...props }) {
  const Control = as === 'textarea' ? 'textarea' : 'input';
  return (
    <label className="block">
      <span className="block text-sm font-medium text-slate-700 mb-1.5">{label}</span>
      <Control className={`${CONTROL_CLASSES} ${className}`} {...props} />
      {helperText && <span className="block text-xs text-slate-400 mt-1.5">{helperText}</span>}
    </label>
  );
}
