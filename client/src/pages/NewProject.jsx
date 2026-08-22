import { useState } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import { ArrowLeft, Sparkles, Upload, X, FileText } from 'lucide-react';
import { generate } from '../api.js';
import Card from '../components/ui/Card.jsx';
import Field from '../components/ui/Field.jsx';
import Button from '../components/ui/Button.jsx';
import ThemeSelector from '../components/ThemeSelector.jsx';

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

export default function NewProject() {
  const navigate = useNavigate();
  const [companyName, setCompanyName] = useState('');
  const [leadEmail, setLeadEmail] = useState('');
  const [prompt, setPrompt] = useState('');
  const [intentPreset, setIntentPreset] = useState('other');
  const [intentFreeText, setIntentFreeText] = useState('');
  const [companyData, setCompanyData] = useState('');
  const [websiteUrl, setWebsiteUrl] = useState('');
  const [theme, setTheme] = useState('default');
  const [files, setFiles] = useState([]);
  const [logoFile, setLogoFile] = useState(null);
  const [logoPreviewUrl, setLogoPreviewUrl] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  function handleFilesChange(e) {
    const selected = Array.from(e.target.files || []);
    setFiles((prev) => [...prev, ...selected]);
    // Reset so picking the same file again (e.g. after removing it) still fires onChange.
    e.target.value = '';
  }

  function removeFile(index) {
    setFiles((prev) => prev.filter((_, i) => i !== index));
  }

  // Optional — no logo is a completely valid choice (the generated site
  // falls back to a text wordmark), so there's no required/validation state
  // for this field at all, just select/preview/remove.
  function handleLogoChange(e) {
    const file = e.target.files?.[0];
    e.target.value = '';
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
        mode: 'new', prompt, companyData, companyName, leadEmail, websiteUrl, theme, files, logo: logoFile,
        intent: intentPreset, intentFreeText,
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
    <div className="min-h-screen bg-slate-50 px-4 py-8">
      <div className="max-w-2xl mx-auto">
        <Link to="/" className="flex items-center gap-1.5 text-sm text-slate-500 hover:text-slate-700 mb-6">
          <ArrowLeft className="w-4 h-4" /> Back to dashboard
        </Link>

        <Card padding="lg">
          <div className="flex items-center gap-2 mb-1">
            <Sparkles className="w-5 h-5 text-indigo-600" />
            <h1 className="text-xl font-semibold text-slate-900">New Project</h1>
          </div>
          <p className="text-sm text-slate-500 mb-8">Describe the site you want — we'll design, build, and deploy it.</p>

          <form onSubmit={handleSubmit} className="space-y-8">
            <section className="space-y-4">
              <h2 className="text-xs font-semibold text-slate-400 uppercase tracking-wide">Basics</h2>
              <Field
                label="Company name"
                required
                value={companyName}
                onChange={(e) => setCompanyName(e.target.value)}
                placeholder="Acme Corp"
              />
              <Field
                type="email"
                label="Email to receive leads"
                required
                value={leadEmail}
                onChange={(e) => setLeadEmail(e.target.value)}
                placeholder="you@company.com"
                helperText="Every contact form and CTA on the generated site (Book Consultation, Contact Us, etc.) sends enquiries to this address."
              />
              <Field
                as="textarea"
                label="What do you want built?"
                required
                rows={5}
                placeholder="A landing page for a project management SaaS aimed at small teams, with a hero, feature highlights, pricing, and a signup CTA…"
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                helperText="The more specific you are, the closer the first draft will be to what you want."
              />
              <div>
                <span className="block text-sm font-medium text-slate-700 mb-1.5">Site intent</span>
                <select
                  value={intentPreset}
                  onChange={(e) => setIntentPreset(e.target.value)}
                  className="w-full rounded-lg border-slate-300 text-sm text-slate-900 focus:border-indigo-500 focus:ring-indigo-500"
                >
                  {INTENT_PRESETS.map((opt) => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
                <span className="block text-xs text-slate-400 mt-1.5">What kind of site this is — helps shape structure and copy.</span>
              </div>
              <Field
                label="Anything else about the intent? (optional)"
                placeholder="e.g. an export catalog site targeting Gulf-region B2B buyers"
                value={intentFreeText}
                onChange={(e) => setIntentFreeText(e.target.value)}
              />
            </section>

            <section className="space-y-4 pt-6 border-t border-slate-100">
              <h2 className="text-xs font-semibold text-slate-400 uppercase tracking-wide">Company details (optional)</h2>
              <Field
                as="textarea"
                label="Company data"
                rows={4}
                placeholder="Services, differentiators, stats, clients, contact details…"
                value={companyData}
                onChange={(e) => setCompanyData(e.target.value)}
                helperText="Anything you paste here gets folded into the copy we write."
              />
              <Field
                label="Company website"
                placeholder="https://example.com"
                value={websiteUrl}
                onChange={(e) => setWebsiteUrl(e.target.value)}
                helperText="We'll scrape it for tone and facts to match your existing brand."
              />
              <div>
                <span className="block text-sm font-medium text-slate-700 mb-1.5">Company files</span>
                <label className="flex items-center justify-center gap-2 rounded-lg border-2 border-dashed border-slate-300 py-6 px-4 cursor-pointer hover:border-indigo-400 hover:bg-indigo-50/40 transition-colors">
                  <Upload className="w-4 h-4 text-slate-400" />
                  <span className="text-sm text-slate-500">Click to upload PDF, DOCX, or TXT files</span>
                  <input
                    type="file"
                    multiple
                    accept={ACCEPTED_FILE_TYPES}
                    onChange={handleFilesChange}
                    className="hidden"
                  />
                </label>
                <span className="block text-xs text-slate-400 mt-1.5">
                  Brochures, decks, or docs about the company — we'll extract the text and fold it into the copy we write.
                </span>
                {files.length > 0 && (
                  <ul className="mt-3 space-y-1.5">
                    {files.map((file, index) => (
                      <li
                        key={`${file.name}-${index}`}
                        className="flex items-center justify-between gap-2 rounded-lg bg-slate-50 border border-slate-200 px-3 py-2 text-sm text-slate-600"
                      >
                        <span className="flex items-center gap-2 min-w-0">
                          <FileText className="w-4 h-4 text-slate-400 shrink-0" />
                          <span className="truncate">{file.name}</span>
                        </span>
                        <button
                          type="button"
                          onClick={() => removeFile(index)}
                          className="text-slate-400 hover:text-red-600 shrink-0"
                          aria-label={`Remove ${file.name}`}
                        >
                          <X className="w-4 h-4" />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div>
                <span className="block text-sm font-medium text-slate-700 mb-1.5">Company logo</span>
                <label className="flex items-center justify-center gap-2 rounded-lg border-2 border-dashed border-slate-300 py-6 px-4 cursor-pointer hover:border-indigo-400 hover:bg-indigo-50/40 transition-colors">
                  <Upload className="w-4 h-4 text-slate-400" />
                  <span className="text-sm text-slate-500">Click to upload a logo (PNG or SVG)</span>
                  <input
                    type="file"
                    accept="image/png,image/svg+xml"
                    onChange={handleLogoChange}
                    className="hidden"
                  />
                </label>
                <span className="block text-xs text-slate-400 mt-1.5">
                  Please upload a high-quality logo image (PNG or SVG). It will be scaled to fit the site's header automatically.
                </span>
                {logoFile && (
                  <div className="mt-3 flex items-center justify-between gap-3 rounded-lg bg-slate-50 border border-slate-200 px-3 py-2">
                    <div className="flex items-center gap-3 min-w-0">
                      <img
                        src={logoPreviewUrl}
                        alt="Logo preview"
                        className="w-10 h-10 object-contain rounded bg-white border border-slate-200 shrink-0"
                      />
                      <span className="text-sm text-slate-600 truncate">{logoFile.name}</span>
                    </div>
                    <button
                      type="button"
                      onClick={removeLogo}
                      className="text-slate-400 hover:text-red-600 shrink-0"
                      aria-label="Remove logo"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                )}
              </div>
            </section>

            <section className="space-y-4 pt-6 border-t border-slate-100">
              <h2 className="text-xs font-semibold text-slate-400 uppercase tracking-wide">Theme</h2>
              <ThemeSelector value={theme} onChange={setTheme} />
            </section>

            {error && <p className="text-sm text-red-600">{error}</p>}

            <Button type="submit" size="lg" loading={loading} fullWidth>
              {loading ? 'Generating…' : 'Generate my site'}
            </Button>
          </form>
        </Card>
      </div>
    </div>
  );
}
