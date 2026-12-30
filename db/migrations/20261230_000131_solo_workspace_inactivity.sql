-- Protect a shared workspace owner only while another user belongs to it.
create or replace function app.inactivity_state(target uuid)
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
      and not exists (
        select 1
        from app.workspaces w
        join app.workspace_members m on m.workspace_id = w.id
        join app.users participant on participant.id = m.user_id
        where w.owner_user_id = u.id and w.kind = 'shared' and w.deleted_at is null
          and m.user_id <> u.id and m.deleted_at is null and participant.deleted_at is null
      )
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
