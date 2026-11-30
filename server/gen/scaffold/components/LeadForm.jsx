'use client';

import { useState } from 'react';
import { siteConfig } from '@/lib/site';

// The one, fixed leads endpoint every generated site posts to — same URL
// the live pipeline's own CREATE_PROMPT already hardcodes into every site
// it builds (see CLAUDE.md's LEAD CAPTURE section) and the same body shape
// server/routes/leads.js's handleLeadSubmission() expects: { projectId,
// name, email, phone, company, message }. Not an env var/config value —
// this is infrastructure-level, identical for every generated site,
// exactly like the live pipeline's own generated sites already treat it.
// Hardcoded literal, not a shared import — this file ships INSIDE a
// generated site's own repo/bundle, a separate runtime from this app's own
// server/lib/platformDomain.js (the single source of truth there).
const LEADS_ENDPOINT = 'https://studio.forgegrowth.agency/api/leads';

const EMPTY_VALUES = { name: '', email: '', phone: '', company: '', message: '' };

function Field({ label, name, type = 'text', value, onChange, required }) {
  return (
    <div>
      <label htmlFor={name} className="block text-sm font-medium text-brand-fg">
        {label}
      </label>
      <input
        id={name}
        name={name}
        type={type}
        value={value}
        onChange={onChange}
        required={required}
        className="mt-1 w-full rounded-md border border-brand-border bg-brand-bg px-3 py-2 text-brand-fg focus:border-brand-accent focus:outline-none"
      />
    </div>
  );
}

// Every contact form / CTA that collects visitor details across the whole
// site renders THIS one component rather than each building its own — one
// real implementation, reused everywhere a lead needs to be captured.
export default function LeadForm() {
  const [values, setValues] = useState(EMPTY_VALUES);
  const [status, setStatus] = useState('idle'); // idle | submitting | success | error
  const [errorMessage, setErrorMessage] = useState('');

  function handleChange(event) {
    const { name, value } = event.target;
    setValues((prev) => ({ ...prev, [name]: value }));
  }

  async function handleSubmit(event) {
    event.preventDefault();
    setStatus('submitting');
    setErrorMessage('');
    try {
      const res = await fetch(LEADS_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: siteConfig.projectId, ...values }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data?.error) {
        throw new Error(data?.error || `Request failed (HTTP ${res.status})`);
      }
      setStatus('success');
      setValues(EMPTY_VALUES);
    } catch (err) {
      setStatus('error');
      setErrorMessage(err.message || 'Something went wrong. Please try again.');
    }
  }

  if (status === 'success') {
    return (
      <div className="rounded-lg border border-brand-border bg-brand-bg p-6 text-brand-fg">
        <p className="font-medium">Thanks, your message has been sent.</p>
        <p className="mt-1 text-sm text-brand-muted">We will get back to you shortly.</p>
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Name" name="name" value={values.name} onChange={handleChange} required />
        <Field label="Email" name="email" type="email" value={values.email} onChange={handleChange} required />
        <Field label="Phone" name="phone" value={values.phone} onChange={handleChange} />
        <Field label="Company" name="company" value={values.company} onChange={handleChange} />
      </div>

      <div>
        <label htmlFor="message" className="block text-sm font-medium text-brand-fg">
          Message
        </label>
        <textarea
          id="message"
          name="message"
          rows={4}
          value={values.message}
          onChange={handleChange}
          className="mt-1 w-full rounded-md border border-brand-border bg-brand-bg px-3 py-2 text-brand-fg focus:border-brand-accent focus:outline-none"
        />
      </div>

      {status === 'error' && <p className="text-sm text-red-600">{errorMessage}</p>}

      <button
        type="submit"
        disabled={status === 'submitting'}
        className="rounded-md bg-brand-accent px-5 py-2.5 text-sm font-medium text-white disabled:opacity-60"
      >
        {status === 'submitting' ? 'Sending…' : 'Send message'}
      </button>
    </form>
  );
}
