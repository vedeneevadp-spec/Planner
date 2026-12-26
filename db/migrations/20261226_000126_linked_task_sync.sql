-- A team member can change a shared task but cannot read or write another
-- member's private copy. Publish only a reference, for the copy owner to
-- consume under normal RLS. Keep only the latest shared status per copy.
create table app.pending_task_copy_sync (
  copy_id uuid primary key references app.tasks(id) on delete cascade,
  workspace_id uuid not null references app.workspaces(id) on delete cascade,
  owner_id uuid not null references app.users(id) on delete cascade,
  copy_version bigint not null,
  epoch bigint not null,
  event_id bigint not null references app.task_events(id) on delete cascade
);
create index pending_task_copy_sync_owner_idx
  on app.pending_task_copy_sync (owner_id, workspace_id);
alter table app.pending_task_copy_sync enable row level security;
revoke all on app.pending_task_copy_sync from public, authenticated;
grant select, delete on app.pending_task_copy_sync to authenticated;
create policy pending_copy_owner on app.pending_task_copy_sync
  using (owner_id = (select app.current_user_id()) and app.workspace_is_accessible(workspace_id));
create policy planner_backup_select_all on app.pending_task_copy_sync
  for select to public using (session_user = 'planner_backup');
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'planner_backup') then
    grant select on app.pending_task_copy_sync to planner_backup;
  end if;
end $$;

create function app.enqueue_linked_copy_sync() returns trigger
language plpgsql security definer set search_path = pg_catalog, app
as $$
begin
  if app.current_user_id() is null or new.actor_user_id <> app.current_user_id()
     or not app.workspace_is_accessible(new.workspace_id) then return null; end if;
  insert into app.pending_task_copy_sync as pending
    (copy_id, workspace_id, owner_id, copy_version, epoch, event_id)
  select c.id, c.workspace_id, w.owner_user_id, c.version, coalesce(e.epoch,0), new.id
  from app.tasks parent
  join app.workspaces team on team.id = parent.workspace_id and team.kind = 'shared'
  join app.tasks c on c.parent_task_id = parent.id and c.deleted_at is null
  join app.workspaces w on w.id = c.workspace_id and w.kind = 'personal'
  left join app.workspace_write_epochs e on e.workspace_id = c.workspace_id
  where parent.id = new.task_id and parent.workspace_id = new.workspace_id
    and parent.deleted_at is null and parent.updated_by = new.actor_user_id
    and parent.status::text = new.payload->>'status'
    and w.deleted_at is null and w.owner_user_id <> new.actor_user_id
  order by c.id
  on conflict (copy_id) do update set
    copy_version = excluded.copy_version, event_id = excluded.event_id,
    epoch = excluded.epoch, owner_id = excluded.owner_id, workspace_id = excluded.workspace_id
  where pending.event_id < excluded.event_id;
  return null;
end
$$;
revoke all on function app.enqueue_linked_copy_sync() from public, authenticated;
create trigger enqueue_linked_copy_sync after insert on app.task_events
  for each row when (new.event_type = 'task.status_changed' or
    (new.event_type = 'task.updated' and new.payload ? 'undoStageId'))
  execute function app.enqueue_linked_copy_sync();
