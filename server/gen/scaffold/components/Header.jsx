import Link from 'next/link';
import { siteConfig } from '@/lib/site';

// Reads siteName/nav/logo from lib/site.js ONLY — never accepts these as
// props. This is deliberate: every page in the site shares one Header
// instance via app/layout.jsx, so there is exactly one place site identity
// can come from, and it can never drift between pages.
export default function Header() {
  return (
    <header className="border-b border-brand-border">
      <div className="mx-auto flex max-w-6xl items-center justify-between px-6 py-4">
        <Link href="/" className="flex items-center gap-2 font-display text-lg font-semibold text-brand-fg">
          {siteConfig.brand.logo ? (
            // Fixed-height, object-contain container — a real logo scales
            // to fit without ever changing the header's own height, same
            // convention the live pipeline's CREATE_PROMPT already
            // requires (see CLAUDE.md's BRAND LOGO section).
            // eslint-disable-next-line @next/next/no-img-element
            <img src={siteConfig.brand.logo} alt={siteConfig.siteName} className="h-8 w-auto object-contain" />
          ) : (
            <span>{siteConfig.siteName}</span>
          )}
        </Link>

        <nav className="hidden items-center gap-6 md:flex" aria-label="Primary navigation">
          {siteConfig.nav.map((item) => (
            <Link
              key={item.href}
              href={item.href}
              className="text-sm text-brand-fg transition-colors hover:text-brand-accent"
            >
              {item.label}
            </Link>
          ))}
        </nav>
      </div>
    </header>
  );
}
