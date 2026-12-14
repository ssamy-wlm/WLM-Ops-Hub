-- ============================================================================
-- Payroll run → Gmail draft feature — new tables only, additive.
-- ----------------------------------------------------------------------------
-- DRAFT — NOT YET APPLIED. Per CLAUDE.md rule #12, this may not be merged
-- until confirmed applied against the live Supabase project and the Business
-- Setup schema-drift panel shows 0 pending. This agent has no live Supabase
-- access (rule #11) and cannot apply or verify this itself.
--
-- Per spec-payroll-gmail-draft.md: additive only, no schema change to any
-- existing table (ops_clients/ops_users/ops_admins/ops_payroll are all
-- untouched by this file).
--
-- Document-model convention (CLAUDE.md rule #5): `id text primary key, data
-- jsonb not null`, RLS enabled with ZERO policies on every table — only the
-- service-role key (used inside api/*.js, via lib/supabaseAdmin.js) can read
-- or write; the browser never talks to Supabase directly. This is the same
-- "admin-only" access model every other sensitive ops_* table in this app
-- already uses (e.g. ops_settings.primaryAdminPw) — there is no separate
-- client-side DB path to lock down with a real RLS policy, so "RLS enabled,
-- zero policies, server-only" already satisfies the spec's RLS requirement.
-- The spec's own column lists (id, created_by, period_label, ... / id, run_id,
-- description, amount, category) are stored INSIDE `data`, not as named
-- columns — a deliberate deviation from the spec's literal layout, in favor
-- of matching this project's one established table shape everywhere else.
--
-- ops_payroll_runs: one row per payroll run (a team run covering one or more
-- employees over one period, OR one of Michael's semi-monthly narrative
-- runs). Append-only, same reasoning as ops_payroll itself (see that
-- migration's own comment) — a run is never edited after its Gmail draft is
-- created; a mistake is corrected by creating a new run, exactly like a
-- mistaken payroll week is corrected by a new saved week, never an edit.
-- `data` holds: created_by, run_type ('team' | 'michael_narrative'),
-- period_label, period_start, period_end, employee_ids (array, 'team' runs
-- only), expense_ids (array, 'team' runs only — the ops_payroll_run_expenses
-- rows this run owns), status ('draft_created'), gmail_draft_id,
-- gmail_message_snippet (for the UI's own "it worked" confirmation, never
-- the full message body stored twice).
--
-- ops_payroll_run_expenses: one row per manually-added expense line item
-- (description + amount + optional category), always tied to exactly one
-- run via `data.run_id`. Append-only for the same reason as the run itself —
-- an expense added to an already-drafted run is never edited in place; the
-- whole run (with a corrected expense list) is simply re-run.
--
-- ops_gmail_credentials: holds the OAuth refresh token for the ONE connected
-- Gmail mailbox (Sarah's ssamy@weblightmedia.com today; `id` is keyed per
-- connecting admin so a second admin's own mailbox can be added later with
-- no schema change). This table is NOT append-only — reconnecting Google
-- (e.g. after a revoke, or to switch which Google account is connected)
-- must be able to overwrite the stored refresh token, so plain upsert is
-- allowed. `data` holds: refresh_token, google_email, scope, connected_at,
-- connected_by (the admin session id that completed the OAuth flow). This
-- table's data is NEVER included in any client-facing snapshot (api/ops-
-- state.js) — only api/payroll-gmail-status.js exposes whether a mailbox is
-- connected (its email address only), and only api/payroll-run-create.js /
-- api/payroll-run-michael.js ever read the refresh_token itself, server-side,
-- at draft-creation time.
-- ============================================================================

create table if not exists public.ops_payroll_runs (
  id         text primary key,
  data       jsonb not null,
  created_at timestamptz not null default now()
);

create or replace function public.ops_payroll_runs_guard()
returns trigger language plpgsql as $$
begin
  raise exception 'append-only table ops_payroll_runs: UPDATE/DELETE is not permitted';
end;
$$;

drop trigger if exists ops_payroll_runs_block_mutations on public.ops_payroll_runs;
create trigger ops_payroll_runs_block_mutations
  before update or delete on public.ops_payroll_runs
  for each row execute procedure public.ops_payroll_runs_guard();

alter table public.ops_payroll_runs enable row level security;

create table if not exists public.ops_payroll_run_expenses (
  id         text primary key,
  data       jsonb not null,
  created_at timestamptz not null default now()
);

create or replace function public.ops_payroll_run_expenses_guard()
returns trigger language plpgsql as $$
begin
  raise exception 'append-only table ops_payroll_run_expenses: UPDATE/DELETE is not permitted';
end;
$$;

drop trigger if exists ops_payroll_run_expenses_block_mutations on public.ops_payroll_run_expenses;
create trigger ops_payroll_run_expenses_block_mutations
  before update or delete on public.ops_payroll_run_expenses
  for each row execute procedure public.ops_payroll_run_expenses_guard();

alter table public.ops_payroll_run_expenses enable row level security;

-- Not append-only — see comment above (reconnecting must be able to
-- overwrite the stored refresh token).
create table if not exists public.ops_gmail_credentials (
  id         text primary key,
  data       jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.ops_gmail_credentials enable row level security;
