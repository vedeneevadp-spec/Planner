import { type Kysely, sql, type Transaction } from 'kysely'

import { HttpError } from '../../bootstrap/http-error.js'
import type { AuthenticatedRequestContext } from '../../bootstrap/request-auth.js'
import {
  type DatabaseExecutor,
  withOptionalRls,
  withWriteTransaction,
} from '../../infrastructure/db/rls.js'
import type {
  DatabaseSchema,
  JsonObject,
} from '../../infrastructure/db/schema.js'
import { TaskNotFoundError, TaskVersionConflictError } from './task.errors.js'
import type { TaskWriteContext } from './task.model.js'
import { loadCurrentTask } from './task.repository.postgres.queries.js'
import {
  MANUAL_TIME_BLOCK_SOURCE,
  TASK_REMIND_BEFORE_START_KEY,
  type TaskTimeBlockRow,
} from './task.repository.postgres.types.js'
import type { normalizeTaskSchedule } from './task.shared.js'

export function shouldUsePoolerWriteFallback(
  authContext: AuthenticatedRequestContext | null,
): authContext is AuthenticatedRequestContext {
  return authContext !== null && process.env.API_DB_WRITE_FALLBACK === 'pooler'
}

// Синхронизация в сервисе могла закончиться до записи другого участника.
// Блокируем копию, затем источник до фиксации правки. Отдельный запрос
// после блокировки видит и события, поступившие за время ожидания.
export function withTaskWriteTransaction<T>(
  db: Kysely<DatabaseSchema>,
  { context, taskId }: { context: TaskWriteContext; taskId: string },
  guard: 'recurring-copies' | 'all-copies',
  write: (trx: Transaction<DatabaseSchema>) => Promise<T>,
): Promise<T> {
  return withWriteTransaction(
    db,
    context.auth,
    async (trx) => {
      if (context.workspaceKind !== 'personal' || !context.auth)
        return write(trx)
      const copy = await trx
        .selectFrom('app.tasks')
        .select('parent_task_id')
        .where('id', '=', taskId)
        .where('workspace_id', '=', context.workspaceId)
        .where('parent_task_id', 'is not', null)
        .where('deleted_at', 'is', null)
        .$if(guard === 'recurring-copies', (q) =>
          q.where(
            sql<boolean>`(metadata ? 'taskRecurrence' or metadata ? 'taskRoutine')`,
          ),
        )
        .forNoKeyUpdate()
        .executeTakeFirst()
      if (!copy?.parent_task_id) return write(trx)

      const conflict = () =>
        new HttpError(
          409,
          'task_version_conflict',
          'Общая задача изменилась. Обновите данные.',
        )
      try {
        // Общая запись может уже держать источник и ждать копию.
        // Не ждём в обратном порядке, чтобы не создавать взаимную блокировку.
        await trx
          .selectFrom('app.tasks')
          .select('id')
          .where('id', '=', copy.parent_task_id)
          .forShare()
          .noWait()
          .executeTakeFirst()
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === '55P03')
          throw conflict()
        throw error
      }
      const pending = await sql`
        select 1 from app.pending_task_copy_sync
        where copy_id = ${taskId}::uuid and owner_id = ${context.actorUserId}::uuid
      `.execute(trx)
      if (pending.rows.length) throw conflict()
      return write(trx)
    },
    context.actorUserId,
  )
}

export function executePoolerWriteStatement<T>(
  db: Kysely<DatabaseSchema>,
  authContext: AuthenticatedRequestContext,
  actorUserId: string,
  callback: (executor: Kysely<DatabaseSchema>) => Promise<T>,
): Promise<T> {
  return withOptionalRls(
    db,
    authContext,
    (executor) => callback(executor),
    actorUserId,
  )
}

export async function resolveTaskWriteConflict(
  db: Kysely<DatabaseSchema>,
  authContext: AuthenticatedRequestContext,
  actorUserId: string,
  command: {
    context: {
      workspaceId: string
    }
    expectedVersion?: number
    taskId: string
  },
  message: string,
): Promise<never> {
  const currentTask = await executePoolerWriteStatement(
    db,
    authContext,
    actorUserId,
    (executor) => loadCurrentTask(executor, command),
  )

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

  throw new Error(message)
}

// A task can start at 23:59 even though its default same-day block has no duration.
export function hasTaskTimeBlock(range: {
  startsAt: string | null
  endsAt: string | null
}): range is { startsAt: string; endsAt: string } {
  return (
    range.startsAt !== null &&
    range.endsAt !== null &&
    range.endsAt > range.startsAt
  )
}

export function insertPrimaryTimeBlock(
  executor: DatabaseExecutor,
  params: {
    actorUserId: string
    endsAt: string | null
    startsAt: string | null
    taskId: string
    timeZone?: string | null
    workspaceId: string
  },
): Promise<TaskTimeBlockRow | undefined> {
  if (!hasTaskTimeBlock(params)) {
    return Promise.resolve(undefined)
  }

  return executor
    .insertInto('app.task_time_blocks')
    .values({
      created_by: params.actorUserId,
      ends_at: params.endsAt,
      metadata: {},
      position: 0,
      source: MANUAL_TIME_BLOCK_SOURCE,
      starts_at: params.startsAt,
      task_id: params.taskId,
      timezone: params.timeZone ?? 'UTC',
      updated_by: params.actorUserId,
      workspace_id: params.workspaceId,
    })
    .returningAll()
    .executeTakeFirst()
}

export function withTaskUpdateReceipt(
  updateReceipt?: string,
  metadata = sql`metadata`,
) {
  const receipt = updateReceipt ? { taskUpdateReceipt: updateReceipt } : {}
  return sql<JsonObject>`(${metadata} - 'taskUpdateReceipt') || cast(${JSON.stringify(receipt)} as jsonb)`
}

export function buildScheduleUpdateMetadataValue(
  schedule: ReturnType<typeof normalizeTaskSchedule>,
  updateReceipt?: string,
) {
  return withTaskUpdateReceipt(
    updateReceipt,
    sql`
    case
      when cast(${schedule.plannedDate} as date) is null
        or cast(${schedule.plannedStartTime} as time) is null
      then coalesce(metadata, '{}'::jsonb) - cast(${TASK_REMIND_BEFORE_START_KEY} as text)
      else metadata
    end
  `,
  )
}
