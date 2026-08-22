'use client';

import { motion } from 'framer-motion';

// Stagger — wraps a list of items (cards, grid tiles, list rows) and
// reveals them one after another as the group scrolls into view, instead
// of all appearing at once. Wrap each child that should animate in
// <StaggerItem>; anything else inside <Stagger> renders normally.
//
// StaggerItem is a STANDALONE named export, not a property of Stagger
// (never Stagger.Item) — Next.js static export's React Client Manifest
// resolves a client component by its own module export, and cannot follow
// a property attached to another component after the fact ("Could not
// find the module Stagger.jsx#default#Item in the React Client Manifest"
// is exactly this failure, confirmed against a real build). Both exports
// live in this one file, both under the single 'use client' directive
// above, and each is independently importable — which is what the RSC
// manifest actually needs.
//
// Usage:
//   import Stagger, { StaggerItem } from '@/components/motion/Stagger';
//
//   <Stagger className="grid grid-cols-3 gap-6">
//     {items.map((item) => (
//       <StaggerItem key={item.id}>
//         <Card {...item} />
//       </StaggerItem>
//     ))}
//   </Stagger>
//
// Props on <Stagger>:
//   children      — one or more <StaggerItem> elements (required)
//   as            — wrapping tag for the container (default 'div')
//   className     — forwarded to the container (put your grid/flex layout here)
//   staggerDelay  — seconds between each child's animation start (default 0.08)
//   startDelay    — seconds before the first child starts (default 0)
//   once          — animate only the first time in view (default true)
//
// Props on <StaggerItem>:
//   children, as (default 'div'), className, y — travel distance in px (default 20)
//
// viewport uses `amount: 0.2`, not a negative `margin` — see Reveal.jsx's
// own comment for why margin-based viewport shrinking is fragile for
// content already near a viewport edge on initial load.
const containerVariants = (staggerDelay, startDelay) => ({
  hidden: {},
  show: { transition: { staggerChildren: staggerDelay, delayChildren: startDelay } },
});

const itemVariants = (y) => ({
  hidden: { opacity: 0, y },
  show: { opacity: 1, y: 0, transition: { duration: 0.5, ease: [0.16, 1, 0.3, 1] } },
});

export default function Stagger({ children, as = 'div', className, staggerDelay = 0.08, startDelay = 0, once = true }) {
  const MotionTag = motion[as] || motion.div;
  return (
    <MotionTag
      className={className}
      variants={containerVariants(staggerDelay, startDelay)}
      initial="hidden"
      whileInView="show"
      viewport={{ once, amount: 0.2 }}
    >
      {children}
    </MotionTag>
  );
}

export function StaggerItem({ children, as = 'div', className, y = 20 }) {
  const MotionTag = motion[as] || motion.div;
  return (
    <MotionTag className={className} variants={itemVariants(y)}>
      {children}
    </MotionTag>
  );
}
