import type {
  TaskNextStageResponse,
  TaskNextStageUndoInput,
  TaskReadModelResponse,
  TaskStageType,
} from '@planner/contracts'

import type {
  LifeSphereUpdateInput,
  NewLifeSphereInput,
  Sphere,
} from '@/entities/sphere'
import type {
  NewTaskInput,
  Task,
  TaskScheduleInput,
  TaskStatus,
  TaskUpdateInput,
} from '@/entities/task'
import type {
  NewTaskTemplateInput,
  TaskTemplate,
} from '@/entities/task-template'
import type { SessionReadiness } from '@/features/session'

import type { NativeCompletionAction } from '../lib/native-planner-widget'
import type {
  PlannerConflictResolution,
  PlannerOfflineConflictGroup,
} from '../lib/offline-planner-conflicts'

export interface PlannerState {
  spheres: Sphere[]
  tasks: Task[]
  taskTemplates: TaskTemplate[]
  taskReadModelCoverage: Omit<
    TaskReadModelResponse,
    'eventCursor' | 'items'
  > | null
  readiness: SessionReadiness
  conflictedMutationCount: number
  loadOfflineConflictGroups: () => Promise<PlannerOfflineConflictGroup[]>
  resolveOfflineConflict: (
    mutationId: string,
    action: PlannerConflictResolution,
  ) => Promise<void>
  hasLifeSphereRecords: boolean
  hasLifeSphereReadError: boolean
  hasReadError: boolean
  hasTaskRecords: boolean
  hasTaskReadError: boolean
  isTaskReadFetching: boolean
  hasTaskTemplateReadError: boolean
  isLifeSphereOffline: boolean
  isLifeSphereCacheHydrating: boolean
  isLoading: boolean
  isOffline: boolean
  isTaskOffline: boolean
  isTaskCacheHydrating: boolean
  isTaskTemplateOffline: boolean
  isTaskTemplateCacheHydrating: boolean
  isSyncing: boolean
  lifeSphereLastSuccessfulSyncAt: string | null
  lastSuccessfulSyncAt: string | null
  queuedMutationCount: number
  errorMessage: string | null
  debugErrorDetails: string | null
  taskActionSnackbar: PlannerTaskActionSnackbar | null
  taskLastSuccessfulSyncAt: string | null
  taskTemplateLastSuccessfulSyncAt: string | null
  clearTaskActionSnackbar: () => void
  isTaskPending: (taskId: string) => boolean
  refresh: (options?: { retryDeniedAuth?: boolean }) => Promise<void>
  addSphere: (input: NewLifeSphereInput) => Promise<boolean>
  addTask: (input: NewTaskInput) => Promise<boolean>
  addTaskTemplate: (input: NewTaskTemplateInput) => Promise<boolean>
  createNextTaskStage: (
    taskId: string,
    input?: {
      completeCurrent?: boolean
      onReturnToChecklist?: () => void
      note?: string | undefined
      plannedDate?: string | null | undefined
      stageType?: TaskStageType | undefined
      title?: string | undefined
    },
  ) => Promise<TaskNextStageResponse | null>
  closeTaskChain: (taskId: string) => Promise<boolean>
  copyTaskToPersonal: (taskId: string) => Promise<boolean>
  detachTaskFromChain: (taskId: string) => Promise<boolean>
  moveTaskToPersonal: (taskId: string) => Promise<boolean>
  undoNextTaskStage: (
    taskId: string,
    input: TaskNextStageUndoInput,
  ) => Promise<boolean>
  updateTask: (taskId: string, input: TaskUpdateInput) => Promise<boolean>
  updateSphere: (
    sphereId: string,
    input: LifeSphereUpdateInput,
  ) => Promise<boolean>
  removeSphere: (sphereId: string) => Promise<boolean>
  setTaskStatus: (
    taskId: string,
    status: TaskStatus,
    action?: NativeCompletionAction,
  ) => Promise<boolean>
  setTaskPlannedDate: (
    taskId: string,
    plannedDate: string | null,
  ) => Promise<boolean>
  setTaskSchedule: (
    taskId: string,
    schedule: TaskScheduleInput,
  ) => Promise<boolean>
  removeTask: (taskId: string) => Promise<boolean>
  removeTaskTemplate: (templateId: string) => Promise<boolean>
}

export interface PlannerTaskActionSnackbar {
  chainCompletionTaskId?: string | undefined
  queuedStage?: boolean
  id: string
  message: string
  undo?:
    | {
        input: TaskNextStageUndoInput
        taskId: string
      }
    | undefined
}
