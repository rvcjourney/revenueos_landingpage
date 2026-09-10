import { useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { Menu } from 'lucide-react';
import Sidebar from './Sidebar.jsx';
import Logo from '../ui/Logo.jsx';

// Shared authenticated shell: a persistent left sidebar on desktop (lg+),
// collapsed behind a hamburger + slide-over drawer below that. Every
// authenticated page (Dashboard, Projects, ProjectDetail, Settings, Help &
// Support) renders as `children` inside the scrollable main column — the
// sidebar/mobile-bar chrome itself never changes between pages, only the
// active nav highlight (Sidebar's own NavLink state) does.
//
// Deliberately NOT wrapped around /new — that route's own Phase 1 intake
// screen is an intentional full-bleed, immersive composer experience (see
// NewProject.jsx); putting a persistent sidebar around it would undercut
// exactly the effect that screen is designed for. Its Phase 2 form is
// restyled to match this shell's visual language instead (see NewProject.jsx).
export default function AppLayout({ children }) {
  const [mobileOpen, setMobileOpen] = useState(false);
  const location = useLocation();

  // Closes the drawer automatically on any route change (e.g. tapping a
  // project card) rather than relying solely on Sidebar's own onNavigate,
  // which only fires for its own nav links, not arbitrary in-page links.
  useEffect(() => {
    setMobileOpen(false);
  }, [location.pathname]);

  return (
    <div className="min-h-screen bg-slate-50 lg:flex">
      <aside className="hidden lg:flex lg:flex-col lg:w-64 lg:shrink-0 lg:sticky lg:top-0 lg:h-screen lg:overflow-y-auto lg:border-r lg:border-slate-200 lg:bg-white">
        <Sidebar />
      </aside>

      <div className="lg:hidden sticky top-0 z-20 bg-white/90 backdrop-blur-sm border-b border-slate-200">
        <div className="h-16 flex items-center justify-between px-4">
          <Logo size="sm" />
          <button
            type="button"
            onClick={() => setMobileOpen(true)}
            className="p-2 -mr-2 text-slate-500 hover:text-slate-900"
            aria-label="Open menu"
          >
            <Menu className="w-5 h-5" />
          </button>
        </div>
      </div>

      {mobileOpen && (
        <div className="lg:hidden fixed inset-0 z-30">
          <div
            aria-hidden="true"
            className="absolute inset-0 bg-slate-900/40"
            onClick={() => setMobileOpen(false)}
          />
          <div className="absolute inset-y-0 left-0 w-72 max-w-[80vw] bg-white shadow-popover flex flex-col">
            <Sidebar
              onNavigate={() => setMobileOpen(false)}
              showCloseButton
              onClose={() => setMobileOpen(false)}
            />
          </div>
        </div>
      )}

      <main className="flex-1 min-w-0">{children}</main>
    </div>
  );
}
