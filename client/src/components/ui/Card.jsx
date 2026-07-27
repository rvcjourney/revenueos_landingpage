const PADDING = {
  none: '',
  md: 'p-6',
  lg: 'p-8',
};

// The bg-white/rounded-2xl/shadow/border wrapper used by every card in the
// app — one place to adjust card depth/radius everywhere at once.
export default function Card({ padding = 'md', className = '', children, ...props }) {
  return (
    <div
      className={`bg-white rounded-2xl shadow-sm border border-slate-200 ${PADDING[padding]} ${className}`}
      {...props}
    >
      {children}
    </div>
  );
}
