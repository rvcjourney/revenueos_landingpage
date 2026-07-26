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
