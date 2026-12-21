-- The original claim is committed before dispatch. Coordinate the short
-- handoff with deletion and cancellation, which both lock the account first.
create function app.lock_inactivity_notice(attempt uuid)
returns boolean language plpgsql security definer
set search_path = pg_catalog, app, pg_temp
as $$
declare
  target uuid;
begin
  if app.current_user_id() is not null then raise insufficient_privilege; end if;

  select u.id into target from app.users u
    join app.account_inactivity n on n.user_id = u.id
    where n.attempt_id = attempt and u.deleted_at is null
    for key share of u;
  if not found then return false; end if;

  return exists (
    select from app.account_inactivity n
      join app.inactivity_state(target) s on s.cycle_id = n.cycle_id
      where n.user_id = target and n.attempt_id = attempt
        and n.retry_at > clock_timestamp() and s.stage in ('queued', 'waiting')
  );
end;
$$;

revoke all on function app.lock_inactivity_notice(uuid) from public;
grant execute on function app.lock_inactivity_notice(uuid) to authenticated;
