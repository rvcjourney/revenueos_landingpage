// The single source of truth every component in this scaffold reads site
// identity from — Header, Footer, LeadForm, app/sitemap.js, and any
// generated page component all import { siteConfig } from here rather than
// hardcoding a site name, nav item, contact value, or brand color anywhere
// else. When the pipeline clones this scaffold for a real generation, this
// is the one file it fills in from plan.json (siteName/nav/contact/brand/
// primaryCTA) and from the project's own slug (projectId) — nothing else in
// the scaffold needs to change to reflect a new site's identity.
//
// Placeholder values below are exactly that: a visibly-empty/neutral
// starting point, not fake content. Not wired to plan.json yet — see
// server/gen/scaffold/README.md.

export const siteConfig = {
  // The generated project's own slug (matches landingpage_projects.id in the live
  // pipeline's schema) — a build-time constant baked in per site, read by
  // components/LeadForm.jsx as the `projectId` field the leads endpoint
  // expects.
  projectId: '',

  siteName: '',
  tagline: '',

  // One entry per top-level nav page — { label, href }. href values match
  // each planned page's slug exactly (plan.json's pages[].slug), including
  // the leading "/" for Home.
  nav: [
    { label: 'Home', href: '/' },
  ],

  contact: {
    email: '',
    phone: '',
    address: '',
    social: [],
  },

  // Mirrors plannerAgent.js's resolved brand shape exactly —
  // fonts.detected is an array of font family names, not yet assigned
  // display/body roles (see plannerAgent.js's own comment on why).
  brand: {
    colors: [],
    fonts: { detected: [] },
    logo: '',
  },

  primaryCTA: { label: 'Contact Us', action: 'contact' },
};
