-- The backup login reads via planner_backup_select_all. It must not need
-- EXECUTE on app.current_user_id() or app.workspace_is_accessible().
alter policy pending_copy_owner on app.pending_task_copy_sync to authenticated;
