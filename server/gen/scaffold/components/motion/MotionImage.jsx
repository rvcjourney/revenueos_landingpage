'use client';

import { motion } from 'framer-motion';

// MotionImage — a plain <img> that fades up and scales in slightly as it
// scrolls into view. For an image whose CONTAINER also needs clipping or
// rounded corners, wrap this in your own div with overflow-hidden/rounded-*
// — MotionImage only handles the image's own entrance, not a container's
// shape.
//
// Starts from opacity 0.4, not 0 — an image is very often the largest
// paint/LCP element on the page, and starting fully transparent means a
// slow-to-hydrate client bundle (a slow connection, a busy main thread)
// leaves the image literally invisible for that whole window. Starting
// partially visible means the WORST case is "a bit dim, then it sharpens
// up" rather than "gone, then it appears" — the animation still reads the
// same once it plays, but it can never get stuck fully blank.
//
// viewport uses `amount: 0.2`, not a negative `margin` — see Reveal.jsx's
// own comment for why margin-based viewport shrinking is fragile for
// content already near a viewport edge on initial load.
//
// Props: every standard <img> prop (src, alt, width, height, loading, ...)
// is forwarded as-is, plus:
//   className   — forwarded to the <img>
//   scaleFrom   — starting scale before it settles at 1 (default 1.05 —
//                 images should NEVER start smaller than final size and
//                 scale UP; that reads as a cheap zoom-in. Only ever scale
//                 DOWN to 1, per the skill's restraint rule.)
//   duration    — seconds (default 0.8)
//   once        — animate only the first time in view (default true)
const variants = (scaleFrom) => ({
  hidden: { opacity: 0.4, scale: scaleFrom },
  show: { opacity: 1, scale: 1 },
});

export default function MotionImage({ className, scaleFrom = 1.05, duration = 0.8, once = true, alt = '', ...imgProps }) {
  return (
    <motion.img
      alt={alt}
      className={className}
      variants={variants(scaleFrom)}
      initial="hidden"
      whileInView="show"
      viewport={{ once, amount: 0.2 }}
      transition={{ duration, ease: [0.16, 1, 0.3, 1] }}
      {...imgProps}
    />
  );
}
