-- An authenticated app open need not rotate a token. Retain one instant per
-- account, including when a previously used integration is later disconnected.
create table app.account_visits (
  user_id uuid primary key references app.users(id) on delete cascade,
  last_visit_at timestamptz not null
);
alter table app.account_visits enable row level security;
revoke all on app.account_visits from public, authenticated;
create policy planner_backup_select_all on app.account_visits
  for select to public using (session_user = 'planner_backup');
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'planner_backup') then
    grant select on app.account_visits to planner_backup;
  end if;
end;
$$;

-- Only the current authenticated account can record a visit. Keep the hot
-- path read-only when we have already recorded activity today.
create function app.record_account_visit()
returns void language plpgsql security definer
set search_path = pg_catalog, app, pg_temp
as $$
declare
  actor uuid := app.current_user_id();
  day_start timestamptz := date_trunc('day', now(), 'Europe/Moscow');
begin
  if actor is null or exists (select 1 from app.account_visits
      where user_id = actor and last_visit_at >= day_start) then return; end if;
  perform 1 from app.users where id = actor and deleted_at is null for key share;
  if not found then return; end if;
  insert into app.account_visits(user_id, last_visit_at)
    values (actor, now())
    on conflict (user_id) do update set last_visit_at = excluded.last_visit_at
    where app.account_visits.last_visit_at < day_start;
end;
$$;
revoke all on function app.record_account_visit() from public;
grant execute on function app.record_account_visit() to authenticated;

create or replace function app.account_last_seen(target uuid)
returns timestamptz language sql stable
set search_path = pg_catalog, app, pg_temp
as $$
  select greatest(
    (select last_visit_at from app.account_visits where user_id = target),
    (select max(coalesce(last_used_at, created_at)) from app.auth_refresh_tokens where user_id = target),
    (select max(last_seen_at) from app.device_sessions where user_id = target),
    (select max(coalesce(last_used_at, created_at)) from app.mcp_oauth_tokens where user_id = target),
    (select max(coalesce(last_used_at, created_at)) from app.api_keys where user_id = target)
  )
$$;
revoke all on function app.account_last_seen(uuid) from public, authenticated;
