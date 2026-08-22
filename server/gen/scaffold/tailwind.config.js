/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./app/**/*.{js,jsx}', './components/**/*.{js,jsx}'],
  theme: {
    extend: {
      // Named Tailwind utilities (bg-brand-accent, text-brand-fg, ...) that
      // resolve to the CSS custom properties defined in app/globals.css —
      // a generated site overrides the custom properties, never these
      // class names, so component code never has to change per site.
      colors: {
        'brand-bg': 'var(--brand-bg)',
        'brand-fg': 'var(--brand-fg)',
        'brand-accent': 'var(--brand-accent)',
        'brand-accent-2': 'var(--brand-accent-2)',
        'brand-muted': 'var(--brand-muted)',
        'brand-border': 'var(--brand-border)',
      },
      fontFamily: {
        display: ['var(--brand-font-display)'],
        body: ['var(--brand-font-body)'],
      },
    },
  },
  plugins: [],
};
