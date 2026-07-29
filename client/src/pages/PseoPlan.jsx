import { useEffect, useState } from 'react';
import { useParams, Link } from 'react-router-dom';
import { ArrowLeft, Check, Undo2, Pencil, ChevronDown, ChevronRight, FileText, ExternalLink } from 'lucide-react';
import {
  fetchProjects,
  fetchPseoPlans,
  generatePseoPlan,
  updatePseoEntry,
  bulkUpdatePseoEntries,
  publishPseoEntry,
} from '../api.js';
import Card from '../components/ui/Card.jsx';
import Button from '../components/ui/Button.jsx';
import Field from '../components/ui/Field.jsx';
import Badge from '../components/ui/Badge.jsx';
import Skeleton from '../components/ui/Skeleton.jsx';
import EmptyState from '../components/EmptyState.jsx';

// pending/scheduled/published reuse existing Badge tones whose colors
// already read naturally for each state (neutral/amber/emerald); approved
// got its own tone added to Badge.jsx since nothing existing fit.
const STATUS_TONE = { pending: 'neutral', approved: 'approved', scheduled: 'running', published: 'live' };

const EMPTY_DRAFT = { keyword: '', topic: '', page_type: '', seo_notes: '', geo_notes: '', aeo_notes: '' };

function PseoEntryRow({
  entry,
  selected,
  onToggleSelect,
  expanded,
  onToggleExpand,
  editing,
  onStartEdit,
  onCancelEdit,
  onSave,
  onToggleApprove,
  saving,
  onPublish,
  publishing,
  publishError,
}) {
  const [draft, setDraft] = useState(EMPTY_DRAFT);

  useEffect(() => {
    if (editing) setDraft({ ...EMPTY_DRAFT, ...entry });
  }, [editing, entry]);

  if (editing) {
    return (
      <div className="py-3 border-b border-slate-100 last:border-0 space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <Field label="Keyword" value={draft.keyword} onChange={(e) => setDraft({ ...draft, keyword: e.target.value })} />
          <Field label="Topic" value={draft.topic} onChange={(e) => setDraft({ ...draft, topic: e.target.value })} />
          <Field
            label="Page type"
            value={draft.page_type}
            onChange={(e) => setDraft({ ...draft, page_type: e.target.value })}
          />
        </div>
        <Field
          as="textarea"
          rows={2}
          label="SEO notes"
          value={draft.seo_notes || ''}
          onChange={(e) => setDraft({ ...draft, seo_notes: e.target.value })}
        />
        <Field
          as="textarea"
          rows={2}
          label="GEO notes"
          value={draft.geo_notes || ''}
          onChange={(e) => setDraft({ ...draft, geo_notes: e.target.value })}
        />
        <Field
          as="textarea"
          rows={2}
          label="AEO notes"
          value={draft.aeo_notes || ''}
          onChange={(e) => setDraft({ ...draft, aeo_notes: e.target.value })}
        />
        <div className="flex gap-2">
          <Button size="md" loading={saving} onClick={() => onSave(draft)}>
            Save
          </Button>
          <Button variant="secondary" size="md" onClick={onCancelEdit} disabled={saving}>
            Cancel
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="py-3 border-b border-slate-100 last:border-0">
      <div className="flex items-center gap-3">
        <input
          type="checkbox"
          checked={selected}
          onChange={onToggleSelect}
          className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
        />
        <button type="button" onClick={onToggleExpand} className="text-slate-400 hover:text-slate-600 shrink-0">
          {expanded ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
        </button>
        <div className="flex-1 min-w-0">
          <p className="text-sm font-medium text-slate-900 truncate">{entry.keyword}</p>
          <p className="text-xs text-slate-500 truncate">{entry.topic}</p>
        </div>
        <Badge tone="neutral" className="shrink-0 hidden sm:inline-flex">
          {entry.page_type}
        </Badge>
        <Badge tone={STATUS_TONE[entry.status] || 'neutral'} className="shrink-0">
          {entry.status}
        </Badge>
        <button
          type="button"
          onClick={onToggleApprove}
          disabled={saving}
          title={entry.status === 'approved' ? 'Move back to pending' : 'Approve'}
          className="text-slate-400 hover:text-indigo-600 shrink-0 disabled:opacity-50"
        >
          {entry.status === 'approved' ? <Undo2 className="w-4 h-4" /> : <Check className="w-4 h-4" />}
        </button>
        <button type="button" onClick={onStartEdit} className="text-slate-400 hover:text-slate-600 shrink-0">
          <Pencil className="w-4 h-4" />
        </button>
      </div>
      {expanded && (
        <div className="mt-3 ml-10 grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
          <div>
            <p className="font-medium text-slate-500 mb-1">SEO</p>
            <p className="text-slate-600">{entry.seo_notes || '—'}</p>
          </div>
          <div>
            <p className="font-medium text-slate-500 mb-1">GEO</p>
            <p className="text-slate-600">{entry.geo_notes || '—'}</p>
          </div>
          <div>
            <p className="font-medium text-slate-500 mb-1">AEO</p>
            <p className="text-slate-600">{entry.aeo_notes || '—'}</p>
          </div>
        </div>
      )}

      {/* Publish action — always visible (not gated behind expand), since
          it's the primary thing a user does with an approved entry. Button
          label/variant flips to "Re-publish"/secondary once the entry is
          already live, and the live_url (already on the entry from the last
          successful publish) is shown as a prominent clickable link. */}
      <div className="mt-3 ml-10 flex items-center gap-3 flex-wrap">
        {entry.status === 'published' && entry.live_url && (
          <a
            href={entry.live_url}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-xs font-medium text-indigo-600 hover:underline"
          >
            View live page
            <ExternalLink className="w-3 h-3" />
          </a>
        )}
        <Button variant={entry.status === 'published' ? 'secondary' : 'primary'} size="md" loading={publishing} onClick={onPublish}>
          {entry.status === 'published' ? 'Re-publish' : 'Publish'}
        </Button>
        {publishing && (
          <span className="text-xs text-slate-500">
            Publishing… this can take a few minutes if it needs to generate fresh content.
          </span>
        )}
      </div>
      {publishError && <p className="ml-10 mt-1 text-xs text-red-600">{publishError}</p>}
    </div>
  );
}

export default function PseoPlan() {
  const { id } = useParams();
  const [project, setProject] = useState(null);
  const [plans, setPlans] = useState(null); // null = still loading
  const [loadError, setLoadError] = useState('');
  const [generating, setGenerating] = useState(false);
  const [generateError, setGenerateError] = useState('');
  const [selectedIds, setSelectedIds] = useState(new Set());
  const [expandedIds, setExpandedIds] = useState(new Set());
  const [editingId, setEditingId] = useState(null);
  const [savingId, setSavingId] = useState(null);
  const [bulkSaving, setBulkSaving] = useState(false);
  const [publishingId, setPublishingId] = useState(null);
  const [publishErrors, setPublishErrors] = useState({}); // { [entryId]: message }

  useEffect(() => {
    fetchProjects()
      .then((projects) => setProject(projects.find((p) => p.id === id) || null))
      .catch(() => {});
    fetchPseoPlans(id)
      .then(setPlans)
      .catch((err) => setLoadError(err.message));
  }, [id]);

  function replaceEntry(updated) {
    setPlans((prev) =>
      prev.map((plan) =>
        plan.id === updated.plan_id
          ? { ...plan, entries: plan.entries.map((e) => (e.id === updated.id ? updated : e)) }
          : plan
      )
    );
  }

  function replaceEntries(updatedList) {
    const byId = new Map(updatedList.map((e) => [e.id, e]));
    setPlans((prev) =>
      prev.map((plan) => ({
        ...plan,
        entries: plan.entries.map((e) => byId.get(e.id) || e),
      }))
    );
  }

  async function handleGenerate() {
    setGenerating(true);
    setGenerateError('');
    try {
      // TODO: this blocks the tab for the full 2-4 minute planner call today;
      // move plan generation to a real background job (with polling, like
      // the main build pipeline's stage tracker) in a later phase instead of
      // making the user wait here with the page open.
      const { plan, entries } = await generatePseoPlan(id);
      setPlans((prev) => [...(prev || []), { ...plan, entries }].sort((a, b) => a.month_index - b.month_index));
    } catch (err) {
      setGenerateError(err.message);
    } finally {
      setGenerating(false);
    }
  }

  async function handleToggleApprove(entry) {
    setSavingId(entry.id);
    try {
      const updated = await updatePseoEntry(entry.id, {
        status: entry.status === 'approved' ? 'pending' : 'approved',
      });
      replaceEntry(updated);
    } catch (err) {
      setGenerateError(err.message);
    } finally {
      setSavingId(null);
    }
  }

  async function handleSaveEdit(entry, draft) {
    setSavingId(entry.id);
    try {
      const updated = await updatePseoEntry(entry.id, {
        keyword: draft.keyword,
        topic: draft.topic,
        page_type: draft.page_type,
        seo_notes: draft.seo_notes,
        geo_notes: draft.geo_notes,
        aeo_notes: draft.aeo_notes,
      });
      replaceEntry(updated);
      setEditingId(null);
    } catch (err) {
      setGenerateError(err.message);
    } finally {
      setSavingId(null);
    }
  }

  async function handlePublish(entry) {
    // publishingId is a single id (matches savingId's own convention above)
    // — the backend already serializes concurrent git-mutating work per
    // project (runExclusiveForProject(), CLAUDE.md §14), so publishing two
    // different entries at once is safe; this only needs to stop the SAME
    // entry's own button from being double-clicked while its call is in
    // flight, not block every other row too.
    setPublishingId(entry.id);
    setPublishErrors((prev) => {
      const next = { ...prev };
      delete next[entry.id];
      return next;
    });
    try {
      const result = await publishPseoEntry(id, entry.id);
      // POST /api/pseo/publish returns { ok, liveUrl, commitSha, routePath,
      // usedSavedContent } — not the updated entry row — so the new
      // status/live_url/page_path are merged in here rather than refetched.
      replaceEntry({ ...entry, status: 'published', live_url: result.liveUrl, page_path: result.routePath });
    } catch (err) {
      setPublishErrors((prev) => ({ ...prev, [entry.id]: err.message }));
    } finally {
      setPublishingId(null);
    }
  }

  async function handleBulkApprove(planEntries) {
    const ids = planEntries.map((e) => e.id).filter((entryId) => selectedIds.has(entryId));
    if (!ids.length) return;
    setBulkSaving(true);
    try {
      const { entries } = await bulkUpdatePseoEntries(ids, 'approved');
      replaceEntries(entries);
      setSelectedIds((prev) => {
        const next = new Set(prev);
        ids.forEach((entryId) => next.delete(entryId));
        return next;
      });
    } catch (err) {
      setGenerateError(err.message);
    } finally {
      setBulkSaving(false);
    }
  }

  function toggleSelected(entryId) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(entryId)) next.delete(entryId);
      else next.add(entryId);
      return next;
    });
  }

  function toggleSelectAll(planEntries) {
    const allSelected = planEntries.every((e) => selectedIds.has(e.id));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      planEntries.forEach((e) => (allSelected ? next.delete(e.id) : next.add(e.id)));
      return next;
    });
  }

  function toggleExpanded(entryId) {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(entryId)) next.delete(entryId);
      else next.add(entryId);
      return next;
    });
  }

  if (loadError) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center px-4">
        <div className="text-center">
          <p className="text-slate-600 mb-4">{loadError}</p>
          <Link to={`/projects/${id}`} className="text-indigo-600 font-medium hover:underline">
            Back to project
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-50">
      <header className="bg-white border-b border-slate-200">
        <div className="max-w-4xl mx-auto px-4 sm:px-6 py-4 flex items-center gap-3">
          <Link to={`/projects/${id}`} className="text-slate-400 hover:text-slate-600">
            <ArrowLeft className="w-5 h-5" />
          </Link>
          <div className="flex-1 min-w-0">
            <h1 className="text-lg font-semibold text-slate-900 truncate">Content plan</h1>
            <p className="text-xs text-slate-400 truncate">{project?.company_name || id}</p>
          </div>
        </div>
      </header>

      <main className="max-w-4xl mx-auto px-4 sm:px-6 py-8 space-y-6">
        {plans === null && (
          <div className="space-y-4">
            <Skeleton className="h-32 rounded-2xl" />
            <Skeleton className="h-32 rounded-2xl" />
          </div>
        )}

        {plans !== null && !plans.length && !generating && (
          <Card>
            <EmptyState
              bordered={false}
              icon={FileText}
              accent
              title="No content plan yet"
              description="Generate a strategic, keyword-targeted content calendar for this project — optimized for SEO, GEO, and AEO."
              action={<Button onClick={handleGenerate}>Generate content plan</Button>}
            />
            {generateError && <p className="text-sm text-red-600 text-center mt-3">{generateError}</p>}
          </Card>
        )}

        {generating && (
          <Card>
            <div className="flex flex-col items-center text-center py-8">
              <Button loading disabled className="mb-3">
                Generating…
              </Button>
              <p className="text-sm text-slate-500 max-w-sm">
                This researches your niche and drafts up to 50 pages — it typically takes 2 to 4 minutes. Keep this
                page open.
              </p>
            </div>
          </Card>
        )}

        {plans !== null &&
          plans.map((plan) => {
            const allSelected = plan.entries.length > 0 && plan.entries.every((e) => selectedIds.has(e.id));
            const selectedInPlan = plan.entries.filter((e) => selectedIds.has(e.id)).length;
            return (
              <Card key={plan.id}>
                <div className="flex items-center justify-between mb-3 flex-wrap gap-2">
                  <div className="flex items-center gap-2">
                    <h2 className="font-semibold text-slate-900">Month {plan.month_index}</h2>
                    <Badge tone="neutral">{plan.status}</Badge>
                    <span className="text-xs text-slate-400">{plan.entries.length} entries</span>
                  </div>
                  <div className="flex items-center gap-3">
                    <label className="flex items-center gap-1.5 text-xs text-slate-500">
                      <input
                        type="checkbox"
                        checked={allSelected}
                        onChange={() => toggleSelectAll(plan.entries)}
                        className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                      />
                      Select all
                    </label>
                    <Button
                      variant="secondary"
                      size="md"
                      disabled={!selectedInPlan}
                      loading={bulkSaving}
                      onClick={() => handleBulkApprove(plan.entries)}
                    >
                      Approve selected {selectedInPlan ? `(${selectedInPlan})` : ''}
                    </Button>
                  </div>
                </div>

                <div>
                  {plan.entries.map((entry) => (
                    <PseoEntryRow
                      key={entry.id}
                      entry={entry}
                      selected={selectedIds.has(entry.id)}
                      onToggleSelect={() => toggleSelected(entry.id)}
                      expanded={expandedIds.has(entry.id) || editingId === entry.id}
                      onToggleExpand={() => toggleExpanded(entry.id)}
                      editing={editingId === entry.id}
                      onStartEdit={() => setEditingId(entry.id)}
                      onCancelEdit={() => setEditingId(null)}
                      onSave={(draft) => handleSaveEdit(entry, draft)}
                      onToggleApprove={() => handleToggleApprove(entry)}
                      saving={savingId === entry.id}
                      onPublish={() => handlePublish(entry)}
                      publishing={publishingId === entry.id}
                      publishError={publishErrors[entry.id]}
                    />
                  ))}
                </div>
              </Card>
            );
          })}

        {plans !== null && plans.length > 0 && !generating && (
          <div className="text-center">
            <Button variant="secondary" onClick={handleGenerate}>
              Generate month {plans.length + 1} plan
            </Button>
            {generateError && <p className="text-sm text-red-600 mt-2">{generateError}</p>}
          </div>
        )}
      </main>
    </div>
  );
}
