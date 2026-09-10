import { Mail, Sparkles, Pencil, Rocket, Link2, FileText } from 'lucide-react';
import Card from '../components/ui/Card.jsx';

// Static, truthful help content only — describes real, shipped capabilities
// (see CLAUDE.md §6/§7/§15 and the inspection report), no fake ticket
// system, no live chat widget, no knowledge-base search. A plain mailto is
// the one "contact" affordance, matching this app's own bearer-token/email
// conventions rather than inventing a support platform that doesn't exist.
const TOPICS = [
  {
    icon: Sparkles,
    title: 'Creating a new project',
    body: 'From the dashboard, click "New Project" and describe the site you want. You can optionally add your existing website URL, upload company documents, add a logo, and choose a theme — everything folds into the build.',
  },
  {
    icon: Pencil,
    title: 'Making changes to a live site',
    body: 'Open a project and use the "Make changes" panel to describe what should be different, in plain language. We work out which page(s) it applies to and rebuild just those.',
  },
  {
    icon: Rocket,
    title: 'Publishing',
    body: 'New builds generate into a private preview first. Once you\'re happy with it, click Publish to push it live. Any edit made after that shows a "Re-publish" prompt so nothing goes live without your say-so.',
  },
  {
    icon: Link2,
    title: 'Connecting your own domain',
    body: 'From a project page, add your domain under "Custom domain" and follow the DNS instructions shown. We check DNS automatically in the background and issue a certificate once it verifies.',
  },
  {
    icon: FileText,
    title: 'Content plan & published pages',
    body: 'Use the "Content plan" and "All pages" buttons on a project to review and publish additional keyword-targeted pages for that site.',
  },
];

const SUPPORT_EMAIL = 'support@b2botix.ai';

export default function HelpSupport() {
  return (
    <div className="max-w-2xl mx-auto px-4 sm:px-6 lg:px-8 py-8 sm:py-10">
      <div className="mb-8">
        <h1 className="text-2xl font-semibold text-slate-900 tracking-tight">Help & Support</h1>
        <p className="text-sm text-slate-500 mt-1">How the product works, and how to reach us.</p>
      </div>

      <div className="space-y-4 mb-6">
        {TOPICS.map((topic) => (
          <Card key={topic.title}>
            <div className="flex items-start gap-3.5">
              <span className="w-9 h-9 rounded-lg bg-accent-50 flex items-center justify-center shrink-0">
                <topic.icon className="w-4 h-4 text-accent-600" />
              </span>
              <div className="min-w-0">
                <h2 className="font-semibold text-slate-900 mb-1">{topic.title}</h2>
                <p className="text-sm text-slate-500 leading-relaxed">{topic.body}</p>
              </div>
            </div>
          </Card>
        ))}
      </div>

      <Card>
        <h2 className="font-semibold text-slate-900 mb-1">Still need help?</h2>
        <p className="text-sm text-slate-500 mb-4">Email us and we'll get back to you.</p>
        <a
          href={`mailto:${SUPPORT_EMAIL}`}
          className="inline-flex items-center gap-2 text-sm font-medium text-accent-600 hover:text-accent-700"
        >
          <Mail className="w-4 h-4" /> {SUPPORT_EMAIL}
        </a>
      </Card>
    </div>
  );
}
