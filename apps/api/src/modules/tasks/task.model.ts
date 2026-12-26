import type {
  NewTaskInput,
  Task,
  TaskCompletionType,
  TaskCursorDateMode,
  TaskCursorDirection,
  TaskCursorListFilters,
  TaskCursorScope,
  TaskEventListFilters,
  TaskEventRecord,
  TaskNextStageInput,
  TaskNextStageUndoInput,
  TaskScheduleInput,
  TaskStageType,
  TaskStatus,
  TaskUpdateInput,
  WorkspaceGroupRole,
  WorkspaceKind,
  WorkspaceRole,
} from '@planner/contracts'

import type { AuthenticatedRequestContext } from '../../bootstrap/request-auth.js'

export interface StoredTaskRecord extends Task {
  workspaceId: string
  updatedAt: string
  deletedAt: string | null
  version: number
}

export interface TaskListFilters {
  search?: string | undefined
  includeClosed?: boolean | undefined
  limit?: number | undefined
  offset?: number | undefined
  plannedDate?: string | undefined
  projectId?: string | undefined
  project?: string | undefined
  sphereId?: string | undefined
  status?: TaskStatus | undefined
}

export interface TaskListPageResult {
  hasMore: boolean
  items: StoredTaskRecord[]
  limit: number
  nextOffset: number | null
  offset: number
}

export interface TaskCursorAnchor {
  closedPriority: 0 | 1 | null
  createdAt: string
  id: string
}

export interface TaskCursorPageQuery {
  anchor?: TaskCursorAnchor | undefined
  contextFilter?: TaskContextFilter | undefined
  dailyLoad?: { date: string; startUtc: string; endUtc: string } | undefined
  dateFrom?: string | undefined
  dateMode: TaskCursorDateMode
  dateTo?: string | undefined
  direction: TaskCursorDirection
  limit: number
  scope: TaskCursorScope
}

export interface TaskCursorPageResult {
  hasMore: boolean
  items: StoredTaskRecord[]
  totalCount: number
}

export interface TaskCursorListResult extends TaskCursorPageResult {
  limit: number
  nextCursor: string | null
  returnedCount: number
  truncated: boolean
}

export type TaskCursorFilters = TaskCursorListFilters & {
  contextFilter?: TaskContextFilter | undefined
}

export interface TaskContextFilter {
  asOfDate: string
  calendarOnly?: boolean | undefined
  from?: string | undefined
  highPriorityOnly?: boolean | undefined
  search?: string | undefined
  status: 'active' | 'any' | 'done' | 'overdue' | 'todo'
  timezone: string
  to?: string | undefined
  userId: string
}

export interface TaskContextPageFilters extends TaskContextFilter {
  cursor?: string | undefined
  limit: number
}

export interface TaskReadModelSourceResult {
  returnedCount: number
  totalCount: number
  truncated: boolean
}

export interface TaskReadModelResult {
  eventCursor: number
  historyNextCursor: string | null
  items: StoredTaskRecord[]
  returnedCount: number
  sources: {
    active: TaskReadModelSourceResult
    dailyLoad?:
      | (TaskReadModelSourceResult & { date: string; timeZone: string })
      | undefined
    history: TaskReadModelSourceResult
    range: TaskReadModelSourceResult
  }
  totalCount: number
  truncated: boolean
}

export type StoredTaskEventRecord = TaskEventRecord

export interface TaskEventListResult {
  events: StoredTaskEventRecord[]
  nextEventId: number
}

export type TaskEventFilters = TaskEventListFilters

export interface TaskReadContext {
  actorUserId?: string | undefined
  auth: AuthenticatedRequestContext | null
  clientTimeZone?: string | undefined
  groupRole?: WorkspaceGroupRole | null | undefined
  role?: WorkspaceRole | undefined
  workspaceKind?: WorkspaceKind | undefined
  workspaceId: string
}

export interface PersonalWorkspaceTarget {
  id: string
  name: string
}

export interface TaskWriteContext {
  actorUserId: string
  actorDisplayName: string
  auth: AuthenticatedRequestContext | null
  clientTimeZone?: string | undefined
  groupRole?: WorkspaceGroupRole | null | undefined
  personalWorkspace?: PersonalWorkspaceTarget | null | undefined
  role?: WorkspaceRole | undefined
  workspaceKind?: WorkspaceKind | undefined
  workspaceId: string
  workspaceName?: string | undefined
}

export interface CreateTaskCommand {
  context: TaskWriteContext
  input: NewTaskInput
}

export interface UpdateTaskStatusCommand {
  completedAt?: string | undefined
  updateReceipt?: string | undefined
  context: TaskWriteContext
  previousStatus?: TaskStatus
  taskId: string
  status: TaskStatus
  expectedVersion?: number
}

export interface LinkedStatusOptions {
  recurrence?: CompleteRecurringTaskCommand | undefined
  stageId?: string
  undoStageId?: string
}

export interface CompleteRecurringTaskCommand {
  completedAt?: string | undefined
  updateReceipt?: string | undefined
  context: TaskWriteContext
  expectedVersion?: number
  nextPlannedDate: string
  nextTaskInput: NewTaskInput
  recurrenceSeriesId: string
  taskId: string
}

export interface UpdateChecklistCommand {
  updateReceipt?: string | undefined
  context: TaskWriteContext
  task: StoredTaskRecord
  checklist: NonNullable<StoredTaskRecord['checklist']>
}

export interface UpdateTaskCommand {
  updateReceipt?: string
  context: TaskWriteContext
  input: TaskUpdateInput
  taskId: string
  expectedVersion?: number
}

export interface UpdateTaskScheduleCommand {
  updateReceipt?: string
  context: TaskWriteContext
  taskId: string
  schedule: TaskScheduleInput
  expectedVersion?: number
}

export interface DeleteTaskCommand {
  context: TaskWriteContext
  taskId: string
  expectedVersion?: number
}

export interface CreateTaskNextStageCommand {
  completedAt?: string | undefined
  recurrence?: CompleteRecurringTaskCommand
  context: TaskWriteContext
  input: TaskNextStageInput
  taskId: string
}

export interface TaskNextStageResult {
  currentTask: StoredTaskRecord
  nextTask: StoredTaskRecord
  undo: TaskNextStageUndoInput
}

export interface UndoTaskNextStageCommand {
  context: TaskWriteContext
  input: TaskNextStageUndoInput
  taskId: string
}

export interface UndoTaskNextStageResult {
  currentTask: StoredTaskRecord
  removedTaskId: string
}

export interface DetachTaskChainCommand {
  context: TaskWriteContext
  expectedVersion?: number
  taskId: string
}

export interface CloseTaskChainCommand {
  context: TaskWriteContext
  expectedVersion?: number
  taskId: string
}

export type StoredTaskStageType = TaskStageType
export type StoredTaskCompletionType = TaskCompletionType

export interface CopyTaskToPersonalCommand {
  context: TaskWriteContext
  expectedVersion?: number
  task: StoredTaskRecord
  targetWorkspace: PersonalWorkspaceTarget
}

export interface MoveTaskToPersonalCommand {
  context: TaskWriteContext
  expectedVersion?: number
  task: StoredTaskRecord
  targetWorkspace: PersonalWorkspaceTarget
}
