import {
  generateUuidV7,
  getCurrentInstantMs,
  taskStatusSchema,
  toIsoUtc,
} from '@planner/contracts'
import { type Kysely, sql, type Transaction } from 'kysely'

import { HttpError } from '../../bootstrap/http-error.js'
import {
  withOptionalRls,
  withWriteTransaction,
} from '../../infrastructure/db/rls.js'
import type {
  AppTaskCompletionType,
  DatabaseSchema,
} from '../../infrastructure/db/schema.js'
import {
  TaskIdConflictError,
  TaskNotFoundError,
  TaskVersionConflictError,
} from './task.errors.js'
import type {
  CloseTaskChainCommand,
  CompleteRecurringTaskCommand,
  CopyTaskToPersonalCommand,
  CreateTaskCommand,
  CreateTaskNextStageCommand,
  DeleteTaskCommand,
  DetachTaskChainCommand,
  LinkedStatusOptions,
  MoveTaskToPersonalCommand,
  StoredTaskRecord,
  TaskCursorPageQuery,
  TaskCursorPageResult,
  TaskEventFilters,
  TaskEventListResult,
  TaskListFilters,
  TaskListPageResult,
  TaskNextStageResult,
  TaskReadContext,
  UndoTaskNextStageCommand,
  UndoTaskNextStageResult,
  UpdateChecklistCommand,
  UpdateTaskCommand,
  UpdateTaskScheduleCommand,
  UpdateTaskStatusCommand,
} from './task.model.js'
import { buildLinkedOccurrence } from './task.recurrence.js'
import type { TaskRepository } from './task.repository.js'
import {
  syncTaskReminder,
  writeTaskMutationArtifacts,
} from './task.repository.postgres.artifacts.js'
import {
  buildTaskMetadata,
  mapTaskEventRecord,
  mapTaskRecord,
  mapTaskRecordFromListRow,
  serializeTimestamp,
} from './task.repository.postgres.mapper.js'
import {
  buildScheduleUpdateMetadataValue,
  insertPrimaryTimeBlock,
  shouldUsePoolerWriteFallback,
  withTaskUpdateReceipt,
  withTaskWriteTransaction,
} from './task.repository.postgres.mutations.js'
import { PostgresTaskPoolerWriteFallback } from './task.repository.postgres.pooler.js'
import {
  loadAssigneeDisplayName,
  loadCurrentTask,
  loadPrimaryTimeBlock,
  loadProjectTitle,
  loadTaskRowsCursorWithPrimaryTimeBlock,
  loadTaskRowsPageWithPrimaryTimeBlock,
  loadTaskRowsWithPrimaryTimeBlock,
  loadUserDisplayName,
  resolveTaskAssignee,
  resolveTaskAssigneeInExecutor,
  resolveTaskProject,
  resolveTaskProjectInExecutor,
} from './task.repository.postgres.queries.js'
import type { TaskRow } from './task.repository.postgres.types.js'
import {
  buildDefaultEndTime,
  buildTaskTimeFields,
  buildTimestampFromDateAndTime,
  isActiveTaskStatus,
  normalizeTaskInput,
  normalizeTaskSchedule,
  sortStoredTasks,
} from './task.shared.js'

type CopyVersion = { id: string; version: number }
type PendingStageUndo = { restoredIds: string[]; stageId: string }

export class PostgresTaskRepository implements TaskRepository {
  private readonly poolerWriteFallback: PostgresTaskPoolerWriteFallback

  constructor(private readonly db: Kysely<DatabaseSchema>) {
    this.poolerWriteFallback = new PostgresTaskPoolerWriteFallback(db)
  }

  async syncLinkedCopies(context: TaskReadContext) {
    const { auth, actorUserId, workspaceId } = context
    if (
      !auth ||
      auth.integrationIssuedAt ||
      !actorUserId ||
      context.workspaceKind !== 'personal' ||
      context.role !== 'owner'
    )
      return
    const epoch = auth.writeEpochs?.[workspaceId] ?? '0'
    await withWriteTransaction(
      this.db,
      auth,
      async (trx) => {
        // The reference is consumed atomically with the private task, its
        // successor, reminder and events. Never lend the sender the owner's RLS.
        const pending = await sql<{
          copy_id: string
          copy_version: string
          first_event_id: string | null
          event_id: string | null
        }>`
        delete from app.pending_task_copy_sync
        where owner_id=${actorUserId}::uuid and workspace_id=${workspaceId}::uuid
          and epoch<=${epoch}::bigint
          and app.read_workspace_write_epoch(${actorUserId}::uuid,${workspaceId}::uuid)=${epoch}
        returning copy_id, copy_version, first_event_id, case when epoch=${epoch}::bigint then event_id end as event_id
      `.execute(trx)
        const deferred: PendingStageUndo[] = []
        const actorDisplayName = pending.rows.length
          ? await loadUserDisplayName(trx, workspaceId, actorUserId)
          : null
        const owner = {
          ...context,
          actorUserId,
          actorDisplayName: actorDisplayName ?? '',
        }
        for (const entry of pending.rows) {
          if (!entry.event_id) continue
          await this.syncCopyHistory(
            trx,
            owner,
            {
              id: entry.copy_id,
              version: Number(entry.copy_version),
            },
            Number(entry.first_event_id ?? entry.event_id),
            Number(entry.event_id),
            deferred,
          )
        }
        // A later period may have its own pending events. Only after replay
        // does version 1 mean that the stage's successor is really untouched.
        for (const undo of deferred) {
          await this.removeStageOccurrences(
            trx,
            undo.restoredIds,
            undo.stageId,
            actorUserId,
          )
        }
        // RLS must positively identify a deleted shared source. Revocation
        // and a stale workspace epoch must never detach a personal copy.
        const detached = await sql<{ id: string; version: string }>`
          update app.tasks as c set parent_task_id=null,
            metadata=c.metadata-'taskLinkedTask'-'taskSourceWorkspace',updated_by=${actorUserId}::uuid
          from app.tasks parent
          where c.workspace_id=${workspaceId}::uuid and c.deleted_at is null
            and c.parent_task_id=parent.id and parent.deleted_at is not null
            and c.metadata #>> '{taskLinkedTask,id}'=parent.id::text
            and parent.workspace_id<>c.workspace_id
            and app.read_workspace_write_epoch(${actorUserId}::uuid,${workspaceId}::uuid)=${epoch}
            and not exists(select 1 from app.pending_task_copy_sync p where p.copy_id=c.id)
          returning c.id,c.version
        `.execute(trx)
        for (const copy of detached.rows) {
          await writeTaskMutationArtifacts(trx, {
            actorUserId,
            workspaceId,
            taskId: copy.id,
            eventType: 'task.updated',
            payload: { version: Number(copy.version) },
          })
        }
      },
      actorUserId,
    )
  }

  // The next shared occurrence can be complete before its personal copy
  // even exists. Walk only links created in this sync, under the copy owner's
  // RLS, stopping at a checklist gap, a different period or a newer edit.
  private async syncCopyHistory(
    trx: Transaction<DatabaseSchema>,
    owner: UpdateTaskStatusCommand['context'],
    initial: CopyVersion,
    firstEvent: number,
    lastEvent: number,
    deferred: PendingStageUndo[],
  ) {
    let copy: CopyVersion | undefined = initial
    const seen = new Set<string>()
    while (copy && !seen.has(copy.id)) {
      seen.add(copy.id)
      const row = await trx
        .selectFrom('app.tasks')
        .select('parent_task_id')
        .where('id', '=', copy.id)
        .where('version', '=', copy.version)
        .where('workspace_id', '=', owner.workspaceId)
        .where('deleted_at', 'is', null)
        .forUpdate()
        .executeTakeFirst()
      if (!row?.parent_task_id) return
      // A soft-deleted period still carries the completion history of the
      // surviving series. Use it under owner RLS before detaching the copy.
      const root = await trx
        .selectFrom('app.tasks')
        .selectAll()
        .where('id', '=', row.parent_task_id)
        .where('parent_task_id', 'is', null)
        .executeTakeFirst()
      if (!root) return
      const events = await trx
        .selectFrom('app.task_events')
        .select(['id', 'payload', 'occurred_at'])
        .where('task_id', '=', root.id)
        .where('workspace_id', '=', root.workspace_id)
        .where(
          sql<boolean>`(event_type = 'task.status_changed' or (event_type = 'task.updated' and payload ? 'undoStageId'))`,
        )
        .$if(copy.id === initial.id, (q) =>
          // The trigger queues only changes by other members. If the owner
          // returned the shared task before reading their copy, include that
          // transition without reaching into another member's next batch.
          q
            .where('id', '>=', firstEvent)
            .where((eb) =>
              eb.or([
                eb('id', '<=', lastEvent),
                eb('actor_user_id', '=', owner.actorUserId),
              ]),
            ),
        )
        .orderBy('id', 'asc')
        .execute()
      const latest = events.at(-1)
      if (
        !latest ||
        (copy.id === initial.id &&
          !events.some((event) => Number(event.id) === lastEvent)) ||
        latest.payload.status !== root.status
      )
        return
      let next: CopyVersion | undefined
      for (const event of events) {
        const { linkedStageId, undoStageId, completionZone, completedAt } =
          event.payload
        const status = taskStatusSchema.parse(event.payload.status)
        const result = await this.propagateLinkedTaskStatus(
          trx,
          {
            context: {
              ...owner,
              clientTimeZone:
                typeof completionZone === 'string'
                  ? completionZone
                  : owner.clientTimeZone,
            },
            status,
            taskId: root.id,
            completedAt:
              status !== 'done'
                ? undefined
                : event === latest && root.completed_at
                  ? serializeTimestamp(root.completed_at)
                  : typeof completedAt === 'string'
                    ? completedAt
                    : serializeTimestamp(event.occurred_at),
          },
          root,
          {
            ...(typeof linkedStageId === 'string'
              ? { stageId: linkedStageId }
              : {}),
            ...(typeof undoStageId === 'string' ? { undoStageId } : {}),
          },
          copy,
        )
        if (result.changed.includes(copy.id)) copy.version++
        if (result.successor) next = result.successor
        if (typeof undoStageId === 'string') {
          // A later archive or restart does not replace the successor. Replay
          // its own history before deciding whether it was untouched. A new
          // completion, however, must be able to generate its own occurrence.
          if (
            !events.some(
              (later) =>
                Number(later.id) > Number(event.id) &&
                later.payload.status === 'done',
            )
          ) {
            deferred.push({ restoredIds: result.changed, stageId: undoStageId })
            continue
          }
          await this.removeStageOccurrences(
            trx,
            result.changed,
            undoStageId,
            owner.actorUserId,
          )
          next = undefined
        }
      }
      copy = next
    }
  }

  async listByWorkspace(
    context: TaskReadContext,
    filters?: TaskListFilters,
  ): Promise<StoredTaskRecord[]> {
    const taskRows = await withOptionalRls(
      this.db,
      context.auth,
      (executor) =>
        loadTaskRowsWithPrimaryTimeBlock(
          executor,
          context.workspaceId,
          filters,
        ),
      context.actorUserId,
    )
    const taskRecords = taskRows.map((taskRow) =>
      mapTaskRecordFromListRow(taskRow),
    )

    return sortStoredTasks(
      filters?.project
        ? taskRecords.filter((task) => task.project === filters.project)
        : taskRecords,
    )
  }

  async listPageByWorkspace(
    context: TaskReadContext,
    filters: TaskListFilters = {},
  ): Promise<TaskListPageResult> {
    const offset = filters.offset ?? 0
    const limit = filters.limit ?? 100

    const taskRows = await withOptionalRls(
      this.db,
      context.auth,
      (executor) =>
        loadTaskRowsPageWithPrimaryTimeBlock(executor, context.workspaceId, {
          ...filters,
          limit: limit + 1,
          offset,
        }),
      context.actorUserId,
    )
    const hasMore = taskRows.length > limit
    const items = taskRows
      .slice(0, limit)
      .map((taskRow) => mapTaskRecordFromListRow(taskRow))

    return {
      hasMore,
      items: sortStoredTasks(items),
      limit,
      nextOffset: hasMore ? offset + items.length : null,
      offset,
    }
  }

  async listCursorPageByWorkspace(
    context: TaskReadContext,
    query: TaskCursorPageQuery,
  ): Promise<TaskCursorPageResult> {
    const result = await withOptionalRls(
      this.db,
      context.auth,
      (executor) =>
        loadTaskRowsCursorWithPrimaryTimeBlock(
          executor,
          context.workspaceId,
          query,
        ),
      context.actorUserId,
    )
    const hasMore = result.rows.length > query.limit
    const items = result.rows
      .slice(0, query.limit)
      .map((taskRow) => mapTaskRecordFromListRow(taskRow))

    return {
      hasMore,
      items,
      totalCount: result.totalCount,
    }
  }

  async findById(
    context: TaskReadContext,
    taskId: string,
    updateReceipt?: string,
  ): Promise<StoredTaskRecord | null> {
    const taskRows = await withOptionalRls(
      this.db,
      context.auth,
      async (executor) => {
        const taskRow = await executor
          .selectFrom('app.tasks')
          .selectAll()
          .where('id', '=', taskId)
          .where('workspace_id', '=', context.workspaceId)
          .where('deleted_at', 'is', null)
          .executeTakeFirst()

        if (
          !taskRow ||
          (updateReceipt !== undefined &&
            taskRow.metadata.taskUpdateReceipt !== updateReceipt)
        ) {
          return null
        }

        const [
          timeBlock,
          projectTitle,
          assigneeDisplayName,
          authorDisplayName,
        ] = await Promise.all([
          loadPrimaryTimeBlock(executor, context.workspaceId, taskId),
          loadProjectTitle(executor, context.workspaceId, taskRow.project_id),
          loadAssigneeDisplayName(executor, taskRow),
          loadUserDisplayName(
            executor,
            taskRow.workspace_id,
            taskRow.created_by,
          ),
        ])

        return mapTaskRecord(
          taskRow,
          timeBlock,
          projectTitle,
          assigneeDisplayName,
          authorDisplayName,
        )
      },
      context.actorUserId,
    )

    return taskRows
  }

  async getDeletedTaskKind(
    context: TaskReadContext,
    taskId: string,
  ): Promise<'task' | 'stage' | null> {
    const task = await withOptionalRls(
      this.db,
      context.auth,
      (executor) =>
        executor
          .selectFrom('app.tasks')
          .select('previous_task_id')
          .where('workspace_id', '=', context.workspaceId)
          .where('id', '=', taskId)
          .where('deleted_at', 'is not', null)
          .executeTakeFirst(),
      context.actorUserId,
    )
    if (!task) return null
    return task.previous_task_id ? 'stage' : 'task'
  }

  async listEventsByWorkspace(
    context: TaskReadContext,
    filters: TaskEventFilters = {},
  ): Promise<TaskEventListResult> {
    const afterEventId = filters.afterEventId ?? 0
    const limit = filters.limit ?? 500
    const eventRows = await withOptionalRls(
      this.db,
      context.auth,
      (executor) =>
        executor
          .selectFrom('app.task_events')
          .selectAll()
          .where('workspace_id', '=', context.workspaceId)
          .where('id', '>', afterEventId)
          .$if(!!filters.taskId, (query) =>
            query.where('task_id', '=', filters.taskId!),
          )
          .orderBy('id', 'asc')
          .limit(limit)
          .execute(),
      context.actorUserId,
    )
    const events = eventRows.map((eventRow) => mapTaskEventRecord(eventRow))
    const nextEventId = events.at(-1)?.id ?? afterEventId

    return {
      events,
      nextEventId,
    }
  }

  async getLatestEventIdByWorkspace(context: TaskReadContext): Promise<number> {
    const row = await withOptionalRls(
      this.db,
      context.auth,
      (executor) =>
        executor
          .selectFrom('app.task_events')
          .select('id')
          .where('workspace_id', '=', context.workspaceId)
          .orderBy('id', 'desc')
          .limit(1)
          .executeTakeFirst(),
      context.actorUserId,
    )

    return row?.id ?? 0
  }

  async create(command: CreateTaskCommand): Promise<StoredTaskRecord> {
    const normalizedInput = normalizeTaskInput(command.input)
    const normalizedSchedule = normalizeTaskSchedule(command.input)
    const sphereProjectId =
      normalizedInput.projectId ?? normalizedInput.sphereId
    const project = await resolveTaskProject(
      this.db,
      command.context,
      sphereProjectId,
    )
    const assignee = await resolveTaskAssignee(
      this.db,
      command.context,
      normalizedInput.assigneeUserId,
    )
    const metadata = buildTaskMetadata(
      project ? '' : normalizedInput.project,
      normalizedInput,
    )
    const taskId = normalizedInput.id ?? generateUuidV7()
    const timeFields = buildTaskTimeFields({
      plannerTimeZone:
        normalizedInput.reminderTimeZone ?? command.context.clientTimeZone,
      recurrence: normalizedInput.recurrence,
      schedule: normalizedSchedule,
    })
    const startsAt =
      normalizedSchedule.plannedDate && normalizedSchedule.plannedStartTime
        ? buildTimestampFromDateAndTime(
            normalizedSchedule.plannedDate,
            normalizedSchedule.plannedStartTime,
            timeFields.timeZone ?? undefined,
          )
        : null
    const endsAt =
      normalizedSchedule.plannedDate && normalizedSchedule.plannedStartTime
        ? buildTimestampFromDateAndTime(
            normalizedSchedule.plannedDate,
            normalizedSchedule.plannedEndTime ??
              buildDefaultEndTime(normalizedSchedule.plannedStartTime),
            timeFields.timeZone ?? undefined,
          )
        : null

    if (shouldUsePoolerWriteFallback(command.context.auth)) {
      return this.poolerWriteFallback.create(command, {
        endsAt,
        metadata,
        assigneeUserId: assignee?.id ?? null,
        normalizedInput,
        normalizedSchedule,
        projectId: project?.id ?? null,
        reminderTimeZone: normalizedInput.reminderTimeZone,
        startsAt,
        timeFields,
        taskId,
      })
    }

    return withWriteTransaction(
      this.db,
      command.context.auth,
      async (trx) => {
        const insertedTask = await trx
          .insertInto('app.tasks')
          .values({
            created_by: command.context.actorUserId,
            deleted_at: null,
            description: normalizedInput.note,
            due_at: null,
            due_on: normalizedInput.dueDate,
            assignee_user_id: assignee?.id ?? null,
            id: taskId,
            local_date: timeFields.localDate,
            local_time: timeFields.localTime,
            metadata,
            planned_on: normalizedSchedule.plannedDate,
            priority: 2,
            project_id: project?.id ?? null,
            resource: normalizedInput.resource,
            sphere_id: project?.id ?? null,
            sort_key: '',
            starts_at_utc: timeFields.startsAtUtc,
            status: 'todo',
            time_kind: timeFields.timeKind,
            time_zone: timeFields.timeZone,
            time_zone_inferred: timeFields.timeZoneInferred,
            recurrence_rule: timeFields.recurrenceRule,
            recurrence_start_date: timeFields.recurrenceStartDate,
            recurrence_time_zone: timeFields.recurrenceTimeZone,
            title: normalizedInput.title,
            updated_by: command.context.actorUserId,
            workspace_id: command.context.workspaceId,
          })
          .onConflict((conflict) => conflict.column('id').doNothing())
          .returningAll()
          .executeTakeFirst()

        const task = insertedTask
          ? insertedTask
          : await trx
              .selectFrom('app.tasks')
              .selectAll()
              .where('id', '=', taskId)
              .where('workspace_id', '=', command.context.workspaceId)
              .where('deleted_at', 'is', null)
              .executeTakeFirst()

        if (!task) {
          throw new TaskIdConflictError()
        }

        const timeBlock = insertedTask
          ? await insertPrimaryTimeBlock(trx, {
              actorUserId: command.context.actorUserId,
              endsAt,
              startsAt,
              taskId: task.id,
              timeZone: timeFields.timeZone,
              workspaceId: command.context.workspaceId,
            })
          : await loadPrimaryTimeBlock(
              trx,
              command.context.workspaceId,
              task.id,
            )
        const projectTitle = await loadProjectTitle(
          trx,
          command.context.workspaceId,
          task.project_id,
        )
        const assigneeDisplayName = await loadAssigneeDisplayName(trx, task)
        const authorDisplayName =
          task.created_by === command.context.actorUserId
            ? command.context.actorDisplayName
            : await loadUserDisplayName(trx, task.workspace_id, task.created_by)
        const record = mapTaskRecord(
          task,
          timeBlock,
          projectTitle,
          assigneeDisplayName,
          authorDisplayName,
        )

        if (insertedTask) {
          await syncTaskReminder(trx, {
            isActive: true,
            plannedDate: record.plannedDate,
            plannedStartTime: record.plannedStartTime,
            remindBeforeStart: record.remindBeforeStart === true,
            reminderOffsets: record.reminderOffsets ?? [],
            reminderTimeZone: normalizedInput.reminderTimeZone,
            taskId: task.id,
            userId: task.created_by ?? command.context.actorUserId,
            workspaceId: command.context.workspaceId,
          })
          await writeTaskMutationArtifacts(trx, {
            actorUserId: command.context.actorUserId,
            eventType: 'task.created',
            payload: {
              origin: 'manual',
              task: record,
            },
            taskId: task.id,
            workspaceId: command.context.workspaceId,
          })
        }

        return record
      },
      command.context.actorUserId,
    )
  }

  async completeRecurring(
    command: CompleteRecurringTaskCommand,
  ): Promise<StoredTaskRecord> {
    return withTaskWriteTransaction(
      this.db,
      command,
      'all-copies',
      async (trx) => {
        const currentTask = await trx
          .selectFrom('app.tasks')
          .selectAll()
          .where('id', '=', command.taskId)
          .where('workspace_id', '=', command.context.workspaceId)
          .where('deleted_at', 'is', null)
          .forUpdate()
          .executeTakeFirst()

        if (!currentTask) {
          throw new TaskNotFoundError(command.taskId)
        }

        const alreadyCompleted = currentTask.status === 'done'

        if (
          command.expectedVersion !== undefined &&
          Number(currentTask.version) !== command.expectedVersion
        ) {
          throw new TaskVersionConflictError(
            command.taskId,
            command.expectedVersion,
            Number(currentTask.version),
          )
        }

        const completedAt =
          command.completedAt ?? toIsoUtc(getCurrentInstantMs())
        const completedTask = alreadyCompleted
          ? currentTask
          : await trx
              .updateTable('app.tasks')
              .set({
                completion_type: 'completed',
                completed_at: completedAt,
                status: 'done',
                metadata: withTaskUpdateReceipt(command.updateReceipt),
                updated_by: command.context.actorUserId,
              })
              .where('id', '=', command.taskId)
              .where('workspace_id', '=', command.context.workspaceId)
              .where('deleted_at', 'is', null)
              .returningAll()
              .executeTakeFirstOrThrow()
        const currentTimeBlock = await loadPrimaryTimeBlock(
          trx,
          command.context.workspaceId,
          command.taskId,
        )
        const currentProjectTitle = await loadProjectTitle(
          trx,
          command.context.workspaceId,
          completedTask.project_id,
        )
        const currentAssigneeDisplayName = await loadAssigneeDisplayName(
          trx,
          completedTask,
        )
        const currentAuthorDisplayName = await loadUserDisplayName(
          trx,
          completedTask.workspace_id,
          completedTask.created_by,
        )
        const completedRecord = mapTaskRecord(
          completedTask,
          currentTimeBlock,
          currentProjectTitle,
          currentAssigneeDisplayName,
          currentAuthorDisplayName,
        )

        if (!alreadyCompleted) {
          await syncTaskReminder(trx, {
            isActive: false,
            plannedDate: completedRecord.plannedDate,
            plannedStartTime: completedRecord.plannedStartTime,
            remindBeforeStart: completedRecord.remindBeforeStart === true,
            reminderOffsets: completedRecord.reminderOffsets ?? [],
            reminderTimeZone: undefined,
            taskId: completedRecord.id,
            userId: completedTask.created_by ?? command.context.actorUserId,
            workspaceId: command.context.workspaceId,
          })
          await writeTaskMutationArtifacts(trx, {
            actorUserId: command.context.actorUserId,
            eventType: 'task.status_changed',
            payload: {
              completedAt,
              status: completedRecord.status,
              version: completedRecord.version,
              completionZone: command.context.clientTimeZone ?? null,
            },
            taskId: completedRecord.id,
            workspaceId: command.context.workspaceId,
          })
          await this.propagateLinkedTaskStatus(
            trx,
            {
              context: command.context,
              completedAt,
              taskId: command.taskId,
              status: 'done',
            },
            completedTask,
            { recurrence: command },
          )
        }
        return completedRecord
      },
    )
  }

  private async ensureNextOccurrence(
    trx: Transaction<DatabaseSchema>,
    command: CompleteRecurringTaskCommand,
    source: TaskRow,
    stageId?: string,
    replayHistory = false,
  ) {
    await sql`
      select pg_advisory_xact_lock(
        hashtextextended(
          ${`${command.context.workspaceId}:${command.recurrenceSeriesId}:${command.nextPlannedDate}`},
          0
        )
      )
    `.execute(trx)

    // The date may change on another device. Keep the predecessor link across
    // edits and retain the original date check for existing series.
    const existingNextTask = await trx
      .selectFrom('app.tasks')
      .select('id')
      .where('workspace_id', '=', command.context.workspaceId)
      .where('deleted_at', 'is', null)
      .where((eb) =>
        eb.or([
          // Before taskOccurrence, completion and generation were logged in
          // the same transaction. now() is stable for that transaction, even
          // if the successor was subsequently moved to another day.
          sql<boolean>`metadata->'taskOccurrence' is null and id in (
            select created.task_id
            from app.task_events finished
            join app.task_events created
              on created.workspace_id = finished.workspace_id
             and created.occurred_at = finished.occurred_at
             and created.actor_user_id is not distinct from finished.actor_user_id
             and created.id > finished.id
            where finished.workspace_id = ${command.context.workspaceId}
              and finished.task_id = ${command.taskId}
              and finished.event_type = 'task.status_changed'
              and finished.payload->>'status' = 'done'
              and created.event_type = 'task.created'
              and created.payload->>'origin' = 'recurrence'
              and coalesce(created.payload #>> '{task,recurrence,seriesId}',
                           created.payload #>> '{task,routine,seriesId}') = ${command.recurrenceSeriesId}
          )`,
          eb.and([
            eb(
              sql<string>`metadata #>> '{taskOccurrence,sourceId}'`,
              '=',
              command.taskId,
            ),
            eb(
              sql<string>`metadata #>> '{taskOccurrence,seriesId}'`,
              '=',
              command.recurrenceSeriesId,
            ),
          ]),
          eb.and([
            eb('planned_on', '=', command.nextPlannedDate),
            eb(
              sql<string>`coalesce(nullif(metadata #>> '{taskRecurrence,seriesId}', ''), nullif(metadata #>> '{taskRoutine,seriesId}', ''))`,
              '=',
              command.recurrenceSeriesId,
            ),
          ]),
        ]),
      )
      .executeTakeFirst()
    if (existingNextTask) return
    const normalizedInput = normalizeTaskInput(command.nextTaskInput)
    const normalizedSchedule = normalizeTaskSchedule(command.nextTaskInput)
    const sphereProjectId =
      normalizedInput.projectId ?? normalizedInput.sphereId
    const nextTaskId = normalizedInput.id ?? generateUuidV7()
    const timeFields = buildTaskTimeFields({
      plannerTimeZone:
        normalizedInput.reminderTimeZone ?? command.context.clientTimeZone,
      recurrence: normalizedInput.recurrence,
      schedule: normalizedSchedule,
    })
    const startsAt =
      normalizedSchedule.plannedDate && normalizedSchedule.plannedStartTime
        ? buildTimestampFromDateAndTime(
            normalizedSchedule.plannedDate,
            normalizedSchedule.plannedStartTime,
            timeFields.timeZone ?? undefined,
          )
        : null
    const endsAt =
      normalizedSchedule.plannedDate && normalizedSchedule.plannedStartTime
        ? buildTimestampFromDateAndTime(
            normalizedSchedule.plannedDate,
            normalizedSchedule.plannedEndTime ??
              buildDefaultEndTime(normalizedSchedule.plannedStartTime),
            timeFields.timeZone ?? undefined,
          )
        : null

    const project = await resolveTaskProjectInExecutor(
      trx,
      command.context,
      sphereProjectId,
    )
    const assignee = await resolveTaskAssigneeInExecutor(
      trx,
      command.context,
      normalizedInput.assigneeUserId,
    )
    const parent = source.parent_task_id
      ? await this.findSuccessor(
          trx,
          source.parent_task_id,
          command,
          replayHistory,
        )
      : undefined
    const metadata = buildTaskMetadata(
      project ? '' : normalizedInput.project,
      normalizedInput,
    )
    if (parent) {
      metadata.taskLinkedTask = {
        id: parent.id,
        workspaceId: parent.workspace_id,
      }
      if (source.metadata.taskSourceWorkspace)
        metadata.taskSourceWorkspace = source.metadata.taskSourceWorkspace
    }
    metadata.taskOccurrence = {
      sourceId: command.taskId,
      seriesId: command.recurrenceSeriesId,
      period: command.nextPlannedDate,
      ...(stageId ? { stageId } : {}),
    }
    const insertedTask = await trx
      .insertInto('app.tasks')
      .values({
        assignee_user_id: assignee?.id ?? null,
        created_by: command.context.actorUserId,
        deleted_at: null,
        description: normalizedInput.note,
        due_at: null,
        due_on: normalizedInput.dueDate,
        id: nextTaskId,
        parent_task_id: parent?.id ?? null,
        local_date: timeFields.localDate,
        local_time: timeFields.localTime,
        metadata,
        planned_on: normalizedSchedule.plannedDate,
        priority: 2,
        project_id: project?.id ?? null,
        resource: normalizedInput.resource,
        sphere_id: project?.id ?? null,
        sort_key: '',
        starts_at_utc: timeFields.startsAtUtc,
        status: 'todo',
        time_kind: timeFields.timeKind,
        time_zone: timeFields.timeZone,
        time_zone_inferred: timeFields.timeZoneInferred,
        recurrence_rule: timeFields.recurrenceRule,
        recurrence_start_date: timeFields.recurrenceStartDate,
        recurrence_time_zone: timeFields.recurrenceTimeZone,
        title: normalizedInput.title,
        updated_by: command.context.actorUserId,
        workspace_id: command.context.workspaceId,
      })
      .onConflict((conflict) => conflict.column('id').doNothing())
      .returningAll()
      .executeTakeFirst()

    if (!insertedTask) {
      throw new Error('Failed to create recurring task occurrence.')
    }

    const nextTimeBlock = await insertPrimaryTimeBlock(trx, {
      actorUserId: command.context.actorUserId,
      endsAt,
      startsAt,
      taskId: insertedTask.id,
      timeZone: timeFields.timeZone,
      workspaceId: command.context.workspaceId,
    })
    const nextRecord = mapTaskRecord(
      insertedTask,
      nextTimeBlock,
      project?.title ?? null,
      assignee?.displayName ?? null,
      command.context.actorDisplayName,
    )

    await syncTaskReminder(trx, {
      isActive: true,
      plannedDate: nextRecord.plannedDate,
      plannedStartTime: nextRecord.plannedStartTime,
      remindBeforeStart: nextRecord.remindBeforeStart === true,
      reminderOffsets: nextRecord.reminderOffsets ?? [],
      reminderTimeZone: normalizedInput.reminderTimeZone,
      taskId: insertedTask.id,
      userId: insertedTask.created_by ?? command.context.actorUserId,
      workspaceId: command.context.workspaceId,
    })
    await writeTaskMutationArtifacts(trx, {
      actorUserId: command.context.actorUserId,
      eventType: 'task.created',
      payload: { origin: 'recurrence', task: nextRecord },
      taskId: insertedTask.id,
      workspaceId: command.context.workspaceId,
    })
    return parent
      ? { id: insertedTask.id, version: Number(insertedTask.version) }
      : undefined
  }

  async createNextStage(
    command: CreateTaskNextStageCommand,
  ): Promise<TaskNextStageResult> {
    const now = toIsoUtc(getCurrentInstantMs())
    const nextTaskId = command.input.nextTaskId ?? generateUuidV7()

    return withTaskWriteTransaction(
      this.db,
      command,
      'all-copies',
      async (trx) => {
        const sourceTaskRow = await trx
          .selectFrom('app.tasks')
          .selectAll()
          .where('id', '=', command.taskId)
          .where('workspace_id', '=', command.context.workspaceId)
          .where('deleted_at', 'is', null)
          .forUpdate()
          .executeTakeFirst()

        if (!sourceTaskRow) {
          throw new TaskNotFoundError(command.taskId)
        }

        if (
          command.input.expectedVersion !== undefined &&
          Number(sourceTaskRow.version) !== command.input.expectedVersion
        ) {
          throw new TaskVersionConflictError(
            command.taskId,
            command.input.expectedVersion,
            Number(sourceTaskRow.version),
          )
        }

        const [sourceTimeBlock, sourceProjectTitle, assigneeDisplayName] =
          await Promise.all([
            loadPrimaryTimeBlock(
              trx,
              command.context.workspaceId,
              sourceTaskRow.id,
            ),
            loadProjectTitle(
              trx,
              command.context.workspaceId,
              sourceTaskRow.project_id,
            ),
            loadAssigneeDisplayName(trx, sourceTaskRow),
          ])
        const sourceRecord = mapTaskRecord(
          sourceTaskRow,
          sourceTimeBlock,
          sourceProjectTitle,
          assigneeDisplayName,
          await loadUserDisplayName(
            trx,
            sourceTaskRow.workspace_id,
            sourceTaskRow.created_by,
          ),
        )
        const chainId =
          sourceTaskRow.chain_id ?? command.input.chainId ?? generateUuidV7()
        const currentStageIndex = sourceTaskRow.stage_index ?? 1
        const currentStageType = sourceTaskRow.stage_type ?? 'task'

        if (!sourceTaskRow.chain_id) {
          await trx
            .insertInto('app.task_chains')
            .values({
              created_by: command.context.actorUserId,
              deleted_at: null,
              id: chainId,
              metadata: {},
              root_task_id: sourceTaskRow.id,
              status: 'active',
              title: sourceRecord.title,
              updated_by: command.context.actorUserId,
              workspace_id: command.context.workspaceId,
            })
            .executeTakeFirst()
        }

        // Разные исходные задачи могут одновременно продолжить одну цепочку.
        // Сначала блокируем цепочку, затем читаем уже выданные номера.
        let lastIndex = currentStageIndex
        if (sourceTaskRow.chain_id) {
          await trx
            .selectFrom('app.task_chains')
            .select('id')
            .where('id', '=', chainId)
            .where('workspace_id', '=', command.context.workspaceId)
            .forUpdate()
            .executeTakeFirstOrThrow()
          const last = await trx
            .selectFrom('app.tasks')
            .select(({ fn }) => fn.max('stage_index').as('last'))
            .where('chain_id', '=', chainId)
            .where('workspace_id', '=', command.context.workspaceId)
            .where('deleted_at', 'is', null)
            .executeTakeFirstOrThrow()
          lastIndex = Math.max(lastIndex, Number(last.last ?? 0))
        }

        const currentUpdate = command.input.completeCurrent
          ? {
              chain_id: chainId,
              completed_at: command.completedAt ?? now,
              completion_type: 'advanced' as const,
              previous_task_id: sourceTaskRow.previous_task_id,
              stage_index: currentStageIndex,
              stage_type: currentStageType,
              status: 'done' as const,
              updated_by: command.context.actorUserId,
            }
          : {
              chain_id: chainId,
              previous_task_id: sourceTaskRow.previous_task_id,
              stage_index: currentStageIndex,
              stage_type: currentStageType,
              updated_by: command.context.actorUserId,
            }
        let updateCurrentQuery = trx
          .updateTable('app.tasks')
          .set(currentUpdate)
          .where('id', '=', sourceTaskRow.id)
          .where('workspace_id', '=', command.context.workspaceId)
          .where('deleted_at', 'is', null)

        if (command.input.expectedVersion !== undefined) {
          updateCurrentQuery = updateCurrentQuery.where(
            'version',
            '=',
            command.input.expectedVersion,
          )
        }

        const updatedCurrentTask = await updateCurrentQuery
          .returningAll()
          .executeTakeFirst()

        if (!updatedCurrentTask) {
          const currentTask = await loadCurrentTask(trx, command)

          if (!currentTask) {
            throw new TaskNotFoundError(command.taskId)
          }

          if (
            command.input.expectedVersion !== undefined &&
            Number(currentTask.version) !== command.input.expectedVersion
          ) {
            throw new TaskVersionConflictError(
              command.taskId,
              command.input.expectedVersion,
              Number(currentTask.version),
            )
          }

          throw new Error(`Task "${command.taskId}" was not advanced.`)
        }

        const nextTaskMetadata = buildTaskMetadata(
          sourceProjectTitle ? '' : sourceRecord.project,
          {
            icon: sourceRecord.icon,
            importance: sourceRecord.importance,
            linkedTask: null,
            necessity: sourceRecord.necessity,
            recurrence: null,
            remindBeforeStart: undefined,
            reminderOffsets: undefined,
            requiresConfirmation: sourceRecord.requiresConfirmation,
            routine: null,
            sourceWorkspace: null,
            urgency: sourceRecord.urgency,
          },
        )
        const insertedNextTask = await trx
          .insertInto('app.tasks')
          .values({
            assignee_user_id: sourceTaskRow.assignee_user_id,
            chain_id: chainId,
            completed_at: null,
            completion_type: null,
            created_by: command.context.actorUserId,
            deleted_at: null,
            description:
              command.input.note !== undefined
                ? command.input.note.trim()
                : sourceRecord.note,
            due_at: null,
            due_on: null,
            id: nextTaskId,
            local_date: command.input.plannedDate ?? null,
            local_time: null,
            metadata: nextTaskMetadata,
            planned_on: command.input.plannedDate ?? null,
            previous_task_id: sourceTaskRow.id,
            priority: sourceTaskRow.priority,
            project_id: sourceTaskRow.project_id,
            recurrence_rule: null,
            recurrence_start_date: null,
            recurrence_time_zone: null,
            resource: sourceTaskRow.resource,
            sphere_id: sourceTaskRow.sphere_id,
            sort_key: '',
            starts_at_utc: null,
            stage_index: lastIndex + 1,
            stage_type: command.input.stageType ?? 'task',
            status: 'todo',
            time_kind: 'date_only',
            time_zone: null,
            time_zone_inferred: false,
            title: command.input.title?.trim() || sourceRecord.title,
            updated_by: command.context.actorUserId,
            workspace_id: command.context.workspaceId,
          })
          .onConflict((conflict) => conflict.column('id').doNothing())
          .returningAll()
          .executeTakeFirst()

        if (!insertedNextTask) {
          throw new TaskIdConflictError()
        }

        const currentTask = mapTaskRecord(
          updatedCurrentTask,
          sourceTimeBlock,
          sourceProjectTitle,
          assigneeDisplayName,
          sourceRecord.authorDisplayName,
        )
        const nextTask = mapTaskRecord(
          insertedNextTask,
          undefined,
          sourceProjectTitle,
          assigneeDisplayName,
          command.context.actorDisplayName,
        )

        await syncTaskReminder(trx, {
          isActive: isActiveTaskStatus(currentTask.status),
          plannedDate: currentTask.plannedDate,
          plannedStartTime: currentTask.plannedStartTime,
          remindBeforeStart: currentTask.remindBeforeStart === true,
          reminderOffsets: currentTask.reminderOffsets ?? [],
          reminderTimeZone: undefined,
          taskId: currentTask.id,
          userId: updatedCurrentTask.created_by ?? command.context.actorUserId,
          workspaceId: command.context.workspaceId,
        })
        await writeTaskMutationArtifacts(trx, {
          actorUserId: command.context.actorUserId,
          eventType: command.input.completeCurrent
            ? 'task.status_changed'
            : 'task.updated',
          payload: {
            chainId,
            ...(command.input.completeCurrent
              ? {
                  linkedStageId: nextTask.id,
                  completedAt: command.completedAt ?? now,
                  completionZone: command.context.clientTimeZone ?? null,
                }
              : {}),
            completionType: currentTask.completionType,
            stageIndex: currentTask.stageIndex,
            status: currentTask.status,
            version: currentTask.version,
          },
          taskId: currentTask.id,
          workspaceId: command.context.workspaceId,
        })
        await writeTaskMutationArtifacts(trx, {
          actorUserId: command.context.actorUserId,
          eventType: 'task.created',
          payload: {
            origin: 'next_stage',
            task: nextTask,
          },
          taskId: nextTask.id,
          workspaceId: command.context.workspaceId,
        })

        if (
          command.input.completeCurrent &&
          isActiveTaskStatus(sourceRecord.status)
        ) {
          await this.propagateLinkedTaskStatus(
            trx,
            {
              context: command.recurrence?.context ?? command.context,
              taskId: command.taskId,
              status: 'done',
              completedAt: command.completedAt ?? now,
            },
            updatedCurrentTask,
            { recurrence: command.recurrence, stageId: nextTask.id },
          )
        }
        return {
          currentTask,
          nextTask,
          undo: {
            createdTaskExpectedVersion: nextTask.version,
            createdTaskId: nextTask.id,
            previousChainId: sourceRecord.chainId ?? null,
            previousCompletionType: sourceRecord.completionType ?? null,
            previousCompletedAt: sourceRecord.completedAt,
            previousPreviousTaskId: sourceRecord.previousTaskId ?? null,
            previousStageIndex: sourceRecord.stageIndex ?? null,
            previousStageType: sourceRecord.stageType ?? null,
            previousStatus: sourceRecord.status,
            previousTaskExpectedVersion: currentTask.version,
          },
        }
      },
    )
  }

  async copyToPersonal(
    command: CopyTaskToPersonalCommand,
  ): Promise<StoredTaskRecord> {
    return withWriteTransaction(
      this.db,
      command.context.auth,
      async (trx) => {
        await this.assertTransferSourceVersion(trx, command)
        const record = await this.insertPersonalTaskFromSource(trx, command, {
          isLinkedCopy: true,
        })

        await writeTaskMutationArtifacts(trx, {
          actorUserId: command.context.actorUserId,
          eventType: 'task.created',
          payload: {
            task: record,
          },
          taskId: record.id,
          workspaceId: command.targetWorkspace.id,
        })

        return record
      },
      command.context.actorUserId,
    )
  }

  async closeChain(command: CloseTaskChainCommand): Promise<StoredTaskRecord> {
    return withTaskWriteTransaction(
      this.db,
      command,
      'recurring-copies',
      async (trx) => {
        const taskRow = await trx
          .selectFrom('app.tasks')
          .selectAll()
          .where('id', '=', command.taskId)
          .where('workspace_id', '=', command.context.workspaceId)
          .where('deleted_at', 'is', null)
          .executeTakeFirst()

        if (!taskRow) {
          throw new TaskNotFoundError(command.taskId)
        }

        if (
          command.expectedVersion !== undefined &&
          Number(taskRow.version) !== command.expectedVersion
        ) {
          throw new TaskVersionConflictError(
            command.taskId,
            command.expectedVersion,
            Number(taskRow.version),
          )
        }

        if (taskRow.chain_id) {
          await trx
            .updateTable('app.task_chains')
            .set({
              status: 'completed',
              updated_by: command.context.actorUserId,
            })
            .where('id', '=', taskRow.chain_id)
            .where('workspace_id', '=', command.context.workspaceId)
            .where('deleted_at', 'is', null)
            .execute()
        }

        const timeBlock = await loadPrimaryTimeBlock(
          trx,
          command.context.workspaceId,
          taskRow.id,
        )
        const projectTitle = await loadProjectTitle(
          trx,
          command.context.workspaceId,
          taskRow.project_id,
        )
        const assigneeDisplayName = await loadAssigneeDisplayName(trx, taskRow)
        const authorDisplayName = await loadUserDisplayName(
          trx,
          taskRow.workspace_id,
          taskRow.created_by,
        )

        return mapTaskRecord(
          taskRow,
          timeBlock,
          projectTitle,
          assigneeDisplayName,
          authorDisplayName,
        )
      },
    )
  }

  async moveToPersonal(
    command: MoveTaskToPersonalCommand,
  ): Promise<StoredTaskRecord> {
    const deletedAt = toIsoUtc(getCurrentInstantMs())

    return withWriteTransaction(
      this.db,
      command.context.auth,
      async (trx) => {
        await this.assertTransferSourceVersion(trx, command)
        const record = await this.insertPersonalTaskFromSource(trx, command, {
          isLinkedCopy: false,
        })
        const deletedTask = await this.softDeleteTransferSource(
          trx,
          command,
          deletedAt,
        )

        await syncTaskReminder(trx, {
          isActive: false,
          plannedDate: null,
          plannedStartTime: null,
          remindBeforeStart: false,
          reminderOffsets: [],
          reminderTimeZone: undefined,
          taskId: command.task.id,
          userId: deletedTask.created_by ?? command.context.actorUserId,
          workspaceId: command.context.workspaceId,
        })
        await writeTaskMutationArtifacts(trx, {
          actorUserId: command.context.actorUserId,
          eventType: 'task.created',
          payload: {
            task: record,
          },
          taskId: record.id,
          workspaceId: command.targetWorkspace.id,
        })
        await writeTaskMutationArtifacts(trx, {
          actorUserId: command.context.actorUserId,
          eventType: 'task.deleted',
          payload: {
            deletedAt,
            version: Number(deletedTask.version),
          },
          taskId: command.task.id,
          workspaceId: command.context.workspaceId,
        })

        return record
      },
      command.context.actorUserId,
    )
  }

  async undoCreateNextStage(
    command: UndoTaskNextStageCommand,
  ): Promise<UndoTaskNextStageResult> {
    const now = toIsoUtc(getCurrentInstantMs())

    return withTaskWriteTransaction(
      this.db,
      command,
      'all-copies',
      async (trx) => {
        const currentTaskRow = await trx
          .selectFrom('app.tasks')
          .selectAll()
          .where('id', '=', command.taskId)
          .where('workspace_id', '=', command.context.workspaceId)
          .where('deleted_at', 'is', null)
          .executeTakeFirst()
        const createdTaskRow = await trx
          .selectFrom('app.tasks')
          .selectAll()
          .where('id', '=', command.input.createdTaskId)
          .where('workspace_id', '=', command.context.workspaceId)
          .where('deleted_at', 'is', null)
          .executeTakeFirst()

        if (!currentTaskRow) {
          throw new TaskNotFoundError(command.taskId)
        }

        if (
          !createdTaskRow ||
          createdTaskRow.previous_task_id !== command.taskId
        ) {
          throw new TaskNotFoundError(command.input.createdTaskId)
        }

        if (
          command.input.previousTaskExpectedVersion !== undefined &&
          Number(currentTaskRow.version) !==
            command.input.previousTaskExpectedVersion
        ) {
          throw new TaskVersionConflictError(
            command.taskId,
            command.input.previousTaskExpectedVersion,
            Number(currentTaskRow.version),
          )
        }

        if (
          command.input.createdTaskExpectedVersion !== undefined &&
          Number(createdTaskRow.version) !==
            command.input.createdTaskExpectedVersion
        ) {
          throw new TaskVersionConflictError(
            command.input.createdTaskId,
            command.input.createdTaskExpectedVersion,
            Number(createdTaskRow.version),
          )
        }

        const restoredTask = await trx
          .updateTable('app.tasks')
          .set({
            chain_id: command.input.previousChainId,
            completed_at: command.input.previousCompletedAt,
            completion_type:
              command.input.previousStatus === 'done'
                ? (command.input.previousCompletionType ?? 'completed')
                : null,
            previous_task_id: command.input.previousPreviousTaskId,
            stage_index: command.input.previousStageIndex,
            stage_type: command.input.previousStageType,
            status: command.input.previousStatus,
            updated_by: command.context.actorUserId,
          })
          .where('id', '=', command.taskId)
          .where('workspace_id', '=', command.context.workspaceId)
          .where('deleted_at', 'is', null)
          .returningAll()
          .executeTakeFirst()

        if (!restoredTask) {
          throw new Error(`Task "${command.taskId}" was not restored.`)
        }

        const removedTask = await trx
          .updateTable('app.tasks')
          .set({
            deleted_at: now,
            updated_by: command.context.actorUserId,
          })
          .where('id', '=', command.input.createdTaskId)
          .where('workspace_id', '=', command.context.workspaceId)
          .where('deleted_at', 'is', null)
          .returningAll()
          .executeTakeFirst()

        if (!removedTask) {
          throw new Error(
            `Task "${command.input.createdTaskId}" was not removed.`,
          )
        }

        const { changed: restoredIds } = await this.propagateLinkedTaskStatus(
          trx,
          {
            context: command.context,
            taskId: command.taskId,
            status: restoredTask.status,
          },
          restoredTask,
          { undoStageId: command.input.createdTaskId },
        )
        await this.removeStageOccurrences(
          trx,
          restoredIds,
          command.input.createdTaskId,
          command.context.actorUserId,
        )
        if (!command.input.previousChainId && currentTaskRow.chain_id) {
          await trx
            .updateTable('app.task_chains')
            .set({
              deleted_at: now,
              updated_by: command.context.actorUserId,
            })
            .where('id', '=', currentTaskRow.chain_id)
            .where('workspace_id', '=', command.context.workspaceId)
            .where('deleted_at', 'is', null)
            .where((expressionBuilder) =>
              expressionBuilder.not(
                expressionBuilder.exists(
                  expressionBuilder
                    .selectFrom('app.tasks')
                    .select('id')
                    .whereRef('app.tasks.chain_id', '=', 'app.task_chains.id')
                    .where('app.tasks.deleted_at', 'is', null),
                ),
              ),
            )
            .execute()
        }

        const timeBlock = await loadPrimaryTimeBlock(
          trx,
          command.context.workspaceId,
          restoredTask.id,
        )
        const projectTitle = await loadProjectTitle(
          trx,
          command.context.workspaceId,
          restoredTask.project_id,
        )
        const assigneeDisplayName = await loadAssigneeDisplayName(
          trx,
          restoredTask,
        )
        const authorDisplayName = await loadUserDisplayName(
          trx,
          restoredTask.workspace_id,
          restoredTask.created_by,
        )
        const record = mapTaskRecord(
          restoredTask,
          timeBlock,
          projectTitle,
          assigneeDisplayName,
          authorDisplayName,
        )

        await syncTaskReminder(trx, {
          isActive: isActiveTaskStatus(record.status),
          plannedDate: record.plannedDate,
          plannedStartTime: record.plannedStartTime,
          remindBeforeStart: record.remindBeforeStart === true,
          reminderOffsets: record.reminderOffsets ?? [],
          reminderTimeZone: undefined,
          taskId: record.id,
          userId: restoredTask.created_by ?? command.context.actorUserId,
          workspaceId: command.context.workspaceId,
        })
        await writeTaskMutationArtifacts(trx, {
          actorUserId: command.context.actorUserId,
          eventType: 'task.updated',
          payload: {
            chainId: record.chainId,
            undoStageId: command.input.createdTaskId,
            status: record.status,
            version: record.version,
          },
          taskId: record.id,
          workspaceId: command.context.workspaceId,
        })
        await writeTaskMutationArtifacts(trx, {
          actorUserId: command.context.actorUserId,
          eventType: 'task.deleted',
          payload: {
            deletedAt: now,
            version: Number(removedTask.version),
          },
          taskId: command.input.createdTaskId,
          workspaceId: command.context.workspaceId,
        })

        return {
          currentTask: record,
          removedTaskId: command.input.createdTaskId,
        }
      },
    )
  }

  async detachFromChain(
    command: DetachTaskChainCommand,
  ): Promise<StoredTaskRecord> {
    return withTaskWriteTransaction(
      this.db,
      command,
      'recurring-copies',
      async (trx) => {
        let updateQuery = trx
          .updateTable('app.tasks')
          .set(({ eb }) => ({
            chain_id: null,
            completion_type: sql<AppTaskCompletionType | null>`
              case when ${eb.ref('status')} = 'done' then 'completed' else null end
            `,
            previous_task_id: null,
            stage_index: null,
            stage_type: null,
            updated_by: command.context.actorUserId,
          }))
          .where('id', '=', command.taskId)
          .where('workspace_id', '=', command.context.workspaceId)
          .where('deleted_at', 'is', null)

        if (command.expectedVersion !== undefined) {
          updateQuery = updateQuery.where(
            'version',
            '=',
            command.expectedVersion,
          )
        }

        const updatedTask = await updateQuery.returningAll().executeTakeFirst()

        if (!updatedTask) {
          const currentTask = await loadCurrentTask(trx, command)

          if (!currentTask) {
            throw new TaskNotFoundError(command.taskId)
          }

          if (
            command.expectedVersion !== undefined &&
            Number(currentTask.version) !== command.expectedVersion
          ) {
            throw new TaskVersionConflictError(
              command.taskId,
              command.expectedVersion,
              Number(currentTask.version),
            )
          }

          throw new Error(`Task "${command.taskId}" was not detached.`)
        }

        const timeBlock = await loadPrimaryTimeBlock(
          trx,
          command.context.workspaceId,
          updatedTask.id,
        )
        const projectTitle = await loadProjectTitle(
          trx,
          command.context.workspaceId,
          updatedTask.project_id,
        )
        const assigneeDisplayName = await loadAssigneeDisplayName(
          trx,
          updatedTask,
        )
        const authorDisplayName = await loadUserDisplayName(
          trx,
          updatedTask.workspace_id,
          updatedTask.created_by,
        )
        const record = mapTaskRecord(
          updatedTask,
          timeBlock,
          projectTitle,
          assigneeDisplayName,
          authorDisplayName,
        )

        await writeTaskMutationArtifacts(trx, {
          actorUserId: command.context.actorUserId,
          eventType: 'task.updated',
          payload: {
            chainId: null,
            version: record.version,
          },
          taskId: record.id,
          workspaceId: command.context.workspaceId,
        })

        return record
      },
    )
  }

  async updateChecklist({
    context,
    task,
    checklist,
    updateReceipt,
  }: UpdateChecklistCommand): Promise<StoredTaskRecord> {
    return withTaskWriteTransaction(
      this.db,
      { context, taskId: task.id },
      'recurring-copies',
      async (executor) => {
        const result = await sql<Pick<TaskRow, 'updated_at' | 'version'>>`
        with changed as (
          update app.tasks
          set metadata = jsonb_set(${withTaskUpdateReceipt(updateReceipt)}, '{taskChecklist}', ${JSON.stringify(checklist)}::jsonb),
              updated_by = ${context.actorUserId}
          where id = ${task.id} and workspace_id = ${context.workspaceId}
            and deleted_at is null and version = ${task.version}
          returning id, workspace_id, version, updated_at
        ), event_insert as (
          insert into app.task_events (actor_user_id, event_type, payload, task_id, workspace_id)
          select ${context.actorUserId}, 'task.updated', jsonb_build_object('version', version),
            id, workspace_id from changed
        )
        select version, updated_at from changed
      `.execute(executor)
        const row = result.rows[0]
        if (!row) {
          const current = await loadCurrentTask(executor, {
            context,
            taskId: task.id,
          })
          if (!current) throw new TaskNotFoundError(task.id)
          throw new TaskVersionConflictError(
            task.id,
            task.version,
            Number(current.version),
          )
        }
        return {
          ...task,
          checklist,
          version: Number(row.version),
          updatedAt: serializeTimestamp(row.updated_at),
        }
      },
    )
  }

  async update(command: UpdateTaskCommand): Promise<StoredTaskRecord> {
    const normalizedInput = normalizeTaskInput({
      ...command.input,
      id: command.taskId,
    })
    const normalizedSchedule = normalizeTaskSchedule(normalizedInput)
    const sphereProjectId =
      normalizedInput.projectId ?? normalizedInput.sphereId
    const project = await resolveTaskProject(
      this.db,
      command.context,
      sphereProjectId,
    )
    const assignee = await resolveTaskAssignee(
      this.db,
      command.context,
      normalizedInput.assigneeUserId,
      command.taskId,
    )
    const metadata = buildTaskMetadata(
      project ? '' : normalizedInput.project,
      normalizedInput,
    )
    if (command.updateReceipt)
      metadata.taskUpdateReceipt = command.updateReceipt
    const deletedAt = toIsoUtc(getCurrentInstantMs())
    const timeFields = buildTaskTimeFields({
      plannerTimeZone:
        normalizedInput.reminderTimeZone ?? command.context.clientTimeZone,
      recurrence: normalizedInput.recurrence,
      schedule: normalizedSchedule,
    })
    const startsAt =
      normalizedSchedule.plannedDate && normalizedSchedule.plannedStartTime
        ? buildTimestampFromDateAndTime(
            normalizedSchedule.plannedDate,
            normalizedSchedule.plannedStartTime,
            timeFields.timeZone ?? undefined,
          )
        : null
    const endsAt =
      normalizedSchedule.plannedDate && normalizedSchedule.plannedStartTime
        ? buildTimestampFromDateAndTime(
            normalizedSchedule.plannedDate,
            normalizedSchedule.plannedEndTime ??
              buildDefaultEndTime(normalizedSchedule.plannedStartTime),
            timeFields.timeZone ?? undefined,
          )
        : null

    if (shouldUsePoolerWriteFallback(command.context.auth)) {
      return this.poolerWriteFallback.update(command, {
        deletedAt,
        endsAt,
        metadata,
        assigneeUserId: assignee?.id ?? null,
        normalizedInput,
        normalizedSchedule,
        projectId: project?.id ?? null,
        reminderTimeZone: normalizedInput.reminderTimeZone,
        startsAt,
        timeFields,
      })
    }

    return withTaskWriteTransaction(
      this.db,
      command,
      'recurring-copies',
      async (trx) => {
        let updateQuery = trx
          .updateTable('app.tasks')
          .set({
            assignee_user_id: assignee?.id ?? null,
            description: normalizedInput.note,
            due_on: normalizedInput.dueDate,
            local_date: timeFields.localDate,
            local_time: timeFields.localTime,
            metadata: sql`cast(${JSON.stringify(metadata)} as jsonb) ||
              jsonb_strip_nulls(jsonb_build_object('taskOccurrence',metadata->'taskOccurrence','taskLinkedTask',metadata->'taskLinkedTask','taskSourceWorkspace',metadata->'taskSourceWorkspace')) ||
              case when ${command.input.checklist === undefined} then
                jsonb_strip_nulls(jsonb_build_object('taskChecklist',metadata->'taskChecklist'))
              else '{}'::jsonb end`,
            planned_on: normalizedSchedule.plannedDate,
            project_id: project?.id ?? null,
            recurrence_rule: timeFields.recurrenceRule,
            recurrence_start_date: timeFields.recurrenceStartDate,
            recurrence_time_zone: timeFields.recurrenceTimeZone,
            resource: normalizedInput.resource,
            sphere_id: project?.id ?? null,
            starts_at_utc: timeFields.startsAtUtc,
            time_kind: timeFields.timeKind,
            time_zone: timeFields.timeZone,
            time_zone_inferred: timeFields.timeZoneInferred,
            title: normalizedInput.title,
            updated_by: command.context.actorUserId,
          })
          .where('id', '=', command.taskId)
          .where('workspace_id', '=', command.context.workspaceId)
          .where('deleted_at', 'is', null)

        if (command.expectedVersion !== undefined) {
          updateQuery = updateQuery.where(
            'version',
            '=',
            command.expectedVersion,
          )
        }

        const updatedTask = await updateQuery.returningAll().executeTakeFirst()

        if (!updatedTask) {
          const currentTask = await loadCurrentTask(trx, command)

          if (!currentTask) {
            throw new TaskNotFoundError(command.taskId)
          }

          if (
            command.expectedVersion !== undefined &&
            Number(currentTask.version) !== command.expectedVersion
          ) {
            throw new TaskVersionConflictError(
              command.taskId,
              command.expectedVersion,
              Number(currentTask.version),
            )
          }

          throw new Error(`Task "${command.taskId}" was not updated.`)
        }

        await trx
          .updateTable('app.task_time_blocks')
          .set({
            deleted_at: deletedAt,
            updated_by: command.context.actorUserId,
          })
          .where('task_id', '=', command.taskId)
          .where('deleted_at', 'is', null)
          .execute()

        const timeBlock = await insertPrimaryTimeBlock(trx, {
          actorUserId: command.context.actorUserId,
          endsAt,
          startsAt,
          taskId: command.taskId,
          timeZone: timeFields.timeZone,
          workspaceId: command.context.workspaceId,
        })
        const projectTitle = await loadProjectTitle(
          trx,
          command.context.workspaceId,
          updatedTask.project_id,
        )
        const assigneeDisplayName = await loadAssigneeDisplayName(
          trx,
          updatedTask,
        )
        const authorDisplayName = await loadUserDisplayName(
          trx,
          updatedTask.workspace_id,
          updatedTask.created_by,
        )
        const record = mapTaskRecord(
          updatedTask,
          timeBlock,
          projectTitle,
          assigneeDisplayName,
          authorDisplayName,
        )

        await syncTaskReminder(trx, {
          isActive: true,
          plannedDate: record.plannedDate,
          plannedStartTime: record.plannedStartTime,
          remindBeforeStart: record.remindBeforeStart === true,
          reminderOffsets: record.reminderOffsets ?? [],
          reminderTimeZone: normalizedInput.reminderTimeZone,
          taskId: command.taskId,
          userId: updatedTask.created_by ?? command.context.actorUserId,
          workspaceId: command.context.workspaceId,
        })
        await writeTaskMutationArtifacts(trx, {
          actorUserId: command.context.actorUserId,
          eventType: 'task.updated',
          payload: {
            task: record,
            version: record.version,
          },
          taskId: command.taskId,
          workspaceId: command.context.workspaceId,
        })

        return record
      },
    )
  }

  async updateStatus(
    command: UpdateTaskStatusCommand,
  ): Promise<StoredTaskRecord> {
    const completedAt =
      command.status === 'done'
        ? (command.completedAt ?? toIsoUtc(getCurrentInstantMs()))
        : null

    // Even a non-recurring source may close a linked series. Use the same
    // transaction as completeRecurring so its successor is created atomically.
    if (
      command.status !== 'done' &&
      shouldUsePoolerWriteFallback(command.context.auth)
    ) {
      return this.poolerWriteFallback.updateStatus(command, completedAt)
    }

    return withTaskWriteTransaction(
      this.db,
      command,
      'all-copies',
      async (trx) => {
        let updateQuery = trx
          .updateTable('app.tasks')
          .set({
            completion_type: command.status === 'done' ? 'completed' : null,
            completed_at: completedAt,
            status: command.status,
            metadata: withTaskUpdateReceipt(command.updateReceipt),
            updated_by: command.context.actorUserId,
          })
          .where('id', '=', command.taskId)
          .where('workspace_id', '=', command.context.workspaceId)
          .where('deleted_at', 'is', null)

        if (command.expectedVersion !== undefined) {
          updateQuery = updateQuery.where(
            'version',
            '=',
            command.expectedVersion,
          )
        }

        const updatedTask = await updateQuery.returningAll().executeTakeFirst()

        if (!updatedTask) {
          const currentTask = await loadCurrentTask(trx, command)

          if (!currentTask) {
            throw new TaskNotFoundError(command.taskId)
          }

          if (
            command.expectedVersion !== undefined &&
            Number(currentTask.version) !== command.expectedVersion
          ) {
            throw new TaskVersionConflictError(
              command.taskId,
              command.expectedVersion,
              Number(currentTask.version),
            )
          }

          throw new Error(`Task "${command.taskId}" was not updated.`)
        }

        const timeBlock = await loadPrimaryTimeBlock(
          trx,
          command.context.workspaceId,
          command.taskId,
        )
        const projectTitle = await loadProjectTitle(
          trx,
          command.context.workspaceId,
          updatedTask.project_id,
        )
        const assigneeDisplayName = await loadAssigneeDisplayName(
          trx,
          updatedTask,
        )
        const authorDisplayName = await loadUserDisplayName(
          trx,
          updatedTask.workspace_id,
          updatedTask.created_by,
        )
        const record = mapTaskRecord(
          updatedTask,
          timeBlock,
          projectTitle,
          assigneeDisplayName,
          authorDisplayName,
        )

        await syncTaskReminder(trx, {
          isActive: isActiveTaskStatus(record.status),
          plannedDate: record.plannedDate,
          plannedStartTime: record.plannedStartTime,
          remindBeforeStart: record.remindBeforeStart === true,
          reminderOffsets: record.reminderOffsets ?? [],
          reminderTimeZone: undefined,
          taskId: command.taskId,
          userId: updatedTask.created_by ?? command.context.actorUserId,
          workspaceId: command.context.workspaceId,
        })
        await writeTaskMutationArtifacts(trx, {
          actorUserId: command.context.actorUserId,
          eventType: 'task.status_changed',
          payload: {
            completedAt,
            previousStatus: command.previousStatus ?? null,
            completionZone: command.context.clientTimeZone ?? null,
            status: record.status,
            version: record.version,
          },
          taskId: command.taskId,
          workspaceId: command.context.workspaceId,
        })
        await this.propagateLinkedTaskStatus(
          trx,
          { ...command, completedAt: completedAt ?? undefined },
          updatedTask,
        )

        return record
      },
    )
  }

  async updateSchedule(
    command: UpdateTaskScheduleCommand,
  ): Promise<StoredTaskRecord> {
    const normalizedSchedule = normalizeTaskSchedule(command.schedule)
    const deletedAt = toIsoUtc(getCurrentInstantMs())
    const timeFields = buildTaskTimeFields({
      plannerTimeZone: command.context.clientTimeZone,
      schedule: normalizedSchedule,
    })
    const startsAt =
      normalizedSchedule.plannedDate && normalizedSchedule.plannedStartTime
        ? buildTimestampFromDateAndTime(
            normalizedSchedule.plannedDate,
            normalizedSchedule.plannedStartTime,
            timeFields.timeZone ?? undefined,
          )
        : null
    const endsAt =
      normalizedSchedule.plannedDate && normalizedSchedule.plannedStartTime
        ? buildTimestampFromDateAndTime(
            normalizedSchedule.plannedDate,
            normalizedSchedule.plannedEndTime ??
              buildDefaultEndTime(normalizedSchedule.plannedStartTime),
            timeFields.timeZone ?? undefined,
          )
        : null

    if (shouldUsePoolerWriteFallback(command.context.auth)) {
      return this.poolerWriteFallback.updateSchedule(command, {
        deletedAt,
        endsAt,
        normalizedSchedule,
        startsAt,
        timeFields,
      })
    }

    return withTaskWriteTransaction(
      this.db,
      command,
      'recurring-copies',
      async (trx) => {
        let updateQuery = trx
          .updateTable('app.tasks')
          .set({
            local_date: timeFields.localDate,
            local_time: timeFields.localTime,
            metadata: buildScheduleUpdateMetadataValue(
              normalizedSchedule,
              command.updateReceipt,
            ),
            planned_on: normalizedSchedule.plannedDate,
            recurrence_start_date: timeFields.recurrenceStartDate,
            recurrence_time_zone: timeFields.recurrenceTimeZone,
            starts_at_utc: timeFields.startsAtUtc,
            time_kind: timeFields.timeKind,
            time_zone: timeFields.timeZone,
            time_zone_inferred: timeFields.timeZoneInferred,
            updated_by: command.context.actorUserId,
          })
          .where('id', '=', command.taskId)
          .where('workspace_id', '=', command.context.workspaceId)
          .where('deleted_at', 'is', null)

        if (command.expectedVersion !== undefined) {
          updateQuery = updateQuery.where(
            'version',
            '=',
            command.expectedVersion,
          )
        }

        const updatedTask = await updateQuery.returningAll().executeTakeFirst()

        if (!updatedTask) {
          const currentTask = await loadCurrentTask(trx, command)

          if (!currentTask) {
            throw new TaskNotFoundError(command.taskId)
          }

          if (
            command.expectedVersion !== undefined &&
            Number(currentTask.version) !== command.expectedVersion
          ) {
            throw new TaskVersionConflictError(
              command.taskId,
              command.expectedVersion,
              Number(currentTask.version),
            )
          }

          throw new Error(`Task "${command.taskId}" was not updated.`)
        }

        await trx
          .updateTable('app.task_time_blocks')
          .set({
            deleted_at: deletedAt,
            updated_by: command.context.actorUserId,
          })
          .where('task_id', '=', command.taskId)
          .where('deleted_at', 'is', null)
          .execute()

        const timeBlock = await insertPrimaryTimeBlock(trx, {
          actorUserId: command.context.actorUserId,
          endsAt,
          startsAt,
          taskId: command.taskId,
          timeZone: timeFields.timeZone,
          workspaceId: command.context.workspaceId,
        })
        const projectTitle = await loadProjectTitle(
          trx,
          command.context.workspaceId,
          updatedTask.project_id,
        )
        const assigneeDisplayName = await loadAssigneeDisplayName(
          trx,
          updatedTask,
        )
        const authorDisplayName = await loadUserDisplayName(
          trx,
          updatedTask.workspace_id,
          updatedTask.created_by,
        )
        const record = mapTaskRecord(
          updatedTask,
          timeBlock,
          projectTitle,
          assigneeDisplayName,
          authorDisplayName,
        )

        await syncTaskReminder(trx, {
          isActive: true,
          plannedDate: record.plannedDate,
          plannedStartTime: record.plannedStartTime,
          remindBeforeStart: record.remindBeforeStart === true,
          reminderOffsets: record.reminderOffsets ?? [],
          reminderTimeZone: command.context.clientTimeZone,
          taskId: command.taskId,
          userId: updatedTask.created_by ?? command.context.actorUserId,
          workspaceId: command.context.workspaceId,
        })
        await writeTaskMutationArtifacts(trx, {
          actorUserId: command.context.actorUserId,
          eventType: 'task.updated',
          payload: {
            plannedDate: record.plannedDate,
            plannedEndTime: record.plannedEndTime,
            plannedStartTime: record.plannedStartTime,
            version: record.version,
          },
          taskId: command.taskId,
          workspaceId: command.context.workspaceId,
        })

        return record
      },
    )
  }

  async remove(command: DeleteTaskCommand): Promise<void> {
    const deletedAt = toIsoUtc(getCurrentInstantMs())

    if (shouldUsePoolerWriteFallback(command.context.auth)) {
      return this.poolerWriteFallback.remove(command, deletedAt)
    }

    await withTaskWriteTransaction(
      this.db,
      command,
      'recurring-copies',
      async (trx) => {
        let updateQuery = trx
          .updateTable('app.tasks')
          .set({
            deleted_at: deletedAt,
            updated_by: command.context.actorUserId,
          })
          .where('id', '=', command.taskId)
          .where('workspace_id', '=', command.context.workspaceId)
          .where('deleted_at', 'is', null)

        if (command.expectedVersion !== undefined) {
          updateQuery = updateQuery.where(
            'version',
            '=',
            command.expectedVersion,
          )
        }

        const updatedTask = await updateQuery.returningAll().executeTakeFirst()

        if (!updatedTask) {
          const currentTask = await loadCurrentTask(trx, command)

          if (!currentTask) {
            throw new TaskNotFoundError(command.taskId)
          }

          if (
            command.expectedVersion !== undefined &&
            Number(currentTask.version) !== command.expectedVersion
          ) {
            throw new TaskVersionConflictError(
              command.taskId,
              command.expectedVersion,
              Number(currentTask.version),
            )
          }

          throw new Error(`Task "${command.taskId}" was not deleted.`)
        }

        await trx
          .updateTable('app.task_time_blocks')
          .set({
            deleted_at: deletedAt,
            updated_by: command.context.actorUserId,
          })
          .where('task_id', '=', command.taskId)
          .where('deleted_at', 'is', null)
          .execute()

        await syncTaskReminder(trx, {
          isActive: false,
          plannedDate: null,
          plannedStartTime: null,
          remindBeforeStart: false,
          reminderOffsets: [],
          reminderTimeZone: undefined,
          taskId: command.taskId,
          userId: updatedTask.created_by ?? command.context.actorUserId,
          workspaceId: command.context.workspaceId,
        })
        await trx
          .insertInto('app.task_events')
          .values({
            actor_user_id: command.context.actorUserId,
            event_type: 'task.deleted',
            payload: {
              deletedAt,
              version: Number(updatedTask.version),
            },
            task_id: command.taskId,
            workspace_id: command.context.workspaceId,
          })
          .executeTakeFirst()
      },
    )
  }

  private async assertTransferSourceVersion(
    trx: Transaction<DatabaseSchema>,
    command: CopyTaskToPersonalCommand | MoveTaskToPersonalCommand,
  ): Promise<void> {
    const currentTask = await trx
      .selectFrom('app.tasks')
      .select(['id', 'version'])
      .where('id', '=', command.task.id)
      .where('workspace_id', '=', command.context.workspaceId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()

    if (!currentTask) {
      throw new TaskNotFoundError(command.task.id)
    }

    if (
      command.expectedVersion !== undefined &&
      Number(currentTask.version) !== command.expectedVersion
    ) {
      throw new TaskVersionConflictError(
        command.task.id,
        command.expectedVersion,
        Number(currentTask.version),
      )
    }
  }

  private async insertPersonalTaskFromSource(
    trx: Transaction<DatabaseSchema>,
    command: CopyTaskToPersonalCommand | MoveTaskToPersonalCommand,
    options: {
      isLinkedCopy: boolean
    },
  ): Promise<StoredTaskRecord> {
    const sourceTask = command.task
    const taskId = generateUuidV7()
    const sourceTimeZone =
      sourceTask.schedule?.kind === 'fixed_zone_datetime'
        ? sourceTask.schedule.timeZone
        : command.context.clientTimeZone
    const timeFields = buildTaskTimeFields({
      plannerTimeZone: sourceTimeZone,
      recurrence: sourceTask.recurrence,
      schedule: {
        plannedDate: sourceTask.plannedDate,
        plannedEndTime: sourceTask.plannedEndTime,
        plannedStartTime: sourceTask.plannedStartTime,
      },
    })
    const startsAt =
      sourceTask.plannedDate && sourceTask.plannedStartTime
        ? buildTimestampFromDateAndTime(
            sourceTask.plannedDate,
            sourceTask.plannedStartTime,
            timeFields.timeZone ?? undefined,
          )
        : null
    const endsAt =
      sourceTask.plannedDate && sourceTask.plannedStartTime
        ? buildTimestampFromDateAndTime(
            sourceTask.plannedDate,
            sourceTask.plannedEndTime ??
              buildDefaultEndTime(sourceTask.plannedStartTime),
            timeFields.timeZone ?? undefined,
          )
        : null
    const metadata = buildTaskMetadata('', {
      checklist: sourceTask.checklist,
      icon: sourceTask.icon,
      importance: sourceTask.importance,
      linkedTask: options.isLinkedCopy
        ? {
            id: sourceTask.id,
            workspaceId: sourceTask.workspaceId,
          }
        : null,
      necessity: sourceTask.necessity,
      recurrence: sourceTask.recurrence ?? null,
      remindBeforeStart: undefined,
      reminderOffsets: undefined,
      requiresConfirmation: false,
      routine: sourceTask.routine ?? null,
      sourceWorkspace: options.isLinkedCopy
        ? {
            id: sourceTask.workspaceId,
            name: command.context.workspaceName ?? 'Shared workspace',
          }
        : null,
      urgency: sourceTask.urgency,
    })

    const insertedTask = await trx
      .insertInto('app.tasks')
      .values({
        assignee_user_id: null,
        completed_at: sourceTask.completedAt,
        created_by: command.context.actorUserId,
        deleted_at: null,
        description: sourceTask.note,
        due_at: null,
        due_on: sourceTask.dueDate,
        id: taskId,
        local_date: timeFields.localDate,
        local_time: timeFields.localTime,
        metadata,
        parent_task_id: options.isLinkedCopy ? sourceTask.id : null,
        planned_on: sourceTask.plannedDate,
        priority: 2,
        project_id: null,
        recurrence_rule: timeFields.recurrenceRule,
        recurrence_start_date: timeFields.recurrenceStartDate,
        recurrence_time_zone: timeFields.recurrenceTimeZone,
        resource: sourceTask.resource,
        sphere_id: null,
        sort_key: '',
        starts_at_utc: timeFields.startsAtUtc,
        status: sourceTask.status,
        time_kind: timeFields.timeKind,
        time_zone: timeFields.timeZone,
        time_zone_inferred: timeFields.timeZoneInferred,
        title: sourceTask.title,
        updated_by: command.context.actorUserId,
        workspace_id: command.targetWorkspace.id,
      })
      .returningAll()
      .executeTakeFirst()

    if (!insertedTask) {
      throw new Error('Failed to create personal task record.')
    }

    const timeBlock = await insertPrimaryTimeBlock(trx, {
      actorUserId: command.context.actorUserId,
      endsAt,
      startsAt,
      taskId: insertedTask.id,
      timeZone: timeFields.timeZone,
      workspaceId: command.targetWorkspace.id,
    })

    return mapTaskRecord(
      insertedTask,
      timeBlock,
      null,
      null,
      command.context.actorDisplayName,
    )
  }

  private async softDeleteTransferSource(
    trx: Transaction<DatabaseSchema>,
    command: MoveTaskToPersonalCommand,
    deletedAt: string,
  ): Promise<TaskRow> {
    let updateQuery = trx
      .updateTable('app.tasks')
      .set({
        deleted_at: deletedAt,
        updated_by: command.context.actorUserId,
      })
      .where('id', '=', command.task.id)
      .where('workspace_id', '=', command.context.workspaceId)
      .where('deleted_at', 'is', null)

    if (command.expectedVersion !== undefined) {
      updateQuery = updateQuery.where('version', '=', command.expectedVersion)
    }

    const updatedTask = await updateQuery.returningAll().executeTakeFirst()

    if (!updatedTask) {
      const currentTask = await loadCurrentTask(trx, {
        context: command.context,
        taskId: command.task.id,
      })

      if (!currentTask) {
        throw new TaskNotFoundError(command.task.id)
      }

      if (
        command.expectedVersion !== undefined &&
        Number(currentTask.version) !== command.expectedVersion
      ) {
        throw new TaskVersionConflictError(
          command.task.id,
          command.expectedVersion,
          Number(currentTask.version),
        )
      }

      throw new Error(`Task "${command.task.id}" was not moved.`)
    }

    await trx
      .updateTable('app.task_time_blocks')
      .set({
        deleted_at: deletedAt,
        updated_by: command.context.actorUserId,
      })
      .where('task_id', '=', command.task.id)
      .where('deleted_at', 'is', null)
      .execute()

    return updatedTask
  }

  private async removeStageOccurrences(
    trx: Transaction<DatabaseSchema>,
    restoredIds: string[],
    stageId: string,
    actorUserId: string,
  ) {
    if (!restoredIds.length) return
    const now = toIsoUtc(getCurrentInstantMs())
    // Only successors created by this stage whose predecessors were restored.
    const candidates = await trx
      .selectFrom('app.tasks')
      .select(['id', 'parent_task_id'])
      .where('deleted_at', 'is', null)
      .where('version', '=', 1)
      .where(
        sql<string>`metadata #>> '{taskOccurrence,sourceId}'`,
        'in',
        restoredIds,
      )
      .where(sql<string>`metadata #>> '{taskOccurrence,stageId}'`, '=', stageId)
      .orderBy('id')
      .forUpdate()
      .execute()
    // Remove visible untouched copies first. Their source was just restored,
    // so its stage marker has already been cleared. The shared occurrence
    // must only be vetoed by copies that will actually survive this undo.
    const removedOccurrences: TaskRow[] = []
    for (const linked of [true, false]) {
      const removable = candidates
        .filter((row) => Boolean(row.parent_task_id) === linked)
        .map((row) => row.id)
      if (!removable.length) continue
      const removed = await trx
        .updateTable('app.tasks')
        .set({ deleted_at: now, updated_by: actorUserId })
        .where('id', 'in', removable)
        .where(
          sql<boolean>`not app.stage_has_retained_copy(tasks.id, ${stageId}::uuid)`,
        )
        .where(
          sql<boolean>`not exists (
            select 1 from app.tasks dependent
            where dependent.parent_task_id=tasks.id and dependent.deleted_at is null
          )`,
        )
        .returningAll()
        .execute()
      removedOccurrences.push(...removed)
    }
    for (const removedOccurrence of removedOccurrences) {
      await syncTaskReminder(trx, {
        isActive: false,
        plannedDate: null,
        plannedStartTime: null,
        remindBeforeStart: false,
        reminderOffsets: [],
        reminderTimeZone: undefined,
        taskId: removedOccurrence.id,
        userId: removedOccurrence.created_by ?? actorUserId,
        workspaceId: removedOccurrence.workspace_id,
      })
      await writeTaskMutationArtifacts(trx, {
        actorUserId: actorUserId,
        eventType: 'task.deleted',
        taskId: removedOccurrence.id,
        payload: {
          deletedAt: now,
          version: Number(removedOccurrence.version),
        },
        workspaceId: removedOccurrence.workspace_id,
      })
    }
  }

  private findSuccessor(
    trx: Transaction<DatabaseSchema>,
    sourceId: string,
    match?: CompleteRecurringTaskCommand,
    replayHistory = false,
  ) {
    // The occurrence's original date survives a reschedule. Matching only by
    // predecessor incorrectly pairs different months after a skipped period.
    return (
      trx
        .selectFrom('app.tasks')
        .select([
          'id',
          'workspace_id',
          sql<string>`metadata #>> '{taskOccurrence,period}'`.as('period'),
          sql<string>`metadata #>> '{taskOccurrence,seriesId}'`.as('series'),
        ])
        .where(
          sql<boolean>`metadata #>> '{taskOccurrence,period}' is not null
        and metadata #>> '{taskOccurrence,seriesId}' =
          coalesce(metadata #>> '{taskRecurrence,seriesId}',metadata #>> '{taskRoutine,seriesId}')`,
        )
        .$if(!!match, (q) =>
          q.where(sql<boolean>`metadata #>> '{taskOccurrence,period}' = ${match!.nextPlannedDate}
        and metadata #>> '{taskOccurrence,seriesId}' = ${match!.recurrenceSeriesId}`),
        )
        // Replay the original completed period before a replacement of the
        // same date. The original can be the only path to a later month.
        // Normal writes must always link to a live occurrence.
        .$if(!replayHistory, (q) => q.where('deleted_at', 'is', null))
        .$if(replayHistory, (q) =>
          q
            .where(
              sql<boolean>`tasks.deleted_at is null or exists (
        select 1 from app.task_events e where e.task_id=tasks.id
          and e.workspace_id=tasks.workspace_id and e.event_type='task.status_changed'
      )`,
            )
            .orderBy(
              sql`case when tasks.deleted_at is not null and exists (
                select 1 from app.task_events e where e.task_id = tasks.id
                and e.workspace_id=tasks.workspace_id and e.event_type='task.status_changed'
                and e.payload->>'status'='done'
              ) then 0 when tasks.deleted_at is null then 1 else 2 end`,
            )
            .orderBy('deleted_at', 'asc'),
        )
        .where(
          sql<string>`metadata #>> '{taskOccurrence,sourceId}'`,
          '=',
          sourceId,
        )
        .executeTakeFirst()
    )
  }

  private async propagateLinkedTaskStatus(
    trx: Transaction<DatabaseSchema>,
    command: UpdateTaskStatusCommand,
    updatedTask: TaskRow,
    { recurrence, stageId, undoStageId }: LinkedStatusOptions = {},
    onlyCopy?: CopyVersion,
  ) {
    let successor: CopyVersion | undefined
    const changed: string[] = onlyCopy ? [] : [updatedTask.id]
    const rootTaskId = updatedTask.parent_task_id ?? updatedTask.id
    const relatedTasks = await trx
      .selectFrom('app.tasks')
      .selectAll()
      .where('deleted_at', 'is', null)
      .where('id', '!=', updatedTask.id)
      // A member's pending event range already includes this owner's later
      // transitions. Updating that copy here would invalidate its saved version.
      .$if(!onlyCopy, (q) =>
        q.where(sql<boolean>`not exists (
        select 1 from app.pending_task_copy_sync pending
        where pending.copy_id = tasks.id and pending.copy_version = tasks.version
          and pending.owner_id = ${command.context.actorUserId}::uuid
      )`),
      )
      .$if(!!onlyCopy, (q) =>
        q
          .where('id', '=', onlyCopy!.id)
          .where('workspace_id', '=', command.context.workspaceId)
          .where('version', '=', onlyCopy!.version),
      )
      .where((expressionBuilder) =>
        expressionBuilder.or([
          expressionBuilder('id', '=', rootTaskId),
          expressionBuilder('parent_task_id', '=', rootTaskId),
        ]),
      )
      .orderBy('id')
      .forUpdate()
      .execute()

    // A concurrent shared write can land between the service read and the
    // transaction. The parent is locked now. Refuse the stale copy atomically.
    if (!onlyCopy && updatedTask.parent_task_id) {
      const pending = await sql`
        select 1 from app.pending_task_copy_sync
        where copy_id=${updatedTask.id}::uuid and owner_id=${command.context.actorUserId}::uuid
      `.execute(trx)
      if (pending.rows.length)
        throw new HttpError(
          409,
          'task_version_conflict',
          'Общая задача изменилась. Обновите данные.',
        )
    }
    // Create the shared occurrence before any personal occurrences so they
    // can reference it on insert, without incrementing their initial version.
    if (recurrence && !updatedTask.parent_task_id)
      await this.ensureNextOccurrence(trx, recurrence, updatedTask, stageId)
    relatedTasks.sort(
      (a, b) => Number(b.id === rootTaskId) - Number(a.id === rootTaskId),
    )
    for (const relatedTask of relatedTasks) {
      let status = command.status
      if (undoStageId) {
        const marker = relatedTask.metadata.taskStageCompletion
        if (
          !marker ||
          typeof marker !== 'object' ||
          Array.isArray(marker) ||
          !('stageId' in marker) ||
          !('version' in marker) ||
          !('previous' in marker) ||
          marker.stageId !== undoStageId ||
          marker.version !== Number(relatedTask.version)
        )
          continue
        status = taskStatusSchema.parse(marker.previous)
      }
      if (
        relatedTask.status === status ||
        (status === 'done' &&
          (!isActiveTaskStatus(relatedTask.status) ||
            (relatedTask.metadata.taskRequiresConfirmation === true &&
              relatedTask.created_by !== command.context.actorUserId)))
      )
        continue
      const completedAt = status === 'done' ? command.completedAt : null
      const nextRelatedTask = await trx
        .updateTable('app.tasks')
        .set({
          completion_type: status === 'done' ? 'completed' : null,
          completed_at: completedAt,
          status,
          metadata: stageId
            ? sql`metadata || ${JSON.stringify({ taskStageCompletion: { stageId, previous: relatedTask.status, version: Number(relatedTask.version) + 1 } })}::jsonb`
            : sql`metadata - 'taskStageCompletion'`,
          updated_by: command.context.actorUserId,
        })
        .where('id', '=', relatedTask.id)
        .$if(status === 'done', (query) =>
          query.where(
            sql<boolean>`not jsonb_path_exists(metadata, '$.taskChecklist[*].items[*] ? (@.checked == false)')`,
          ),
        )
        .where('workspace_id', '=', relatedTask.workspace_id)
        .where('deleted_at', 'is', null)
        .returningAll()
        .executeTakeFirst()

      if (!nextRelatedTask) {
        continue
      }

      changed.push(nextRelatedTask.id)
      const timeBlock = await loadPrimaryTimeBlock(
        trx,
        nextRelatedTask.workspace_id,
        nextRelatedTask.id,
      )
      const record = mapTaskRecord(nextRelatedTask, timeBlock, null, null, null)

      await syncTaskReminder(trx, {
        isActive: isActiveTaskStatus(record.status),
        plannedDate: record.plannedDate,
        plannedStartTime: record.plannedStartTime,
        remindBeforeStart: record.remindBeforeStart === true,
        reminderOffsets: record.reminderOffsets ?? [],
        reminderTimeZone: undefined,
        taskId: record.id,
        userId: nextRelatedTask.created_by ?? command.context.actorUserId,
        workspaceId: record.workspaceId,
      })
      await writeTaskMutationArtifacts(trx, {
        actorUserId: command.context.actorUserId,
        eventType: 'task.status_changed',
        payload: {
          status: record.status,
          version: record.version,
          completedAt,
          completionZone: command.context.clientTimeZone ?? null,
          ...(stageId ? { linkedStageId: stageId } : {}),
          ...(undoStageId ? { undoStageId } : {}),
        },
        taskId: record.id,
        workspaceId: record.workspaceId,
      })
      if (completedAt && isActiveTaskStatus(relatedTask.status)) {
        const occurrence = buildLinkedOccurrence(
          command.context,
          record,
          completedAt,
        )
        if (occurrence)
          successor = await this.ensureNextOccurrence(
            trx,
            occurrence,
            relatedTask,
            stageId,
            !!onlyCopy,
          )
      }
    }
    if (recurrence && updatedTask.parent_task_id)
      await this.ensureNextOccurrence(trx, recurrence, updatedTask, stageId)
    // A copy may have completed first, while the shared list was unfinished.
    const earlierCopies = relatedTasks.filter(
      (t) => t.parent_task_id && t.status === 'done',
    )
    if (command.status === 'done' && earlierCopies.length) {
      const parent = await this.findSuccessor(trx, rootTaskId)
      if (parent)
        for (const earlier of earlierCopies) {
          const linked = await trx
            .updateTable('app.tasks')
            .set({
              parent_task_id: parent.id,
              updated_by: command.context.actorUserId,
              metadata: sql`metadata || ${JSON.stringify({ taskLinkedTask: { id: parent.id, workspaceId: parent.workspace_id }, taskSourceWorkspace: earlier.metadata.taskSourceWorkspace })}::jsonb`,
            })
            .where('workspace_id', '=', earlier.workspace_id)
            // A detached, completed month is the user's independent history.
            .where('status', '!=', 'done')
            .where(
              sql<boolean>`metadata #>> '{taskOccurrence,period}' = ${parent.period}
              and metadata #>> '{taskOccurrence,seriesId}' = ${parent.series}
              and coalesce(metadata #>> '{taskRecurrence,seriesId}',metadata #>> '{taskRoutine,seriesId}') = ${parent.series}`,
            )
            .where('parent_task_id', 'is', null)
            .where('deleted_at', 'is', null)
            .where(
              sql<string>`metadata #>> '{taskOccurrence,sourceId}'`,
              '=',
              earlier.id,
            )
            .returning(['id', 'version', 'workspace_id'])
            .executeTakeFirst()
          if (linked && Number(linked.version) === 2)
            successor = { id: linked.id, version: Number(linked.version) }
          if (linked)
            await writeTaskMutationArtifacts(trx, {
              actorUserId: command.context.actorUserId,
              eventType: 'task.updated',
              taskId: linked.id,
              workspaceId: linked.workspace_id,
              payload: { version: Number(linked.version) },
            })
        }
    }
    return { changed, successor }
  }
}
