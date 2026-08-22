// Example page demonstrating the routing pattern generated pages follow —
// one literal directory per planned slug (app/<slug>/page.jsx), not a
// dynamic app/[slug]/page.jsx catch-all. See scaffold/README.md for why.
// This file is a template example, not guaranteed content — a real
// generation only creates a /services directory when plan.json actually
// plans a Services page for that site.
export const metadata = { title: 'Services' };

export default function ServicesPage() {
  return (
    <section className="mx-auto max-w-3xl px-6 py-24">
      <h1 className="font-display text-3xl font-semibold text-brand-fg">Services</h1>
      <p className="mt-4 text-brand-muted">
        Example page content. A real generation replaces this with sections written from the
        site&apos;s own plan and content for this page.
      </p>
    </section>
  );
}
