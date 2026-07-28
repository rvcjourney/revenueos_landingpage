-- Run this in the Supabase SQL editor before using the app.

create table if not exists lpb_projects (
  id text primary key,
  repl_id text,
  company_name text not null,
  created_at timestamptz not null default now()
);

create table if not exists lpb_generations (
  id uuid primary key default gen_random_uuid(),
  project_id text references lpb_projects(id),
  user_prompt text not null,
  company_data text,
  final_instruction text,
  bridge_response jsonb,
  status text not null default 'pending',
  created_at timestamptz not null default now()
);

-- Added for the website-scrape + theme + media flow. Idempotent — safe to
-- re-run this whole file against an existing database.
alter table lpb_generations add column if not exists scraped_text text;
alter table lpb_generations add column if not exists theme text;
alter table lpb_generations add column if not exists media_links jsonb;
alter table lpb_generations add column if not exists media_instruction text;

-- Added for pipeline stage tracking + async build-completion polling.
alter table lpb_generations add column if not exists stage text;
alter table lpb_generations add column if not exists stage_status text;
alter table lpb_generations add column if not exists error_message text;
alter table lpb_generations add column if not exists updated_at timestamptz default now();

-- Added for retrieving the image-generation-prompt manifest Replit writes.
alter table lpb_generations add column if not exists image_manifest jsonb;

-- Added for the Gemini image-generation + injection pipeline.
alter table lpb_generations add column if not exists generated_images jsonb;

-- Public bucket for generated images — the bridge's curl-based injection
-- step needs a public URL per image. Equivalent dashboard steps: Storage ->
-- New bucket -> name "lpb-images" -> Public bucket: on -> Create.
insert into storage.buckets (id, name, public)
values ('lpb-images', 'lpb-images', true)
on conflict (id) do nothing;

-- Added for the GitHub sync stage.
alter table lpb_projects add column if not exists github_repo text;
alter table lpb_projects add column if not exists last_pushed_commit text;

-- Added for the validation stage.
alter table lpb_generations add column if not exists validation_result jsonb;

-- Added for the deployment/live stages.
alter table lpb_projects add column if not exists live_url text;
alter table lpb_projects add column if not exists subdomain text;
alter table lpb_generations add column if not exists deploy_result jsonb;

-- Added once real end-to-end testing found the Agent pushes its whole pnpm
-- monorepo workspace, not just the site — the real Vite app lives in a
-- subdirectory (validate.js detects it structurally, see CLAUDE.md §7).
-- '' (empty string) means the repo root, same as no subdirectory detected.
alter table lpb_projects add column if not exists app_dir text;

-- Added for multi-user auth (Supabase Auth, see CLAUDE.md). Denormalized
-- onto both tables — lpb_generations gets its own user_id, not just a join
-- back to lpb_projects — so every route can filter ownership with a single
-- .eq('user_id', ...) rather than a join on every request. Nullable because
-- rows created before auth existed have no owner; see CLAUDE.md for the
-- one-time manual UPDATE that assigns them to an admin account.
alter table lpb_projects add column if not exists user_id uuid references auth.users(id);
alter table lpb_generations add column if not exists user_id uuid references auth.users(id);
create index if not exists lpb_projects_user_id_idx on lpb_projects(user_id);
create index if not exists lpb_generations_user_id_idx on lpb_generations(user_id);

-- PSEO module (Phase 1 scaffold, see CLAUDE.md §14) — fully separate from the
-- main generation pipeline above. One lpb_pseo_plans row per monthly planning
-- cycle per project; one lpb_pseo_entries row per keyword/page within a plan.
-- project_id/user_id are denormalized onto entries too (not just reached via
-- a join back through plan_id), same reasoning as lpb_generations.user_id
-- above — every route can filter ownership/project with a single .eq() per
-- table instead of a join.
create table if not exists lpb_pseo_plans (
  id uuid primary key default gen_random_uuid(),
  project_id text references lpb_projects(id),
  user_id uuid references auth.users(id),
  month_index int not null,
  publish_rate int,
  status text not null default 'draft',
  created_at timestamptz not null default now()
);

create table if not exists lpb_pseo_entries (
  id uuid primary key default gen_random_uuid(),
  plan_id uuid references lpb_pseo_plans(id),
  project_id text references lpb_projects(id),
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

create index if not exists lpb_pseo_plans_project_id_idx on lpb_pseo_plans(project_id);
create index if not exists lpb_pseo_plans_user_id_idx on lpb_pseo_plans(user_id);
create index if not exists lpb_pseo_entries_plan_id_idx on lpb_pseo_entries(plan_id);
create index if not exists lpb_pseo_entries_project_id_idx on lpb_pseo_entries(project_id);
create index if not exists lpb_pseo_entries_user_id_idx on lpb_pseo_entries(user_id);
