import { useNavigate } from 'react-router-dom';
import {
  Sparkles,
  ArrowRight,
  MessageSquareText,
  Rocket,
  Globe2,
  ImagePlus,
  FileUp,
  Wand2,
  Link2,
  CheckCircle2,
  Check,
  Menu,
  X,
} from 'lucide-react';
import { useState, useEffect } from 'react';
import { fetchPlans, CREDITS_ENABLED } from '../api.js';

// Public marketing homepage — rendered at "/" for a signed-out visitor
// (see App.jsx's RootRoute). Every capability described below is real and
// already shipped in this exact codebase (server/routes/generate.js,
// lib/githubSync.js, lib/deploy.js, lib/imagePipeline.js, lib/domain.js —
// see CLAUDE.md §6/§7/§15). Nothing here describes PSEO, analytics,
// templates, integrations, or any other unbuilt feature beyond the one
// plain external link below — those are deliberately left off per the
// current product scope. Pricing (below) IS real as of the credit-system
// work — it reads the live plan catalog from GET /api/plans
// (server/routes/plans.js), never hardcoded here.
//
// "Optimize Existing Website" is a plain link to the separately-deployed
// PSEO/QuickSEO product (pseo-agent, PSEO_HANDOFF_URL below) for a visitor
// who already has a site and isn't here to build a new one — no API call, no
// shared auth/session, just a top-level navigation with a `source` marker.
//
// Visual language: DM Sans (body/UI) + DM Serif Display (large display
// headings only) + JetBrains Mono (small technical labels), blue-600
// accent, gray neutrals, rounded-[6px] controls / rounded-[8px] cards —
// the same Figma-derived system already applied to the sibling QuickSEO
// product. Applied here via arbitrary Tailwind values only (font-['...'],
// rounded-[Npx]) so the shared tailwind.config.js — and therefore every
// other existing page — is left completely untouched.

const FEATURES = [
  {
    icon: MessageSquareText,
    title: 'Describe it in plain English',
    desc: 'Type what you want built — a company name, a short brief, and we generate the full site copy and structure from that alone.',
  },
  {
    icon: FileUp,
    title: 'Ground it in your real content',
    desc: 'Optionally add your existing website URL, upload company documents (PDF, DOCX, TXT), and drop in your logo — we fold all of it into the build.',
  },
  {
    icon: ImagePlus,
    title: 'Real images, generated automatically',
    desc: 'Every image slot on your site — hero, services, proof points — is generated automatically. No stock photos, no placeholders left behind.',
  },
  {
    icon: Rocket,
    title: 'Deployed to a real, live URL',
    desc: 'Your site is pushed to a real repository, built, deployed, and checked that it actually responds — before we ever call it "live."',
  },
  {
    icon: Wand2,
    title: 'Keep refining in plain language',
    desc: 'Not quite right? Describe the change — "make the headline punchier," "add a pricing section" — and we rebuild it, no code required.',
  },
  {
    icon: Link2,
    title: 'Connect your own domain',
    desc: 'Point your own domain at your generated site. We verify your DNS and issue a real certificate automatically once it checks out.',
  },
];

const STEPS = [
  {
    n: '01',
    title: 'Describe your business',
    desc: 'Tell us what you do, who it’s for, and what the site should include. Add a website, documents, or logo if you have them.',
  },
  {
    n: '02',
    title: 'We build a real site',
    desc: 'Your brief is compiled into a full build spec, images are generated, and a real React site is put together behind the scenes.',
  },
  {
    n: '03',
    title: 'It goes live',
    desc: 'The code is pushed, validated, and deployed — and we confirm the live URL actually responds before showing it to you.',
  },
  {
    n: '04',
    title: 'Refine anytime',
    desc: 'See it embedded right in your dashboard. Ask for changes in plain language whenever you want something different.',
  },
];

const PIPELINE = [
  'Compile your brief',
  'Build the site',
  'Push to a repo',
  'Validate the build',
  'Deploy',
  'Verify it’s live',
];

// Flow B (Direct SEO) — no website context to pass yet, just a marker so the
// PSEO app's own onboarding knows the visitor arrived from here.
const PSEO_HANDOFF_URL = 'https://pseo.forgegrowth.agency/?source=landing-builder';

function NavLink({ href, onClick, children }) {
  return (
    <a
      href={href}
      onClick={onClick}
      className="text-sm font-medium text-gray-600 hover:text-gray-900 transition-colors"
    >
      {children}
    </a>
  );
}

export default function Home() {
  const navigate = useNavigate();
  const [menuOpen, setMenuOpen] = useState(false);
  const [plans, setPlans] = useState([]);

  useEffect(() => {
    if (!CREDITS_ENABLED) return; // pricing section + nav links stay hidden
    fetchPlans()
      .then((res) => setPlans(res.plans || []))
      .catch(() => {}); // pricing section just renders empty if this fails — not worth a visible error on a marketing page
  }, []);

  function scrollTo(e, id) {
    e.preventDefault();
    setMenuOpen(false);
    document.getElementById(id)?.scrollIntoView({ behavior: 'smooth' });
  }

  return (
    <div className="min-h-screen bg-white text-gray-900 font-['DM_Sans',ui-sans-serif,system-ui,sans-serif]">
      {/* Header / Navbar */}
      <header className="sticky top-0 z-50 bg-white/90 backdrop-blur border-b border-gray-100">
        <div className="max-w-6xl mx-auto px-5 sm:px-6 h-16 flex items-center gap-6">
          <a href="#top" className="flex items-center gap-2.5 shrink-0">
            <span className="flex w-8 h-8 items-center justify-center rounded-[6px] bg-blue-600 text-white">
              <Sparkles className="w-[18px] h-[18px]" />
            </span>
            <span className="font-semibold text-gray-900 tracking-tight">Landing Page Builder</span>
          </a>

          <nav className="hidden md:flex items-center gap-6 flex-1">
            <NavLink href="#features">Features</NavLink>
            <NavLink href="#how-it-works" onClick={(e) => scrollTo(e, 'how-it-works')}>
              How It Works
            </NavLink>
            {CREDITS_ENABLED && (
              <NavLink href="#pricing" onClick={(e) => scrollTo(e, 'pricing')}>
                Pricing
              </NavLink>
            )}
            <NavLink href="#workflow" onClick={(e) => scrollTo(e, 'workflow')}>
              Under the Hood
            </NavLink>
          </nav>

          <div className="hidden sm:flex items-center gap-3 ml-auto">
            <a
              href={PSEO_HANDOFF_URL}
              className="text-sm font-medium text-gray-600 hover:text-gray-900 transition-colors"
            >
              Optimize Existing Website
            </a>
            <button
              onClick={() => navigate('/login')}
              className="text-sm font-medium text-gray-600 hover:text-gray-900 transition-colors"
            >
              Log in
            </button>
            <button
              onClick={() => navigate('/login')}
              className="px-4 py-2 bg-blue-600 text-white text-sm font-medium rounded-[6px] hover:bg-blue-700 active:bg-blue-800 transition-colors shadow-sm"
            >
              Get Started
            </button>
          </div>

          <button
            className="ml-auto sm:hidden text-gray-600"
            onClick={() => setMenuOpen((v) => !v)}
            aria-label="Toggle menu"
          >
            {menuOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
          </button>
        </div>

        {menuOpen && (
          <div className="sm:hidden border-t border-gray-100 px-5 py-4 space-y-3 bg-white">
            <a href="#features" onClick={() => setMenuOpen(false)} className="block text-sm font-medium text-gray-600">
              Features
            </a>
            <a href="#how-it-works" onClick={(e) => scrollTo(e, 'how-it-works')} className="block text-sm font-medium text-gray-600">
              How It Works
            </a>
            {CREDITS_ENABLED && (
              <a href="#pricing" onClick={(e) => scrollTo(e, 'pricing')} className="block text-sm font-medium text-gray-600">
                Pricing
              </a>
            )}
            <a href="#workflow" onClick={(e) => scrollTo(e, 'workflow')} className="block text-sm font-medium text-gray-600">
              Under the Hood
            </a>
            <a
              href={PSEO_HANDOFF_URL}
              onClick={() => setMenuOpen(false)}
              className="block text-sm font-medium text-gray-600"
            >
              Optimize Existing Website
            </a>
            <div className="flex items-center gap-3 pt-2">
              <button onClick={() => navigate('/login')} className="text-sm font-medium text-gray-600">
                Log in
              </button>
              <button
                onClick={() => navigate('/login')}
                className="px-4 py-2 bg-blue-600 text-white text-sm font-medium rounded-[6px]"
              >
                Get Started
              </button>
            </div>
          </div>
        )}
      </header>

      {/* Hero */}
      <section id="top" className="pt-16 sm:pt-24 pb-16 px-5 sm:px-6 max-w-6xl mx-auto">
        <div className="text-center max-w-3xl mx-auto">
          <div className="inline-flex items-center gap-2 px-3 py-1.5 bg-blue-50 rounded-full border border-blue-100 text-blue-700 text-xs font-medium mb-6 font-['JetBrains_Mono',monospace]">
            <span className="w-1.5 h-1.5 bg-blue-600 rounded-full animate-pulse" />
            AI-BUILT · REAL DEPLOY · LIVE URL
          </div>
          <h1 className="font-['DM_Serif_Display',Georgia,serif] text-4xl sm:text-5xl md:text-6xl text-gray-900 leading-[1.12] mb-6">
            Describe your business.
            <br />
            Get a real, <span className="text-blue-600">live website</span>.
          </h1>
          <p className="text-base sm:text-lg text-gray-500 max-w-xl mx-auto mb-9 leading-relaxed">
            No code, no templates to wrestle with. Tell us about your business and we design, build, and deploy a
            real website for you — then let you keep refining it in plain English.
          </p>
          <div className="flex flex-col sm:flex-row items-center justify-center gap-3">
            <button
              onClick={() => navigate('/login')}
              className="w-full sm:w-auto px-6 py-3 bg-blue-600 text-white font-medium rounded-[6px] hover:bg-blue-700 active:bg-blue-800 transition-colors shadow-sm text-base flex items-center justify-center gap-2"
            >
              Build My Site <ArrowRight className="w-4 h-4" />
            </button>
            <a
              href="#how-it-works"
              onClick={(e) => scrollTo(e, 'how-it-works')}
              className="w-full sm:w-auto px-6 py-3 border border-gray-200 bg-white text-gray-700 font-medium rounded-[6px] hover:bg-gray-50 hover:border-gray-300 transition-colors text-base text-center"
            >
              See How It Works
            </a>
          </div>
        </div>

        {/* Product visual — a stylized browser-frame mockup representing the
            real live-preview experience on ProjectDetail.jsx. Deliberately
            abstract (no fabricated screenshot, no invented customer data). */}
        <div className="mt-16 max-w-4xl mx-auto">
          <div className="rounded-[8px] border border-gray-200 shadow-[0_1px_2px_0_rgb(15_23_42_/_0.04),0_1px_3px_0_rgb(15_23_42_/_0.06)] overflow-hidden bg-white">
            <div className="flex items-center gap-2 px-4 py-3 border-b border-gray-100 bg-gray-50">
              <span className="w-2.5 h-2.5 rounded-full bg-gray-300" />
              <span className="w-2.5 h-2.5 rounded-full bg-gray-300" />
              <span className="w-2.5 h-2.5 rounded-full bg-gray-300" />
              <div className="ml-3 flex-1 max-w-sm">
                <div className="px-3 py-1 rounded-[6px] bg-white border border-gray-200 text-xs text-gray-400 font-['JetBrains_Mono',monospace] truncate">
                  yourcompany.forgegrowth.agency
                </div>
              </div>
            </div>
            <div className="aspect-[16/9] bg-gradient-to-br from-blue-50 via-white to-gray-50 flex items-center justify-center relative overflow-hidden">
              <div className="absolute -top-10 -right-10 w-64 h-64 rounded-full bg-blue-100/60 blur-3xl" />
              <div className="absolute -bottom-10 -left-10 w-64 h-64 rounded-full bg-blue-50 blur-3xl" />
              <div className="relative z-10 flex flex-col items-center gap-3 px-6 text-center">
                <span className="flex w-12 h-12 items-center justify-center rounded-[8px] bg-blue-600 text-white shadow-sm">
                  <Globe2 className="w-6 h-6" />
                </span>
                <p className="text-sm text-gray-500 max-w-xs">
                  Your generated site, embedded and previewed live — right inside your dashboard.
                </p>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Features */}
      <section id="features" className="py-20 px-5 sm:px-6 max-w-6xl mx-auto">
        <div className="text-center mb-14 max-w-lg mx-auto">
          <h2 className="font-['DM_Serif_Display',Georgia,serif] text-3xl sm:text-4xl text-gray-900 mb-3">
            Everything you need to launch
          </h2>
          <p className="text-gray-500">
            Every one of these is a real, working part of the product today — not a roadmap item.
          </p>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {FEATURES.map((f) => (
            <div
              key={f.title}
              className="p-5 border border-gray-200 rounded-[8px] bg-white hover:border-blue-200 hover:shadow-[0_1px_2px_0_rgb(15_23_42_/_0.04),0_1px_3px_0_rgb(15_23_42_/_0.06)] transition-all duration-150"
            >
              <div className="w-9 h-9 rounded-[6px] bg-blue-50 flex items-center justify-center mb-3">
                <f.icon className="w-[18px] h-[18px] text-blue-600" />
              </div>
              <h3 className="font-semibold text-gray-900 text-sm mb-2">{f.title}</h3>
              <p className="text-sm text-gray-500 leading-relaxed">{f.desc}</p>
            </div>
          ))}
        </div>
      </section>

      {/* How It Works */}
      <section id="how-it-works" className="py-20 px-5 sm:px-6 bg-gray-50/60 border-y border-gray-100">
        <div className="max-w-5xl mx-auto">
          <div className="text-center mb-14 max-w-lg mx-auto">
            <h2 className="font-['DM_Serif_Display',Georgia,serif] text-3xl sm:text-4xl text-gray-900 mb-3">
              From idea to live site
            </h2>
            <p className="text-gray-500">Four steps. No code required at any point.</p>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-4 gap-6 relative">
            {STEPS.map((s, i) => (
              <div key={s.n} className="relative">
                <div className="bg-white border border-gray-200 rounded-[8px] p-5 h-full hover:shadow-[0_1px_2px_0_rgb(15_23_42_/_0.04),0_1px_3px_0_rgb(15_23_42_/_0.06)] transition-shadow">
                  <div className="font-['JetBrains_Mono',monospace] text-xs font-bold text-blue-600 mb-3">{s.n}</div>
                  <h3 className="font-semibold text-gray-900 mb-2 text-sm">{s.title}</h3>
                  <p className="text-sm text-gray-500 leading-relaxed">{s.desc}</p>
                </div>
                {i < STEPS.length - 1 && (
                  <div className="hidden md:flex absolute right-0 top-1/2 -translate-y-1/2 translate-x-1/2 z-10 w-5 h-5 bg-white border border-gray-200 rounded-full items-center justify-center text-gray-400">
                    <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2.5}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
                    </svg>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Pricing — reads the live plan catalog (GET /api/plans), never
          hardcoded. Renders nothing if the fetch fails or is still
          pending, rather than a loading skeleton — this is a marketing
          page, not a product surface a visitor needs to wait on. */}
      {plans.length > 0 && (
        <section id="pricing" className="py-20 px-5 sm:px-6 bg-gray-50/60 border-y border-gray-100">
          <div className="max-w-5xl mx-auto">
            <div className="text-center mb-14 max-w-lg mx-auto">
              <h2 className="font-['DM_Serif_Display',Georgia,serif] text-3xl sm:text-4xl text-gray-900 mb-3">
                Simple, credit-based pricing
              </h2>
              <p className="text-gray-500">Pick a plan, get monthly credits, use them on sites, edits, and theme changes.</p>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-6 max-w-2xl mx-auto">
              {plans.map((plan) => (
                <div
                  key={plan.id}
                  className="p-6 border border-gray-200 rounded-[8px] bg-white hover:border-blue-200 hover:shadow-[0_1px_2px_0_rgb(15_23_42_/_0.04),0_1px_3px_0_rgb(15_23_42_/_0.06)] transition-all duration-150"
                >
                  <h3 className="font-semibold text-gray-900 mb-1">{plan.name}</h3>
                  <p className="text-3xl font-semibold text-gray-900 mb-1">
                    ₹{plan.price_inr.toLocaleString('en-IN')}
                    <span className="text-sm font-normal text-gray-400">/mo</span>
                  </p>
                  <p className="text-sm text-gray-500 mb-5">{plan.monthly_credits} credits every month</p>
                  <ul className="space-y-2 mb-6 text-sm text-gray-600">
                    <li className="flex items-center gap-2">
                      <Check className="w-4 h-4 text-emerald-600 shrink-0" /> AI-built landing pages &amp; edits
                    </li>
                    <li className="flex items-center gap-2">
                      <Check className={`w-4 h-4 shrink-0 ${plan.includes_seo ? 'text-emerald-600' : 'text-gray-300'}`} />
                      <span className={plan.includes_seo ? '' : 'text-gray-400'}>SEO content pipeline{plan.includes_seo ? '' : ' (not included)'}</span>
                    </li>
                  </ul>
                  <button
                    onClick={() => navigate('/login')}
                    className="w-full px-4 py-2.5 bg-blue-600 text-white text-sm font-medium rounded-[6px] hover:bg-blue-700 active:bg-blue-800 transition-colors"
                  >
                    Get Started
                  </button>
                </div>
              ))}
            </div>
          </div>
        </section>
      )}

      {/* Under-the-hood pipeline — the real generation/deploy pipeline,
          presented as a simple horizontal step-track. Distinct from the
          user-facing "How It Works" above; this is what actually runs. */}
      <section id="workflow" className="py-20 px-5 sm:px-6 max-w-5xl mx-auto">
        <div className="text-center mb-12 max-w-lg mx-auto">
          <h2 className="font-['DM_Serif_Display',Georgia,serif] text-3xl sm:text-4xl text-gray-900 mb-3">
            What happens after you hit generate
          </h2>
          <p className="text-gray-500">
            Every build runs through the same real pipeline — right up to independently checking your site is
            actually reachable before we call it live.
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2 sm:gap-3">
          {PIPELINE.map((step, i) => (
            <div key={step} className="flex items-center gap-2 sm:gap-3">
              <div className="px-4 py-2.5 rounded-[6px] border border-gray-200 bg-white text-sm font-medium text-gray-700 whitespace-nowrap">
                {step}
              </div>
              {i < PIPELINE.length - 1 && <ArrowRight className="w-4 h-4 text-gray-300 shrink-0" />}
            </div>
          ))}
        </div>
        <div className="mt-10 flex items-center justify-center gap-2 text-sm text-gray-500">
          <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
          Nothing is reported "live" until the deployed URL is confirmed to actually respond.
        </div>
      </section>

      {/* Final CTA */}
      <section className="py-20 px-5 sm:px-6 bg-gray-900">
        <div className="max-w-2xl mx-auto text-center">
          <h2 className="font-['DM_Serif_Display',Georgia,serif] text-3xl sm:text-4xl text-white mb-4">
            Ready to build your site?
          </h2>
          <p className="text-gray-400 mb-8 text-base sm:text-lg">
            Describe your business and see a real, live website in minutes.
          </p>
          <button
            onClick={() => navigate('/login')}
            className="px-8 py-3 bg-blue-600 text-white font-semibold rounded-[6px] hover:bg-blue-500 active:bg-blue-400 transition-colors text-base shadow-lg inline-flex items-center gap-2"
          >
            Build My Site <ArrowRight className="w-4 h-4" />
          </button>
        </div>
      </section>

      {/* Footer */}
      <footer className="border-t border-gray-200 py-10 px-5 sm:px-6">
        <div className="max-w-6xl mx-auto flex flex-col md:flex-row items-center justify-between gap-4">
          <div className="flex items-center gap-2">
            <span className="flex w-6 h-6 items-center justify-center rounded-[6px] bg-blue-600 text-white">
              <Sparkles className="w-3.5 h-3.5" />
            </span>
            <span className="font-semibold text-sm text-gray-900">Landing Page Builder</span>
          </div>
          <p className="text-xs text-gray-400">© 2026 Landing Page Builder. All rights reserved.</p>
        </div>
      </footer>
    </div>
  );
}
