import Link from 'next/link';
import { posts } from '@/lib/posts';

// Blog/insights listing — PSEO-load-bearing (see lib/posts.js). Deliberately
// only the listing page; a per-post detail route (app/insights/[slug]/) is
// a natural follow-up but is out of scope for this scaffold pass — see
// scaffold/README.md.
export const metadata = { title: 'Insights' };

export default function InsightsPage() {
  return (
    <section className="mx-auto max-w-5xl px-6 py-24">
      <h1 className="font-display text-3xl font-semibold text-brand-fg">Insights</h1>

      {posts.length === 0 ? (
        <p className="mt-6 text-brand-muted">No posts yet.</p>
      ) : (
        <div className="mt-10 grid gap-8 sm:grid-cols-2 lg:grid-cols-3">
          {posts.map((post) => (
            <article key={post.slug} className="rounded-lg border border-brand-border p-5">
              {post.image && (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={post.image} alt="" className="mb-4 h-40 w-full rounded-md object-cover" />
              )}
              <p className="font-display text-xs uppercase tracking-wide text-brand-accent">{post.category}</p>
              <h2 className="mt-2 text-lg font-medium text-brand-fg">
                <Link href={`/insights/${post.slug}`}>{post.title}</Link>
              </h2>
              <p className="mt-2 text-sm text-brand-muted">{post.excerpt}</p>
              <p className="mt-4 text-xs text-brand-muted">
                {post.date} · {post.readTime}
              </p>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
