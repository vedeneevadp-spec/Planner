-- Поиск следующего экземпляра по исходной задаче после переноса даты.
create index tasks_occurrence_source_idx
  on app.tasks ((metadata #>> '{taskOccurrence,sourceId}'))
  where deleted_at is null and metadata #>> '{taskOccurrence,sourceId}' is not null;
