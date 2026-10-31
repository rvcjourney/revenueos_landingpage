import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { Loader2 } from 'lucide-react';
import { useAuth } from './hooks/useAuth.js';
import AppLayout from './components/layout/AppLayout.jsx';
import Login from './pages/Login.jsx';
import Dashboard from './pages/Dashboard.jsx';
import Projects from './pages/Projects.jsx';
import NewProject from './pages/NewProject.jsx';
import ProjectDetail from './pages/ProjectDetail.jsx';
import Settings from './pages/Settings.jsx';
import Billing from './pages/Billing.jsx';
import HelpSupport from './pages/HelpSupport.jsx';
import PseoPlan from './pages/PseoPlan.jsx';
import PseoPages from './pages/PseoPages.jsx';
import Home from './pages/Home.jsx';
import PseoPageEditor from './pages/PseoPageEditor.jsx';


function RequireAuth({ children }) {
  const { user, loading } = useAuth();
  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <Loader2 className="w-6 h-6 text-slate-400 animate-spin" />
      </div>
    );
  }
  return user ? children : <Navigate to="/login" replace />;
}

// "/" is public — signed-out visitors get the marketing Home page, signed-in
// users get their Dashboard (inside the shared authenticated shell). Same
// loading treatment as RequireAuth above so neither flashes before the
// session is known.
function RootRoute() {
  const { user, loading } = useAuth();
  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <Loader2 className="w-6 h-6 text-slate-400 animate-spin" />
      </div>
    );
  }
  return user ? (
    <AppLayout>
      <Dashboard />
    </AppLayout>
  ) : (
    <Home />
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/" element={<RootRoute />} />
        {/* Deliberately NOT wrapped in AppLayout — an immersive, full-bleed
            intake screen by design (see AppLayout.jsx's own comment). */}
        <Route
          path="/new"
          element={
            <RequireAuth>
              <NewProject />
            </RequireAuth>
          }
        />
        <Route
          path="/projects"
          element={
            <RequireAuth>
              <AppLayout>
                <Projects />
              </AppLayout>
            </RequireAuth>
          }
        />
        <Route
          path="/projects/:id"
          element={
            <RequireAuth>
              <AppLayout>
                <ProjectDetail />
              </AppLayout>
            </RequireAuth>
          }
        />
        <Route
          path="/projects/:id/pseo"
          element={
            <RequireAuth>
              <PseoPlan />
            </RequireAuth>
          }
        />
        <Route
          path="/projects/:id/pseo/pages"
          element={
            <RequireAuth>
              <PseoPages />
            </RequireAuth>
          }
        />
        <Route
          path="/projects/:id/pseo/edit/:entryId"
          element={
            <RequireAuth>
              <PseoPageEditor />
            </RequireAuth>
          }
        />
        <Route
          path="/settings"
          element={
            <RequireAuth>
              <AppLayout>
                <Settings />
              </AppLayout>
            </RequireAuth>
          }
        />
        <Route
          path="/billing"
          element={
            <RequireAuth>
              <AppLayout>
                <Billing />
              </AppLayout>
            </RequireAuth>
          }
        />
        <Route
          path="/help"
          element={
            <RequireAuth>
              <AppLayout>
                <HelpSupport />
              </AppLayout>
            </RequireAuth>
          }
        />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
  );
}
