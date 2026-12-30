-- Чтение состава группы без расширения доступа к таблицам пользователей и членства.
create function app.list_shared_workspace_participants(target_workspace_id uuid)
returns table (
  user_id uuid,
  display_name text,
  email text,
  group_role app.workspace_group_role,
  is_owner boolean,
  membership_id uuid,
  joined_at timestamptz,
  updated_at timestamptz
)
language sql
stable
security definer
set search_path = pg_catalog, pg_temp
as $$
  select
    actor.id,
    actor.display_name,
    case
      when viewer.user_id = actor.id or viewer.role = 'owner' or viewer.group_role = 'group_admin'
        then actor.email::text
      else ''
    end,
    membership.group_role,
    membership.role = 'owner',
    membership.id,
    membership.joined_at,
    membership.updated_at
  from app.workspace_members as viewer
  join app.users as current_actor on current_actor.id = viewer.user_id
  join app.workspaces as workspace on workspace.id = viewer.workspace_id
  join app.workspace_members as membership on membership.workspace_id = workspace.id
  join app.users as actor on actor.id = membership.user_id
  where viewer.workspace_id = target_workspace_id
    and viewer.user_id = (select app.current_user_id())
    and viewer.deleted_at is null
    and current_actor.deleted_at is null
    and workspace.kind = 'shared'
    and workspace.deleted_at is null
    and membership.deleted_at is null
    and actor.deleted_at is null
$$;

revoke all on function app.list_shared_workspace_participants(uuid) from public;
grant execute on function app.list_shared_workspace_participants(uuid) to authenticated;
