-- When several status changes arrive for a private copy before its owner
-- syncs, remember the start of this batch as well as its last event.
alter table app.pending_task_copy_sync add column first_event_id bigint;

create function app.keep_task_copy_event_range() returns trigger
language plpgsql set search_path = pg_catalog, app
as $$
begin
  if old.workspace_id = new.workspace_id and old.owner_id = new.owner_id
    and old.epoch = new.epoch and old.copy_version = new.copy_version then
    new.first_event_id := coalesce(old.first_event_id, old.event_id);
  else
    new.first_event_id := null;
  end if;
  return new;
end
$$;
revoke all on function app.keep_task_copy_event_range() from public, authenticated;
create trigger keep_task_copy_event_range before update of event_id on app.pending_task_copy_sync
  for each row execute function app.keep_task_copy_event_range();

-- RLS hides private copies from the person undoing a shared stage. Only
-- expose the veto for this exact shared occurrence, never the copy or owner.
create function app.stage_has_retained_copy(occurrence uuid, stage uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, app
as $$
  select exists (
    select 1
    from app.tasks parent
    join app.workspaces team on team.id = parent.workspace_id and team.kind = 'shared'
    join app.tasks c on c.parent_task_id = parent.id and c.deleted_at is null
    left join app.tasks source on source.id::text = c.metadata #>> '{taskOccurrence,sourceId}'
      and source.workspace_id = c.workspace_id and source.deleted_at is null
    where parent.id = occurrence and parent.deleted_at is null
      and parent.metadata #>> '{taskOccurrence,stageId}' = stage::text
      and app.current_user_id() is not null and app.workspace_is_accessible(parent.workspace_id)
      and (
        c.version <> 1
        or c.metadata #>> '{taskOccurrence,stageId}' is distinct from stage::text
        or source.metadata #>> '{taskStageCompletion,stageId}' is distinct from stage::text
        or source.metadata #>> '{taskStageCompletion,version}' is distinct from source.version::text
      )
  );
$$;
revoke all on function app.stage_has_retained_copy(uuid, uuid) from public;
grant execute on function app.stage_has_retained_copy(uuid, uuid) to authenticated;
