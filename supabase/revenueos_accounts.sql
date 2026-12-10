-- RevenueOS integration: maps a platform project (client_reference) to the
-- Supabase auth user that owns that project's landing-page data.
--
-- The landing-page tool scopes everything by user_id (auth.users). The RevenueOS
-- platform, instead, identifies a customer by client_reference (the Brain customer
-- key, e.g. "quickhowl-3e11e3"). This table is the bridge — the same role the
-- WhatsApp tool's users.client_reference column plays. It is written ONLY by the
-- server (service_role) from /api/v1/integrations/revenueos (server/routes/revenueos.js):
-- an account is ensured from the project's own email + password, exactly the way
-- Email / Calls / WhatsApp auto-provision.
--
-- Run once against the shared Supabase (RevenueOSDatabase):
--   psql "$SUPABASE_DB_URL" -f supabase/revenueos_accounts.sql
-- or paste into the Supabase SQL editor.

create table if not exists landingpage_accounts (
  client_reference text primary key,
  user_id uuid not null references auth.users(id),
  email text,
  created_at timestamptz not null default now()
);

-- One account per project and one project per account (1:1), so a landing-page
-- user is never silently shared between two RevenueOS projects.
create unique index if not exists landingpage_accounts_user_id_key
  on landingpage_accounts (user_id);

-- RLS on, no policies: unreachable from the browser (anon/auth keys). The server
-- reaches it with the service_role key, which bypasses RLS — same posture as the
-- rest of the landingpage_* tables.
alter table landingpage_accounts enable row level security;
