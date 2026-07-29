import { useEffect, useState } from 'react';
import { useParams, Link } from 'react-router-dom';
import { ArrowLeft, Globe, ExternalLink, PenLine } from 'lucide-react';
import { fetchProjects, fetchPublishedPages } from '../api.js';
import Card from '../components/ui/Card.jsx';
import Badge from '../components/ui/Badge.jsx';
import Skeleton from '../components/ui/Skeleton.jsx';
import EmptyState from '../components/EmptyState.jsx';

// published -> live (emerald, matches every other "it's actually live" use
// of this tone elsewhere in the app), scheduled -> running (amber) — same
// tone convention as PseoPlan.jsx's own STATUS_TONE map.
const STATUS_TONE = { published: 'live', scheduled: 'running' };

function formatDate(dateStr) {
  if (!dateStr) return '—';
  return new Date(dateStr).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

// "12 pages live" when every entry is actually published; a mix of
// published/scheduled gets a more accurate breakdown instead, since a
// scheduled entry isn't live yet and shouldn't be counted as if it were.
function buildCountHeading(pages) {
  const liveCount = pages.filter((p) => p.status === 'published').length;
  const scheduledCount = pages.length - liveCount;
  if (scheduledCount === 0) {
    return `${liveCount} page${liveCount === 1 ? '' : 's'} live`;
  }
  return `${liveCount} live, ${scheduledCount} scheduled`;
}

function PageRow({ page, projectId }) {
  return (
    <div className="py-3 border-b border-slate-100 last:border-0 flex items-center gap-3 flex-wrap sm:flex-nowrap">
      <div className="flex-1 min-w-0">
        <p className="text-sm font-medium text-slate-900 truncate">{page.title}</p>
        {page.title !== page.keyword && <p className="text-xs text-slate-500 truncate">{page.keyword}</p>}
      </div>
      {page.pageType && (
        <Badge tone="neutral" className="shrink-0 hidden sm:inline-flex">
          {page.pageType}
        </Badge>
      )}
      <Badge tone={STATUS_TONE[page.status] || 'neutral'} className="shrink-0">
        {page.status}
      </Badge>
      <span className="text-xs text-slate-400 shrink-0 w-24 text-right">{formatDate(page.datePublished)}</span>
      <Link
        to={`/projects/${projectId}/pseo/edit/${page.id}`}
        className="inline-flex items-center gap-1 text-xs font-medium text-slate-500 hover:text-indigo-600 shrink-0"
      >
        <PenLine className="w-3.5 h-3.5" /> Edit
      </Link>
      {page.liveUrl ? (
        <a
          href={page.liveUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 text-xs font-medium text-indigo-600 hover:underline shrink-0"
        >
          View live
          <ExternalLink className="w-3 h-3" />
        </a>
      ) : (
        <span className="text-xs text-slate-300 shrink-0">Not live</span>
      )}
    </div>
  );
}

export default function PseoPages() {
  const { id } = useParams();
  const [project, setProject] = useState(null);
  const [pages, setPages] = useState(null); // null = still loading
  const [loadError, setLoadError] = useState('');

  useEffect(() => {
    fetchProjects()
      .then((projects) => setProject(projects.find((p) => p.id === id) || null))
      .catch(() => {});
    fetchPublishedPages(id)
      .then((data) => setPages(data.pages))
      .catch((err) => setLoadError(err.message));
  }, [id]);

  return (
    <div className="min-h-screen bg-slate-50">
      <header className="bg-white border-b border-slate-200">
        <div className="max-w-4xl mx-auto px-4 sm:px-6 py-4 flex items-center gap-3">
          <Link to={`/projects/${id}/pseo`} className="text-slate-400 hover:text-slate-600">
            <ArrowLeft className="w-5 h-5" />
          </Link>
          <div className="flex-1 min-w-0">
            <h1 className="text-lg font-semibold text-slate-900 truncate">All generated pages</h1>
            <p className="text-xs text-slate-400 truncate">{project?.company_name || id}</p>
          </div>
        </div>
      </header>

      <main className="max-w-4xl mx-auto px-4 sm:px-6 py-8 space-y-6">
        {loadError && (
          <Card>
            <p className="text-sm text-red-600">{loadError}</p>
          </Card>
        )}

        {pages === null && !loadError && (
          <Card>
            <div className="space-y-3">
              <Skeleton className="h-5 w-40" />
              <Skeleton className="h-12" />
              <Skeleton className="h-12" />
              <Skeleton className="h-12" />
            </div>
          </Card>
        )}

        {pages !== null && pages.length === 0 && (
          <Card>
            <EmptyState
              bordered={false}
              icon={Globe}
              title="No pages published yet"
              description="Once you publish an entry from the Content Plan, it'll show up here with its live link and publish date."
              action={
                <Link to={`/projects/${id}/pseo`} className="text-sm font-medium text-indigo-600 hover:underline">
                  Go to Content plan →
                </Link>
              }
            />
          </Card>
        )}

        {pages !== null && pages.length > 0 && (
          <Card>
            <div className="flex items-center justify-between mb-3">
              <h2 className="font-semibold text-slate-900">{buildCountHeading(pages)}</h2>
            </div>
            <div>
              {pages.map((page) => (
                <PageRow key={page.id} page={page} projectId={id} />
              ))}
            </div>
          </Card>
        )}
      </main>
    </div>
  );
}
