-- Closes a real gap left by 20260629130000_ops_hub_core_schema.sql: these
-- tables were created with NO Row Level Security. That migration's own
-- comment only reasoned about Realtime exposure ("turning that on unguarded
-- by RLS would let the anon key receive every row change") — but Supabase's
-- REST API (PostgREST) serves any public-schema table over HTTP to anyone
-- holding the anon key, RLS or not, completely separately from Realtime.
-- That anon key is already handed to every browser by api/supabase-config.js
-- (intentionally — it's meant to be public; access is supposed to be
-- controlled by RLS). With RLS off, the only thing controlling access was
-- nothing: anyone with the anon key could read or write ops_admins/ops_users
-- (including their password_hash column) and every other table here
-- directly, bypassing the app and its login entirely.
--
-- These tables are only ever meant to be reached server-side, via the
-- service-role key (lib/supabaseAdmin.js) — which bypasses RLS regardless.
-- So the fix is exactly what the original comment already intended: enable
-- RLS with zero policies. No policies means no role except service_role can
-- read or write a single row; the app's own server-side endpoints are
-- completely unaffected.
do $$
declare
  t text;
begin
  foreach t in array array[
    'ops_users','ops_admins','ops_admin_assigned_users','ops_deleted_user_ids',
    'ops_clients','ops_services','ops_projects','ops_project_users',
    'ops_subprojects','ops_subproject_users','ops_tasks',
    'ops_org_nodes','ops_org_links','ops_goals','ops_feed','ops_messages',
    'ops_roadmap_tasks','ops_time_off_requests','ops_time_off_ledger',
    'ops_settings_singleton','ops_pending_task_notifications'
  ]
  loop
    execute format('alter table public.%I enable row level security', t);
  end loop;
end $$;
