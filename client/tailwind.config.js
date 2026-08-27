/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,jsx}'],
  theme: {
    extend: {
      fontFamily: {
        sans: ['Inter', 'ui-sans-serif', 'system-ui', 'sans-serif'],
      },
      colors: {
        // The app's single accent — a refined blurple in the Stripe/Linear
        // family, chosen over the brand red (#cd3e2d) specifically so it
        // never collides semantically with the danger/destructive red
        // already used for delete/remove actions elsewhere in the app.
        // Every primary action, link, focus ring, and "selected" state in
        // the app draws from this one scale — no other hue is used as an
        // accent, so the palette reads as deliberate rather than templated.
        accent: {
          50: '#f2f2ff',
          100: '#e6e5ff',
          200: '#cfccff',
          300: '#aca5ff',
          400: '#8b7ffc',
          500: '#6a5cf5',
          600: '#5645e0',
          700: '#4635bd',
          800: '#392c98',
          900: '#2f2778',
        },
        // MOTM brand orange — scoped to the new premium intake screen
        // (NewProject.jsx's Phase 1) only: a thin top frame, the send
        // button, and composer focus/active states. Deliberately a
        // SEPARATE scale from `accent` above (the app's own indigo/violet
        // accent used everywhere else) — additive, does not replace or
        // alter any existing token. 500 is the exact brand hex; the rest
        // of the ramp is a hand-authored, smooth progression around it.
        motm: {
          50: '#fff4ed',
          100: '#ffe6d5',
          200: '#fecdaa',
          300: '#fdb074',
          400: '#fb8a3c',
          500: '#F26722',
          600: '#e35318',
          700: '#bd3f14',
          800: '#963318',
          900: '#7a2c16',
        },
      },
      boxShadow: {
        // Shadows tinted toward ink (slate-900) rather than pure black, and
        // kept low-opacity/soft — the "not heavy" premium-card look, as
        // opposed to Tailwind's default flat-gray shadow-md/lg.
        soft: '0 1px 2px 0 rgb(15 23 42 / 0.04)',
        card: '0 1px 2px 0 rgb(15 23 42 / 0.04), 0 1px 6px -1px rgb(15 23 42 / 0.05)',
        'card-hover': '0 6px 20px -6px rgb(15 23 42 / 0.12), 0 2px 8px -2px rgb(15 23 42 / 0.06)',
        popover: '0 8px 30px -6px rgb(15 23 42 / 0.14), 0 2px 8px -2px rgb(15 23 42 / 0.06)',
      },
      keyframes: {
        'fade-in': { from: { opacity: 0, transform: 'translateY(4px)' }, to: { opacity: 1, transform: 'translateY(0)' } },
      },
      animation: {
        'fade-in': 'fade-in 0.25s ease-out',
      },
    },
  },
  plugins: [require('@tailwindcss/forms')],
};
