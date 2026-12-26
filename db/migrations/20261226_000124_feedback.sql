-- Обращение относится к аккаунту, а не к выбранному пространству.
create table app.feedback (
  number integer generated always as identity primary key,
  user_id uuid not null references app.users(id) on delete cascade,
  mutation_id uuid not null,
  category text not null check (category in ('error', 'idea', 'question')),
  message text not null check (length(btrim(message)) between 1 and 2000),
  diagnostics jsonb check (diagnostics is null or category = 'error'),
  created_at timestamptz not null default now(),
  reply text check (length(btrim(reply)) between 1 and 4000),
  replied_at timestamptz,
  check ((reply is null) = (replied_at is null)),
  unique (user_id, mutation_id)
);

alter table app.feedback enable row level security;
revoke all on app.feedback from public, authenticated;
grant select, insert (user_id, mutation_id, category, message, diagnostics),
  update (reply, replied_at) on app.feedback to authenticated;
grant usage, select on sequence app.feedback_number_seq to authenticated;

create policy feedback_submit on app.feedback for insert to authenticated
  with check (user_id = (select app.current_user_id()));
create policy feedback_read on app.feedback for select to authenticated
  using (user_id = (select app.current_user_id())
    or (select app.current_user_app_role()) = 'owner');
create policy feedback_answer on app.feedback for update to authenticated
  using ((select app.current_user_app_role()) = 'owner' and reply is null)
  with check ((select app.current_user_app_role()) = 'owner' and reply is not null);

create policy planner_backup_select_all on app.feedback
  for select to public using (session_user = 'planner_backup');
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'planner_backup') then
    grant select on app.feedback to planner_backup;
    grant select on sequence app.feedback_number_seq to planner_backup;
  end if;
end;
$$;
