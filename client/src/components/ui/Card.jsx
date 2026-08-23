const PADDING = {
  none: '',
  md: 'p-6',
  lg: 'p-8',
};

// The bg-white/rounded-2xl/shadow/border wrapper used by every card in the
// app — one place to adjust card depth/radius everywhere at once. `shadow-
// card` (tailwind.config.js) is a soft, ink-tinted shadow rather than
// Tailwind's flat default, and `hoverable` opts a card into the same
// hover-lift ProjectCard already used, for anywhere else that becomes
// useful (e.g. a clickable row).
export default function Card({ padding = 'md', hoverable = false, className = '', children, ...props }) {
  return (
    <div
      className={`bg-white rounded-2xl shadow-card border border-slate-200/80 ${
        hoverable ? 'transition-shadow duration-200 hover:shadow-card-hover' : ''
      } ${PADDING[padding]} ${className}`}
      {...props}
    >
      {children}
    </div>
  );
}
