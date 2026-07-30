import { useEffect, useState } from 'react';
import { useParams, Link } from 'react-router-dom';
import { ArrowLeft, Check, Undo2, Pencil, PenLine, ChevronDown, ChevronRight, FileText, ExternalLink, Upload } from 'lucide-react';
import {
  fetchProjects,
  fetchPseoPlans,
  generatePseoPlan,
  updatePseoEntry,
  bulkUpdatePseoEntries,
  publishPseoEntry,
  uploadPseoKeywords,
  fetchPseoSchedule,
  savePseoSchedule,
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

// Friendly presets for the auto-publish pace — non-technical users pick a
// speed, not a raw number; "pagesPerDay" underneath is exactly the same
// field POST /api/pseo/schedule already expects (server/pseo/pseoRoutes.js),
// nothing changed backend-side. A "Custom" option (see paceMode state below)
// covers anyone who wants a specific number outside these three.
const PACE_PRESETS = [
  { value: 1, label: 'Slow', description: 'Steady and safe' },
  { value: 3, label: 'Medium', description: 'Balanced growth' },
  { value: 5, label: 'Fast', description: 'Maximum speed' },
];
const PRESET_PACE_VALUES = PACE_PRESETS.map((p) => p.value);

// Which pace UI to show — 'preset' highlights one of the three cards above,
// 'custom' reveals the raw number field instead. This is deliberately its
// own piece of state, not just derived from whether pagesPerDay matches a
// preset value: once a user explicitly opens "Custom," typing "3" in there
// shouldn't suddenly snap the UI back to highlighting "Medium" instead —
// only loading a schedule fresh (or explicitly clicking a preset card)
// should decide which view is showing.
function inferPaceMode(pagesPerDay) {
  return PRESET_PACE_VALUES.includes(Number(pagesPerDay)) ? 'preset' : 'custom';
}

function PseoEntryRow({
  entry,
  projectId,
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
  publishDisabled,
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
        {entry.generated_content && (
          <Link
            to={`/projects/${projectId}/pseo/edit/${entry.id}`}
            className="inline-flex items-center gap-1 text-xs font-medium text-slate-500 hover:text-indigo-600"
          >
            <PenLine className="w-3.5 h-3.5" /> Edit page
          </Link>
        )}
        <Button
          variant={entry.status === 'published' ? 'secondary' : 'primary'}
          size="md"
          loading={publishing}
          disabled={publishDisabled}
          onClick={onPublish}
        >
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
  const [batchPublishing, setBatchPublishing] = useState(false);
  const [batchPlanId, setBatchPlanId] = useState(null); // which plan's "Publish selected" is running, for that button's own progress label
  const [batchProgress, setBatchProgress] = useState({ done: 0, total: 0 });
  const [uploadingKeywords, setUploadingKeywords] = useState(false);
  const [uploadSummary, setUploadSummary] = useState('');
  const [uploadError, setUploadError] = useState('');
  const [schedule, setSchedule] = useState(null); // null = still loading; the last-SAVED settings, drives the status line
  const [scheduleDraft, setScheduleDraft] = useState({ autoPublishEnabled: false, pagesPerDay: 1, publishHour: 9 });
  const [paceMode, setPaceMode] = useState('preset'); // 'preset' | 'custom' — see inferPaceMode() above
  const [savingSchedule, setSavingSchedule] = useState(false);
  const [scheduleSaved, setScheduleSaved] = useState(false);
  const [scheduleError, setScheduleError] = useState('');

  useEffect(() => {
    fetchProjects()
      .then((projects) => setProject(projects.find((p) => p.id === id) || null))
      .catch(() => {});
    fetchPseoPlans(id)
      .then(setPlans)
      .catch((err) => setLoadError(err.message));
    fetchPseoSchedule(id)
      .then((data) => {
        setSchedule(data);
        setScheduleDraft({
          autoPublishEnabled: data.autoPublishEnabled,
          pagesPerDay: data.pagesPerDay,
          publishHour: data.publishHour,
        });
        setPaceMode(inferPaceMode(data.pagesPerDay));
      })
      .catch(() => {}); // non-critical — the settings card just won't render until this resolves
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

  // Bulk-adds keywords from an uploaded CSV — zero Claude calls, just
  // parsing + row inserts server-side (POST /api/pseo/entries/upload,
  // CLAUDE.md §14), so this is cheap/safe to try repeatedly. On success,
  // re-fetches the full plan list rather than merging locally, since the
  // upload may have created a brand-new plan (if none existed yet) that
  // isn't in local state at all.
  async function handleUploadKeywords(e) {
    const file = e.target.files?.[0];
    e.target.value = ''; // reset so selecting the same file again still fires onChange
    if (!file) return;

    setUploadingKeywords(true);
    setUploadSummary('');
    setUploadError('');
    try {
      const result = await uploadPseoKeywords(id, file);
      const parts = [`Added ${result.added} keyword${result.added === 1 ? '' : 's'}`];
      if (result.duplicates) parts.push(`skipped ${result.duplicates} duplicate${result.duplicates === 1 ? '' : 's'}`);
      if (result.skipped) parts.push(`skipped ${result.skipped} empty row${result.skipped === 1 ? '' : 's'}`);
      let summary = `${parts.join(', ')}.`;
      if (result.warnings?.length) {
        summary += ` ${result.warnings.length} row warning${result.warnings.length === 1 ? '' : 's'} — see console.`;
        console.warn('[pseo:upload] warnings:', result.warnings);
      }
      setUploadSummary(summary);

      const refreshed = await fetchPseoPlans(id);
      setPlans(refreshed);
    } catch (err) {
      setUploadError(err.message);
    } finally {
      setUploadingKeywords(false);
    }
  }

  // Saves the auto-publish schedule as one unit (toggle + pages/day +
  // publish hour together) rather than auto-saving the toggle alone — keeps
  // this a single, predictable "Save" action instead of partial saves racing
  // a user still mid-typing the number fields.
  async function handleSaveSchedule() {
    setSavingSchedule(true);
    setScheduleError('');
    setScheduleSaved(false);
    try {
      const saved = await savePseoSchedule(id, scheduleDraft);
      setSchedule(saved);
      setScheduleDraft({
        autoPublishEnabled: saved.autoPublishEnabled,
        pagesPerDay: saved.pagesPerDay,
        publishHour: saved.publishHour,
      });
      // A custom value that happens to match a preset (e.g. typing "3")
      // re-highlights that preset once saved, rather than leaving "Custom"
      // selected for a number that's no longer actually custom.
      setPaceMode(inferPaceMode(saved.pagesPerDay));
      setScheduleSaved(true);
      setTimeout(() => setScheduleSaved(false), 2500);
    } catch (err) {
      setScheduleError(err.message);
    } finally {
      setSavingSchedule(false);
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

  // Publishes every selected entry in this plan, one at a time — STRICTLY
  // sequential, never parallel, since each publish commits + deploys to the
  // same project repo (CLAUDE.md §14's publish-batch note). Reuses the exact
  // same publishPseoEntry() call the single-entry Publish button uses, just
  // looped client-side rather than via the server-side POST /publish-batch
  // (kept as a standalone alternative for a future scheduler) — this avoids
  // one large batch's total runtime (which can be many minutes) being bound
  // by a single HTTP request's timeout, and lets each row update live as its
  // own publish finishes rather than all-or-nothing at the end. One entry
  // failing is recorded in publishErrors and does NOT stop the loop.
  async function handleBulkPublish(planId, planEntries) {
    const ids = planEntries.map((e) => e.id).filter((entryId) => selectedIds.has(entryId));
    if (!ids.length) return;

    setBatchPublishing(true);
    setBatchPlanId(planId);
    setBatchProgress({ done: 0, total: ids.length });

    for (let i = 0; i < ids.length; i++) {
      const entryId = ids[i];
      const entry = planEntries.find((e) => e.id === entryId);
      if (entry) {
        setPublishingId(entryId);
        setPublishErrors((prev) => {
          const next = { ...prev };
          delete next[entryId];
          return next;
        });

        try {
          const result = await publishPseoEntry(id, entryId);
          replaceEntry({ ...entry, status: 'published', live_url: result.liveUrl, page_path: result.routePath });
        } catch (err) {
          setPublishErrors((prev) => ({ ...prev, [entryId]: err.message }));
        }
      }
      setBatchProgress({ done: i + 1, total: ids.length });
    }

    setPublishingId(null);
    setBatchPublishing(false);
    setBatchPlanId(null);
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
          <Link
            to={`/projects/${id}/pseo/pages`}
            className="text-sm font-medium text-indigo-600 hover:underline shrink-0 whitespace-nowrap"
          >
            View all generated pages →
          </Link>
        </div>
      </header>

      <main className="max-w-4xl mx-auto px-4 sm:px-6 py-8 space-y-6">
        {plans !== null && (
          <Card>
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">Bulk-add keywords</h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Upload a CSV — we'll add each keyword as a new plan entry. No AI credits used.
                </p>
              </div>
              <label
                className={`inline-flex items-center gap-2 rounded-lg border-2 border-dashed px-4 py-2 text-sm transition-colors ${
                  uploadingKeywords
                    ? 'border-slate-200 text-slate-400 cursor-not-allowed'
                    : 'border-slate-300 text-slate-600 cursor-pointer hover:border-indigo-400 hover:bg-indigo-50/40'
                }`}
              >
                <Upload className="w-4 h-4 text-slate-400" />
                {uploadingKeywords ? 'Uploading…' : 'Upload keywords (CSV)'}
                <input
                  type="file"
                  accept=".csv"
                  disabled={uploadingKeywords}
                  onChange={handleUploadKeywords}
                  className="hidden"
                />
              </label>
            </div>
            {uploadSummary && <p className="text-xs text-slate-600 mt-3">{uploadSummary}</p>}
            {uploadError && <p className="text-xs text-red-600 mt-3">{uploadError}</p>}
          </Card>
        )}

        {schedule === null ? (
          <Skeleton className="h-24 rounded-2xl" />
        ) : (
          <Card>
            <div className="flex items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">Auto-publish</h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  {schedule.autoPublishEnabled
                    ? `Auto-publishing ${schedule.pagesPerDay} page${schedule.pagesPerDay === 1 ? '' : 's'}/day at ${String(schedule.publishHour).padStart(2, '0')}:00 ${schedule.timezone}`
                    : 'Manual — publish pages yourself using the Publish buttons below.'}
                </p>
              </div>
              <label className="relative inline-flex items-center cursor-pointer shrink-0">
                <input
                  type="checkbox"
                  checked={scheduleDraft.autoPublishEnabled}
                  onChange={(e) => setScheduleDraft((d) => ({ ...d, autoPublishEnabled: e.target.checked }))}
                  className="sr-only peer"
                />
                <div className="w-11 h-6 bg-slate-200 rounded-full peer-checked:bg-indigo-600 transition-colors" />
                <div className="absolute left-0.5 top-0.5 w-5 h-5 bg-white rounded-full shadow transition-transform peer-checked:translate-x-5" />
              </label>
            </div>

            {scheduleDraft.autoPublishEnabled && (
              <div className="mt-4 space-y-4">
                <div>
                  <span className="block text-sm font-medium text-slate-700 mb-1.5">Publishing pace</span>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 max-w-lg">
                    {PACE_PRESETS.map((preset) => {
                      const selected = paceMode === 'preset' && Number(scheduleDraft.pagesPerDay) === preset.value;
                      return (
                        <button
                          key={preset.value}
                          type="button"
                          onClick={() => {
                            setPaceMode('preset');
                            setScheduleDraft((d) => ({ ...d, pagesPerDay: preset.value }));
                          }}
                          className={`relative text-left rounded-lg border p-2.5 transition-all ${
                            selected
                              ? 'border-indigo-500 ring-2 ring-indigo-100 bg-indigo-50/40'
                              : 'border-slate-200 hover:border-slate-300'
                          }`}
                        >
                          <p className="text-sm font-medium text-slate-900">{preset.label}</p>
                          <p className="text-xs text-slate-400">{preset.description}</p>
                          <p className="text-xs text-slate-400 mt-0.5">{preset.value}/day</p>
                        </button>
                      );
                    })}
                    <button
                      type="button"
                      onClick={() => setPaceMode('custom')}
                      className={`relative text-left rounded-lg border p-2.5 transition-all ${
                        paceMode === 'custom'
                          ? 'border-indigo-500 ring-2 ring-indigo-100 bg-indigo-50/40'
                          : 'border-slate-200 hover:border-slate-300'
                      }`}
                    >
                      <p className="text-sm font-medium text-slate-900">Custom</p>
                      <p className="text-xs text-slate-400">Pick your own number</p>
                    </button>
                  </div>

                  {paceMode === 'custom' && (
                    <div className="mt-2 max-w-[10rem]">
                      <Field
                        label="Pages per day"
                        type="number"
                        min={1}
                        value={scheduleDraft.pagesPerDay}
                        onChange={(e) => setScheduleDraft((d) => ({ ...d, pagesPerDay: e.target.value }))}
                      />
                    </div>
                  )}
                </div>

                <div className="max-w-[10rem]">
                  <Field
                    label="Publish hour (0-23)"
                    type="number"
                    min={0}
                    max={23}
                    value={scheduleDraft.publishHour}
                    onChange={(e) => setScheduleDraft((d) => ({ ...d, publishHour: e.target.value }))}
                  />
                </div>
              </div>
            )}

            <p className="text-xs text-slate-400 mt-3">
              When on, we'll automatically publish up to {scheduleDraft.pagesPerDay || 'N'} approved page
              {Number(scheduleDraft.pagesPerDay) === 1 ? '' : 's'} per day to your site. Turn off to publish manually.
            </p>

            <div className="flex items-center gap-3 mt-3">
              <Button size="md" loading={savingSchedule} onClick={handleSaveSchedule}>
                Save
              </Button>
              {scheduleSaved && <span className="text-xs text-emerald-600">Saved</span>}
            </div>
            {scheduleError && <p className="text-xs text-red-600 mt-2">{scheduleError}</p>}
          </Card>
        )}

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
                      disabled={!selectedInPlan || batchPublishing}
                      loading={bulkSaving}
                      onClick={() => handleBulkApprove(plan.entries)}
                    >
                      Approve selected {selectedInPlan ? `(${selectedInPlan})` : ''}
                    </Button>
                    <Button
                      variant="secondary"
                      size="md"
                      disabled={!selectedInPlan || batchPublishing}
                      loading={batchPlanId === plan.id}
                      onClick={() => handleBulkPublish(plan.id, plan.entries)}
                    >
                      {batchPlanId === plan.id
                        ? `Publishing ${batchProgress.done}/${batchProgress.total}…`
                        : `Publish selected ${selectedInPlan ? `(${selectedInPlan})` : ''}`}
                    </Button>
                  </div>
                </div>

                {batchPlanId === plan.id && (
                  <p className="text-xs text-slate-500 mb-3">
                    Publishing one page at a time — this can take a while for a large batch. Don't close this tab.
                  </p>
                )}

                <div>
                  {plan.entries.map((entry) => (
                    <PseoEntryRow
                      key={entry.id}
                      entry={entry}
                      projectId={id}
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
                      publishDisabled={batchPublishing && publishingId !== entry.id}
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
