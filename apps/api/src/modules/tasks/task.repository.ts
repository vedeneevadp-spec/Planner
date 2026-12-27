import type {
  CloseTaskChainCommand,
  CompleteRecurringTaskCommand,
  CopyTaskToPersonalCommand,
  CreateTaskCommand,
  CreateTaskNextStageCommand,
  DeleteTaskCommand,
  DetachTaskChainCommand,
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

export interface TaskRepository {
  // Stores with isolated personal workspaces defer cross-owner changes until sync.
  syncLinkedCopies?(context: TaskReadContext): Promise<void>
  listByWorkspace(
    context: TaskReadContext,
    filters?: TaskListFilters,
  ): Promise<StoredTaskRecord[]>
  listPageByWorkspace(
    context: TaskReadContext,
    filters?: TaskListFilters,
  ): Promise<TaskListPageResult>
  listCursorPageByWorkspace(
    context: TaskReadContext,
    query: TaskCursorPageQuery,
  ): Promise<TaskCursorPageResult>
  findById(
    context: TaskReadContext,
    taskId: string,
    updateReceipt?: string,
  ): Promise<StoredTaskRecord | null>
  getDeletedTaskKind(
    context: TaskReadContext,
    taskId: string,
  ): Promise<'task' | 'stage' | null>
  listEventsByWorkspace(
    context: TaskReadContext,
    filters?: TaskEventFilters,
  ): Promise<TaskEventListResult>
  getLatestEventIdByWorkspace(context: TaskReadContext): Promise<number>
  closeChain(command: CloseTaskChainCommand): Promise<StoredTaskRecord>
  completeRecurring(
    command: CompleteRecurringTaskCommand,
  ): Promise<StoredTaskRecord>
  copyToPersonal(command: CopyTaskToPersonalCommand): Promise<StoredTaskRecord>
  create(command: CreateTaskCommand): Promise<StoredTaskRecord>
  createNextStage(
    command: CreateTaskNextStageCommand,
  ): Promise<TaskNextStageResult>
  detachFromChain(command: DetachTaskChainCommand): Promise<StoredTaskRecord>
  moveToPersonal(command: MoveTaskToPersonalCommand): Promise<StoredTaskRecord>
  undoCreateNextStage(
    command: UndoTaskNextStageCommand,
  ): Promise<UndoTaskNextStageResult>
  updateChecklist(command: UpdateChecklistCommand): Promise<StoredTaskRecord>
  update(command: UpdateTaskCommand): Promise<StoredTaskRecord>
  updateStatus(command: UpdateTaskStatusCommand): Promise<StoredTaskRecord>
  updateSchedule(command: UpdateTaskScheduleCommand): Promise<StoredTaskRecord>
  remove(command: DeleteTaskCommand): Promise<void>
}
