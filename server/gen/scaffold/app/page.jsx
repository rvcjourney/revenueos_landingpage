import LeadForm from '@/components/LeadForm';
import { siteConfig } from '@/lib/site';

// Placeholder home page — a real generation overwrites this file's content
// (not its location: app/page.jsx is always the Home route) with real
// sections written from plan.json + content.json. See scaffold/README.md
// for the shape a generated page component is expected to follow.
export default function HomePage() {
  return (
    <section className="mx-auto max-w-3xl px-6 py-24 text-center">
      <p className="font-display text-sm uppercase tracking-wide text-brand-accent">
        {siteConfig.siteName || 'Site Name'}
      </p>
      <h1 className="mt-4 font-display text-4xl font-semibold text-brand-fg">Placeholder home page</h1>
      <p className="mt-4 text-brand-muted">
        This is scaffold content. A real generation replaces this page with sections written from
        the site&apos;s own plan and content.
      </p>

      <div className="mt-12 text-left">
        <LeadForm />
      </div>
    </section>
  );
}
