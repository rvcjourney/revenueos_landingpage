'use client';

import { motion } from 'framer-motion';

// Reveal — fades and slides an element up into place the first time it
// scrolls into view. The scaffold's one general-purpose "this appears on
// scroll" primitive; reach for this before writing a bespoke whileInView
// block inline in a page.
//
// viewport uses `amount: 0.2` (fire once 20% of the element is visible),
// NOT a negative `margin` — margin-based viewport shrinking is fragile for
// content that's already near a viewport edge on initial load (the hero,
// anything above the fold), since it can under-report intersection for
// edge-adjacent content depending on exact viewport height. `amount` is
// framer-motion's own more standard pattern and fires reliably on first
// paint for already-in-view content: the IntersectionObserver callback
// still runs once immediately after mount, so above-the-fold sections
// animate in on load with no special-casing needed.
//
// Props:
//   children   — the content to reveal (required)
//   as         — the wrapping element/tag, forwarded to motion() (default 'div')
//   delay      — seconds before the animation starts, for hand-staggering
//                a few Reveal instances individually (default 0)
//   y          — pixels the content travels upward as it appears (default 24)
//   duration   — seconds the animation takes (default 0.6)
//   className  — forwarded to the wrapping element
//   once       — animate only the first time it enters view (default true —
//                re-triggering on every scroll up/down reads as busy, not
//                premium; keep it true unless a design genuinely calls for
//                a repeating effect)
const variants = (y) => ({
  hidden: { opacity: 0, y },
  show: { opacity: 1, y: 0 },
});

export default function Reveal({ children, as = 'div', delay = 0, y = 24, duration = 0.6, className, once = true }) {
  const MotionTag = motion[as] || motion.div;
  return (
    <MotionTag
      className={className}
      variants={variants(y)}
      initial="hidden"
      whileInView="show"
      viewport={{ once, amount: 0.2 }}
      transition={{ duration, delay, ease: [0.16, 1, 0.3, 1] }}
    >
      {children}
    </MotionTag>
  );
}
