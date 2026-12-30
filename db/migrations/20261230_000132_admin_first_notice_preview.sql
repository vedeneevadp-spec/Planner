-- Только предварительный отбор в админке. Очередь и сроки писем определяет app.inactivity_state.
create function app.admin_first_notice_preview(target uuid)
returns boolean language sql stable security definer
set search_path = pg_catalog, pg_temp
as $$
  select exists (
    with account as materialized (
      select (greatest(u.created_at, app.account_last_seen(u.id)) at time zone 'Europe/Moscow')::date as last_day,
             (now() at time zone 'Europe/Moscow')::date as today
      from app.users u
      where app.current_user_app_role() = 'owner'
        and u.id = target and u.deleted_at is null and u.app_role <> 'owner'
    )
    select 1 from account
    where today > (last_day + interval '2 months')::date
      and today <= (last_day + interval '3 months')::date
      and not exists (
        select 1
        from app.workspaces w
        join app.workspace_members m on m.workspace_id = w.id
        join app.users participant on participant.id = m.user_id
        where w.owner_user_id = target and w.kind = 'shared' and w.deleted_at is null
          and m.user_id <> target and m.deleted_at is null and participant.deleted_at is null
      )
  )
$$;

revoke all on function app.admin_first_notice_preview(uuid) from public;
grant execute on function app.admin_first_notice_preview(uuid) to authenticated;
