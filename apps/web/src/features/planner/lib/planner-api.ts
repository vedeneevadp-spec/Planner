import {
  type DailyPlanAutoBuildInput,
  dailyPlanAutoBuildInputSchema,
  type DailyPlanRecord,
  dailyPlanRecordSchema,
  type DailyPlanUnloadInput,
  dailyPlanUnloadInputSchema,
  type DailyPlanUnloadResponse,
  dailyPlanUnloadResponseSchema,
  type DailyPlanUpsertInput,
  dailyPlanUpsertInputSchema,
  generateUuidV7,
  lifeSphereListRecordResponseSchema,
  type LifeSphereRecord,
  lifeSphereRecordSchema,
  type LifeSphereUpdateInput,
  lifeSphereUpdateInputSchema,
  type NewLifeSphereInput,
  newLifeSphereInputSchema,
  type NewTaskInput,
  newTaskInputSchema,
  type NewTaskTemplateInput,
  newTaskTemplateInputSchema,
  type TaskChainCloseInput,
  taskChainCloseInputSchema,
  type TaskChainDetachInput,
  taskChainDetachInputSchema,
  type TaskChecklistUpdate,
  taskChecklistUpdateSchema,
  type TaskCursorListFilters,
  taskCursorListFiltersSchema,
  type TaskCursorListResponse,
  taskCursorListResponseSchema,
  type TaskDetailsUpdateInput,
  taskDetailsUpdateInputSchema,
  type TaskEventListFilters,
  taskEventListFiltersSchema,
  type TaskEventListResponse,
  taskEventListResponseSchema,
  type TaskListFilters,
  taskListFiltersSchema,
  type TaskListPageResponse,
  taskListPageResponseSchema,
  taskListResponseSchema,
  type TaskNextStageInput,
  taskNextStageInputSchema,
  type TaskNextStageResponse,
  taskNextStageResponseSchema,
  type TaskNextStageUndoInput,
  taskNextStageUndoInputSchema,
  type TaskNextStageUndoResponse,
  taskNextStageUndoResponseSchema,
  type TaskPersonalTransferInput,
  taskPersonalTransferInputSchema,
  type TaskReadModelFilters,
  taskReadModelFiltersSchema,
  type TaskReadModelResponse,
  taskReadModelResponseSchema,
  type TaskRecord,
  taskRecordSchema,
  type TaskScheduleUpdateInput,
  taskScheduleUpdateInputSchema,
  type TaskStatusUpdateInput,
  taskStatusUpdateInputSchema,
  taskTemplateListResponseSchema,
  type TaskTemplateRecord,
  taskTemplateRecordSchema,
  weeklySphereStatsRecordResponseSchema,
  type WeeklySphereStatsResponse,
} from '@planner/contracts'

import {
  type ApiClientFetch,
  type ApiRequestSignal,
  createApiRequester,
} from '@/shared/lib/api-client'

type FetchFn = ApiClientFetch
type RequestSignal = ApiRequestSignal
type TaskCursorRequestFilters = Omit<
  TaskCursorListFilters,
  'dateMode' | 'direction' | 'limit' | 'scope'
> &
  Partial<
    Pick<TaskCursorListFilters, 'dateMode' | 'direction' | 'limit' | 'scope'>
  >
type TaskReadModelRequestFilters = Pick<
  TaskReadModelFilters,
  'dateFrom' | 'dateTo'
> &
  Partial<Omit<TaskReadModelFilters, 'dateFrom' | 'dateTo'>>

export class PlannerApiError extends Error {
  readonly code: string
  readonly details?: unknown
  readonly status: number

  constructor(
    message: string,
    options: {
      code: string
      details?: unknown
      status: number
    },
  ) {
    super(message)
    this.name = 'PlannerApiError'
    this.code = options.code
    this.details = options.details
    this.status = options.status
  }
}

export function isUnauthorizedPlannerApiError(
  error: unknown,
): error is PlannerApiError {
  return error instanceof PlannerApiError && error.status === 401
}

export interface PlannerApiClientConfig {
  accessToken?: string
  actorUserId: string
  apiBaseUrl: string
  clientTimeZone?: string | undefined
  workspaceId: string
}

export interface PlannerApiClient {
  readonly writeEpoch?: string
  autoBuildDailyPlan: (
    input: DailyPlanAutoBuildInput,
  ) => Promise<DailyPlanRecord>
  createLifeSphere: (input: NewLifeSphereInput) => Promise<LifeSphereRecord>
  createTask: (input: NewTaskInput) => Promise<TaskRecord>
  closeTaskChain: (
    taskId: string,
    input?: TaskChainCloseInput,
  ) => Promise<TaskRecord>
  createNextTaskStage: (
    taskId: string,
    input?: Partial<TaskNextStageInput>,
  ) => Promise<TaskNextStageResponse>
  copyTaskToPersonal: (
    taskId: string,
    input?: TaskPersonalTransferInput,
  ) => Promise<TaskRecord>
  detachTaskFromChain: (
    taskId: string,
    input?: TaskChainDetachInput,
  ) => Promise<TaskRecord>
  createTaskTemplate: (
    input: NewTaskTemplateInput,
  ) => Promise<TaskTemplateRecord>
  getDailyPlan: (
    date: string,
    signal?: RequestSignal,
  ) => Promise<DailyPlanRecord>
  getLifeSphereWeeklyStats: (
    from: string,
    to: string,
    signal?: RequestSignal,
  ) => Promise<WeeklySphereStatsResponse>
  getTask: (taskId: string, signal?: RequestSignal) => Promise<TaskRecord>
  listLifeSpheres: (signal?: RequestSignal) => Promise<LifeSphereRecord[]>
  listTaskEvents: (
    filters?: TaskEventListFilters,
    signal?: RequestSignal,
  ) => Promise<TaskEventListResponse>
  listTasks: (
    filters?: TaskListFilters,
    signal?: RequestSignal,
  ) => Promise<TaskRecord[]>
  listTasksCursor: (
    filters: TaskCursorRequestFilters,
    signal?: RequestSignal,
  ) => Promise<TaskCursorListResponse>
  listTasksPage: (
    filters?: TaskListFilters,
    signal?: RequestSignal,
  ) => Promise<TaskListPageResponse>
  listTaskTemplates: (signal?: RequestSignal) => Promise<TaskTemplateRecord[]>
  getTaskReadModel: (
    filters: TaskReadModelRequestFilters,
    signal?: RequestSignal,
  ) => Promise<TaskReadModelResponse>
  removeTaskTemplate: (templateId: string) => Promise<void>
  moveTaskToPersonal: (
    taskId: string,
    input?: TaskPersonalTransferInput,
  ) => Promise<TaskRecord>
  removeLifeSphere: (sphereId: string) => Promise<void>
  removeTask: (taskId: string, expectedVersion?: number) => Promise<void>
  saveDailyPlan: (
    date: string,
    input: DailyPlanUpsertInput,
  ) => Promise<DailyPlanRecord>
  setTaskSchedule: (
    taskId: string,
    input: TaskScheduleUpdateInput,
  ) => Promise<TaskRecord>
  updateChecklist: (
    taskId: string,
    input: TaskChecklistUpdate,
  ) => Promise<TaskRecord>
  setTaskStatus: (
    taskId: string,
    input: TaskStatusUpdateInput,
  ) => Promise<TaskRecord>
  updateTask: (
    taskId: string,
    input: TaskDetailsUpdateInput,
  ) => Promise<TaskRecord>
  undoCreateNextTaskStage: (
    taskId: string,
    input: TaskNextStageUndoInput,
  ) => Promise<TaskNextStageUndoResponse>
  updateLifeSphere: (
    sphereId: string,
    input: LifeSphereUpdateInput,
  ) => Promise<LifeSphereRecord>
  unloadDailyPlan: (
    input: DailyPlanUnloadInput,
  ) => Promise<DailyPlanUnloadResponse>
}

export function createPlannerApiClient(
  config: PlannerApiClientConfig,
  fetchFn: FetchFn = fetch,
): PlannerApiClient {
  const { request, writeEpoch } = createApiRequester(
    config,
    (message, options) => new PlannerApiError(message, options),
    fetchFn,
  )

  return {
    writeEpoch,
    async getDailyPlan(date, signal) {
      return request({
        path: '/api/v1/daily-plan',
        query: { date },
        responseSchema: dailyPlanRecordSchema,
        signal,
      })
    },
    async saveDailyPlan(date, input) {
      const validatedInput = dailyPlanUpsertInputSchema.parse(input)

      return request({
        body: validatedInput,
        method: 'PUT',
        path: '/api/v1/daily-plan',
        query: { date },
        responseSchema: dailyPlanRecordSchema,
        writeAccess: true,
      })
    },
    async autoBuildDailyPlan(input) {
      const validatedInput = dailyPlanAutoBuildInputSchema.parse(input)

      return request({
        body: validatedInput,
        method: 'POST',
        path: '/api/v1/daily-plan/auto-build',
        responseSchema: dailyPlanRecordSchema,
        writeAccess: true,
      })
    },
    async unloadDailyPlan(input) {
      const validatedInput = dailyPlanUnloadInputSchema.parse(input)

      return request({
        body: validatedInput,
        method: 'POST',
        path: '/api/v1/daily-plan/unload',
        responseSchema: dailyPlanUnloadResponseSchema,
      })
    },
    async listLifeSpheres(signal) {
      return request({
        path: '/api/v1/life-spheres',
        responseSchema: lifeSphereListRecordResponseSchema,
        signal,
      })
    },
    async createLifeSphere(input) {
      const validatedInput = newLifeSphereInputSchema.parse({
        ...input,
        id: input.id ?? generateUuidV7(),
      })

      return request({
        body: validatedInput,
        method: 'POST',
        path: '/api/v1/life-spheres',
        responseSchema: lifeSphereRecordSchema,
        writeAccess: true,
      })
    },
    async updateLifeSphere(sphereId, input) {
      const validatedInput = lifeSphereUpdateInputSchema.parse(input)

      return request({
        body: validatedInput,
        method: 'PATCH',
        path: `/api/v1/life-spheres/${encodeURIComponent(sphereId)}`,
        responseSchema: lifeSphereRecordSchema,
        writeAccess: true,
      })
    },
    async removeLifeSphere(sphereId) {
      await request<void>({
        method: 'DELETE',
        path: `/api/v1/life-spheres/${encodeURIComponent(sphereId)}`,
        writeAccess: true,
      })
    },
    async getLifeSphereWeeklyStats(from, to, signal) {
      return request({
        path: '/api/v1/life-spheres/weekly-stats',
        query: { from, to },
        responseSchema: weeklySphereStatsRecordResponseSchema,
        signal,
      })
    },
    async listTasks(filters = {}, signal) {
      const validatedFilters = taskListFiltersSchema.parse(filters)

      return request({
        path: '/api/v1/tasks',
        query: validatedFilters,
        responseSchema: taskListResponseSchema,
        signal,
      })
    },
    async listTasksCursor(filters, signal) {
      const validatedFilters = taskCursorListFiltersSchema.parse(filters)

      return request({
        path: '/api/v1/tasks/cursor',
        query: validatedFilters,
        responseSchema: taskCursorListResponseSchema,
        signal,
      })
    },
    async listTasksPage(filters = {}, signal) {
      const validatedFilters = taskListFiltersSchema.parse(filters)

      return request({
        path: '/api/v1/tasks/page',
        query: validatedFilters,
        responseSchema: taskListPageResponseSchema,
        signal,
      })
    },
    async getTaskReadModel(filters, signal) {
      const validatedFilters = taskReadModelFiltersSchema.parse(filters)

      return request({
        path: '/api/v1/tasks/read-model',
        query: validatedFilters,
        responseSchema: taskReadModelResponseSchema,
        signal,
      })
    },
    async getTask(taskId, signal) {
      return request({
        path: `/api/v1/tasks/${encodeURIComponent(taskId)}`,
        responseSchema: taskRecordSchema,
        signal,
      })
    },
    async listTaskEvents(filters = {}, signal) {
      const validatedFilters = taskEventListFiltersSchema.parse(filters)

      return request({
        path: '/api/v1/task-events',
        query: validatedFilters,
        responseSchema: taskEventListResponseSchema,
        signal,
      })
    },
    async createTask(input) {
      const validatedInput = newTaskInputSchema.parse({
        ...input,
        id: input.id ?? generateUuidV7(),
      })

      return request({
        body: validatedInput,
        method: 'POST',
        path: '/api/v1/tasks',
        responseSchema: taskRecordSchema,
        writeAccess: true,
      })
    },
    async createNextTaskStage(taskId, input = {}) {
      const validatedInput = taskNextStageInputSchema.parse(input)

      return request({
        body: validatedInput,
        method: 'POST',
        path: `/api/v1/tasks/${encodeURIComponent(taskId)}/next-stage`,
        responseSchema: taskNextStageResponseSchema,
        writeAccess: true,
      })
    },
    async closeTaskChain(taskId, input = {}) {
      const validatedInput = taskChainCloseInputSchema.parse(input)

      return request({
        body: validatedInput,
        method: 'POST',
        path: `/api/v1/tasks/${encodeURIComponent(taskId)}/chain/close`,
        responseSchema: taskRecordSchema,
        writeAccess: true,
      })
    },
    async undoCreateNextTaskStage(taskId, input) {
      const validatedInput = taskNextStageUndoInputSchema.parse(input)

      return request({
        body: validatedInput,
        method: 'POST',
        path: `/api/v1/tasks/${encodeURIComponent(taskId)}/next-stage/undo`,
        responseSchema: taskNextStageUndoResponseSchema,
        writeAccess: true,
      })
    },
    async detachTaskFromChain(taskId, input = {}) {
      const validatedInput = taskChainDetachInputSchema.parse(input)

      return request({
        body: validatedInput,
        method: 'POST',
        path: `/api/v1/tasks/${encodeURIComponent(taskId)}/chain/detach`,
        responseSchema: taskRecordSchema,
        writeAccess: true,
      })
    },
    async copyTaskToPersonal(taskId, input = {}) {
      const validatedInput = taskPersonalTransferInputSchema.parse(input)

      return request({
        body: validatedInput,
        method: 'POST',
        path: `/api/v1/tasks/${encodeURIComponent(taskId)}/copy-to-personal`,
        responseSchema: taskRecordSchema,
        writeAccess: true,
      })
    },
    async listTaskTemplates(signal) {
      return request({
        path: '/api/v1/task-templates',
        responseSchema: taskTemplateListResponseSchema,
        signal,
      })
    },
    async createTaskTemplate(input) {
      const validatedInput = newTaskTemplateInputSchema.parse({
        ...input,
        id: input.id ?? generateUuidV7(),
      })

      return request({
        body: validatedInput,
        method: 'POST',
        path: '/api/v1/task-templates',
        responseSchema: taskTemplateRecordSchema,
        writeAccess: true,
      })
    },
    async removeTaskTemplate(templateId) {
      await request<void>({
        method: 'DELETE',
        path: `/api/v1/task-templates/${encodeURIComponent(templateId)}`,
        writeAccess: true,
      })
    },
    async moveTaskToPersonal(taskId, input = {}) {
      const validatedInput = taskPersonalTransferInputSchema.parse(input)

      return request({
        body: validatedInput,
        method: 'POST',
        path: `/api/v1/tasks/${encodeURIComponent(taskId)}/move-to-personal`,
        responseSchema: taskRecordSchema,
        writeAccess: true,
      })
    },
    async updateTask(taskId, input) {
      const validatedInput = taskDetailsUpdateInputSchema.parse(input)

      return request({
        body: validatedInput,
        method: 'PATCH',
        path: `/api/v1/tasks/${encodeURIComponent(taskId)}`,
        responseSchema: taskRecordSchema,
        writeAccess: true,
      })
    },
    async updateChecklist(taskId, input) {
      return request({
        body: taskChecklistUpdateSchema.parse(input),
        method: 'PATCH',
        path: `/api/v1/tasks/${encodeURIComponent(taskId)}/checklist`,
        responseSchema: taskRecordSchema,
        writeAccess: true,
      })
    },
    async setTaskStatus(taskId, input) {
      const validatedInput = taskStatusUpdateInputSchema.parse(input)

      return request({
        body: validatedInput,
        method: 'PATCH',
        path: `/api/v1/tasks/${encodeURIComponent(taskId)}/status`,
        responseSchema: taskRecordSchema,
        writeAccess: true,
      })
    },
    async setTaskSchedule(taskId, input) {
      const validatedInput = taskScheduleUpdateInputSchema.parse(input)

      return request({
        body: validatedInput,
        method: 'PATCH',
        path: `/api/v1/tasks/${encodeURIComponent(taskId)}/schedule`,
        responseSchema: taskRecordSchema,
        writeAccess: true,
      })
    },
    async removeTask(taskId, expectedVersion) {
      await request<void>({
        method: 'DELETE',
        path: `/api/v1/tasks/${encodeURIComponent(taskId)}`,
        query: expectedVersion === undefined ? undefined : { expectedVersion },
        writeAccess: true,
      })
    },
  }
}
