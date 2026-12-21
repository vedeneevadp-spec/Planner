-- No historical notices are inferred. One row describes a single period of
-- inactivity. A new login or integration request invalidates the entire row.
create table app.account_inactivity (
  user_id uuid primary key references app.users(id) on delete cascade,
  cycle_id uuid not null default gen_random_uuid(),
  activity_at timestamptz not null,
  first_sent_on date,
  reminder_sent_on date,
  cancelled_at timestamptz,
  attempt_id uuid,
  retry_at timestamptz,
  failed boolean not null default false,
  check (reminder_sent_on is null or
    (first_sent_on is not null and reminder_sent_on > first_sent_on))
);
alter table app.account_inactivity enable row level security;
revoke all on app.account_inactivity from public, authenticated;
create policy planner_backup_select_all on app.account_inactivity
  for select to public using (session_user = 'planner_backup');
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'planner_backup') then
    grant select on app.account_inactivity to planner_backup;
  end if;
end;
$$;

-- Include rotated and revoked tokens: signing out does not erase the visit.
create index auth_refresh_activity_idx on app.auth_refresh_tokens
  (user_id, (coalesce(last_used_at, created_at)) desc);

create function app.account_last_seen(target uuid)
returns timestamptz language sql stable
set search_path = pg_catalog, app, pg_temp
as $$
  select greatest(
    (select max(coalesce(last_used_at, created_at)) from app.auth_refresh_tokens where user_id = target),
    (select max(last_seen_at) from app.device_sessions where user_id = target),
    (select max(coalesce(last_used_at, created_at)) from app.mcp_oauth_tokens where user_id = target),
    (select max(coalesce(last_used_at, created_at)) from app.api_keys where user_id = target)
  )
$$;
revoke all on function app.account_last_seen(uuid) from public, authenticated;

create or replace function app.admin_user_last_seen_at(target_user_id uuid)
returns timestamptz language sql stable security definer
set search_path = pg_catalog, app, pg_temp
as $$
  select case when app.current_user_app_role() = 'owner' then app.account_last_seen(target_user_id) end
$$;
revoke all on function app.admin_user_last_seen_at(uuid) from public;
grant execute on function app.admin_user_last_seen_at(uuid) to authenticated;

-- Dates in both letters are inclusive, Moscow time. A delayed second letter
-- moves the deadline forward, never back. All three readers (worker, admin
-- list and deletion guard) use the same eligibility and stage calculation.
create function app.inactivity_state(target uuid)
returns table (
  activity_at timestamptz, cycle_id uuid, stage text, first_sent_on date,
  reminder_sent_on date, keep_through date, failed boolean, due boolean
)
language sql stable
set search_path = pg_catalog, app, pg_temp
as $$
  with account as materialized (
    select greatest(u.created_at, app.account_last_seen(u.id)) as activity_at,
           (now() at time zone 'Europe/Moscow')::date as today
    from app.users u
    where u.id = target and u.deleted_at is null and u.app_role <> 'owner'
      and not exists (select 1 from app.workspaces w where w.owner_user_id = u.id
                      and w.kind = 'shared' and w.deleted_at is null)
  ), notice as (
    select a.*, n.cycle_id, n.first_sent_on, n.reminder_sent_on, n.cancelled_at,
           n.retry_at, coalesce(n.failed, false) as failed,
           greatest((n.first_sent_on + interval '1 month')::date, n.reminder_sent_on + 7) as keep_through
    from account a
    left join app.account_inactivity n on n.user_id = target and n.activity_at = a.activity_at
    where a.today > ((a.activity_at at time zone 'Europe/Moscow')::date + interval '3 months')::date
  )
  select n.activity_at, n.cycle_id,
    case when n.cancelled_at is not null then 'cancelled'
         when n.first_sent_on is null then 'queued'
         when n.reminder_sent_on is null then 'waiting'
         when n.today <= n.keep_through then 'reminded'
         else 'ready' end,
    n.first_sent_on, n.reminder_sent_on, n.keep_through, n.failed,
    n.cancelled_at is null and n.reminder_sent_on is null
      and (n.retry_at is null or n.retry_at <= now())
      and (n.first_sent_on is null or n.today >= n.keep_through - 7)
  from notice n
$$;
revoke all on function app.inactivity_state(uuid) from public, authenticated;

create function app.admin_inactivity(target uuid)
returns jsonb language sql stable security definer
set search_path = pg_catalog, app, pg_temp
as $$
  select jsonb_build_object(
    'cycleId', s.cycle_id, 'stage', s.stage, 'firstSentOn', s.first_sent_on,
    'reminderSentOn', s.reminder_sent_on, 'keepThrough', s.keep_through,
    'deliveryFailed', s.failed
  ) from app.inactivity_state(target) s where app.current_user_app_role() = 'owner'
$$;

create function app.cancel_inactivity(target uuid)
returns boolean language plpgsql security definer
set search_path = pg_catalog, app, pg_temp
as $$
declare
  current_state record;
begin
  if app.current_user_app_role() is distinct from 'owner'::app.app_role then return false; end if;
  perform 1 from app.users where id = target for update;
  select * into current_state from app.inactivity_state(target);
  if not found then return false; end if;
  insert into app.account_inactivity(user_id, activity_at, cancelled_at)
    values (target, current_state.activity_at, now())
    on conflict (user_id) do update set
      activity_at = excluded.activity_at, cancelled_at = excluded.cancelled_at,
      first_sent_on = current_state.first_sent_on, reminder_sent_on = current_state.reminder_sent_on,
      attempt_id = null, retry_at = null, failed = false;
  return true;
end;
$$;

-- No arbitrary recipient input. Only the server outside a user's JWT context
-- can claim one due address. The claim is committed before contacting SMTP.
create function app.claim_inactivity_notice()
returns table (address text, attempt_id uuid, first_sent_on date, today date)
language plpgsql security definer
set search_path = pg_catalog, app, pg_temp
as $$
declare
  target uuid;
  current_state record;
  attempt uuid := gen_random_uuid();
begin
  if app.current_user_id() is not null then raise insufficient_privilege; end if;
  if not pg_try_advisory_xact_lock(7334202621) then return; end if;
  select u.id into target from app.users u
    cross join lateral app.inactivity_state(u.id) s
    where u.deleted_at is null and u.created_at < now() - interval '2 months' and s.due
    order by s.first_sent_on asc nulls last, s.activity_at, u.id
    limit 1 for update of u skip locked;
  if not found then return; end if;

  select * into current_state from app.inactivity_state(target) s where s.due;
  if not found then return; end if;
  insert into app.account_inactivity(user_id, activity_at, attempt_id, retry_at)
    values (target, current_state.activity_at, attempt, now() + interval '30 minutes')
    on conflict (user_id) do update set
      activity_at = excluded.activity_at, cycle_id = coalesce(current_state.cycle_id, excluded.cycle_id),
      first_sent_on = current_state.first_sent_on, reminder_sent_on = null, cancelled_at = null,
      attempt_id = excluded.attempt_id, retry_at = excluded.retry_at, failed = false;
  return query select u.email::text, attempt, current_state.first_sent_on,
    (now() at time zone 'Europe/Moscow')::date from app.users u where u.id = target;
end;
$$;

create function app.finish_inactivity_notice(attempt uuid, accepted boolean)
returns void language plpgsql security definer
set search_path = pg_catalog, app, pg_temp
as $$
declare
  today date := (now() at time zone 'Europe/Moscow')::date;
begin
  if app.current_user_id() is not null then raise insufficient_privilege; end if;
  update app.account_inactivity n set
    first_sent_on = case when accepted then coalesce(n.first_sent_on, today) else n.first_sent_on end,
    reminder_sent_on = case when accepted and n.first_sent_on is not null then today else null end,
    failed = not accepted, attempt_id = null,
    retry_at = case when not accepted then now() + interval '24 hours' end
  where n.attempt_id = attempt and n.cancelled_at is null;
end;
$$;

revoke all on function app.admin_inactivity(uuid), app.cancel_inactivity(uuid),
  app.claim_inactivity_notice(), app.finish_inactivity_notice(uuid, boolean) from public;
grant execute on function app.admin_inactivity(uuid), app.cancel_inactivity(uuid),
  app.claim_inactivity_notice(), app.finish_inactivity_notice(uuid, boolean) to authenticated;
