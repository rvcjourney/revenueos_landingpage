'use client';

import { useRef } from 'react';
import { motion, useScroll, useTransform } from 'framer-motion';

// Parallax — translates its content vertically as the page scrolls past
// it, for a light depth effect. Deliberately subtle by default (the
// skill's own restraint rule) — this is a background/image treatment, not
// a gimmick; keep `distance` small unless the design specifically calls
// for more.
//
// Props:
//   children   — the content to move (required)
//   as         — wrapping tag for the INNER moving element (default 'div')
//   className  — forwarded to the OUTER, non-moving wrapper — size/position
//                that wrapper as you would any normal element; the inner
//                motion element itself receives no className, so give the
//                child its own sizing if it needs any beyond the wrapper's
//   distance   — pixels of vertical travel across the element's own
//                scroll range (default 40 — a small, tasteful amount)
export default function Parallax({ children, as = 'div', className, distance = 40 }) {
  const ref = useRef(null);
  const { scrollYProgress } = useScroll({ target: ref, offset: ['start end', 'end start'] });
  const y = useTransform(scrollYProgress, [0, 1], [-distance, distance]);
  const MotionTag = motion[as] || motion.div;

  return (
    <div ref={ref} className={className}>
      <MotionTag style={{ y }}>{children}</MotionTag>
    </div>
  );
}
