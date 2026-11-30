import { siteConfig } from '@/lib/site';

// Next.js pre-renders this into a static sitemap.xml at build time — fully
// compatible with output: 'export' as long as nothing here depends on
// request-time data, which it doesn't. BASE_URL is a placeholder the
// pipeline overwrites per project (the project's own <slug>.<platform
// domain> subdomain, or a connected custom domain) at generation time.
const BASE_URL = 'https://example.com';

export default function sitemap() {
  return (siteConfig.nav || []).map((item) => ({
    url: `${BASE_URL}${item.href}`,
    lastModified: new Date(),
  }));
}
