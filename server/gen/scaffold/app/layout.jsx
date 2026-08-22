import './globals.css';
import Header from '@/components/Header';
import Footer from '@/components/Footer';
import { siteConfig } from '@/lib/site';

// Fixed for every generated site — imports Header and Footer once and wraps
// every page's content, so no individual generated page component ever
// needs to import or render either itself.
export const metadata = {
  title: siteConfig.siteName || 'Untitled Site',
  description: siteConfig.tagline || undefined,
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body className="font-body">
        <Header />
        <main>{children}</main>
        <Footer />
      </body>
    </html>
  );
}
