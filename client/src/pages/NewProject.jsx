import { useState } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import { ArrowLeft, Sparkles } from 'lucide-react';
import { generate } from '../api.js';
import Card from '../components/ui/Card.jsx';
import Field from '../components/ui/Field.jsx';
import Button from '../components/ui/Button.jsx';
import ThemeSelector from '../components/ThemeSelector.jsx';

export default function NewProject() {
  const navigate = useNavigate();
  const [companyName, setCompanyName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [companyData, setCompanyData] = useState('');
  const [websiteUrl, setWebsiteUrl] = useState('');
  const [theme, setTheme] = useState('default');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  async function handleSubmit(e) {
    e.preventDefault();
    setLoading(true);
    setError('');
    try {
      const data = await generate({ mode: 'new', prompt, companyData, companyName, websiteUrl, theme });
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
                as="textarea"
                label="What do you want built?"
                required
                rows={5}
                placeholder="A landing page for a project management SaaS aimed at small teams, with a hero, feature highlights, pricing, and a signup CTA…"
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                helperText="The more specific you are, the closer the first draft will be to what you want."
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
