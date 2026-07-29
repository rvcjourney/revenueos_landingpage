import { useEffect, useState } from 'react';
import { useParams, Link } from 'react-router-dom';
import { ArrowLeft, ExternalLink, Plus, Trash2, Link2, Sparkles } from 'lucide-react';
import { fetchEntryContent, savePseoEntryContent, regeneratePseoSection, rerenderPseoEntry } from '../api.js';
import Card from '../components/ui/Card.jsx';
import Field from '../components/ui/Field.jsx';
import Button from '../components/ui/Button.jsx';
import Badge from '../components/ui/Badge.jsx';
import Skeleton from '../components/ui/Skeleton.jsx';

const INPUT_CLASSES =
  'w-full rounded-lg border-slate-300 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:ring-indigo-500';

// A [STAT: ...] marker is content-writer.js's placeholder for a real
// number/fact it deliberately didn't invent (CLAUDE.md §14) — stripped
// automatically at render/publish time, but still sitting in the raw saved
// HTML the editor exposes here. Flagged inline wherever it appears so a
// non-technical user knows to either replace it with a real figure or
// delete it, rather than leaving it to be silently stripped later.
const STAT_MARKER_RE = /\[STAT:/i;

// One reusable block for every HTML-bearing field (the lead, a section's
// body, an FAQ answer, the CTA body): a raw-HTML textarea (this editor is
// deliberately NOT a full WYSIWYG — see CLAUDE.md §14 for why that's an
// acceptable v1 simplification) plus two small tools underneath it: a
// simple "insert a link" form (pick one of the site's own pages, or type a
// custom URL) and, if `onRegenerate` is given, a "✨ Rewrite with AI"
// instruction box. Both tools operate on the SAME plain-text value/onChange
// this field already has — inserting a link just appends an <a> tag to the
// text, and a successful AI rewrite replaces the whole field's value (via
// the parent re-rendering with a new `value` prop after `onRegenerate`
// resolves, not by this component tracking its own copy).
function HtmlFieldEditor({ label, value, onChange, onRegenerate, existingPages, blogListingRoute, rows = 6, helperText }) {
  const [showLinkTool, setShowLinkTool] = useState(false);
  const [linkText, setLinkText] = useState('');
  const [linkTarget, setLinkTarget] = useState('');
  const [linkCustomUrl, setLinkCustomUrl] = useState('');

  const [showAiTool, setShowAiTool] = useState(false);
  const [instruction, setInstruction] = useState('');
  const [regenerating, setRegenerating] = useState(false);
  const [regenerateError, setRegenerateError] = useState('');

  function handleInsertLink() {
    const url = linkTarget === '__custom__' ? linkCustomUrl.trim() : linkTarget;
    if (!url) return;
    const text = linkText.trim() || url;
    const anchor = `<a href="${url}">${text}</a>`;
    onChange(value ? `${value} ${anchor}` : anchor);
    setShowLinkTool(false);
    setLinkText('');
    setLinkTarget('');
    setLinkCustomUrl('');
  }

  async function handleRegenerate() {
    if (!instruction.trim() || regenerating) return;
    setRegenerating(true);
    setRegenerateError('');
    try {
      await onRegenerate(instruction.trim());
      setShowAiTool(false);
      setInstruction('');
    } catch (err) {
      setRegenerateError(err.message);
    } finally {
      setRegenerating(false);
    }
  }

  return (
    <div>
      <div className="flex items-center justify-between gap-2 mb-1.5 flex-wrap">
        <span className="text-sm font-medium text-slate-700">{label}</span>
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => setShowLinkTool((s) => !s)}
            className="inline-flex items-center gap-1 text-xs font-medium text-slate-500 hover:text-indigo-600"
          >
            <Link2 className="w-3.5 h-3.5" /> Insert link
          </button>
          {onRegenerate && (
            <button
              type="button"
              onClick={() => setShowAiTool((s) => !s)}
              className="inline-flex items-center gap-1 text-xs font-medium text-slate-500 hover:text-indigo-600"
            >
              <Sparkles className="w-3.5 h-3.5" /> Rewrite with AI
            </button>
          )}
        </div>
      </div>
      {helperText && <p className="text-xs text-slate-400 mb-1.5">{helperText}</p>}

      <textarea
        rows={rows}
        value={value || ''}
        onChange={(e) => onChange(e.target.value)}
        className={`${INPUT_CLASSES} font-mono text-xs leading-relaxed`}
      />
      {STAT_MARKER_RE.test(value || '') && (
        <p className="text-xs text-amber-600 mt-1">
          ⚠ Contains a <code>[STAT: ...]</code> placeholder — replace it with a real number or fact if you have one, or
          delete it. It'll otherwise just be removed automatically when published.
        </p>
      )}

      {showLinkTool && (
        <div className="mt-2 p-3 bg-slate-50 rounded-lg border border-slate-200 space-y-2">
          <p className="text-xs text-slate-500">
            Pick one of your site's pages, or enter a custom URL, then click Insert. The link is added to the end of the
            text above — you can then move it wherever you'd like within the text.
          </p>
          <div className="flex flex-wrap gap-2">
            <input
              placeholder="Link text (e.g. our services)"
              value={linkText}
              onChange={(e) => setLinkText(e.target.value)}
              className={`${INPUT_CLASSES} flex-1 min-w-[10rem]`}
            />
            <select value={linkTarget} onChange={(e) => setLinkTarget(e.target.value)} className={`${INPUT_CLASSES} sm:w-56`}>
              <option value="">Choose a page…</option>
              {blogListingRoute && <option value={blogListingRoute}>{blogListingRoute} (blog)</option>}
              {existingPages.map((p) => (
                <option key={p.path} value={p.path}>
                  {p.path}
                  {p.title ? ` — ${p.title}` : ''}
                </option>
              ))}
              <option value="__custom__">Custom URL…</option>
            </select>
            {linkTarget === '__custom__' && (
              <input
                placeholder="https://…"
                value={linkCustomUrl}
                onChange={(e) => setLinkCustomUrl(e.target.value)}
                className={`${INPUT_CLASSES} flex-1 min-w-[10rem]`}
              />
            )}
          </div>
          <Button size="md" onClick={handleInsertLink}>
            Insert
          </Button>
        </div>
      )}

      {showAiTool && onRegenerate && (
        <div className="mt-2 p-3 bg-indigo-50 rounded-lg border border-indigo-100 space-y-2">
          <p className="text-xs text-slate-600">
            Tell the AI what to change — e.g. "make this shorter", "add a paragraph about pricing", "make the tone more
            casual". It'll rewrite just this part.
          </p>
          <textarea
            rows={2}
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            placeholder="Your instruction…"
            className={INPUT_CLASSES}
          />
          <div className="flex items-center gap-3">
            <Button size="md" loading={regenerating} onClick={handleRegenerate}>
              Generate
            </Button>
            <span className="text-xs text-slate-400">Uses one AI credit — everything else here is free</span>
          </div>
          {regenerateError && <p className="text-xs text-red-600">{regenerateError}</p>}
        </div>
      )}
    </div>
  );
}

export default function PseoPageEditor() {
  const { id: projectId, entryId } = useParams();

  const [entryMeta, setEntryMeta] = useState(null); // { keyword, pageType, status, liveUrl }
  const [existingPages, setExistingPages] = useState([]);
  const [blogListingRoute, setBlogListingRoute] = useState(null);
  const [content, setContent] = useState(null); // null = still loading
  const [loadError, setLoadError] = useState('');

  const [savingDraft, setSavingDraft] = useState(false);
  const [saveMessage, setSaveMessage] = useState('');
  const [saveError, setSaveError] = useState('');

  const [publishing, setPublishing] = useState(false);
  const [publishMessage, setPublishMessage] = useState('');
  const [publishError, setPublishError] = useState('');

  useEffect(() => {
    fetchEntryContent(entryId)
      .then((data) => {
        setEntryMeta({ keyword: data.keyword, pageType: data.pageType, status: data.status, liveUrl: data.liveUrl });
        setExistingPages(data.existingPages || []);
        setBlogListingRoute(data.blogListingRoute || null);
        setContent(data.content);
      })
      .catch((err) => setLoadError(err.message));
  }, [entryId]);

  // Saves the current draft, silently (no message shown) — used as a
  // prerequisite step before any AI rewrite or publish, so the backend's
  // view of generated_content always matches what's on screen. Without
  // this, an AI rewrite (which reads the LAST-SAVED content, not this
  // page's local edits) could silently discard any unsaved changes made to
  // OTHER fields since the last explicit save.
  async function saveDraftSilently() {
    await savePseoEntryContent(entryId, content);
  }

  async function handleSaveDraft() {
    setSavingDraft(true);
    setSaveMessage('');
    setSaveError('');
    try {
      await saveDraftSilently();
      setSaveMessage('Draft saved.');
      setTimeout(() => setSaveMessage(''), 2500);
    } catch (err) {
      setSaveError(err.message);
    } finally {
      setSavingDraft(false);
    }
  }

  async function handlePublishChanges() {
    setPublishing(true);
    setPublishMessage('');
    setPublishError('');
    try {
      await saveDraftSilently();
      const result = await rerenderPseoEntry(projectId, entryId);
      setEntryMeta((m) => ({ ...m, status: 'published', liveUrl: result.liveUrl }));
      setPublishMessage('Published! Your changes are live.');
    } catch (err) {
      setPublishError(err.message);
    } finally {
      setPublishing(false);
    }
  }

  // Every AI rewrite follows the same shape: save the current draft first
  // (see saveDraftSilently's own comment), call the backend (which persists
  // the regenerated piece itself), then adopt the FULL merged content it
  // returns wholesale — simpler and safer than patching just one field
  // locally, and it's what naturally keeps a CTA's headline in sync too
  // (its own rewrite updates both headline and body server-side in one
  // call; replacing the whole content object picks up both automatically).
  async function handleRegeneratePiece(sectionId, instruction) {
    await saveDraftSilently();
    const result = await regeneratePseoSection(entryId, sectionId, instruction);
    setContent(result.content);
  }

  function updateMeta(field, value) {
    setContent((c) => ({ ...c, meta: { ...c.meta, [field]: value } }));
  }

  function updateSection(index, field, value) {
    setContent((c) => {
      const sections = [...(c.sections || [])];
      sections[index] = { ...sections[index], [field]: value };
      return { ...c, sections };
    });
  }

  function addSection() {
    setContent((c) => ({
      ...c,
      sections: [...(c.sections || []), { heading: 'New section', level: 'h2', bodyHtml: '' }],
    }));
  }

  function removeSection(index) {
    setContent((c) => ({ ...c, sections: (c.sections || []).filter((_, i) => i !== index) }));
  }

  function updateFaq(index, field, value) {
    setContent((c) => {
      const faq = [...(c.faq || [])];
      faq[index] = { ...faq[index], [field]: value };
      return { ...c, faq };
    });
  }

  function addFaq() {
    setContent((c) => ({ ...c, faq: [...(c.faq || []), { question: 'New question', answerHtml: '' }] }));
  }

  function removeFaq(index) {
    setContent((c) => ({ ...c, faq: (c.faq || []).filter((_, i) => i !== index) }));
  }

  function updateCta(field, value) {
    setContent((c) => ({ ...c, cta: { ...c.cta, [field]: value } }));
  }

  if (loadError) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center px-4">
        <div className="text-center max-w-sm">
          <p className="text-slate-600 mb-4">{loadError}</p>
          <Link to={`/projects/${projectId}/pseo`} className="text-indigo-600 font-medium hover:underline">
            Back to Content plan
          </Link>
        </div>
      </div>
    );
  }

  if (content === null) {
    return (
      <div className="min-h-screen bg-slate-50">
        <div className="bg-white border-b border-slate-200 h-[65px] flex items-center px-4 sm:px-6 max-w-3xl mx-auto w-full">
          <Skeleton className="h-5 w-40" />
        </div>
        <main className="max-w-3xl mx-auto px-4 sm:px-6 py-8 space-y-4">
          <Skeleton className="h-24 rounded-2xl" />
          <Skeleton className="h-40 rounded-2xl" />
          <Skeleton className="h-40 rounded-2xl" />
        </main>
      </div>
    );
  }

  const cta = content.cta || {};
  const sections = content.sections || [];
  const faq = content.faq || [];

  return (
    <div className="min-h-screen bg-slate-50 pb-24">
      <header className="bg-white border-b border-slate-200 sticky top-0 z-10">
        <div className="max-w-3xl mx-auto px-4 sm:px-6 py-4 flex items-center gap-3">
          <Link to={`/projects/${projectId}/pseo`} className="text-slate-400 hover:text-slate-600 shrink-0">
            <ArrowLeft className="w-5 h-5" />
          </Link>
          <div className="flex-1 min-w-0">
            <h1 className="text-lg font-semibold text-slate-900 truncate">Edit page</h1>
            <p className="text-xs text-slate-400 truncate">{entryMeta?.keyword}</p>
          </div>
          {entryMeta?.status && <Badge tone={entryMeta.status === 'published' ? 'live' : 'neutral'}>{entryMeta.status}</Badge>}
          {entryMeta?.liveUrl && (
            <a
              href={entryMeta.liveUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="hidden sm:inline-flex items-center gap-1 text-xs font-medium text-indigo-600 hover:underline shrink-0"
            >
              View live <ExternalLink className="w-3 h-3" />
            </a>
          )}
        </div>
        <div className="max-w-3xl mx-auto px-4 sm:px-6 pb-3 flex items-center gap-3">
          <Button variant="secondary" size="md" loading={savingDraft} onClick={handleSaveDraft}>
            Save draft
          </Button>
          <Button size="md" loading={publishing} onClick={handlePublishChanges}>
            Publish changes
          </Button>
          {saveMessage && <span className="text-xs text-emerald-600">{saveMessage}</span>}
          {publishMessage && <span className="text-xs text-emerald-600">{publishMessage}</span>}
          {saveError && <span className="text-xs text-red-600">{saveError}</span>}
          {publishError && <span className="text-xs text-red-600">{publishError}</span>}
        </div>
      </header>

      <main className="max-w-3xl mx-auto px-4 sm:px-6 py-8 space-y-6">
        <Card className="bg-gradient-to-br from-indigo-50 to-violet-50 border-indigo-100">
          <p className="text-sm text-slate-700">
            <strong>Edit any part of your page below.</strong> Change text directly, or click{' '}
            <span className="inline-flex items-center gap-1 font-medium">
              <Sparkles className="w-3.5 h-3.5" /> Rewrite with AI
            </span>{' '}
            next to a section and describe what you want changed. Click <strong>Save draft</strong> to keep your edits
            without going live, or <strong>Publish changes</strong> when you're ready to update the real page.
          </p>
        </Card>

        <Card>
          <h2 className="text-sm font-semibold text-slate-900 mb-3">Page meta</h2>
          <div className="space-y-3">
            <Field
              label="Title"
              value={content.meta?.title || ''}
              onChange={(e) => updateMeta('title', e.target.value)}
              helperText="Shown in search results and the browser tab."
            />
            <Field
              as="textarea"
              rows={2}
              label="Description"
              value={content.meta?.description || ''}
              onChange={(e) => updateMeta('description', e.target.value)}
              helperText="The short summary shown under your title in search results."
            />
          </div>
        </Card>

        <Card>
          <h2 className="text-sm font-semibold text-slate-900 mb-3">Lead (the intro line under the headline)</h2>
          <HtmlFieldEditor
            label="Lead text"
            value={content.answerFirst}
            onChange={(v) => setContent((c) => ({ ...c, answerFirst: v }))}
            onRegenerate={(instruction) => handleRegeneratePiece('answerFirst', instruction)}
            existingPages={existingPages}
            blogListingRoute={blogListingRoute}
            rows={3}
          />
        </Card>

        <div>
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-slate-900">Sections</h2>
            <Button variant="secondary" size="md" onClick={addSection}>
              <Plus className="w-4 h-4" /> Add section
            </Button>
          </div>
          <div className="space-y-4">
            {sections.map((section, index) => (
              <Card key={index}>
                <div className="flex items-start gap-3 mb-3">
                  <div className="flex-1">
                    <Field
                      label="Heading"
                      value={section.heading || ''}
                      onChange={(e) => updateSection(index, 'heading', e.target.value)}
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => removeSection(index)}
                    title="Remove this section"
                    className="mt-6 text-slate-400 hover:text-red-600 shrink-0"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
                <HtmlFieldEditor
                  label="Section text"
                  value={section.bodyHtml}
                  onChange={(v) => updateSection(index, 'bodyHtml', v)}
                  onRegenerate={(instruction) => handleRegeneratePiece(`section:${index}`, instruction)}
                  existingPages={existingPages}
                  blogListingRoute={blogListingRoute}
                  helperText='A brand-new blank section? Describe what it should say in "Rewrite with AI" and the AI will write it for you.'
                />
              </Card>
            ))}
            {sections.length === 0 && (
              <p className="text-sm text-slate-400 text-center py-4">No sections yet — click "Add section" above.</p>
            )}
          </div>
        </div>

        <div>
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-slate-900">FAQ</h2>
            <Button variant="secondary" size="md" onClick={addFaq}>
              <Plus className="w-4 h-4" /> Add question
            </Button>
          </div>
          <div className="space-y-4">
            {faq.map((item, index) => (
              <Card key={index}>
                <div className="flex items-start gap-3 mb-3">
                  <div className="flex-1">
                    <Field
                      label="Question"
                      value={item.question || ''}
                      onChange={(e) => updateFaq(index, 'question', e.target.value)}
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => removeFaq(index)}
                    title="Remove this question"
                    className="mt-6 text-slate-400 hover:text-red-600 shrink-0"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
                <HtmlFieldEditor
                  label="Answer"
                  value={item.answerHtml}
                  onChange={(v) => updateFaq(index, 'answerHtml', v)}
                  onRegenerate={(instruction) => handleRegeneratePiece(`faq:${index}`, instruction)}
                  existingPages={existingPages}
                  blogListingRoute={blogListingRoute}
                  rows={3}
                />
              </Card>
            ))}
            {faq.length === 0 && (
              <p className="text-sm text-slate-400 text-center py-4">No FAQ items yet — click "Add question" above.</p>
            )}
          </div>
        </div>

        <Card>
          <h2 className="text-sm font-semibold text-slate-900 mb-3">Call to action</h2>
          <div className="space-y-3">
            <Field label="Headline" value={cta.headline || ''} onChange={(e) => updateCta('headline', e.target.value)} />
            <HtmlFieldEditor
              label="Body"
              value={cta.bodyHtml}
              onChange={(v) => updateCta('bodyHtml', v)}
              onRegenerate={(instruction) => handleRegeneratePiece('cta', instruction)}
              existingPages={existingPages}
              blogListingRoute={blogListingRoute}
              rows={2}
              helperText="Rewriting with AI here updates both the headline and body together."
            />
            <Field
              label="Button link"
              value={cta.primaryActionPath || ''}
              onChange={(e) => updateCta('primaryActionPath', e.target.value)}
              helperText='Where the button goes — e.g. "/contact". Pick one of your existing pages or type a path.'
              list="pseo-cta-route-suggestions"
            />
            <datalist id="pseo-cta-route-suggestions">
              <option value="/contact" />
              {blogListingRoute && <option value={blogListingRoute} />}
              {existingPages.map((p) => (
                <option key={p.path} value={p.path} />
              ))}
            </datalist>
            <Field
              label="Download offer (optional)"
              value={cta.downloadOffer || ''}
              onChange={(e) => updateCta('downloadOffer', e.target.value)}
              helperText="Small line under the button, e.g. an offer to download a guide. Leave blank for none."
            />
          </div>
        </Card>
      </main>
    </div>
  );
}
