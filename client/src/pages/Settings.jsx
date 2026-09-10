import { useState } from 'react';
import { LogOut, Check } from 'lucide-react';
import { supabase } from '../supabaseClient.js';
import { useAuth } from '../hooks/useAuth.js';
import Card from '../components/ui/Card.jsx';
import Field from '../components/ui/Field.jsx';
import Button from '../components/ui/Button.jsx';

// Minimal, real account settings — everything here is a direct read/write
// against Supabase Auth's own session/user_metadata (the same store
// Login.jsx's sign-up form and Google OAuth already populate full_name
// into, and the same field Dashboard/Sidebar already read for the "Welcome
// back"/account-block greeting). No project settings, no billing, no team
// management — none of that exists anywhere in this backend.
export default function Settings() {
  const { user, signOut } = useAuth();
  const [fullName, setFullName] = useState(user?.user_metadata?.full_name || user?.user_metadata?.name || '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);

  async function handleSave(e) {
    e.preventDefault();
    setSaving(true);
    setError('');
    setSaved(false);
    const { error: updateError } = await supabase.auth.updateUser({ data: { full_name: fullName.trim() } });
    if (updateError) {
      setError(updateError.message);
    } else {
      setSaved(true);
      setTimeout(() => setSaved(false), 2500);
    }
    setSaving(false);
  }

  return (
    <div className="max-w-2xl mx-auto px-4 sm:px-6 lg:px-8 py-8 sm:py-10">
      <div className="mb-8">
        <h1 className="text-2xl font-semibold text-slate-900 tracking-tight">Settings</h1>
        <p className="text-sm text-slate-500 mt-1">Manage your account.</p>
      </div>

      <Card className="mb-6">
        <h2 className="font-semibold text-slate-900 mb-4">Profile</h2>
        <form onSubmit={handleSave} className="space-y-4">
          <Field label="Email" value={user?.email || ''} disabled helperText="Your email is managed by your sign-in provider and can't be changed here." />
          <Field
            label="Your name"
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            placeholder="Jamie Rivera"
            helperText="Shown in your dashboard greeting."
          />
          {error && <p className="text-sm text-red-600">{error}</p>}
          <div className="flex items-center gap-3">
            <Button type="submit" loading={saving}>
              Save changes
            </Button>
            {saved && (
              <span className="flex items-center gap-1.5 text-sm text-emerald-600">
                <Check className="w-4 h-4" /> Saved
              </span>
            )}
          </div>
        </form>
      </Card>

      <Card>
        <h2 className="font-semibold text-slate-900 mb-1">Sign out</h2>
        <p className="text-sm text-slate-500 mb-4">You'll need to sign in again to access your projects.</p>
        <Button variant="secondary" onClick={signOut}>
          <LogOut className="w-4 h-4" /> Sign out
        </Button>
      </Card>
    </div>
  );
}
