-- Commit the attempt before SMTP. Existing confirmed replies keep their
-- original fields and remain immutable. Only the owner may reserve a reply.
alter table app.feedback add column delivery jsonb;
alter table app.feedback add constraint feedback_one_delivery
  check (delivery is null or (reply is null and jsonb_typeof(delivery) = 'object'));
grant update (delivery) on app.feedback to authenticated;
alter policy feedback_answer on app.feedback
  with check ((select app.current_user_app_role()) = 'owner');
