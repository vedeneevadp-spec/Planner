import {
  generateUuidV7,
  getCurrentInstantMs,
  toIsoUtc,
  uncheckedItems,
} from '@planner/contracts'

import { HttpError } from '../../bootstrap/http-error.js'
import { matchesTaskContextFilter } from './task.context-filter.js'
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
  StoredTaskEventRecord,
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
  applyTaskSchedule,
  applyTaskStatus,
  applyTaskUpdate,
  createStoredTaskRecord,
  getClosedTaskCursorPriority,
  isActiveTaskStatus,
  markTaskDeleted,
  matchesTaskFilters,
  sortStoredTasks,
} from './task.shared.js'

export class MemoryTaskRepository implements TaskRepository {
  constructor(
    private readonly findAssignee?: (
      context: Pick<TaskReadContext, 'actorUserId' | 'workspaceId'>,
      userId: string,
    ) => string | undefined,
  ) {}

  private resolveAssignee(
    context: CreateTaskCommand['context'],
    task: StoredTaskRecord,
    previousAssigneeUserId?: string | null,
  ) {
    if (!task.assigneeUserId || !this.findAssignee) return
    const name = this.findAssignee(context, task.assigneeUserId)
    if (name === undefined) {
      if (task.assigneeUserId === previousAssigneeUserId) {
        task.assigneeUserId = null
        return
      }
      throw new HttpError(
        400,
        'task_assignee_not_found',
        'The selected assignee is not a participant of this workspace.',
      )
    }
    task.assigneeDisplayName = name
  }

  private withCurrentAssignee(
    context: TaskReadContext,
    task: StoredTaskRecord,
  ) {
    if (!task.assigneeUserId || !this.findAssignee) return task
    const name = this.findAssignee(context, task.assigneeUserId)
    return { ...task, assigneeDisplayName: name ?? null }
  }

  private readonly updateReceipts = new Map<string, string>()
  private readonly stageCompletions = new Map<
    string,
    {
      stageId: string
      version: number
      previous: StoredTaskRecord['status']
    }
  >()
  private readonly occurrences = new Map<
    string,
    {
      sourceId: string
      seriesId: string
      period: string
      stageId?: string | undefined
    }
  >()
  private readonly events: StoredTaskEventRecord[] = []
  private nextEventId = 1
  private readonly tasks = new Map<string, StoredTaskRecord>()

  listByWorkspace(
    context: TaskReadContext,
    filters?: TaskListFilters,
  ): Promise<StoredTaskRecord[]> {
    const tasks = [...this.tasks.values()].filter(
      (task) =>
        task.workspaceId === context.workspaceId &&
        matchesTaskFilters(task, filters),
    )

    const sortedTasks = sortStoredTasks(tasks)

    if (filters?.limit === undefined && filters?.offset === undefined) {
      return Promise.resolve(
        sortedTasks.map((task) => this.withCurrentAssignee(context, task)),
      )
    }

    const offset = filters.offset ?? 0
    const limit = filters.limit ?? 100

    return Promise.resolve(
      sortedTasks
        .slice(offset, offset + limit)
        .map((task) => this.withCurrentAssignee(context, task)),
    )
  }

  listPageByWorkspace(
    context: TaskReadContext,
    filters: TaskListFilters = {},
  ): Promise<TaskListPageResult> {
    const offset = filters.offset ?? 0
    const limit = filters.limit ?? 100
    const tasks = [...this.tasks.values()].filter(
      (task) =>
        task.workspaceId === context.workspaceId &&
        matchesTaskFilters(task, filters),
    )
    const sortedTasks = sortStoredTasks(tasks)
    const items = sortedTasks.slice(offset, offset + limit)
    const nextOffset = offset + items.length

    return Promise.resolve({
      hasMore: nextOffset < sortedTasks.length,
      items: items.map((task) => this.withCurrentAssignee(context, task)),
      limit,
      nextOffset: nextOffset < sortedTasks.length ? nextOffset : null,
      offset,
    })
  }

  listCursorPageByWorkspace(
    context: TaskReadContext,
    query: TaskCursorPageQuery,
  ): Promise<TaskCursorPageResult> {
    const matchingTasks = [...this.tasks.values()].filter(
      (task) =>
        task.workspaceId === context.workspaceId &&
        matchesTaskCursorQuery(task, query),
    )
    const totalCount = matchingTasks.length
    const orderedTasks = matchingTasks.sort((left, right) =>
      compareTaskCursorOrder(left, right, query),
    )
    const afterCursor = query.anchor
      ? orderedTasks.filter((task) => compareTaskToCursor(task, query) > 0)
      : orderedTasks
    const items = afterCursor.slice(0, query.limit)

    return Promise.resolve({
      hasMore: afterCursor.length > items.length,
      items: items.map((task) => this.withCurrentAssignee(context, task)),
      totalCount,
    })
  }

  findById(
    context: TaskReadContext,
    taskId: string,
    updateReceipt?: string,
  ): Promise<StoredTaskRecord | null> {
    const task = this.tasks.get(taskId)

    if (
      !task ||
      (updateReceipt !== undefined &&
        this.updateReceipts.get(taskId) !== updateReceipt) ||
      task.workspaceId !== context.workspaceId ||
      task.deletedAt !== null
    ) {
      return Promise.resolve(null)
    }

    return Promise.resolve(this.withCurrentAssignee(context, task))
  }

  getDeletedTaskKind(
    context: TaskReadContext,
    taskId: string,
  ): Promise<'task' | 'stage' | null> {
    const task = this.tasks.get(taskId)
    if (task?.workspaceId !== context.workspaceId || !task.deletedAt)
      return Promise.resolve(null)
    return Promise.resolve(task.previousTaskId ? 'stage' : 'task')
  }

  listEventsByWorkspace(
    context: TaskReadContext,
    filters: TaskEventFilters = {},
  ): Promise<TaskEventListResult> {
    const afterEventId = filters.afterEventId ?? 0
    const limit = filters.limit ?? 500
    const events = this.events
      .filter(
        (event) =>
          event.workspaceId === context.workspaceId &&
          event.id > afterEventId &&
          (!filters.taskId || event.taskId === filters.taskId),
      )
      .sort((left, right) => left.id - right.id)
      .slice(0, limit)

    return Promise.resolve({
      events,
      nextEventId: events.at(-1)?.id ?? afterEventId,
    })
  }

  getLatestEventIdByWorkspace(context: TaskReadContext): Promise<number> {
    const latestEventId = this.events
      .filter((event) => event.workspaceId === context.workspaceId)
      .reduce((latest, event) => Math.max(latest, event.id), 0)

    return Promise.resolve(latestEventId)
  }

  create(command: CreateTaskCommand): Promise<StoredTaskRecord> {
    const existingTask = command.input.id
      ? this.tasks.get(command.input.id)
      : undefined

    if (
      existingTask &&
      existingTask.workspaceId === command.context.workspaceId &&
      existingTask.deletedAt === null
    ) {
      return Promise.resolve(
        this.withCurrentAssignee(command.context, existingTask),
      )
    }

    if (existingTask) throw new TaskIdConflictError()

    const task = createStoredTaskRecord(command.input, {
      authorDisplayName: command.context.actorDisplayName,
      authorUserId: command.context.actorUserId,
      clientTimeZone: command.context.clientTimeZone,
      workspaceId: command.context.workspaceId,
    })

    this.resolveAssignee(command.context, task)
    this.tasks.set(task.id, task)
    this.appendTaskEvent(command, {
      eventType: 'task.created',
      payload: {
        origin: 'manual',
        task,
      },
      taskId: task.id,
    })

    return Promise.resolve(task)
  }

  private saveUpdateReceipt(taskId: string, receipt: string | undefined) {
    if (receipt) this.updateReceipts.set(taskId, receipt)
    else this.updateReceipts.delete(taskId)
  }

  completeRecurring(
    command: CompleteRecurringTaskCommand,
  ): Promise<StoredTaskRecord> {
    const task = this.getTaskOrThrow(command.taskId, command.context)
    this.assertVersion(task, command.expectedVersion)
    if (task.status === 'done') return Promise.resolve(task)
    const completedTask = applyTaskStatus(
      task,
      'done',
      undefined,
      command.completedAt,
    )
    this.saveUpdateReceipt(task.id, command.updateReceipt)
    this.tasks.set(completedTask.id, completedTask)
    this.appendTaskEvent(command, {
      eventType: 'task.status_changed',
      payload: {
        status: completedTask.status,
        version: completedTask.version,
      },
      taskId: completedTask.id,
    })
    this.propagateLinkedTaskStatus(
      { ...command, status: 'done' },
      completedTask,
      { recurrence: command },
    )
    return Promise.resolve(completedTask)
  }

  private ensureNextOccurrence(
    command: CompleteRecurringTaskCommand,
    source: StoredTaskRecord,
    stageId?: string,
  ) {
    const existingNextOccurrence = [...this.tasks.values()].some(
      (candidate) => {
        if (
          candidate.workspaceId !== command.context.workspaceId ||
          candidate.deletedAt !== null
        )
          return false
        const origin = this.occurrences.get(candidate.id)
        return (
          (origin?.sourceId === command.taskId &&
            origin.seriesId === command.recurrenceSeriesId) ||
          (candidate.plannedDate === command.nextPlannedDate &&
            (candidate.recurrence?.seriesId === command.recurrenceSeriesId ||
              candidate.routine?.seriesId === command.recurrenceSeriesId))
        )
      },
    )

    if (!existingNextOccurrence) {
      const parent = source.linkedTask
        ? this.findSuccessor(
            source.linkedTask.id,
            command.recurrenceSeriesId,
            command.nextPlannedDate,
          )
        : undefined
      const nextTask = createStoredTaskRecord(command.nextTaskInput, {
        linkedTask: parent
          ? { id: parent.id, workspaceId: parent.workspaceId }
          : null,
        sourceWorkspace: parent ? (source.sourceWorkspace ?? null) : null,
        authorDisplayName: command.context.actorDisplayName,
        authorUserId: command.context.actorUserId,
        clientTimeZone: command.context.clientTimeZone,
        workspaceId: command.context.workspaceId,
      })
      this.occurrences.set(nextTask.id, {
        sourceId: command.taskId,
        seriesId: command.recurrenceSeriesId,
        period: command.nextPlannedDate,
        stageId,
      })
      this.tasks.set(nextTask.id, nextTask)
      this.appendTaskEvent(command, {
        eventType: 'task.created',
        payload: { origin: 'recurrence', task: nextTask },
        taskId: nextTask.id,
      })
    }
  }

  createNextStage(
    command: CreateTaskNextStageCommand,
  ): Promise<TaskNextStageResult> {
    const task = this.getTaskOrThrow(command.taskId, command.context)
    this.assertVersion(task, command.input.expectedVersion)

    const now = new Date().toISOString()
    const chainId = task.chainId ?? command.input.chainId ?? generateUuidV7()
    const nextTaskId = command.input.nextTaskId ?? generateUuidV7()

    if (this.tasks.has(nextTaskId)) {
      throw new TaskIdConflictError()
    }

    const currentStageIndex = task.stageIndex ?? 1
    let lastIndex = currentStageIndex
    for (const sibling of this.tasks.values()) {
      if (
        !sibling.deletedAt &&
        sibling.workspaceId === task.workspaceId &&
        sibling.chainId === chainId
      )
        lastIndex = Math.max(lastIndex, sibling.stageIndex ?? 0)
    }
    const currentStageType = task.stageType ?? 'task'
    const currentTask: StoredTaskRecord = {
      ...task,
      chainId,
      completionType: command.input.completeCurrent
        ? 'advanced'
        : task.completionType,
      completedAt: command.input.completeCurrent
        ? (command.completedAt ?? now)
        : task.completedAt,
      previousTaskId: task.previousTaskId ?? null,
      stageIndex: currentStageIndex,
      stageType: currentStageType,
      status: command.input.completeCurrent ? 'done' : task.status,
      updatedAt: now,
      version: task.version + 1,
    }
    const nextTask: StoredTaskRecord = {
      ...task,
      linkedTask: null,
      sourceWorkspace: null,
      checklist: undefined,
      chainId,
      completionType: null,
      completedAt: null,
      createdAt: now,
      deletedAt: null,
      dueDate: null,
      id: nextTaskId,
      note:
        command.input.note !== undefined
          ? command.input.note.trim()
          : task.note,
      plannedDate: command.input.plannedDate ?? null,
      plannedEndTime: null,
      plannedStartTime: null,
      previousTaskId: task.id,
      recurrence: null,
      remindBeforeStart: undefined,
      reminderOffsets: undefined,
      routine: null,
      schedule: null,
      stageIndex: lastIndex + 1,
      stageType: command.input.stageType ?? 'task',
      status: 'todo',
      title: command.input.title?.trim() || task.title,
      updatedAt: now,
      version: 1,
    }

    this.tasks.set(currentTask.id, currentTask)
    this.tasks.set(nextTask.id, nextTask)
    this.appendTaskEvent(command, {
      eventType: command.input.completeCurrent
        ? 'task.status_changed'
        : 'task.updated',
      payload: {
        chainId,
        completionType: currentTask.completionType,
        stageIndex: currentTask.stageIndex,
        status: currentTask.status,
        version: currentTask.version,
      },
      taskId: currentTask.id,
    })
    this.appendTaskEvent(command, {
      eventType: 'task.created',
      payload: {
        origin: 'next_stage',
        task: nextTask,
      },
      taskId: nextTask.id,
    })

    if (command.input.completeCurrent && isActiveTaskStatus(task.status)) {
      this.propagateLinkedTaskStatus(
        {
          context: command.recurrence?.context ?? command.context,
          taskId: task.id,
          status: 'done',
          completedAt: currentTask.completedAt ?? now,
        },
        currentTask,
        { recurrence: command.recurrence, stageId: nextTask.id },
      )
    }
    return Promise.resolve({
      currentTask,
      nextTask,
      undo: {
        createdTaskExpectedVersion: nextTask.version,
        createdTaskId: nextTask.id,
        previousChainId: task.chainId ?? null,
        previousCompletionType: task.completionType ?? null,
        previousCompletedAt: task.completedAt,
        previousPreviousTaskId: task.previousTaskId ?? null,
        previousStageIndex: task.stageIndex ?? null,
        previousStageType: task.stageType ?? null,
        previousStatus: task.status,
        previousTaskExpectedVersion: currentTask.version,
      },
    })
  }

  closeChain(command: CloseTaskChainCommand): Promise<StoredTaskRecord> {
    const task = this.getTaskOrThrow(command.taskId, command.context)

    this.assertVersion(task, command.expectedVersion)

    return Promise.resolve(task)
  }

  copyToPersonal(
    command: CopyTaskToPersonalCommand,
  ): Promise<StoredTaskRecord> {
    const sourceTask = this.getTaskOrThrow(command.task.id, command.context)
    this.assertVersion(sourceTask, command.expectedVersion)

    const task = this.createPersonalTaskFromSource(command, {
      isLinkedCopy: true,
    })

    this.tasks.set(task.id, task)
    this.appendTaskEvent(
      { context: this.createTargetContext(command) },
      {
        eventType: 'task.created',
        payload: {
          task,
        },
        taskId: task.id,
      },
    )

    return Promise.resolve(task)
  }

  moveToPersonal(
    command: MoveTaskToPersonalCommand,
  ): Promise<StoredTaskRecord> {
    const sourceTask = this.getTaskOrThrow(command.task.id, command.context)
    this.assertVersion(sourceTask, command.expectedVersion)

    const task = this.createPersonalTaskFromSource(command, {
      isLinkedCopy: false,
    })
    const deletedTask = markTaskDeleted(sourceTask)

    this.tasks.set(task.id, task)
    this.tasks.set(sourceTask.id, deletedTask)
    this.appendTaskEvent(
      { context: this.createTargetContext(command) },
      {
        eventType: 'task.created',
        payload: {
          task,
        },
        taskId: task.id,
      },
    )
    this.appendTaskEvent(command, {
      eventType: 'task.deleted',
      payload: {
        deletedAt: deletedTask.deletedAt,
        version: deletedTask.version,
      },
      taskId: sourceTask.id,
    })

    return Promise.resolve(task)
  }

  undoCreateNextStage(
    command: UndoTaskNextStageCommand,
  ): Promise<UndoTaskNextStageResult> {
    const task = this.getTaskOrThrow(command.taskId, command.context)
    const createdTask = this.getTaskOrThrow(
      command.input.createdTaskId,
      command.context,
    )
    this.assertVersion(task, command.input.previousTaskExpectedVersion)
    this.assertVersion(createdTask, command.input.createdTaskExpectedVersion)

    if (createdTask.previousTaskId !== task.id) {
      throw new TaskNotFoundError(command.input.createdTaskId)
    }

    const now = new Date().toISOString()
    const currentTask: StoredTaskRecord = {
      ...task,
      chainId: command.input.previousChainId,
      completionType:
        command.input.previousStatus === 'done'
          ? (command.input.previousCompletionType ?? 'completed')
          : null,
      completedAt: command.input.previousCompletedAt,
      previousTaskId: command.input.previousPreviousTaskId,
      stageIndex: command.input.previousStageIndex,
      stageType: command.input.previousStageType,
      status: command.input.previousStatus,
      updatedAt: now,
      version: task.version + 1,
    }
    const removedTask = markTaskDeleted(createdTask, now)

    this.tasks.set(currentTask.id, currentTask)
    this.tasks.set(removedTask.id, removedTask)
    this.appendTaskEvent(command, {
      eventType: 'task.updated',
      payload: {
        chainId: currentTask.chainId,
        status: currentTask.status,
        version: currentTask.version,
      },
      taskId: currentTask.id,
    })
    this.appendTaskEvent(command, {
      eventType: 'task.deleted',
      payload: {
        deletedAt: removedTask.deletedAt,
        version: removedTask.version,
      },
      taskId: removedTask.id,
    })

    const restored = this.propagateLinkedTaskStatus(
      { context: command.context, taskId: task.id, status: currentTask.status },
      currentTask,
      { undoStageId: createdTask.id },
    )
    const removable = new Set<string>()
    for (const [id, origin] of this.occurrences) {
      if (
        !restored.includes(origin.sourceId) ||
        origin.stageId !== createdTask.id
      )
        continue
      const occurrence = this.tasks.get(id)
      if (occurrence?.version === 1 && !occurrence.deletedAt) removable.add(id)
    }
    // A surviving edited copy must keep its shared counterpart.
    for (const row of this.tasks.values()) {
      if (!row.deletedAt && row.linkedTask && !removable.has(row.id))
        removable.delete(row.linkedTask.id)
    }
    for (const id of removable) {
      const occurrence = this.tasks.get(id)
      if (occurrence) {
        const removed = markTaskDeleted(occurrence, now)
        this.tasks.set(id, removed)
        this.appendTaskEvent(
          { context: { ...command.context, workspaceId: removed.workspaceId } },
          {
            eventType: 'task.deleted',
            taskId: id,
            payload: { deletedAt: now, version: removed.version },
          },
        )
      }
    }
    return Promise.resolve({
      currentTask,
      removedTaskId: removedTask.id,
    })
  }

  detachFromChain(command: DetachTaskChainCommand): Promise<StoredTaskRecord> {
    const task = this.getTaskOrThrow(command.taskId, command.context)
    this.assertVersion(task, command.expectedVersion)

    const now = new Date().toISOString()
    const nextTask: StoredTaskRecord = {
      ...task,
      chainId: null,
      completionType: task.status === 'done' ? 'completed' : null,
      previousTaskId: null,
      stageIndex: null,
      stageType: null,
      updatedAt: now,
      version: task.version + 1,
    }

    this.tasks.set(nextTask.id, nextTask)
    this.appendTaskEvent(command, {
      eventType: 'task.updated',
      payload: {
        chainId: null,
        version: nextTask.version,
      },
      taskId: nextTask.id,
    })

    return Promise.resolve(nextTask)
  }

  updateChecklist(command: UpdateChecklistCommand): Promise<StoredTaskRecord> {
    const current = this.getTaskOrThrow(command.task.id, command.context)
    this.assertVersion(current, command.task.version)
    const nextTask = {
      ...current,
      checklist: command.checklist,
      updatedAt: toIsoUtc(getCurrentInstantMs()),
      version: current.version + 1,
    }
    this.tasks.set(current.id, nextTask)
    this.saveUpdateReceipt(current.id, command.updateReceipt)
    this.appendTaskEvent(command, {
      eventType: 'task.updated',
      payload: { version: nextTask.version },
      taskId: current.id,
    })
    return Promise.resolve(nextTask)
  }

  update(command: UpdateTaskCommand): Promise<StoredTaskRecord> {
    const task = this.getTaskOrThrow(command.taskId, command.context)
    this.assertVersion(task, command.expectedVersion)

    const nextTask = applyTaskUpdate(
      task,
      command.input,
      undefined,
      command.context.clientTimeZone,
    )
    this.resolveAssignee(command.context, nextTask, task.assigneeUserId)
    this.saveUpdateReceipt(command.taskId, command.updateReceipt)
    this.tasks.set(nextTask.id, nextTask)
    this.appendTaskEvent(command, {
      eventType: 'task.updated',
      payload: {
        task: nextTask,
        version: nextTask.version,
      },
      taskId: nextTask.id,
    })

    return Promise.resolve(nextTask)
  }

  updateStatus(command: UpdateTaskStatusCommand): Promise<StoredTaskRecord> {
    const task = this.getTaskOrThrow(command.taskId, command.context)
    this.assertVersion(task, command.expectedVersion)

    const nextTask = applyTaskStatus(
      task,
      command.status,
      undefined,
      command.completedAt,
    )
    this.saveUpdateReceipt(task.id, command.updateReceipt)
    this.tasks.set(nextTask.id, nextTask)
    this.appendTaskEvent(command, {
      eventType: 'task.status_changed',
      payload: {
        previousStatus: command.previousStatus ?? null,
        status: nextTask.status,
        version: nextTask.version,
      },
      taskId: nextTask.id,
    })
    this.propagateLinkedTaskStatus(command, nextTask)

    return Promise.resolve(nextTask)
  }

  updateSchedule(
    command: UpdateTaskScheduleCommand,
  ): Promise<StoredTaskRecord> {
    const task = this.getTaskOrThrow(command.taskId, command.context)
    this.assertVersion(task, command.expectedVersion)

    const nextTask = applyTaskSchedule(
      task,
      command.schedule,
      undefined,
      command.context.clientTimeZone,
    )
    this.tasks.set(nextTask.id, nextTask)
    this.saveUpdateReceipt(command.taskId, command.updateReceipt)
    this.appendTaskEvent(command, {
      eventType: 'task.updated',
      payload: {
        plannedDate: nextTask.plannedDate,
        plannedEndTime: nextTask.plannedEndTime,
        plannedStartTime: nextTask.plannedStartTime,
        version: nextTask.version,
      },
      taskId: nextTask.id,
    })

    return Promise.resolve(nextTask)
  }

  remove(command: DeleteTaskCommand): Promise<void> {
    const task = this.getTaskOrThrow(command.taskId, command.context)
    this.assertVersion(task, command.expectedVersion)

    const deletedTask = markTaskDeleted(task)
    this.tasks.set(task.id, deletedTask)
    this.appendTaskEvent(command, {
      eventType: 'task.deleted',
      payload: {
        deletedAt: deletedTask.deletedAt,
        version: deletedTask.version,
      },
      taskId: task.id,
    })

    // A personal copy survives deletion of its shared source. Later periods
    // have their own links and keep syncing independently.
    for (const copy of this.tasks.values()) {
      if (copy.deletedAt || copy.linkedTask?.id !== task.id) continue
      const version = copy.version + 1
      this.tasks.set(copy.id, {
        ...copy,
        linkedTask: null,
        sourceWorkspace: null,
        version,
        updatedAt: deletedTask.updatedAt,
      })
      this.appendTaskEvent(
        {
          context: {
            ...command.context,
            workspaceId: copy.workspaceId,
            actorUserId: copy.authorUserId ?? command.context.actorUserId,
          },
        },
        {
          eventType: 'task.updated',
          payload: { version },
          taskId: copy.id,
        },
      )
    }

    return Promise.resolve()
  }

  private getTaskOrThrow(
    taskId: string,
    context: TaskReadContext,
  ): StoredTaskRecord {
    const task = this.tasks.get(taskId)

    if (
      !task ||
      task.workspaceId !== context.workspaceId ||
      task.deletedAt !== null
    ) {
      throw new TaskNotFoundError(taskId)
    }

    return this.withCurrentAssignee(context, task)
  }

  private assertVersion(
    task: StoredTaskRecord,
    expectedVersion: number | undefined,
  ): void {
    if (expectedVersion === undefined) {
      return
    }

    if (task.version !== expectedVersion) {
      throw new TaskVersionConflictError(task.id, expectedVersion, task.version)
    }
  }

  private appendTaskEvent(
    command:
      | CreateTaskCommand
      | { context: CreateTaskCommand['context'] }
      | CloseTaskChainCommand
      | CopyTaskToPersonalCommand
      | CreateTaskNextStageCommand
      | DeleteTaskCommand
      | DetachTaskChainCommand
      | MoveTaskToPersonalCommand
      | UndoTaskNextStageCommand
      | UpdateTaskCommand
      | UpdateTaskScheduleCommand
      | UpdateTaskStatusCommand,
    event: {
      eventType: string
      payload: Record<string, unknown>
      taskId: string
    },
  ): void {
    this.events.push({
      actorUserId: command.context.actorUserId,
      eventId: generateUuidV7(),
      eventType: event.eventType,
      id: this.nextEventId,
      occurredAt: new Date().toISOString(),
      payload: event.payload,
      taskId: event.taskId,
      workspaceId: command.context.workspaceId,
    })
    this.nextEventId += 1
  }

  private createPersonalTaskFromSource(
    command: CopyTaskToPersonalCommand | MoveTaskToPersonalCommand,
    options: {
      isLinkedCopy: boolean
    },
  ): StoredTaskRecord {
    const now = new Date().toISOString()
    const sourceTask = command.task

    return {
      ...sourceTask,
      assigneeDisplayName: null,
      assigneeUserId: null,
      authorDisplayName: command.context.actorDisplayName,
      authorUserId: command.context.actorUserId,
      createdAt: now,
      deletedAt: null,
      id: generateUuidV7(),
      linkedTask: options.isLinkedCopy
        ? {
            id: sourceTask.id,
            workspaceId: sourceTask.workspaceId,
          }
        : null,
      project: '',
      projectId: null,
      remindBeforeStart: undefined,
      reminderOffsets: undefined,
      requiresConfirmation: false,
      sourceWorkspace: options.isLinkedCopy
        ? {
            id: sourceTask.workspaceId,
            name: command.context.workspaceName ?? 'Shared workspace',
          }
        : null,
      sphereId: null,
      updatedAt: now,
      version: 1,
      workspaceId: command.targetWorkspace.id,
    }
  }

  private createTargetContext(
    command: CopyTaskToPersonalCommand | MoveTaskToPersonalCommand,
  ): CreateTaskCommand['context'] {
    return {
      ...command.context,
      groupRole: null,
      personalWorkspace: command.context.personalWorkspace,
      role: 'owner',
      workspaceId: command.targetWorkspace.id,
      workspaceKind: 'personal',
      workspaceName: command.targetWorkspace.name,
    }
  }

  private findSuccessor(taskId: string, seriesId?: string, period?: string) {
    for (const [id, origin] of this.occurrences) {
      if (
        origin.sourceId !== taskId ||
        (seriesId !== undefined &&
          (origin.seriesId !== seriesId || origin.period !== period))
      )
        continue
      const row = this.tasks.get(id)
      if (
        row &&
        !row.deletedAt &&
        (row.recurrence?.seriesId ?? row.routine?.seriesId) === origin.seriesId
      )
        return row
    }
    return undefined
  }

  private propagateLinkedTaskStatus(
    command: UpdateTaskStatusCommand,
    task: StoredTaskRecord,
    { recurrence, stageId, undoStageId }: LinkedStatusOptions = {},
  ) {
    const changed = [task.id]
    const rootTaskId = task.linkedTask?.id ?? task.id
    const relatedTasks = [...this.tasks.values()].filter(
      (candidate) =>
        candidate.deletedAt === null &&
        candidate.id !== task.id &&
        (candidate.id === rootTaskId ||
          candidate.linkedTask?.id === rootTaskId),
    )

    // Create the shared successor first, even when the user clicked a copy.
    if (recurrence && !task.linkedTask)
      this.ensureNextOccurrence(recurrence, task, stageId)
    relatedTasks.sort(
      (a, b) => Number(b.id === rootTaskId) - Number(a.id === rootTaskId),
    )
    for (const relatedTask of relatedTasks) {
      const marker = this.stageCompletions.get(relatedTask.id)
      if (
        undoStageId &&
        (marker?.stageId !== undoStageId ||
          marker.version !== relatedTask.version)
      )
        continue
      const status = undoStageId && marker ? marker.previous : command.status
      if (
        relatedTask.status === status ||
        (status === 'done' &&
          (!isActiveTaskStatus(relatedTask.status) ||
            (relatedTask.requiresConfirmation &&
              relatedTask.authorUserId !== command.context.actorUserId) ||
            uncheckedItems(relatedTask.checklist).length))
      )
        continue
      const nextTask = applyTaskStatus(
        relatedTask,
        status,
        undefined,
        task.completedAt ?? undefined,
      )
      this.tasks.set(nextTask.id, nextTask)
      changed.push(nextTask.id)
      if (stageId)
        this.stageCompletions.set(nextTask.id, {
          stageId,
          version: nextTask.version,
          previous: relatedTask.status,
        })
      else this.stageCompletions.delete(nextTask.id)
      this.appendTaskEvent(
        {
          context: {
            ...command.context,
            workspaceId: nextTask.workspaceId,
          },
        },
        {
          eventType: 'task.status_changed',
          payload: {
            status: nextTask.status,
            version: nextTask.version,
          },
          taskId: nextTask.id,
        },
      )
      if (nextTask.completedAt && isActiveTaskStatus(relatedTask.status)) {
        const occurrence = buildLinkedOccurrence(
          command.context,
          relatedTask,
          nextTask.completedAt,
        )
        if (occurrence)
          this.ensureNextOccurrence(occurrence, relatedTask, stageId)
      }
    }
    if (recurrence && task.linkedTask)
      this.ensureNextOccurrence(recurrence, task, stageId)
    if (command.status === 'done' && relatedTasks.length) {
      // The copy may have advanced earlier while the shared list had gaps.
      const parent = this.findSuccessor(rootTaskId)
      if (parent)
        for (const old of [task, ...relatedTasks]) {
          if (!old.linkedTask) continue
          const origin = this.occurrences.get(parent.id)!
          const copy = this.findSuccessor(
            old.id,
            origin.seriesId,
            origin.period,
          )
          // A replacement must not take ownership of a detached completed month.
          if (!copy || copy.linkedTask || copy.status === 'done') continue
          const linked = {
            ...copy,
            version: copy.version + 1,
            updatedAt: toIsoUtc(getCurrentInstantMs()),
            linkedTask: { id: parent.id, workspaceId: parent.workspaceId },
            sourceWorkspace: old.sourceWorkspace ?? null,
          }
          this.tasks.set(copy.id, linked)
          this.appendTaskEvent(
            { context: { ...command.context, workspaceId: copy.workspaceId } },
            {
              eventType: 'task.updated',
              taskId: copy.id,
              payload: { version: linked.version },
            },
          )
        }
    }
    return changed
  }
}

function matchesTaskCursorQuery(
  task: StoredTaskRecord,
  query: TaskCursorPageQuery,
): boolean {
  if (task.deletedAt !== null) {
    return false
  }

  const isClosed = task.status === 'done' || task.status === 'archived'

  if (
    (query.scope === 'active' && isClosed) ||
    (query.scope === 'closed' && !isClosed)
  ) {
    return false
  }

  if (query.dailyLoad) {
    const { date, startUtc, endUtc } = query.dailyLoad
    const instant =
      task.status === 'done'
        ? task.completedAt
        : isActiveTaskStatus(task.status) &&
            task.schedule?.kind === 'fixed_zone_datetime'
          ? task.schedule.instantUtc
          : null

    return instant
      ? Date.parse(instant) >= Date.parse(startUtc) &&
          Date.parse(instant) < Date.parse(endUtc)
      : isActiveTaskStatus(task.status) &&
          task.schedule?.kind !== 'fixed_zone_datetime' &&
          task.plannedDate === date
  }

  if (
    query.contextFilter &&
    !matchesTaskContextFilter(task, query.contextFilter)
  ) {
    return false
  }

  if (!query.dateFrom || !query.dateTo) {
    return true
  }

  const taskDate =
    query.dateMode === 'planned'
      ? task.plannedDate
      : (task.plannedDate ??
        task.dueDate ??
        task.completedAt?.slice(0, 10) ??
        null)

  return Boolean(
    taskDate && taskDate >= query.dateFrom && taskDate <= query.dateTo,
  )
}

function compareTaskCursorOrder(
  left: StoredTaskRecord,
  right: StoredTaskRecord,
  query: TaskCursorPageQuery,
): number {
  if (query.scope === 'closed') {
    const priorityComparison =
      getClosedTaskCursorPriority(left.status) -
      getClosedTaskCursorPriority(right.status)

    if (priorityComparison !== 0) {
      return priorityComparison
    }
  }

  return compareCursorValues(
    left.createdAt,
    left.id,
    right.createdAt,
    right.id,
    query.direction,
  )
}

function compareTaskToCursor(
  task: StoredTaskRecord,
  query: TaskCursorPageQuery,
): number {
  const anchor = query.anchor

  if (!anchor) {
    return 1
  }

  if (query.scope === 'closed') {
    if (anchor.closedPriority === null) {
      throw new Error('Closed task cursor requires a priority anchor.')
    }

    const priorityComparison =
      getClosedTaskCursorPriority(task.status) - anchor.closedPriority

    if (priorityComparison !== 0) {
      return priorityComparison
    }
  }

  return compareCursorValues(
    task.createdAt,
    task.id,
    anchor.createdAt,
    anchor.id,
    query.direction,
  )
}

function compareCursorValues(
  leftCreatedAt: string,
  leftId: string,
  rightCreatedAt: string,
  rightId: string,
  direction: TaskCursorPageQuery['direction'],
): number {
  const createdAtComparison = leftCreatedAt.localeCompare(rightCreatedAt)
  const comparison =
    createdAtComparison === 0
      ? leftId.localeCompare(rightId)
      : createdAtComparison

  return direction === 'asc' ? comparison : -comparison
}
