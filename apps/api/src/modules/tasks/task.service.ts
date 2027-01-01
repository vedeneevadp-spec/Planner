import { createHash } from 'node:crypto'

import {
  getDayRangeUtc,
  mergeChecklistProgress,
  setChecklistItem,
  type TaskChecklistUpdate,
  type TaskReadModelFilters,
  uncheckedItems,
} from '@planner/contracts'

import { HttpError } from '../../bootstrap/http-error.js'
import { canWriteWorkspaceContent } from '../../shared/workspace-access.js'
import { decodeTaskCursor, encodeTaskCursor } from './task.cursor.js'
import { TaskNotFoundError, TaskVersionConflictError } from './task.errors.js'
import type {
  CloseTaskChainCommand,
  CreateTaskCommand,
  CreateTaskNextStageCommand,
  DeleteTaskCommand,
  DetachTaskChainCommand,
  StoredTaskRecord,
  TaskContextPageFilters,
  TaskCursorFilters,
  TaskCursorListResult,
  TaskEventFilters,
  TaskListFilters,
  TaskReadContext,
  TaskWriteContext,
  UndoTaskNextStageCommand,
  UpdateTaskCommand,
  UpdateTaskScheduleCommand,
  UpdateTaskStatusCommand,
} from './task.model.js'
import { buildNextRecurringOccurrence } from './task.recurrence.js'
import type { TaskRepository } from './task.repository.js'
import {
  getClosedTaskCursorPriority,
  isActiveTaskStatus,
  normalizeTaskReminderOffsets,
  normalizeTaskSchedule,
  sortStoredTasks,
} from './task.shared.js'

function toTaskReadModelSource(result: {
  items: StoredTaskRecord[]
  totalCount: number
}) {
  return {
    returnedCount: result.items.length,
    totalCount: result.totalCount,
    truncated: result.items.length < result.totalCount,
  }
}

export class TaskService {
  constructor(
    private readonly repository: TaskRepository,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async listTasks(context: TaskReadContext, filters?: TaskListFilters) {
    await this.repository.syncLinkedCopies?.(context)
    return this.repository.listByWorkspace(context, filters)
  }

  async listTaskPage(context: TaskReadContext, filters?: TaskListFilters) {
    await this.repository.syncLinkedCopies?.(context)
    return this.repository.listPageByWorkspace(context, filters)
  }

  async listTasksCursor(
    context: TaskReadContext,
    filters: TaskCursorFilters,
  ): Promise<TaskCursorListResult> {
    const anchor = decodeTaskCursor(filters.cursor, filters)
    await this.repository.syncLinkedCopies?.(context)
    const result = await this.repository.listCursorPageByWorkspace(context, {
      ...(anchor ? { anchor } : {}),
      ...(filters.contextFilter
        ? { contextFilter: filters.contextFilter }
        : {}),
      ...(filters.dateFrom ? { dateFrom: filters.dateFrom } : {}),
      dateMode: filters.dateMode,
      ...(filters.dateTo ? { dateTo: filters.dateTo } : {}),
      direction: filters.direction,
      limit: filters.limit,
      scope: filters.scope,
    })
    const lastTask = result.items.at(-1)
    const nextCursor =
      result.hasMore && lastTask
        ? encodeTaskCursor(
            {
              closedPriority:
                filters.scope === 'closed'
                  ? getClosedTaskCursorPriority(lastTask.status)
                  : null,
              createdAt: lastTask.createdAt,
              id: lastTask.id,
            },
            filters,
          )
        : null

    return {
      ...result,
      limit: filters.limit,
      nextCursor,
      returnedCount: result.items.length,
      truncated: result.hasMore,
    }
  }

  searchTasksCursor(context: TaskReadContext, filters: TaskContextPageFilters) {
    return this.listTasksCursor(context, {
      cursor: filters.cursor,
      dateMode: 'relevant',
      direction: 'desc',
      limit: Math.min(Math.max(filters.limit, 1), 500),
      scope: 'all',
      contextFilter: {
        asOfDate: filters.asOfDate,
        calendarOnly: filters.calendarOnly,
        from: filters.from,
        highPriorityOnly: filters.highPriorityOnly,
        search: filters.search?.trim().toLowerCase(),
        status: filters.status,
        timezone: filters.timezone,
        to: filters.to,
        userId: filters.userId,
      },
    })
  }

  async getTaskReadModel(
    context: TaskReadContext,
    filters: TaskReadModelFilters,
  ) {
    await this.repository.syncLinkedCopies?.(context)
    // Read the event watermark first. Any mutation committed after this point
    // keeps a larger event id and will be replayed by incremental sync even if
    // it races one of the bounded snapshot queries below.
    const eventCursor =
      await this.repository.getLatestEventIdByWorkspace(context)
    const oldestActiveLimit = Math.ceil(filters.activeLimit / 2)
    const newestActiveLimit = filters.activeLimit - oldestActiveLimit
    const historyCursorFilters = {
      dateMode: 'relevant' as const,
      direction: 'desc' as const,
      limit: filters.historyLimit,
      scope: 'closed' as const,
    }
    const dailyLoadTimeZone = context.clientTimeZone ?? 'UTC'
    const dailyLoadRange = getDayRangeUtc({
      localDate: filters.dateFrom,
      timeZone: dailyLoadTimeZone,
    })
    const [oldestActive, newestActive, range, history, dailyLoad] =
      await Promise.all([
        this.repository.listCursorPageByWorkspace(context, {
          dateMode: 'relevant',
          direction: 'asc',
          limit: oldestActiveLimit,
          scope: 'active',
        }),
        this.repository.listCursorPageByWorkspace(context, {
          dateMode: 'relevant',
          direction: 'desc',
          limit: newestActiveLimit,
          scope: 'active',
        }),
        this.repository.listCursorPageByWorkspace(context, {
          dateFrom: filters.dateFrom,
          dateMode: 'relevant',
          dateTo: filters.dateTo,
          direction: 'asc',
          limit: filters.rangeLimit,
          scope: 'all',
        }),
        this.repository.listCursorPageByWorkspace(context, {
          ...historyCursorFilters,
        }),
        this.repository.listCursorPageByWorkspace(context, {
          dailyLoad: { date: filters.dateFrom, ...dailyLoadRange },
          dateMode: 'planned',
          direction: 'asc',
          limit: filters.rangeLimit,
          scope: 'all',
        }),
      ])
    const activeItemsById = new Map<string, StoredTaskRecord>()

    for (const task of [...oldestActive.items, ...newestActive.items]) {
      activeItemsById.set(task.id, task)
    }

    const active = {
      items: [...activeItemsById.values()],
      totalCount: Math.max(oldestActive.totalCount, newestActive.totalCount),
    }
    const itemsById = new Map<string, StoredTaskRecord>()

    for (const task of [
      ...active.items,
      ...range.items,
      ...history.items,
      ...dailyLoad.items,
    ]) {
      itemsById.set(task.id, task)
    }

    const sources = {
      active: toTaskReadModelSource(active),
      dailyLoad: {
        ...toTaskReadModelSource(dailyLoad),
        date: filters.dateFrom,
        timeZone: dailyLoadTimeZone,
      },
      history: toTaskReadModelSource(history),
      range: toTaskReadModelSource(range),
    }
    const items = sortStoredTasks([...itemsById.values()])
    const lastHistoryTask = history.items.at(-1)
    const historyNextCursor =
      history.hasMore && lastHistoryTask
        ? encodeTaskCursor(
            {
              closedPriority: getClosedTaskCursorPriority(
                lastHistoryTask.status,
              ),
              createdAt: lastHistoryTask.createdAt,
              id: lastHistoryTask.id,
            },
            historyCursorFilters,
          )
        : null

    return {
      eventCursor,
      historyNextCursor,
      items,
      returnedCount: items.length,
      sources,
      totalCount: active.totalCount + history.totalCount,
      truncated:
        sources.active.truncated ||
        sources.dailyLoad.truncated ||
        sources.history.truncated ||
        sources.range.truncated,
    }
  }

  async getTask(context: TaskReadContext, taskId: string) {
    await this.repository.syncLinkedCopies?.(context)
    const task = await this.repository.findById(context, taskId)

    if (!task) {
      // После отвязки ссылка на предыдущий этап исчезает, но удалённая
      // запись по-прежнему занимает ID. Сохраняем прежний ответ для цепочек.
      const deleted = await this.repository.getDeletedTaskKind(context, taskId)
      throw new HttpError(
        404,
        'task_not_found',
        `Task "${taskId}" was not found.`,
        deleted === 'stage'
          ? { deletedStage: true }
          : deleted === 'task'
            ? { deletedTask: true }
            : undefined,
      )
    }

    return task
  }

  async listTaskEvents(context: TaskReadContext, filters?: TaskEventFilters) {
    await this.repository.syncLinkedCopies?.(context)
    return this.repository.listEventsByWorkspace(context, filters)
  }

  // Notifications only read committed events. Reconcile linked copies on
  // reconnect and at the regular interval, not once per edit.
  async readLiveTaskEvents(
    context: TaskReadContext,
    afterEventId: number,
    reconcile: boolean,
  ) {
    if (reconcile) await this.repository.syncLinkedCopies?.(context)
    const limit = 100
    const batch = await this.repository.listEventsByWorkspace(context, {
      afterEventId,
      limit,
    })
    if (batch.events.length < limit) return batch
    return {
      events: null,
      nextEventId: await this.repository.getLatestEventIdByWorkspace(context),
    }
  }

  createTask(context: TaskWriteContext, input: CreateTaskCommand['input']) {
    assertCanWriteTasks(context)
    assertCanUseSharedReviewWorkflow(context, input.requiresConfirmation)
    assertCanAssignTask(context, input.assigneeUserId)
    const reminderOffsets = normalizeTaskReminderOffsets(input)
    const resolvedInput = withClientReminderTimeZone(
      context,
      input,
      reminderOffsets,
    )

    assertCanUseTaskReminder(context, reminderOffsets, resolvedInput)

    return this.repository.create({
      context,
      input: resolvedInput.checklist
        ? {
            ...resolvedInput,
            checklist: mergeChecklistProgress(resolvedInput.checklist),
          }
        : resolvedInput,
    })
  }

  copyTaskToPersonal(
    context: TaskWriteContext,
    taskId: string,
    expectedVersion?: number,
  ) {
    assertCanWriteTasks(context)
    assertSharedWorkspaceTransferContext(context)

    return this.repository.findById(context, taskId).then((task) => {
      if (!task) {
        throw new HttpError(
          404,
          'task_not_found',
          `Task "${taskId}" was not found.`,
        )
      }

      assertCanCopySharedTaskToPersonal(context, task)

      const command = {
        context,
        task,
        targetWorkspace: requirePersonalWorkspaceTarget(context),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      }

      return this.repository.copyToPersonal(command)
    })
  }

  moveTaskToPersonal(
    context: TaskWriteContext,
    taskId: string,
    expectedVersion?: number,
  ) {
    assertCanWriteTasks(context)
    assertSharedWorkspaceTransferContext(context)

    return this.repository.findById(context, taskId).then((task) => {
      if (!task) {
        throw new HttpError(
          404,
          'task_not_found',
          `Task "${taskId}" was not found.`,
        )
      }

      assertCanMoveSharedTaskToPersonal(context, task)

      const command = {
        context,
        task,
        targetWorkspace: requirePersonalWorkspaceTarget(context),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      }

      return this.repository.moveToPersonal(command)
    })
  }

  // The offline queue can write before the first read of the owner's workspace.
  // Refresh linked series before validating any write that could invalidate
  // their pending history. Standalone schedule edits retain local precedence.
  private async taskForWrite(
    context: TaskWriteContext,
    taskId: string,
    changesStatus = false,
  ) {
    const task = await this.repository.findById(context, taskId)
    if (
      !task?.linkedTask ||
      !this.repository.syncLinkedCopies ||
      !(changesStatus || task.recurrence || task.routine)
    )
      return task
    await this.repository.syncLinkedCopies(context)
    return this.repository.findById(context, taskId)
  }

  async updateChecklist(
    context: TaskWriteContext,
    taskId: string,
    input: TaskChecklistUpdate,
  ) {
    assertCanWriteTasks(context)
    const task = await this.taskForWrite(context, taskId)
    if (!task) throw new TaskNotFoundError(taskId)
    assertCanManageSharedTaskStatus(context, task, 'in_progress')
    const { checklist } = task
    const item = checklist
      ?.flatMap((group) => group.items)
      .find((row) => row.id === input.itemId)
    if (!checklist || !item) {
      throw new HttpError(
        409,
        'checklist_item_missing',
        'Список изменился. Откройте задачу заново.',
      )
    }
    const apply = async (updateReceipt?: string) => {
      assertTaskVersion(task, input.expectedVersion)
      if (item.checked === input.checked) return task
      assertChecklistEditable(task)
      return this.repository.updateChecklist({
        context,
        task,
        updateReceipt,
        checklist: setChecklistItem(checklist, input.itemId, input.checked),
      })
    }
    return input.mutationId
      ? this.applyVersionedWrite(
          context,
          taskId,
          input.expectedVersion,
          input,
          apply,
        )
      : apply()
  }

  updateTask(
    context: TaskWriteContext,
    taskId: string,
    input: UpdateTaskCommand['input'],
  ) {
    assertCanWriteTasks(context)
    assertCanUseSharedReviewWorkflow(context, input.requiresConfirmation)
    assertCanAssignTask(context, input.assigneeUserId)
    const reminderOffsets = normalizeTaskReminderOffsets(input)
    const resolvedInput = withClientReminderTimeZone(
      context,
      input,
      reminderOffsets,
    )

    assertCanUseTaskReminder(context, reminderOffsets, resolvedInput)

    return this.taskForWrite(context, taskId).then(async (task) => {
      if (!task) {
        throw new HttpError(
          404,
          'task_not_found',
          `Task "${taskId}" was not found.`,
        )
      }

      assertCanManageSharedTask(context, task)
      assertCanManageTaskConfirmation(context, task, input.requiresConfirmation)

      if (resolvedInput.checklist !== undefined) {
        assertChecklistEditable(task)
        if (input.expectedVersion === undefined) {
          throw new HttpError(
            409,
            'checklist_version_required',
            'Обновите задачу перед изменением списка.',
          )
        }
      }

      const command: UpdateTaskCommand = {
        context,
        input:
          resolvedInput.checklist !== undefined
            ? {
                ...resolvedInput,
                checklist: mergeChecklistProgress(
                  resolvedInput.checklist,
                  task.checklist,
                ),
              }
            : resolvedInput,
        taskId,
      }

      if (input.expectedVersion !== undefined) {
        command.expectedVersion = input.expectedVersion
      }

      if (!input.mutationId || input.expectedVersion === undefined) {
        return this.repository.update(command)
      }

      return this.applyVersionedWrite(
        context,
        taskId,
        input.expectedVersion,
        input,
        (updateReceipt) =>
          this.repository.update({ ...command, updateReceipt }),
      )
    })
  }

  // A retry is acknowledged only for the same actor, command and exact
  // resulting version. A later edit still requires user review.
  private async applyVersionedWrite(
    context: TaskWriteContext,
    taskId: string,
    version: number,
    input: unknown,
    apply: (receipt: string) => Promise<StoredTaskRecord>,
  ) {
    const receipt = createHash('sha256')
      .update(JSON.stringify([context.actorUserId, taskId, input]))
      .digest('hex')
    try {
      return await apply(receipt)
    } catch (error) {
      if (error instanceof TaskVersionConflictError) {
        const saved = await this.repository.findById(context, taskId, receipt)
        if (saved?.version === version + 1) return saved
      }
      throw error
    }
  }

  private completionTime(
    completion: CreateTaskNextStageCommand['input']['completion'],
  ) {
    const now = this.now().toISOString()
    // Canonical UTC milliseconds are ordered lexicographically. A fast client
    // clock must not advance the series past the server's current day.
    return completion && completion.instantUtc < now
      ? completion.instantUtc
      : now
  }

  setTaskStatus(
    context: TaskWriteContext,
    taskId: string,
    status: UpdateTaskStatusCommand['status'],
    expectedVersion?: number,
    confirmedUncheckedIds?: string[],
    mutationId?: string,
    completion?: CreateTaskNextStageCommand['input']['completion'],
  ) {
    assertCanWriteTasks(context)
    assertCanUseSharedReviewStatus(context, status)

    return this.taskForWrite(context, taskId, true).then((task) => {
      if (!task) throw new TaskNotFoundError(taskId)
      assertCanManageSharedTaskStatus(context, task, status)
      assertCanCompleteConfirmedSharedTask(context, task, status)

      const apply = async (updateReceipt?: string) => {
        // A matching status alone cannot prove which device completed the task.
        assertTaskVersion(task, expectedVersion)
        if (
          task.status === status &&
          (status === 'done' || status === 'ready_for_review')
        ) {
          return task
        }
        const completedAt =
          status === 'done' ? this.completionTime(completion) : undefined
        const writeContext =
          completedAt && completion
            ? { ...context, clientTimeZone: completion.timeZone }
            : context
        if (completedAt) {
          assertChecklistCompletion(
            task,
            expectedVersion,
            confirmedUncheckedIds,
          )
          if (isActiveTaskStatus(task.status)) {
            const recurrence = buildNextRecurringOccurrence(
              writeContext,
              task,
              completedAt,
            )
            if (recurrence) {
              return this.repository.completeRecurring({
                ...recurrence,
                updateReceipt,
              })
            }
          }
        }
        const version =
          expectedVersion ?? (status === 'done' ? task.version : undefined)
        return this.repository.updateStatus({
          context: writeContext,
          completedAt,
          previousStatus: task.status,
          taskId,
          status,
          updateReceipt,
          ...(version !== undefined ? { expectedVersion: version } : {}),
        })
      }
      if (!mutationId || expectedVersion === undefined) return apply()
      return this.applyVersionedWrite(
        context,
        taskId,
        expectedVersion,
        {
          mutationId,
          expectedVersion,
          status,
          confirmedUncheckedIds,
          completion,
        },
        apply,
      )
    })
  }

  createNextTaskStage(
    context: TaskWriteContext,
    taskId: string,
    input: CreateTaskNextStageCommand['input'],
  ) {
    assertCanWriteTasks(context)

    return this.taskForWrite(context, taskId, true).then((task) => {
      if (!task) {
        throw new HttpError(
          404,
          'task_not_found',
          `Task "${taskId}" was not found.`,
        )
      }

      assertCanManageSharedTask(context, task)

      if (input.completeCurrent) {
        assertCanManageSharedTaskStatus(context, task, 'done')
        if (task.status !== 'done') {
          assertChecklistCompletion(
            task,
            input.expectedVersion,
            input.confirmedUncheckedIds,
          )
          input = {
            ...input,
            expectedVersion: input.expectedVersion ?? task.version,
          }
        }
        assertCanCompleteConfirmedSharedTask(context, task, 'done')
      }

      const command: CreateTaskNextStageCommand = {
        context:
          input.completeCurrent && input.completion
            ? { ...context, clientTimeZone: input.completion.timeZone }
            : context,
        input,
        taskId,
      }

      if (input.completeCurrent && isActiveTaskStatus(task.status)) {
        command.completedAt = this.completionTime(input.completion)
        const recurrence = buildNextRecurringOccurrence(
          command.context,
          task,
          command.completedAt,
        )
        if (recurrence) command.recurrence = recurrence
      }
      return this.repository.createNextStage(command)
    })
  }

  undoCreateNextTaskStage(
    context: TaskWriteContext,
    taskId: string,
    input: UndoTaskNextStageCommand['input'],
  ) {
    assertCanWriteTasks(context)

    return this.taskForWrite(context, taskId, true).then((task) => {
      if (!task) {
        throw new HttpError(
          404,
          'task_not_found',
          `Task "${taskId}" was not found.`,
        )
      }

      assertCanManageSharedTask(context, task)

      const command: UndoTaskNextStageCommand = {
        context,
        input,
        taskId,
      }

      return this.repository.undoCreateNextStage(command)
    })
  }

  detachTaskFromChain(
    context: TaskWriteContext,
    taskId: string,
    expectedVersion?: number,
  ) {
    assertCanWriteTasks(context)

    return this.taskForWrite(context, taskId).then((task) => {
      if (!task) {
        throw new HttpError(
          404,
          'task_not_found',
          `Task "${taskId}" was not found.`,
        )
      }

      assertCanManageSharedTask(context, task)

      const command: DetachTaskChainCommand = {
        context,
        taskId,
      }

      if (expectedVersion !== undefined) {
        command.expectedVersion = expectedVersion
      }

      return this.repository.detachFromChain(command)
    })
  }

  closeTaskChain(
    context: TaskWriteContext,
    taskId: string,
    expectedVersion?: number,
  ) {
    assertCanWriteTasks(context)

    return this.taskForWrite(context, taskId).then((task) => {
      if (!task) {
        throw new HttpError(
          404,
          'task_not_found',
          `Task "${taskId}" was not found.`,
        )
      }

      assertCanManageSharedTask(context, task)

      const command: CloseTaskChainCommand = {
        context,
        taskId,
      }

      if (expectedVersion !== undefined) {
        command.expectedVersion = expectedVersion
      }

      return this.repository.closeChain(command)
    })
  }

  setTaskSchedule(
    context: TaskWriteContext,
    taskId: string,
    schedule: UpdateTaskScheduleCommand['schedule'],
    expectedVersion?: number,
    mutationId?: string,
  ) {
    assertCanWriteTasks(context)

    return this.taskForWrite(context, taskId).then((task) => {
      if (!task) {
        throw new HttpError(
          404,
          'task_not_found',
          `Task "${taskId}" was not found.`,
        )
      }

      assertCanManageSharedTask(context, task)

      const command: UpdateTaskScheduleCommand = {
        context,
        taskId,
        schedule,
      }

      if (expectedVersion !== undefined) {
        command.expectedVersion = expectedVersion
      }

      if (!mutationId || expectedVersion === undefined)
        return this.repository.updateSchedule(command)
      return this.applyVersionedWrite(
        context,
        taskId,
        expectedVersion,
        { mutationId, expectedVersion, schedule },
        (updateReceipt) =>
          this.repository.updateSchedule({ ...command, updateReceipt }),
      )
    })
  }

  removeTask(
    context: TaskWriteContext,
    taskId: string,
    expectedVersion?: number,
  ) {
    assertCanWriteTasks(context)

    return Promise.resolve().then(async () => {
      const task = await this.taskForWrite(context, taskId)

      if (!task) {
        throw new HttpError(
          404,
          'task_not_found',
          `Task "${taskId}" was not found.`,
        )
      }

      assertCanDeleteSharedWorkspaceTask(context, task)

      const command: DeleteTaskCommand = {
        context,
        taskId,
      }

      if (expectedVersion !== undefined) {
        command.expectedVersion = expectedVersion
      }

      return this.repository.remove(command)
    })
  }
}

function assertChecklistEditable(task: StoredTaskRecord) {
  if (!isActiveTaskStatus(task.status)) {
    throw new HttpError(
      409,
      'checklist_closed',
      'Верните задачу в работу, чтобы изменить список.',
    )
  }
}

function assertTaskVersion(task: StoredTaskRecord, version?: number) {
  if (version !== undefined && task.version !== version) {
    throw new TaskVersionConflictError(task.id, version, task.version)
  }
}

function assertChecklistCompletion(
  task: StoredTaskRecord,
  version?: number,
  confirmed?: string[],
) {
  assertTaskVersion(task, version)
  const missing = uncheckedItems(task.checklist)
  if (
    missing.length &&
    (version === undefined ||
      missing.length !== confirmed?.length ||
      missing.some((item, index) => confirmed[index] !== item.id))
  ) {
    throw new HttpError(
      409,
      'checklist_incomplete',
      'В задаче остались неотмеченные пункты. Подтвердите завершение в карточке задачи.',
    )
  }
}

function assertCanWriteTasks(context: TaskWriteContext): void {
  if (!canWriteWorkspaceContent(context)) {
    throw new HttpError(
      403,
      'workspace_write_forbidden',
      'The current workspace access cannot write tasks.',
    )
  }
}

function assertCanAssignTask(
  context: TaskWriteContext,
  assigneeUserId: string | null,
): void {
  if (!assigneeUserId) {
    return
  }

  if (context.workspaceKind !== 'shared') {
    throw new HttpError(
      400,
      'task_assignee_shared_workspace_required',
      'Tasks can only be assigned inside shared workspaces.',
    )
  }
}

function assertCanUseTaskReminder(
  context: TaskWriteContext,
  reminderOffsets: number[],
  scheduleInput: {
    plannedDate: string | null
    plannedEndTime: string | null
    plannedStartTime: string | null
    reminderTimeZone?: string | undefined
  },
): void {
  if (reminderOffsets.length === 0) {
    return
  }

  if (context.workspaceKind !== 'personal') {
    throw new HttpError(
      400,
      'task_reminder_personal_workspace_required',
      'Task reminders are supported only inside personal workspaces.',
    )
  }

  const normalizedSchedule = normalizeTaskSchedule(scheduleInput)

  if (!normalizedSchedule.plannedDate || !normalizedSchedule.plannedStartTime) {
    throw new HttpError(
      400,
      'task_reminder_start_time_required',
      'Task reminders require both a planned date and a planned start time.',
    )
  }

  if (!scheduleInput.reminderTimeZone) {
    return
  }

  try {
    new Intl.DateTimeFormat('en-US', {
      timeZone: scheduleInput.reminderTimeZone,
    }).format(new Date())
  } catch {
    throw new HttpError(
      400,
      'task_reminder_invalid_timezone',
      'Task reminder timezone is invalid.',
    )
  }
}

function withClientReminderTimeZone<
  TInput extends { reminderTimeZone?: string | undefined },
>(context: TaskWriteContext, input: TInput, reminderOffsets: number[]): TInput {
  if (
    reminderOffsets.length === 0 ||
    input.reminderTimeZone?.trim() ||
    !context.clientTimeZone
  ) {
    return input
  }

  return {
    ...input,
    reminderTimeZone: context.clientTimeZone,
  }
}

function assertCanUseSharedReviewWorkflow(
  context: TaskWriteContext,
  requiresConfirmation: boolean,
): void {
  if (!requiresConfirmation || context.workspaceKind === 'shared') {
    return
  }

  throw new HttpError(
    400,
    'task_confirmation_shared_workspace_required',
    'Confirmation workflow is supported only inside shared workspaces.',
  )
}

function assertSharedWorkspaceTransferContext(context: TaskWriteContext): void {
  if (context.workspaceKind === 'shared') {
    return
  }

  throw new HttpError(
    400,
    'task_transfer_shared_workspace_required',
    'Tasks can only be copied or moved to personal workspace from a shared workspace.',
  )
}

function requirePersonalWorkspaceTarget(
  context: TaskWriteContext,
): NonNullable<TaskWriteContext['personalWorkspace']> {
  if (context.personalWorkspace?.id) {
    return context.personalWorkspace
  }

  throw new HttpError(
    400,
    'personal_workspace_not_found',
    'Personal workspace was not found for the current actor.',
  )
}

function assertCanCopySharedTaskToPersonal(
  context: TaskWriteContext,
  task: StoredTaskRecord,
): void {
  if (
    canManageSharedTask(context, task) &&
    (!task.requiresConfirmation || task.authorUserId === context.actorUserId)
  ) {
    return
  }

  throw new HttpError(
    403,
    'task_copy_to_personal_forbidden',
    'Only an actor who can manage this shared task can copy it to personal workspace. Confirmation-required tasks can only be copied by the task author.',
  )
}

function assertCanMoveSharedTaskToPersonal(
  context: TaskWriteContext,
  task: StoredTaskRecord,
): void {
  if (task.authorUserId === context.actorUserId) {
    return
  }

  throw new HttpError(
    403,
    'task_move_to_personal_forbidden',
    'Only the task author can move this task to personal workspace.',
  )
}

function assertCanUseSharedReviewStatus(
  context: TaskWriteContext,
  status: UpdateTaskStatusCommand['status'],
): void {
  if (status !== 'ready_for_review' || context.workspaceKind === 'shared') {
    return
  }

  throw new HttpError(
    400,
    'task_review_status_shared_workspace_required',
    'Review status is supported only inside shared workspaces.',
  )
}

function assertCanCompleteConfirmedSharedTask(
  context: TaskWriteContext,
  task: StoredTaskRecord,
  status: UpdateTaskStatusCommand['status'],
): void {
  if (
    context.workspaceKind !== 'shared' ||
    !task.requiresConfirmation ||
    status !== 'done'
  ) {
    return
  }

  if (task.authorUserId === context.actorUserId) {
    return
  }

  throw new HttpError(
    403,
    'task_confirmation_required',
    'Only the task author can complete this task when confirmation is required.',
  )
}

function assertCanManageSharedTask(
  context: TaskWriteContext,
  task: StoredTaskRecord,
): void {
  if (
    context.workspaceKind !== 'shared' ||
    canManageSharedTask(context, task)
  ) {
    return
  }

  throw new HttpError(
    403,
    'task_manage_forbidden',
    'Only the task author, workspace owner, or group admin can edit or reschedule this shared workspace task.',
  )
}

function assertCanManageSharedTaskStatus(
  context: TaskWriteContext,
  task: StoredTaskRecord,
  status: UpdateTaskStatusCommand['status'],
): void {
  if (context.workspaceKind !== 'shared') {
    return
  }

  if (
    canManageSharedTask(context, task) ||
    canAssigneeChangeSharedTaskStatus(context, task, status)
  ) {
    return
  }

  throw new HttpError(
    403,
    'task_status_forbidden',
    'Only the task author, assignee, workspace owner, or group admin can change this shared workspace task status. The assignee may only switch it to in progress or ready for review.',
  )
}

function assertCanManageTaskConfirmation(
  context: TaskWriteContext,
  task: StoredTaskRecord,
  nextRequiresConfirmation: boolean,
): void {
  if (
    context.workspaceKind !== 'shared' ||
    task.requiresConfirmation === nextRequiresConfirmation
  ) {
    return
  }

  if (task.authorUserId === context.actorUserId) {
    return
  }

  throw new HttpError(
    403,
    'task_confirmation_manage_forbidden',
    'Only the task author can change confirmation requirements.',
  )
}

function canManageSharedTask(
  context: TaskWriteContext,
  task: StoredTaskRecord,
): boolean {
  if (task.authorUserId === context.actorUserId) {
    return true
  }

  if (task.assigneeUserId === context.actorUserId) {
    return false
  }

  return context.role === 'owner' || context.groupRole === 'group_admin'
}

function canAssigneeChangeSharedTaskStatus(
  context: TaskWriteContext,
  task: StoredTaskRecord,
  status: UpdateTaskStatusCommand['status'],
): boolean {
  if (task.assigneeUserId !== context.actorUserId) {
    return false
  }

  if (status === 'in_progress') {
    return isActiveTaskStatus(task.status)
  }

  if (status === 'ready_for_review') {
    return (
      task.status === 'todo' ||
      task.status === 'in_progress' ||
      task.status === 'ready_for_review'
    )
  }

  return false
}

function assertCanDeleteSharedWorkspaceTask(
  context: TaskWriteContext,
  task: StoredTaskRecord,
): void {
  if (context.workspaceKind !== 'shared') {
    return
  }

  if (
    task.authorUserId === context.actorUserId ||
    (task.assigneeUserId !== context.actorUserId &&
      (context.role === 'owner' || context.groupRole === 'group_admin'))
  ) {
    return
  }

  throw new HttpError(
    403,
    'task_delete_forbidden',
    'Only the task author, workspace owner, or group admin can delete this task.',
  )
}
