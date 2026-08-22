import { siteConfig } from '@/lib/site';

// A malformed/partial social URL should never break the whole page at
// build time — falls back to the raw string rather than throwing.
function socialLabel(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

// Same "read from lib/site.js only" contract as Header.jsx.
export default function Footer() {
  const { siteName, contact } = siteConfig;

  return (
    <footer className="mt-24 border-t border-brand-border">
      <div className="mx-auto max-w-6xl px-6 py-10 text-sm text-brand-muted">
        <p className="font-display font-medium text-brand-fg">{siteName}</p>

        {contact.address && <p className="mt-2 max-w-md">{contact.address}</p>}

        {(contact.email || contact.phone) && (
          <div className="mt-3 flex flex-wrap gap-4">
            {contact.email && (
              <a href={`mailto:${contact.email}`} className="hover:text-brand-accent">
                {contact.email}
              </a>
            )}
            {contact.phone && (
              <a href={`tel:${contact.phone}`} className="hover:text-brand-accent">
                {contact.phone}
              </a>
            )}
          </div>
        )}

        {contact.social.length > 0 && (
          <div className="mt-4 flex flex-wrap gap-4">
            {contact.social.map((url) => (
              <a key={url} href={url} target="_blank" rel="noreferrer" className="hover:text-brand-accent">
                {socialLabel(url)}
              </a>
            ))}
          </div>
        )}

        <p className="mt-6 text-xs">
          © {new Date().getFullYear()} {siteName}. All rights reserved.
        </p>
      </div>
    </footer>
  );
}
