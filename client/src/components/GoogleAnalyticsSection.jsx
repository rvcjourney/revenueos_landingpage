import { useState } from 'react';
import { BarChart3, ExternalLink } from 'lucide-react';
import { updateProjectGA } from '../api.js';
import Card from './ui/Card.jsx';
import Field from './ui/Field.jsx';
import Button from './ui/Button.jsx';

// Mirrors server/gen/htmlAgent.js's GA_ID_RE / server/routes/projects.js's
// own copy exactly — this is a client-side pre-check only (the backend is
// still the real authority, same as every other form in this app), so a
// typo is caught before a round trip rather than left to rely on the
// server's 400. All three copies must stay in sync.
const GA_ID_RE = /^G-[A-Z0-9]+$/;

const GA_URL = 'https://analytics.google.com/';

export default function GoogleAnalyticsSection({ projectId, initialGaId }) {
  const [gaId, setGaId] = useState(initialGaId || '');
  const [savedGaId, setSavedGaId] = useState(initialGaId || null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [saveSuccess, setSaveSuccess] = useState(false);

  async function handleSave(e) {
    e.preventDefault();
    const trimmed = gaId.trim();
    if (trimmed && !GA_ID_RE.test(trimmed)) {
      setSaveError('Must look like G-XXXXXXXXXX, or leave it blank to remove it.');
      setSaveSuccess(false);
      return;
    }
    setSaving(true);
    setSaveError('');
    setSaveSuccess(false);
    try {
      const result = await updateProjectGA(projectId, trimmed || null);
      setSavedGaId(result.ga_measurement_id);
      setGaId(result.ga_measurement_id || '');
      setSaveSuccess(true);
    } catch (err) {
      setSaveError(err.message);
    } finally {
      setSaving(false);
    }
  }

  // window.open(..., 'noopener,noreferrer') gives the same "no window.opener
  // leak back to the new tab" guarantee an <a target="_blank"
  // rel="noopener noreferrer"> would — Button (components/ui/Button.jsx)
  // only ever renders a plain <button>, so this is the onClick equivalent
  // rather than a styled anchor.
  function handleViewAnalytics() {
    window.open(GA_URL, '_blank', 'noopener,noreferrer');
  }

  return (
    <Card>
      <div className="flex items-center gap-2 mb-1">
        <BarChart3 className="w-4 h-4 text-accent-600" />
        <h2 className="font-semibold text-slate-900">Google Analytics</h2>
      </div>
      <p className="text-sm text-slate-500 mb-4">
        Connect a GA4 property to track visitors on this site. Leave the field blank and save to remove it.
      </p>

      <form onSubmit={handleSave} className="space-y-2">
        <Field
          label="Measurement ID"
          placeholder="G-XXXXXXXXXX"
          value={gaId}
          onChange={(e) => {
            setGaId(e.target.value);
            setSaveSuccess(false);
          }}
          disabled={saving}
        />
        {saveError && <p className="text-sm text-red-600">{saveError}</p>}
        {saveSuccess && !saveError && <p className="text-sm text-emerald-600">{savedGaId ? 'Saved.' : 'Removed.'}</p>}
        <div className="flex items-center gap-2">
          <Button type="submit" size="md" loading={saving}>
            Save
          </Button>
          <Button type="button" variant="secondary" size="md" disabled={!savedGaId} onClick={handleViewAnalytics}>
            View Analytics <ExternalLink className="w-3.5 h-3.5" />
          </Button>
        </div>
      </form>
    </Card>
  );
}
