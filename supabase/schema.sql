-- Run this in the Supabase SQL editor before using the app.
-- Lives in RevenueOSDatabase (kiythcbtgvvkxdxwdmok), shared with other
-- products — hence the landingpage_ prefix and RLS on every table (bottom).

create table if not exists landingpage_projects (
  id text primary key,
  repl_id text,
  company_name text not null,
  created_at timestamptz not null default now()
);

create table if not exists landingpage_generations (
  id uuid primary key default gen_random_uuid(),
  project_id text references landingpage_projects(id),
  user_prompt text not null,
  company_data text,
  final_instruction text,
  bridge_response jsonb,
  status text not null default 'pending',
  created_at timestamptz not null default now()
);

-- Added for the website-scrape + theme + media flow. Idempotent — safe to
-- re-run this whole file against an existing database.
alter table landingpage_generations add column if not exists scraped_text text;
alter table landingpage_generations add column if not exists theme text;
alter table landingpage_generations add column if not exists media_links jsonb;
alter table landingpage_generations add column if not exists media_instruction text;

-- Added for pipeline stage tracking + async build-completion polling.
alter table landingpage_generations add column if not exists stage text;
alter table landingpage_generations add column if not exists stage_status text;
alter table landingpage_generations add column if not exists error_message text;
alter table landingpage_generations add column if not exists updated_at timestamptz default now();

-- Added for retrieving the image-generation-prompt manifest Replit writes.
alter table landingpage_generations add column if not exists image_manifest jsonb;

-- Added for the Gemini image-generation + injection pipeline.
alter table landingpage_generations add column if not exists generated_images jsonb;

-- Public bucket for generated images — the bridge's curl-based injection
-- step needs a public URL per image. Equivalent dashboard steps: Storage ->
-- New bucket -> name "landingpage-images" -> Public bucket: on -> Create.
insert into storage.buckets (id, name, public)
values ('landingpage-images', 'landingpage-images', true)
on conflict (id) do nothing;

-- Added for the GitHub sync stage.
alter table landingpage_projects add column if not exists github_repo text;
alter table landingpage_projects add column if not exists last_pushed_commit text;

-- Added for the validation stage.
alter table landingpage_generations add column if not exists validation_result jsonb;

-- Added for the deployment/live stages.
alter table landingpage_projects add column if not exists live_url text;
alter table landingpage_projects add column if not exists subdomain text;
alter table landingpage_generations add column if not exists deploy_result jsonb;

-- Added once real end-to-end testing found the Agent pushes its whole pnpm
-- monorepo workspace, not just the site — the real Vite app lives in a
-- subdirectory (validate.js detects it structurally, see CLAUDE.md §7).
-- '' (empty string) means the repo root, same as no subdirectory detected.
alter table landingpage_projects add column if not exists app_dir text;

-- Added for multi-user auth (Supabase Auth, see CLAUDE.md). Denormalized
-- onto both tables — landingpage_generations gets its own user_id, not just a join
-- back to landingpage_projects — so every route can filter ownership with a single
-- .eq('user_id', ...) rather than a join on every request. Nullable because
-- rows created before auth existed have no owner; see CLAUDE.md for the
-- one-time manual UPDATE that assigns them to an admin account.
alter table landingpage_projects add column if not exists user_id uuid references auth.users(id);
alter table landingpage_generations add column if not exists user_id uuid references auth.users(id);
create index if not exists landingpage_projects_user_id_idx on landingpage_projects(user_id);
create index if not exists landingpage_generations_user_id_idx on landingpage_generations(user_id);

-- Added for the HTML-pipeline port (server/gen, behind USE_HTML_GEN) — the
-- site-intent preset (+ free text) a project was generated with. Nullable;
-- every existing/Replit-path project simply has no value here.
alter table landingpage_projects add column if not exists intent text;

-- PSEO module (Phase 1 scaffold, see CLAUDE.md §14) — fully separate from the
-- main generation pipeline above. One landingpage_pseo_plans row per monthly planning
-- cycle per project; one landingpage_pseo_entries row per keyword/page within a plan.
-- project_id/user_id are denormalized onto entries too (not just reached via
-- a join back through plan_id), same reasoning as landingpage_generations.user_id
-- above — every route can filter ownership/project with a single .eq() per
-- table instead of a join.
create table if not exists landingpage_pseo_plans (
  id uuid primary key default gen_random_uuid(),
  project_id text references landingpage_projects(id),
  user_id uuid references auth.users(id),
  month_index int not null,
  publish_rate int,
  status text not null default 'draft',
  created_at timestamptz not null default now()
);

create table if not exists landingpage_pseo_entries (
  id uuid primary key default gen_random_uuid(),
  plan_id uuid references landingpage_pseo_plans(id),
  project_id text references landingpage_projects(id),
  user_id uuid references auth.users(id),
  keyword text,
  topic text,
  page_type text,
  seo_notes text,
  geo_notes text,
  aeo_notes text,
  status text not null default 'pending',
  scheduled_date date,
  live_url text,
  page_path text,
  created_at timestamptz not null default now()
);

create index if not exists landingpage_pseo_plans_project_id_idx on landingpage_pseo_plans(project_id);
create index if not exists landingpage_pseo_plans_user_id_idx on landingpage_pseo_plans(user_id);
create index if not exists landingpage_pseo_entries_plan_id_idx on landingpage_pseo_entries(plan_id);
create index if not exists landingpage_pseo_entries_project_id_idx on landingpage_pseo_entries(project_id);
create index if not exists landingpage_pseo_entries_user_id_idx on landingpage_pseo_entries(user_id);

-- Persists the page-generation pipeline's two Claude-heavy outputs (step 3's
-- blueprint, step 4's written content) directly on the entry, so re-rendering
-- or re-publishing the same entry can reuse them instead of re-running
-- planPage()/writePageContent() (and researchCompetitors()'s SerpAPI call)
-- every time — see CLAUDE.md §14's publish/render endpoints.
alter table landingpage_pseo_entries add column if not exists generated_content jsonb;
alter table landingpage_pseo_entries add column if not exists page_blueprint jsonb;

-- Set explicitly by publishPage.js at the exact moment an entry's status
-- flips to 'published' (same "app code sets the timestamp, no DB trigger"
-- convention as landingpage_generations.updated_at, CLAUDE.md §9) — added so the
-- "All Generated Pages" view (§14) can show a real publish date instead of
-- falling back to created_at (which reflects planning time, not publish
-- time, and can be weeks earlier). Null for any entry published before this
-- column existed.
alter table landingpage_pseo_entries add column if not exists published_at timestamptz;

-- Auto-publish scheduler (CLAUDE.md §14) — one row per PROJECT, not per
-- plan: "publish N pages/day" is a steady-state pacing setting for a
-- project's whole PSEO effort, not something that should reset or need
-- re-configuring every time a new monthly landingpage_pseo_plans row is created, and
-- a project can have several plans whose approved entries are all eligible
-- for the same daily pace regardless of which plan they came from. project_id
-- is unique — one schedule per project, upserted by server/pseo/pseoRoutes.js's
-- POST /schedule.
create table if not exists landingpage_pseo_schedule (
  id uuid primary key default gen_random_uuid(),
  project_id text references landingpage_projects(id) unique,
  user_id uuid references auth.users(id),
  auto_publish_enabled boolean not null default false,
  pages_per_day int not null default 1,
  publish_hour int not null default 9,
  last_run_date date,
  timezone text not null default 'UTC',
  created_at timestamptz not null default now()
);

create index if not exists landingpage_pseo_schedule_user_id_idx on landingpage_pseo_schedule(user_id);

-- Custom domains — Part 1 of 4 (backend foundation only, see CLAUDE.md).
-- Lets a user point their own domain (mycompany.com) at a generated site
-- via Caddy On-Demand TLS. This table tracks each domain's
-- verification/serving status; DNS verification (server/lib/dnsVerify.js)
-- and the unauthenticated Caddy "ask" endpoint (server/routes/domains.js)
-- are what move a row through pending -> dns_verified -> active.
-- Deliberately does NOT touch the existing per-slug subdomain deploy flow
-- (vps-deploy-service) — a separate, additive layer, served by a catch-all
-- Caddy config in a later part, not per-domain Caddy files.
create table if not exists landingpage_custom_domains (
  id uuid primary key default gen_random_uuid(),
  project_id text references landingpage_projects(id),
  user_id uuid references auth.users(id),
  -- unique already gives this the fast lookup index the ask endpoint
  -- needs (CLAUDE.md §9's own convention — see landingpage_pseo_schedule.project_id
  -- above for the same reasoning) — no separate index needed on `domain`.
  domain text unique not null,
  is_apex boolean not null,
  -- pending -> dns_verified -> active, or failed. No CHECK constraint, same
  -- prose-only-status convention as every other status column in this file.
  status text not null default 'pending',
  dns_target text not null,
  last_checked_at timestamptz,
  verified_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists landingpage_custom_domains_project_id_idx on landingpage_custom_domains(project_id);
create index if not exists landingpage_custom_domains_user_id_idx on landingpage_custom_domains(user_id);

-- Added so resumeInterruptedPolls() (buildPoller.js) can tell create vs.
-- update generations apart after a server restart, without the fragile
-- "theme IS NULL means update" heuristic that was the only signal before —
-- 'create' or 'update', set once at row-insert time in generate.js.
alter table landingpage_generations add column if not exists mode text;

-- Where that project's generated site's contact-form leads get emailed —
-- explicit, guaranteed field (not incidental to whatever free text ended up
-- in company_data/COMPANY_DATA).
alter table landingpage_projects add column if not exists lead_email text;

-- Public URL of an optional uploaded logo (PNG/SVG), stored in the existing
-- landingpage-images Storage bucket under a logos/ prefix (server/routes/generate.js)
-- — null when no logo was uploaded, which is a completely valid case (the
-- generated site falls back to a text wordmark).
alter table landingpage_projects add column if not exists logo_url text;

-- Raw section-by-section JSON from lib/siteStructure.js's getSiteStructure()
-- (new-project mode only, when a websiteUrl was scraped) — null if no
-- websiteUrl was given, if extraction/classification found nothing usable
-- (a client-rendered SPA shell, a fetch/Claude failure), or for update-mode
-- generations, which never call it. Log-only/persist-only for now — not yet
-- read anywhere else in the pipeline (CREATE_PROMPT/fill() are untouched).
alter table landingpage_generations add column if not exists site_structure jsonb;

-- Live sub-stage progress text for the HTML-gen pipeline (server/gen,
-- USE_HTML_GEN) while the row's `stage` sits at 'site_building' — that DB
-- stage otherwise stays 'running' for the whole multi-minute
-- crawl->plan->content->html->images->verify run with no visible movement.
-- Written by generate.js's runHtmlGenBuild() (fire-and-forget, non-blocking)
-- from generateSite()'s own onProgress() callback; cleared back to null once
-- the pipeline leaves site_building so stale text never lingers into
-- later stages. Always null for the Replit path, which never writes it —
-- friendly text only, deliberately NOT part of the admin-only redaction
-- list in routes/generations.js (unlike error/replId/githubRepo/etc.).
alter table landingpage_generations add column if not exists sub_stage text;

-- Whether this HTML-gen project's on-disk/preview files have changed since
-- the last successful publish — the signal ProjectDetail.jsx uses to decide
-- whether its preview pane should show the live URL (nothing pending) or
-- the preview URL (an edit hasn't been pushed live yet). No existing column
-- could answer this: `stage`/`stage_status` deliberately pass through an
-- edit unchanged (server/routes/generations.js's POST /:id/edit — see its
-- own comment on why reusing the ordinal stage system for this would cause
-- a real regression), so a freshly-edited live project and an unedited one
-- are otherwise indistinguishable from stage alone. Set true by POST
-- /:id/edit on success; set false by POST /:id/publish the moment a
-- publish is triggered (not once it's confirmed live — see that route's
-- own comment on this tradeoff). Always false/null for the Replit path,
-- which never touches this column. NULL is treated as false by every
-- reader (`Boolean(...)`), so no backfill is needed for existing rows.
alter table landingpage_projects add column if not exists has_unpublished_edits boolean;

-- Unresolved content-fabrication/quality warnings from the HTML-gen content
-- pipeline (server/gen/generateSite.js + contentAgent.js's validatePageContent()
-- QC pass) — populated only for the rare case where a page's written copy
-- still failed its grounding/richness review AFTER the one automatic
-- rewrite-and-recheck cycle, meaning a flagged claim (a stat, name,
-- credential, etc. not present in the real company data) may have shipped
-- to disk uncorrected. Array of { page, type: 'fabrication_warning', detail }
-- entries (generateSite()'s own `errors` array, filtered to this type by
-- generate.js's runHtmlGenBuild() before this write) — empty/null in the
-- normal case where every page passed cleanly or was fixed by the one
-- rewrite. Deliberately NOT gated behind admin in routes/generations.js —
-- this is exactly the "spot-check this section before publishing" signal a
-- regular user reviewing their own preview needs to see, not an internal
-- pipeline detail. Always null for the Replit path, which has no equivalent
-- content-QC pass.
alter table landingpage_generations add column if not exists content_warnings jsonb;

-- Everything an HTML-gen build was started with (compiled company facts,
-- website URL, intent, logo, theme/colour/font overrides, lead email) —
-- written by routes/generate.js so "Rebuild website" (POST
-- /api/generate/rebuild/:projectId) can restart a project's build without
-- the user re-entering anything. Null for builds made before this column.
alter table landingpage_generations add column if not exists build_input jsonb;

-- Whether this project was built via the HTML-gen pipeline (server/gen,
-- USE_HTML_GEN) — a flat static HTML/CSS/JS export deployed as-is, no
-- npm/pnpm/yarn install+build step — as opposed to the React/Replit path's
-- Vite app, which always needs one. Persists, per-project, the same fact
-- server/lib/deploy.js's `static` flag and vps-deploy-service's `/deploy`
-- request already carry per-CALL but never store: before this column,
-- "is this project static?" had no direct answer anywhere in the schema —
-- only re-derivable, per generation, as `!bridge_response` on the right
-- landingpage_generations row (see routes/generations.js's isHtmlGen, and the
-- one-time backfill script server/backfill-is-static.js which mirrors that
-- exact derivation for rows that predate this column). Set true at the
-- same point server/lib/validate.js already writes app_dir='' for a static
-- build (validate.js's `options.static` branch) — never explicitly set
-- false for the React path, which relies on this default instead, since
-- every React-path insert already omits this column entirely.
alter table landingpage_projects add column if not exists is_static boolean not null default false;

-- Per-project GA4 measurement id (e.g. "G-XXXXXXXXXX"), nullable — unset
-- means no analytics snippet is injected into that project's pages at all
-- (see htmlAgent.js's injectAnalyticsSnippet(), which no-ops on empty/null).
alter table landingpage_projects add column if not exists ga_measurement_id text;

-- True for every project this app itself created (set at insert time in
-- server/routes/generate.js and server/routes/replitApps.js — never set by
-- anything else). Read by the QuickSEO/PSEO Agent app (pseoAgent-private,
-- same shared Supabase project) to bypass its own credit system for an
-- LPB-embedded project, including background work (its autoRunner/
-- scheduler) that has no request/header to check at all — see that repo's
-- server/billing/creditCharge.js. Deliberately not settable through any
-- QuickSEO API/UI path — this column only ever changes from LPB's own
-- backend.
alter table landingpage_projects add column if not exists is_lpb_project boolean not null default false;

-- One row per Claude/Gemini API call (including retries — a retry still
-- costs money) across the whole app: new-site generation, edits, theme
-- re-renders, and PSEO. Written by server/lib/usage.js's recordUsage(),
-- fire-and-forget from every call site, so a failure to insert here never
-- affects the pipeline itself. `action` is one of new_site/edit/theme/
-- logo/pseo_plan/pseo_page/other; `step` identifies which call within
-- that action (company_data, site_plan, page_content, shared_chrome,
-- html_page, edit_page, image, ...). A failed API call still gets a row
-- (token columns null, cost_usd 0, meta.error set) so failures are visible
-- in the same place as successes, not silently missing. No foreign keys to
-- landingpage_projects/landingpage_generations/auth.users on purpose — a usage event for a
-- project/generation that failed to even get created (a rare but real
-- case, e.g. the Supabase insert itself failing) must still be recorded,
-- not silently dropped by a constraint violation.
create table if not exists landingpage_usage_events (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  user_id uuid,
  project_id text,
  generation_id uuid,
  action text,
  step text,
  provider text,
  model text,
  input_tokens int,
  output_tokens int,
  cache_write_tokens int,
  cache_read_tokens int,
  images int,
  cost_usd numeric(10, 5),
  meta jsonb
);
create index if not exists landingpage_usage_events_project_idx on landingpage_usage_events (project_id);
create index if not exists landingpage_usage_events_generation_idx on landingpage_usage_events (generation_id);
create index if not exists landingpage_usage_events_user_idx on landingpage_usage_events (user_id);

-- ===================================================================
-- LPB credit system (shares the credit wallet with QuickSEO — see the
-- lpb_credit_accounts/lpb_credit_ledger/lpb_credit_reservations/
-- lpb_credit_packs tables and the credit_reserve/credit_use/
-- credit_return/credit_grant RPCs, all pre-existing, none of which are
-- created or altered here).
-- ===================================================================

-- lpb_mode is LPB's OWN shadow/enforce/off switch, completely independent
-- of the pre-existing `mode` column QuickSEO reads — switching one never
-- affects the other. Deliberately NOT read by credit_reserve/credit_use
-- themselves (they have no such parameter and never will); only LPB's own
-- server/lib/credits.js reads this column, directly, to decide its own
-- behavior. lpb_action_credits is the admin-editable price list for LPB's
-- 4 actions — never hardcoded in server code.
-- NOT run in RevenueOSDatabase: lpb_credit_settings is the shared QuickSEO
-- table, which doesn't exist there, and credits are off for this tool
-- (LPB_CREDITS_ENABLED). Uncomment only against a database that has it.
-- alter table lpb_credit_settings add column if not exists lpb_mode text not null default 'shadow';
-- alter table lpb_credit_settings add column if not exists lpb_action_credits jsonb not null default
--   '{"new_site": 130, "edit": 12, "theme": 100, "logo": 2}'::jsonb;

-- Shadow-mode-only record of what LPB WOULD have charged, written instead
-- of ever calling the real (really-debiting) credit_reserve/credit_use
-- RPCs while lpb_mode='shadow' — see server/lib/credits.js. `would_block`
-- is computed locally from the account's own available balance
-- (balance - reserved, read directly off lpb_credit_accounts), never from
-- the shared RPCs' own would_block output, which is driven by QuickSEO's
-- global `mode`, not LPB's. `pages` is the number of pages a single edit
-- action actually touched (1 for a single-page edit, N for a multi-page
-- edit, always 1 for new_site/theme/logo) — credits is already
-- pages * lpb_action_credits.edit for an edit action, stored pre-
-- multiplied so this table is a direct record of "what would have been
-- charged," not something a reader has to re-derive. No foreign keys, same
-- reasoning as landingpage_usage_events above — a shadow log entry for a
-- generation that never made it into landingpage_generations must still be
-- recorded. RLS enabled with no policies at all: only the service-role
-- backend (which bypasses RLS) ever reads/writes this table.
create table if not exists landingpage_credit_shadow_log (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  user_id uuid,
  project_id text,
  generation_id uuid,
  action text,
  credits int,
  pages int,
  balance_at_time int,
  would_block boolean,
  outcome text,
  meta jsonb
);
alter table landingpage_credit_shadow_log enable row level security;
create index if not exists landingpage_credit_shadow_log_user_idx on landingpage_credit_shadow_log (user_id);
create index if not exists landingpage_credit_shadow_log_project_idx on landingpage_credit_shadow_log (project_id);
create index if not exists landingpage_credit_shadow_log_generation_idx on landingpage_credit_shadow_log (generation_id);

-- LPB's monthly plans. RLS enabled — the backend's service-role client
-- bypasses it for every write/admin read; GET /api/plans (public, no auth)
-- also uses the service-role client, not an anon-key client, so no public
-- SELECT policy is needed either. No pricing is ever hardcoded in server
-- code — this table is the single source of truth, same convention as
-- lpb_credit_settings.lpb_action_credits above.
create table if not exists landingpage_plans (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  price_inr integer not null,
  monthly_credits integer not null,
  includes_seo boolean not null default false,
  active boolean not null default true,
  sort_order integer not null default 0,
  created_at timestamptz not null default now()
);
alter table landingpage_plans enable row level security;

insert into landingpage_plans (name, price_inr, monthly_credits, includes_seo, sort_order)
values
  ('Landing Pages', 2999, 300, false, 1),
  ('Landing Pages + SEO', 5999, 650, true, 2)
on conflict (name) do nothing;

-- One row per plan assignment (not per user) — keeps history rather than
-- overwriting in place; a user's CURRENT plan is the latest row by
-- assigned_at. Assigning a plan is a real wallet change (an admin-granted
-- landingpage_user_plans insert is always paired with a real credit_grant call —
-- see server/routes/admin.js) — never shadow-logged, regardless of
-- lpb_mode.
create table if not exists landingpage_user_plans (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id),
  plan_id uuid not null references landingpage_plans(id),
  status text not null default 'active',
  assigned_at timestamptz not null default now(),
  period_end timestamptz,
  created_at timestamptz not null default now()
);
alter table landingpage_user_plans enable row level security;
create index if not exists landingpage_user_plans_user_idx on landingpage_user_plans (user_id);

-- Set whenever the Host->folder symlink mapping (server/lib/
-- customDomainMapping.js) fails for this domain — the askHandler
-- (server/routes/domains.js) and the background self-heal sweep
-- (server/lib/domainVerifyJob.js) both write here, and both clear it back
-- to null the next time mapping succeeds. Lets the dashboard show
-- "Setup failed — retrying" for a domain whose DNS is genuinely verified
-- but whose file mapping isn't resolving yet, instead of a misleadingly
-- plain "DNS Verified"/"Active" with no visible problem.
alter table landingpage_custom_domains add column if not exists last_error text;

-- "Never lose a lead again" — every REAL (non-dryRun) POST /api/leads
-- submission is persisted here BEFORE the backend tries to email it
-- (server/routes/leads.js), including ones that get rejected (wrong/
-- unknown projectId, no lead_email configured) or fail to send (Resend
-- error) — so a lead is still recoverable from the DB even when the email
-- never went out. `project_id` has no `references landingpage_projects(id)` FK on
-- purpose: `raw_project_id` is exactly what the page sent (it may not
-- match any real project at all), and `project_id` is only ever filled in
-- once a real match is confirmed, staying null otherwise. No foreign keys
-- here, same reasoning as landingpage_credit_shadow_log/landingpage_usage_events above — a
-- lead row must still be recoverable even for a projectId that was never a
-- real project. Deliberately no IP address column. RLS enabled with no
-- policies at all: only the service-role backend (which bypasses RLS)
-- ever reads/writes this table.
create table if not exists landingpage_leads (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  project_id text,
  raw_project_id text,
  name text,
  email text,
  phone text,
  company text,
  message text,
  origin text,
  referer text,
  user_agent text,
  status text not null,
  error text,
  resend_id text
);
alter table landingpage_leads enable row level security;
create index if not exists landingpage_leads_project_id_idx on landingpage_leads(project_id, created_at desc);
create index if not exists landingpage_leads_status_idx on landingpage_leads(status, created_at desc);

-- Shared database: RLS on with no policies = anon/authenticated keys get
-- nothing; the backend uses the service_role key, which bypasses RLS.
alter table landingpage_credit_shadow_log enable row level security;
alter table landingpage_custom_domains enable row level security;
alter table landingpage_generations enable row level security;
alter table landingpage_leads enable row level security;
alter table landingpage_plans enable row level security;
alter table landingpage_projects enable row level security;
alter table landingpage_pseo_entries enable row level security;
alter table landingpage_pseo_plans enable row level security;
alter table landingpage_pseo_schedule enable row level security;
alter table landingpage_usage_events enable row level security;
alter table landingpage_user_plans enable row level security;
