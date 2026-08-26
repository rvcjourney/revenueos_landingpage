import { useEffect, useId, useRef, useState } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import { ArrowLeft, Sparkles, Upload, X, FileText, Layers, FileStack, Palette, Image as ImageIcon, Rocket } from 'lucide-react';
import { generate } from '../api.js';
import Card from '../components/ui/Card.jsx';
import Field from '../components/ui/Field.jsx';
import Button from '../components/ui/Button.jsx';
import Badge from '../components/ui/Badge.jsx';

const ACCEPTED_FILE_TYPES = '.pdf,.docx,.txt';

// Mirrors server/gen/intentSchema.js's presetIntents exactly — duplicated
// here rather than imported, since that file lives outside this Vite
// project's root in a separate (Node-only) runtime. Keep both lists in
// sync by hand if either changes.
const INTENT_PRESETS = [
  { value: 'marketing', label: 'Marketing site' },
  { value: 'lead-generation', label: 'Lead generation' },
  { value: 'export-business', label: 'Export business' },
  { value: 'ecommerce', label: 'Ecommerce' },
  { value: 'saas-product', label: 'SaaS product' },
  { value: 'services-firm', label: 'Services firm' },
  { value: 'portfolio', label: 'Portfolio' },
  { value: 'other', label: 'Other' },
];

// Drives both the left sidebar nav and each section card's own header —
// one source of truth for icon/copy so the two never drift apart.
const SECTIONS = [
  { key: 'basics', label: 'Basics', navHint: 'What you’re building', icon: Layers, helper: 'The core facts we build the site from.' },
  { key: 'details', label: 'Details', navHint: 'Optional context', icon: FileStack, helper: 'Anything extra you add here enriches the copy we write.' },
  { key: 'brand', label: 'Brand', navHint: 'Optional logo', icon: Palette, helper: 'Helps the site look like yours from the start.' },
];
const SECTION_ORDER = SECTIONS.map((s) => s.key);

// A comfortably larger touch target than Field's own default — added via
// its existing `className` passthrough, not by editing Field.jsx (this
// pass is scoped to NewProject.jsx only).
const FIELD_CLASS = 'py-2.5';

// '' (Auto) sends no override — matching server/gen/generateSite.js's own
// normalizeThemeOverride(), which treats an empty string identically to the
// field being absent (see api.js's generate()).
const THEME_OPTIONS = [
  { value: '', label: 'Auto' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

// Default 'single' — deliberately a UI-level default only; the backend
// treats an absent siteType exactly as it did before this field existed
// (see generateSite.js's normalizeIntent()), so only requests actually
// submitted through this form (or any caller that explicitly opts in) get
// the new default.
const SITE_TYPE_OPTIONS = [
  { value: 'single', label: 'Single page' },
  { value: 'multi', label: 'Multi-page' },
];

// Same #rrggbb-only shape server/gen/generateSite.js's own
// normalizeColorOverride() validates against — checked here only to show a
// non-blocking hint, never to prevent submission; the backend already
// rejects a malformed value safely (falls back to the scraped color), so
// this is a courtesy, not the real guarantee.
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;

// Generic drag-and-drop zone shared by the company-files and logo uploads.
// `onFiles` is handed the raw FileList from either a click-to-browse
// selection or an actual drop — callers decide what to do with it, so the
// underlying `files`/`logoFile` state and therefore the generate() payload
// shape is completely unchanged from before this redesign.
function Dropzone({ icon: Icon, title, hint, onFiles, accept, multiple }) {
  const [dragOver, setDragOver] = useState(false);
  const inputId = useId();

  function handleDrop(e) {
    e.preventDefault();
    setDragOver(false);
    if (e.dataTransfer.files?.length) onFiles(e.dataTransfer.files);
  }

  return (
    <label
      htmlFor={inputId}
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={handleDrop}
      className={`flex flex-col items-center justify-center gap-1 text-center rounded-xl border-2 border-dashed py-8 px-4 cursor-pointer transition-all duration-150 ${
        dragOver ? 'border-accent-400 bg-accent-50 scale-[1.01]' : 'border-slate-200 bg-slate-50/60 hover:border-accent-300 hover:bg-accent-50/40'
      }`}
    >
      <div
        className={`w-9 h-9 rounded-full flex items-center justify-center mb-1.5 transition-colors ${
          dragOver ? 'bg-accent-100' : 'bg-white border border-slate-200'
        }`}
      >
        <Icon className={`w-4 h-4 ${dragOver ? 'text-accent-600' : 'text-slate-400'}`} />
      </div>
      <span className="text-sm font-medium text-slate-700">{title}</span>
      <span className="text-xs text-slate-400">{hint}</span>
      <input
        id={inputId}
        type="file"
        multiple={multiple}
        accept={accept}
        onChange={(e) => {
          if (e.target.files?.length) onFiles(e.target.files);
          e.target.value = '';
        }}
        className="hidden"
      />
    </label>
  );
}

// A native color-picker swatch paired with Field's own text input — reuses
// Field itself for the text half (identical label/styling/helperText to
// every other field on this page, no duplicated CSS), and adds only the raw
// swatch as a small sibling convenience. The swatch always needs SOME valid
// #rrggbb to display (the browser requires it), so it shows white as a
// neutral placeholder whenever the text field isn't itself a valid hex yet —
// but that placeholder is never written into state; the text field alone is
// the source of truth, so leaving it blank stays genuinely blank (auto/
// scraped), not silently defaulted to white.
function ColorField({ label, value, onChange, placeholder, helperText }) {
  const trimmed = value.trim();
  const isValid = HEX_COLOR_RE.test(trimmed);
  const showWarning = trimmed !== '' && !isValid;

  return (
    <div className="flex items-end gap-2">
      <div className="flex-1 min-w-0">
        <Field
          label={label}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          helperText={showWarning ? undefined : helperText}
          className={FIELD_CLASS}
        />
        {showWarning && (
          <span className="block text-xs text-amber-600 mt-1.5">
            Doesn't look like a hex color (e.g. {placeholder}) — this will be ignored and the scraped color used instead.
          </span>
        )}
      </div>
      <input
        type="color"
        value={isValid ? value : '#ffffff'}
        onChange={(e) => onChange(e.target.value)}
        className="w-11 h-[2.6rem] rounded-lg border border-slate-200 shadow-soft cursor-pointer shrink-0 bg-white p-1"
        aria-label={`Pick ${label.toLowerCase()}`}
        title="Pick a color"
      />
    </div>
  );
}

export default function NewProject() {
  const navigate = useNavigate();
  const [companyName, setCompanyName] = useState('');
  const [leadEmail, setLeadEmail] = useState('');
  const [prompt, setPrompt] = useState('');
  const [intentPreset, setIntentPreset] = useState('other');
  const [intentFreeText, setIntentFreeText] = useState('');
  const [companyData, setCompanyData] = useState('');
  const [websiteUrl, setWebsiteUrl] = useState('');
  const [files, setFiles] = useState([]);
  const [logoFile, setLogoFile] = useState(null);
  const [logoPreviewUrl, setLogoPreviewUrl] = useState('');
  // All five optional, all '' by default — identical to today's behavior
  // when left blank (see generate()'s own comment on how the backend treats
  // an empty override). headingFontOverride/bodyFontOverride replace the
  // old single fontOverride field — each independently controls its own
  // role site-wide (see htmlAgent.js's resolveLockedFont()).
  const [themeChoice, setThemeChoice] = useState('');
  const [headingFontOverride, setHeadingFontOverride] = useState('');
  const [bodyFontOverride, setBodyFontOverride] = useState('');
  // Default 'single' per product decision — see SITE_TYPE_OPTIONS above.
  // Forces exactly one page as a hard rule server-side (plannerAgent.js);
  // 'multi' leaves page count to the planner's own judgment, unchanged.
  const [siteType, setSiteType] = useState('single');
  const [primaryOverride, setPrimaryOverride] = useState('');
  const [secondaryOverride, setSecondaryOverride] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const [activeSection, setActiveSection] = useState('basics');
  const sectionRefs = { basics: useRef(null), details: useRef(null), brand: useRef(null) };

  // Lightweight scroll-spy (native IntersectionObserver, no new dependency)
  // driving the sidebar's "you are here" highlight as the form scrolls —
  // purely a visual nav aid, doesn't gate or hide any field.
  useEffect(() => {
    const observer = new IntersectionObserver(
      (entries) => {
        setActiveSection((current) => {
          const intersecting = entries.filter((e) => e.isIntersecting).map((e) => e.target.dataset.section);
          if (!intersecting.length) return current;
          return intersecting.reduce(
            (best, key) => (SECTION_ORDER.indexOf(key) > SECTION_ORDER.indexOf(best) ? key : best),
            intersecting[0]
          );
        });
      },
      { rootMargin: '0px 0px -66% 0px', threshold: 0 }
    );
    Object.values(sectionRefs).forEach((ref) => ref.current && observer.observe(ref.current));
    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function scrollToSection(key) {
    sectionRefs[key]?.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function handleFilesAdded(fileList) {
    setFiles((prev) => [...prev, ...Array.from(fileList)]);
  }

  function removeFile(index) {
    setFiles((prev) => prev.filter((_, i) => i !== index));
  }

  // Optional — no logo is a completely valid choice (the generated site
  // falls back to a text wordmark), so there's no required/validation state
  // for this field at all, just select/preview/remove.
  function handleLogoAdded(fileList) {
    const file = fileList?.[0];
    if (!file) return;
    setLogoFile(file);
    setLogoPreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return URL.createObjectURL(file);
    });
  }

  function removeLogo() {
    setLogoFile(null);
    setLogoPreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return '';
    });
  }

  async function handleSubmit(e) {
    e.preventDefault();
    setLoading(true);
    setError('');
    try {
      const data = await generate({
        mode: 'new', prompt, companyData, companyName, leadEmail, websiteUrl, files, logo: logoFile,
        intent: intentPreset, intentFreeText, siteType,
        theme: themeChoice, headingFontOverride, bodyFontOverride, primaryOverride, secondaryOverride,
      });
      if (data.project?.id) {
        navigate(`/projects/${data.project.id}`);
      } else {
        setError('Project was not created — check the server logs.');
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="min-h-screen bg-slate-50 px-4 sm:px-6 py-10">
      <div className="max-w-5xl mx-auto">
        <Link to="/" className="inline-flex items-center gap-1.5 text-sm text-slate-500 hover:text-slate-700 mb-6">
          <ArrowLeft className="w-4 h-4" /> Back to dashboard
        </Link>

        <div className="flex items-center gap-2 mb-1.5">
          <Sparkles className="w-5 h-5 text-accent-600" />
          <h1 className="text-2xl font-semibold text-slate-900 tracking-tight">New Project</h1>
        </div>
        <p className="text-sm text-slate-500 mb-10">Describe the site you want — we'll design, build, and deploy it.</p>

        <form onSubmit={handleSubmit} className="grid grid-cols-1 lg:grid-cols-[15rem_1fr] gap-8 items-start">
          {/* Sidebar — desktop only. Reuses the same node+connector visual
              language as StageTracker.jsx's build-progress timeline, so the
              "you are here" nav on this form reads as the same design
              system rather than a one-off. */}
          <nav className="hidden lg:block sticky top-10 self-start">
            <p className="text-xs font-semibold text-slate-400 uppercase tracking-wide mb-4 px-3">Project setup</p>
            {SECTIONS.map((s, i) => {
              const isLast = i === SECTIONS.length - 1;
              const currentIdx = SECTION_ORDER.indexOf(activeSection);
              const isActive = s.key === activeSection;
              const isPassed = i < currentIdx;
              return (
                <button
                  key={s.key}
                  type="button"
                  onClick={() => scrollToSection(s.key)}
                  className="w-full flex gap-3 text-left group"
                >
                  <div className="flex flex-col items-center">
                    <span
                      className={`w-7 h-7 rounded-full flex items-center justify-center shrink-0 transition-colors duration-200 ${
                        isActive || isPassed
                          ? 'bg-accent-600 text-white'
                          : 'bg-white border border-slate-200 text-slate-400 group-hover:border-accent-300'
                      }`}
                    >
                      <s.icon className="w-3.5 h-3.5" />
                    </span>
                    {!isLast && <div className={`w-px flex-1 my-1 min-h-[1.75rem] transition-colors duration-200 ${isPassed ? 'bg-accent-300' : 'bg-slate-200'}`} />}
                  </div>
                  <div className={isLast ? 'pb-1' : 'pb-6'}>
                    <span className={`block text-sm font-medium transition-colors ${isActive ? 'text-accent-700' : 'text-slate-600 group-hover:text-slate-900'}`}>
                      {s.label}
                    </span>
                    <span className="block text-xs text-slate-400 mt-0.5">{s.navHint}</span>
                  </div>
                </button>
              );
            })}
          </nav>

          <div className="space-y-6 min-w-0">
            {/* ==== Basics ==== */}
            <div ref={sectionRefs.basics} data-section="basics" className="scroll-mt-6 animate-fade-in">
              <Card padding="lg">
                <div className="flex items-start gap-3 mb-6">
                  <span className="w-9 h-9 rounded-lg bg-accent-50 flex items-center justify-center shrink-0">
                    <Layers className="w-4 h-4 text-accent-600" />
                  </span>
                  <div>
                    <h2 className="text-base font-semibold text-slate-900">Basics</h2>
                    <p className="text-sm text-slate-500 mt-0.5">{SECTIONS[0].helper}</p>
                  </div>
                </div>

                <div className="space-y-5">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <Field
                      label="Company name"
                      required
                      value={companyName}
                      onChange={(e) => setCompanyName(e.target.value)}
                      placeholder="Acme Corp"
                      className={FIELD_CLASS}
                    />
                    <Field
                      type="email"
                      label="Email to receive leads"
                      required
                      value={leadEmail}
                      onChange={(e) => setLeadEmail(e.target.value)}
                      placeholder="you@company.com"
                      className={FIELD_CLASS}
                    />
                  </div>
                  <p className="text-xs text-slate-400 -mt-3">
                    Every contact form and CTA on the generated site (Book Consultation, Contact Us, etc.) sends enquiries to
                    the lead email above.
                  </p>

                  <Field
                    as="textarea"
                    label="What do you want built?"
                    required
                    rows={5}
                    placeholder="A landing page for a project management SaaS aimed at small teams, with a hero, feature highlights, pricing, and a signup CTA…"
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                    helperText="The more specific you are, the closer the first draft will be to what you want."
                    className={FIELD_CLASS}
                  />

                  {/* Grouped so the dropdown and its free-text follow-up
                      read as one connected decision, not two unrelated
                      fields. */}
                  <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-4 space-y-4">
                    <Field
                      as="select"
                      label="Site intent"
                      value={intentPreset}
                      onChange={(e) => setIntentPreset(e.target.value)}
                      className={FIELD_CLASS}
                    >
                      {INTENT_PRESETS.map((opt) => (
                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                      ))}
                    </Field>
                    <Field
                      label="Anything else about the intent?"
                      placeholder="e.g. an export catalog site targeting Gulf-region B2B buyers"
                      value={intentFreeText}
                      onChange={(e) => setIntentFreeText(e.target.value)}
                      helperText="Optional — sharpens structure and copy beyond the preset above."
                      className={`bg-white ${FIELD_CLASS}`}
                    />
                    <div>
                      <span className="block text-sm font-medium text-slate-700 mb-1.5">Page structure</span>
                      <div className="inline-flex rounded-lg border border-slate-200 bg-white p-1 gap-1">
                        {SITE_TYPE_OPTIONS.map((opt) => (
                          <button
                            key={opt.value}
                            type="button"
                            onClick={() => setSiteType(opt.value)}
                            className={`px-4 py-1.5 rounded-md text-sm font-medium transition-colors duration-150 ${
                              siteType === opt.value ? 'bg-accent-600 text-white shadow-soft' : 'text-slate-600 hover:text-slate-900 hover:bg-white'
                            }`}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                      <span className="block text-xs text-slate-400 mt-1.5">
                        Single page builds one long-scroll landing page. Multi-page lets us decide how many pages fit your business.
                      </span>
                    </div>
                  </div>
                </div>
              </Card>
            </div>

            {/* ==== Details ==== */}
            <div ref={sectionRefs.details} data-section="details" className="scroll-mt-6 animate-fade-in" style={{ animationDelay: '60ms' }}>
              <Card padding="lg">
                <div className="flex items-start gap-3 mb-6">
                  <span className="w-9 h-9 rounded-lg bg-accent-50 flex items-center justify-center shrink-0">
                    <FileStack className="w-4 h-4 text-accent-600" />
                  </span>
                  <div className="flex items-center gap-2 flex-wrap">
                    <div>
                      <h2 className="text-base font-semibold text-slate-900">Details</h2>
                      <p className="text-sm text-slate-500 mt-0.5">{SECTIONS[1].helper}</p>
                    </div>
                    <Badge tone="neutral">Optional</Badge>
                  </div>
                </div>

                <div className="space-y-5">
                  <Field
                    as="textarea"
                    label="Company data"
                    rows={4}
                    placeholder="Services, differentiators, stats, clients, contact details…"
                    value={companyData}
                    onChange={(e) => setCompanyData(e.target.value)}
                    helperText="Anything you paste here gets folded into the copy we write."
                    className={FIELD_CLASS}
                  />
                  <Field
                    label="Company website"
                    placeholder="https://example.com"
                    value={websiteUrl}
                    onChange={(e) => setWebsiteUrl(e.target.value)}
                    helperText="We'll scrape it for tone and facts to match your existing brand."
                    className={FIELD_CLASS}
                  />

                  <div>
                    <span className="block text-sm font-medium text-slate-700 mb-1.5">Company files</span>
                    <Dropzone
                      icon={Upload}
                      title="Drop files here, or click to browse"
                      hint="PDF, DOCX, or TXT — brochures, decks, or docs about the company"
                      onFiles={handleFilesAdded}
                      accept={ACCEPTED_FILE_TYPES}
                      multiple
                    />
                    <span className="block text-xs text-slate-400 mt-1.5">
                      We'll extract the text and fold it into the copy we write.
                    </span>
                    {files.length > 0 && (
                      <div className="mt-3 flex flex-wrap gap-2">
                        {files.map((file, index) => (
                          <span
                            key={`${file.name}-${index}`}
                            className="inline-flex items-center gap-1.5 rounded-full bg-slate-100 pl-3 pr-1.5 py-1.5 text-xs font-medium text-slate-700 max-w-full"
                          >
                            <FileText className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                            <span className="truncate max-w-[10rem]">{file.name}</span>
                            <button
                              type="button"
                              onClick={() => removeFile(index)}
                              className="w-4 h-4 rounded-full flex items-center justify-center text-slate-400 hover:text-red-600 hover:bg-white shrink-0"
                              aria-label={`Remove ${file.name}`}
                            >
                              <X className="w-3 h-3" />
                            </button>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </Card>
            </div>

            {/* ==== Brand ==== */}
            <div ref={sectionRefs.brand} data-section="brand" className="scroll-mt-6 animate-fade-in" style={{ animationDelay: '120ms' }}>
              <Card padding="lg">
                <div className="flex items-start gap-3 mb-6">
                  <span className="w-9 h-9 rounded-lg bg-accent-50 flex items-center justify-center shrink-0">
                    <Palette className="w-4 h-4 text-accent-600" />
                  </span>
                  <div className="flex items-center gap-2 flex-wrap">
                    <div>
                      <h2 className="text-base font-semibold text-slate-900">Brand</h2>
                      <p className="text-sm text-slate-500 mt-0.5">{SECTIONS[2].helper}</p>
                    </div>
                    <Badge tone="neutral">Optional</Badge>
                  </div>
                </div>

                <div>
                  <span className="block text-sm font-medium text-slate-700 mb-1.5">Company logo</span>
                  {logoFile ? (
                    <div className="flex items-center gap-4 rounded-xl border border-slate-200 bg-slate-50/60 p-4">
                      <div className="w-16 h-16 rounded-lg bg-white border border-slate-200 shadow-soft flex items-center justify-center overflow-hidden shrink-0">
                        <img src={logoPreviewUrl} alt="Logo preview" className="max-w-full max-h-full object-contain" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-slate-800 truncate">{logoFile.name}</p>
                        <p className="text-xs text-slate-400">{Math.round(logoFile.size / 1024)} KB</p>
                      </div>
                      <div className="flex items-center gap-3 shrink-0">
                        <label className="text-xs font-medium text-accent-600 hover:text-accent-700 cursor-pointer">
                          Change
                          <input
                            type="file"
                            accept="image/png,image/svg+xml"
                            onChange={(e) => {
                              if (e.target.files?.length) handleLogoAdded(e.target.files);
                              e.target.value = '';
                            }}
                            className="hidden"
                          />
                        </label>
                        <button
                          type="button"
                          onClick={removeLogo}
                          className="text-slate-400 hover:text-red-600"
                          aria-label="Remove logo"
                        >
                          <X className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  ) : (
                    <Dropzone
                      icon={ImageIcon}
                      title="Drop your logo here, or click to browse"
                      hint="PNG or SVG — scaled to fit the site's header automatically"
                      onFiles={handleLogoAdded}
                      accept="image/png,image/svg+xml"
                    />
                  )}
                </div>

                {/* Theme/font/color overrides — all optional. Each mirrors a
                    scraped default already handled entirely server-side
                    (server/gen/htmlAgent.js's resolveLockedTokens()/
                    resolveLockedFont()); leaving every field here blank
                    reproduces today's behavior exactly. */}
                <div className="mt-6 pt-6 border-t border-slate-100 space-y-5">
                  <div>
                    <span className="block text-sm font-medium text-slate-700 mb-1.5">Theme</span>
                    <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50/60 p-1 gap-1">
                      {THEME_OPTIONS.map((opt) => (
                        <button
                          key={opt.value || 'auto'}
                          type="button"
                          onClick={() => setThemeChoice(opt.value)}
                          className={`px-4 py-1.5 rounded-md text-sm font-medium transition-colors duration-150 ${
                            themeChoice === opt.value ? 'bg-accent-600 text-white shadow-soft' : 'text-slate-600 hover:text-slate-900 hover:bg-white'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                    <span className="block text-xs text-slate-400 mt-1.5">
                      Leave on Auto to match the scraped site's own light or dark canvas.
                    </span>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <ColorField
                      label="Primary color"
                      value={primaryOverride}
                      onChange={setPrimaryOverride}
                      placeholder="#1a4d8f"
                      helperText="Leave blank to use the scraped site's own accent color."
                    />
                    <ColorField
                      label="Secondary color"
                      value={secondaryOverride}
                      onChange={setSecondaryOverride}
                      placeholder="#5b8def"
                      helperText="Leave blank to derive one automatically."
                    />
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <Field
                      label="Heading font"
                      value={headingFontOverride}
                      onChange={(e) => setHeadingFontOverride(e.target.value)}
                      placeholder="e.g. Poppins"
                      helperText="Leave blank to use the scraped site's own font."
                      className={FIELD_CLASS}
                    />
                    <Field
                      label="Body font"
                      value={bodyFontOverride}
                      onChange={(e) => setBodyFontOverride(e.target.value)}
                      placeholder="e.g. Inter"
                      helperText="Leave blank to use the scraped site's own font."
                      className={FIELD_CLASS}
                    />
                  </div>
                </div>
              </Card>
            </div>

            {error && <p className="text-sm text-red-600">{error}</p>}

            {/* Polished submit area — a full-width primary CTA in its own
                elevated, accent-tinted card rather than a bare button at
                the bottom of a long page, plus a reassurance line. */}
            <Card padding="lg" className="bg-accent-50/50 border-accent-100">
              <div className="flex items-center gap-3 mb-4">
                <span className="w-9 h-9 rounded-lg bg-accent-600 flex items-center justify-center shrink-0">
                  <Rocket className="w-4 h-4 text-white" />
                </span>
                <div>
                  <h2 className="text-base font-semibold text-slate-900">Ready to launch</h2>
                  <p className="text-sm text-slate-500 mt-0.5">Takes a few minutes. You'll watch it build live.</p>
                </div>
              </div>
              <Button type="submit" size="lg" loading={loading} fullWidth>
                {loading ? 'Generating…' : 'Generate my site'}
              </Button>
            </Card>
          </div>
        </form>
      </div>
    </div>
  );
}
