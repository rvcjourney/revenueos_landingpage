import { useEffect, useState } from 'react';
import { Check, Loader2, Wallet } from 'lucide-react';
import { fetchMyCredits, fetchPlans, fetchCreditPacks, fetchMe, fetchAdminPlans, assignPlan } from '../api.js';
import Card from '../components/ui/Card.jsx';
import Badge from '../components/ui/Badge.jsx';
import Button from '../components/ui/Button.jsx';
import Field from '../components/ui/Field.jsx';

// Real billing/credits page — reads GET /api/credits/me, GET /api/plans,
// GET /api/credits/packs. No payment gateway yet (CLAUDE.md's standing
// note): Buy/Pay buttons are all disabled "Coming soon" — for now an
// admin assigns plans and grants credits manually (the section at the
// bottom of this page, shown only to admins).
export default function Billing() {
  const [credits, setCredits] = useState(null);
  const [plans, setPlans] = useState([]);
  const [packs, setPacks] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [isAdmin, setIsAdmin] = useState(false);

  useEffect(() => {
    Promise.all([fetchMyCredits(), fetchPlans(), fetchCreditPacks()])
      .then(([creditsRes, plansRes, packsRes]) => {
        setCredits(creditsRes);
        setPlans(plansRes.plans || []);
        setPacks(packsRes.packs || []);
      })
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
    fetchMe().then((me) => setIsAdmin(me.isAdmin)).catch(() => {});
  }, []);

  if (loading) {
    return (
      <div className="max-w-3xl mx-auto px-4 sm:px-6 lg:px-8 py-10 flex justify-center">
        <Loader2 className="w-6 h-6 text-slate-400 animate-spin" />
      </div>
    );
  }

  return (
    <div className="max-w-3xl mx-auto px-4 sm:px-6 lg:px-8 py-8 sm:py-10">
      <div className="mb-8">
        <h1 className="text-2xl font-semibold text-slate-900 tracking-tight">Billing & credits</h1>
        <p className="text-sm text-slate-500 mt-1">Your plan, balance, and the available plans/top-ups.</p>
      </div>

      {error && <p className="text-sm text-red-600 mb-4">{error}</p>}

      <Card className="mb-6">
        <div className="flex items-center justify-between flex-wrap gap-3">
          <div className="flex items-center gap-3">
            <span className="w-10 h-10 rounded-full bg-accent-50 text-accent-700 flex items-center justify-center shrink-0">
              <Wallet className="w-5 h-5" />
            </span>
            <div>
              <p className="text-xs text-slate-400">Available balance</p>
              <p className="text-2xl font-semibold text-slate-900">{credits?.available ?? 0} credits</p>
            </div>
          </div>
          <div className="text-right">
            <p className="text-xs text-slate-400">Current plan</p>
            <p className="text-sm font-medium text-slate-800">{credits?.plan?.name || 'No plan — pay as you go'}</p>
          </div>
        </div>
        {credits?.reserved > 0 && (
          <p className="text-xs text-slate-400 mt-3">{credits.reserved} credits currently reserved against work in progress.</p>
        )}
      </Card>

      <h2 className="font-semibold text-slate-900 mb-3">Plans</h2>
      <div className="grid sm:grid-cols-2 gap-4 mb-8">
        {plans.map((plan) => {
          const isCurrent = credits?.plan?.id === plan.id;
          return (
            <Card key={plan.id} className={isCurrent ? 'ring-2 ring-accent-500' : ''}>
              <div className="flex items-center justify-between mb-1">
                <h3 className="font-semibold text-slate-900">{plan.name}</h3>
                {isCurrent && <Badge tone="approved">Current</Badge>}
              </div>
              <p className="text-2xl font-semibold text-slate-900 mb-1">
                ₹{plan.price_inr.toLocaleString('en-IN')}
                <span className="text-sm font-normal text-slate-400">/mo</span>
              </p>
              <p className="text-sm text-slate-500 mb-4">{plan.monthly_credits} credits / month</p>
              <ul className="space-y-1.5 mb-4 text-sm text-slate-600">
                <li className="flex items-center gap-2">
                  <Check className="w-4 h-4 text-emerald-500 shrink-0" /> Landing page generation &amp; edits
                </li>
                <li className="flex items-center gap-2">
                  <Check className={`w-4 h-4 shrink-0 ${plan.includes_seo ? 'text-emerald-500' : 'text-slate-300'}`} />
                  <span className={plan.includes_seo ? '' : 'text-slate-400'}>SEO content pipeline{plan.includes_seo ? '' : ' (not included)'}</span>
                </li>
              </ul>
              <Button variant="secondary" fullWidth disabled>
                Coming soon
              </Button>
            </Card>
          );
        })}
      </div>

      {packs.length > 0 && (
        <>
          <h2 className="font-semibold text-slate-900 mb-3">Top-up packs</h2>
          <div className="grid sm:grid-cols-3 gap-4 mb-8">
            {packs.map((pack) => (
              <Card key={pack.id}>
                <h3 className="font-semibold text-slate-900 mb-1">{pack.name}</h3>
                <p className="text-lg font-semibold text-slate-900 mb-1">₹{pack.price_inr.toLocaleString('en-IN')}</p>
                {pack.bonus_credits > 0 && <p className="text-xs text-slate-500 mb-3">+{pack.bonus_credits} bonus credits</p>}
                <Button variant="secondary" fullWidth disabled>
                  Coming soon
                </Button>
              </Card>
            ))}
          </div>
        </>
      )}

      {isAdmin && <AdminAssignPlan plans={plans} />}
    </div>
  );
}

// Admin-only manual plan assignment — no payment gateway yet, so this is
// how a plan actually gets attached to a user today (inserts
// landingpage_user_plans + grants that plan's monthly_credits for real, via the
// backend's own credit_grant call).
function AdminAssignPlan() {
  const [allPlans, setAllPlans] = useState([]);
  const [email, setEmail] = useState('');
  const [planId, setPlanId] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    fetchAdminPlans()
      .then((res) => {
        setAllPlans(res.plans || []);
        if (res.plans?.length) setPlanId(res.plans[0].id);
      })
      .catch((err) => setError(err.message));
  }, []);

  async function handleAssign(e) {
    e.preventDefault();
    setBusy(true);
    setError('');
    setResult(null);
    try {
      const res = await assignPlan(email.trim(), planId);
      setResult(res);
      setEmail('');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <h2 className="font-semibold text-slate-900 mb-1">Admin: assign a plan</h2>
      <p className="text-sm text-slate-500 mb-4">Inserts the plan and grants its monthly credits to the user's wallet.</p>
      <form onSubmit={handleAssign} className="space-y-4">
        <Field label="User email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="user@example.com" />
        <Field label="Plan" as="select" value={planId} onChange={(e) => setPlanId(e.target.value)}>
          {allPlans.map((plan) => (
            <option key={plan.id} value={plan.id}>
              {plan.name} ({plan.monthly_credits} credits{plan.active ? '' : ' — inactive'})
            </option>
          ))}
        </Field>
        {error && <p className="text-sm text-red-600">{error}</p>}
        {result && (
          <p className="text-sm text-emerald-600">
            Assigned — granted {result.grantedCredits} credits.
          </p>
        )}
        <Button type="submit" loading={busy} disabled={!planId}>
          Assign plan
        </Button>
      </form>
    </Card>
  );
}
