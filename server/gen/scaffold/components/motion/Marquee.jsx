'use client';

import { useId } from 'react';

// Marquee — a slim, continuously auto-scrolling horizontal strip (industries,
// services, capabilities, keywords, ...) that loops seamlessly forever.
//
// Unlike every other primitive in this directory (Reveal/Stagger/Parallax/
// MotionImage), this one is NOT scroll-triggered — it starts moving the
// instant it paints and never stops, independent of scroll position or
// viewport intersection. That's the whole point of a marquee, and it's also
// why this is built with a plain CSS @keyframes animation rather than
// framer-motion's `animate`: a CSS animation is already running from first
// paint — the moment the browser parses the <style> tag against the
// server-rendered markup — with zero dependency on React hydration
// completing first. A framer-motion-driven loop would leave the strip
// completely static until hydration finishes, which is exactly the
// "silently do nothing until JS catches up" failure this scaffold's other
// primitives already went out of their way to avoid (see MotionImage's own
// 0.4-not-0 starting-opacity comment for the same class of reasoning).
// framer-motion is intentionally not imported here at all — this file has
// no dependency on it.
//
// Loops seamlessly by duplicating the item list into N identical, adjacent
// copies inside one flex row, then translating that row by exactly
// -(100/N)% of its own width — since the row is exactly N copies wide,
// that offset always lands precisely on the start of the next (identical)
// copy, so the loop point is invisible regardless of how wide the actual
// item content is; no pixel measurement needed. Per the skill's own
// troubleshooting guidance ("a marquee shows a gap at the loop point when
// its track is shorter than the widest supported screen — duplicate items
// until each track exceeds about 2560px"), a short items array (<=6
// entries) gets THREE copies instead of two, so the visible, once-around
// track comfortably clears that width on an ultra-wide screen too.
//
// `useId()` gives each instance its own animation/class names (so two
// Marquees on the same page never collide), and — being React's own
// hydration-safe id primitive — guarantees the server-rendered and
// client-hydrated markup always agree, with no hydration-mismatch risk.
//
// Props:
//   items         — array of strings to loop (required; e.g. industries,
//                   services, capabilities)
//   speed         — relative pace multiplier, higher = faster (default 1;
//                   internally scales a baseline 28s-per-loop duration, so
//                   speed=2 completes one loop in 14s)
//   direction     — 'left' (default, strip moves right-to-left) or 'right'
//   pauseOnHover  — pause the animation while hovered (default true) —
//                   pure CSS (:hover + animation-play-state), no JS state
//   className     — forwarded to the outer wrapper; put text color/size/
//                   tracking/spacing here. This component sets no text
//                   color of its own — it inherits whatever the caller's
//                   className declares, exactly like every other primitive
//                   in this directory takes its color from the page around
//                   it (see CONTRAST rules — pass text-brand-fg/
//                   text-brand-muted on a light surface, text-brand-bg/
//                   text-brand-bg/70 on a dark/inverted one).
//   itemClassName — forwarded to each individual item, for styling beyond
//                   what className's inherited color covers
//
// Purely decorative/reinforcing by design — the same items this strip loops
// are expected to also exist as real, accessible content elsewhere on the
// page (a services/industries section), so the whole strip is marked
// aria-hidden rather than read aloud by a screen reader as a repeating,
// unstructured run of duplicated text.
//
// Also respects prefers-reduced-motion: the animation is paused outright
// for a visitor with that preference set, consistent with this skill's own
// reduced-motion conventions used elsewhere in this scaffold's motion
// system.
export default function Marquee({
  items,
  speed = 1,
  direction = 'left',
  pauseOnHover = true,
  className,
  itemClassName,
}) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '');
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  if (!list.length) return null;

  const copies = list.length <= 6 ? 3 : 2;
  const track = Array.from({ length: copies }, () => list).flat();
  const duration = 28 / Math.max(speed, 0.1);
  const offsetPct = 100 / copies;
  const animationName = `marquee-${uid}`;
  const wrapClass = `marquee-wrap-${uid}`;
  const trackClass = `marquee-track-${uid}`;

  return (
    <div className={className} style={{ overflow: 'hidden' }} aria-hidden="true">
      <style>{`
        @keyframes ${animationName} {
          from { transform: translateX(${direction === 'right' ? `-${offsetPct}%` : '0%'}); }
          to { transform: translateX(${direction === 'right' ? '0%' : `-${offsetPct}%`}); }
        }
        .${trackClass} {
          animation: ${animationName} ${duration}s linear infinite;
        }
        ${pauseOnHover ? `.${wrapClass}:hover .${trackClass} { animation-play-state: paused; }` : ''}
        @media (prefers-reduced-motion: reduce) {
          .${trackClass} { animation-play-state: paused; }
        }
      `}</style>
      <div className={wrapClass}>
        <div className={`${trackClass} flex w-max items-center whitespace-nowrap will-change-transform`}>
          {track.map((label, i) => (
            <span key={i} className={`flex items-center ${itemClassName || ''}`}>
              <span className="px-6">{label}</span>
              <span className="opacity-40">•</span>
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}
