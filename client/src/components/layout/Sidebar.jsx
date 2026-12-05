import { useEffect, useState } from 'react';
import { NavLink } from 'react-router-dom';
import { LayoutDashboard, FolderKanban, Settings as SettingsIcon, LifeBuoy, LogOut, X, Wallet } from 'lucide-react';
import { useAuth } from '../../hooks/useAuth.js';
import { displayName, userInitials } from '../../lib/user.js';
import { fetchMyCredits, CREDITS_ENABLED } from '../../api.js';
import Logo from '../ui/Logo.jsx';

// Only two primary destinations exist as real, backed pages today —
// Dashboard (GET /api/projects) and Projects (the same endpoint, a
// dedicated list view). Deliberately no Generated Websites / Analytics /
// Templates / Keywords / Integrations / Notifications entries — none of
// those are backed by anything in this codebase's API/DB (see the
// inspection report). Settings, Billing, and Help & Support are real,
// minimal pages (Settings edits real Supabase Auth user_metadata; Billing
// reads GET /api/credits/me + /api/plans; Help & Support is static,
// truthful copy about what this product actually does) — not
// placeholders kept only to resemble a reference design.
const PRIMARY_NAV = [
  { to: '/', label: 'Dashboard', icon: LayoutDashboard, end: true },
  { to: '/projects', label: 'Projects', icon: FolderKanban, end: false },
];

const SECONDARY_NAV = [
  ...(CREDITS_ENABLED ? [{ to: '/billing', label: 'Billing', icon: Wallet, end: true }] : []),
  { to: '/settings', label: 'Settings', icon: SettingsIcon, end: true },
  { to: '/help', label: 'Help & Support', icon: LifeBuoy, end: true },
];

function navLinkClass({ isActive }) {
  return `flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium transition-colors ${
    isActive ? 'bg-accent-50 text-accent-700' : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
  }`;
}

// The nav content itself — rendered directly inside AppLayout's persistent
// desktop <aside>, and reused unchanged inside its mobile drawer (see
// AppLayout.jsx). `onNavigate` (mobile only) closes the drawer after a link
// is clicked; `showCloseButton`/`onClose` add the drawer's own close
// affordance without the desktop rendering ever needing to know about it.
export default function Sidebar({ onNavigate, showCloseButton = false, onClose }) {
  const { user, signOut } = useAuth();
  const [available, setAvailable] = useState(null);

  useEffect(() => {
    if (!CREDITS_ENABLED) return;
    fetchMyCredits()
      .then((res) => setAvailable(res.available))
      .catch(() => {}); // the badge is a convenience, not critical — fails silently
  }, []);

  return (
    <div className="flex flex-col h-full">
      <div className="h-16 flex items-center justify-between px-5 border-b border-slate-100 shrink-0">
        <Logo size="sm" />
        {showCloseButton && (
          <button
            type="button"
            onClick={onClose}
            className="p-1 -mr-1 text-slate-400 hover:text-slate-700"
            aria-label="Close menu"
          >
            <X className="w-5 h-5" />
          </button>
        )}
      </div>

      <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-0.5">
        {PRIMARY_NAV.map((item) => (
          <NavLink key={item.to} to={item.to} end={item.end} onClick={onNavigate} className={navLinkClass}>
            <item.icon className="w-4 h-4 shrink-0" />
            {item.label}
          </NavLink>
        ))}
      </nav>

      <div className="px-3 py-3 border-t border-slate-100 space-y-0.5 shrink-0">
        {SECONDARY_NAV.map((item) => (
          <NavLink key={item.to} to={item.to} end={item.end} onClick={onNavigate} className={navLinkClass}>
            <item.icon className="w-4 h-4 shrink-0" />
            {item.label}
          </NavLink>
        ))}
      </div>

      <div className="px-3 py-3 border-t border-slate-100 shrink-0">
        {available !== null && (
          <NavLink
            to="/billing"
            onClick={onNavigate}
            className="flex items-center gap-2 px-2 py-1.5 mb-2 rounded-lg text-xs font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-900 transition-colors"
          >
            <Wallet className="w-3.5 h-3.5" /> {available} credits
          </NavLink>
        )}
        <div className="flex items-center gap-2.5 px-2 mb-2 min-w-0">
          <span className="w-8 h-8 rounded-full bg-accent-100 text-accent-700 text-xs font-semibold flex items-center justify-center shrink-0">
            {userInitials(user)}
          </span>
          <div className="min-w-0">
            <p className="text-sm font-medium text-slate-800 truncate">{displayName(user)}</p>
            <p className="text-xs text-slate-400 truncate">{user?.email}</p>
          </div>
        </div>
        <button
          type="button"
          onClick={signOut}
          className="w-full flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-900 transition-colors"
        >
          <LogOut className="w-4 h-4" /> Sign out
        </button>
      </div>
    </div>
  );
}
