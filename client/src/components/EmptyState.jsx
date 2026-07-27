// Generic icon + heading + description + optional CTA — reused for the
// dashboard's first-time state and ProjectDetail's "no live preview yet"
// placeholder, so both read as one deliberate design instead of two
// one-off blocks.
export default function EmptyState({ icon: Icon, title, description, action, accent = false, bordered = true, className = '' }) {
  return (
    <div
      className={`flex flex-col items-center justify-center text-center px-6 py-12 ${bordered ? 'rounded-2xl' : ''} ${
        accent
          ? 'bg-gradient-to-br from-indigo-50 to-violet-50 border border-indigo-100'
          : bordered
            ? 'border-2 border-dashed border-slate-200'
            : ''
      } ${className}`}
    >
      {Icon && (
        <div
          className={`w-12 h-12 rounded-full flex items-center justify-center mb-4 ${
            accent ? 'bg-gradient-to-br from-indigo-600 to-violet-600' : 'bg-slate-100'
          }`}
        >
          <Icon className={`w-6 h-6 ${accent ? 'text-white' : 'text-slate-400'}`} />
        </div>
      )}
      <h3 className="text-base font-semibold text-slate-900 mb-1">{title}</h3>
      {description && <p className="text-sm text-slate-500 max-w-sm mb-5">{description}</p>}
      {action}
    </div>
  );
}
