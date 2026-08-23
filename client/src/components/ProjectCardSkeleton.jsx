import Skeleton from './ui/Skeleton.jsx';

// Shape-matched loading placeholder for the dashboard's project grid —
// shown while GET /api/projects is in flight, instead of a bare spinner.
export default function ProjectCardSkeleton() {
  return (
    <div className="bg-white rounded-2xl border border-slate-200/80 shadow-card overflow-hidden">
      <Skeleton className="h-36 rounded-none" />
      <div className="p-4 space-y-2.5">
        <Skeleton className="h-4 w-2/3" />
        <Skeleton className="h-3 w-1/2" />
      </div>
    </div>
  );
}
