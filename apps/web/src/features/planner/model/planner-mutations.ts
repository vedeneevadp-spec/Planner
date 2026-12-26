import {
  type LifeSphereRecord,
  type TaskNextStageInput,
  type TaskNextStageUndoInput,
  type TaskRecord,
  type TaskStageType,
  type TaskTemplateRecord,
} from '@planner/contracts'
import { type QueryClient, useMutation } from '@tanstack/react-query'

import type {
  LifeSphereUpdateInput,
  NewLifeSphereInput,
} from '@/entities/sphere'
import type {
  NewTaskInput,
  TaskScheduleInput,
  TaskStatus,
  TaskUpdateInput,
} from '@/entities/task'
import type { NewTaskTemplateInput } from '@/entities/task-template'

import type { PlannerApiClient } from '../lib/planner-api'
import {
  requirePlannerApi,
  shouldKeepOptimisticMutation,
} from './planner-error-policy'
import type {
  PlannerSphereQueryKey,
  PlannerTaskQueryKey,
  PlannerTaskTemplateQueryKey,
} from './planner-queries'
import {
  createOptimisticLifeSphereRecord,
  createOptimisticTaskRecord,
  createOptimisticTaskScheduleRecord,
  createOptimisticTaskStatusRecord,
  createOptimisticTaskTemplateRecord,
  createOptimisticUpdatedTaskRecord,
  detachLifeSphereFromTaskRecords,
  detachLifeSphereFromTaskTemplateRecords,
  removeLifeSphereRecord,
  removeTaskRecord,
  removeTaskTemplateRecord,
  replaceLifeSphereRecord,
  replaceOptimisticLifeSphereRecord,
  replaceOptimisticTaskRecord,
  replaceOptimisticTaskTemplateRecord,
  replaceTaskRecord,
  restoreTaskRecordAtIndex,
  sortSpheres,
  sortTaskTemplates,
  updateTaskLifeSphereRecords,
  updateTaskRecord,
  updateTaskTemplateLifeSphereRecords,
} from './planner-records'
import { setPlannerTaskQueryData } from './planner-task-cache'

interface PlannerMutationContext {
  optimisticTaskId: string | undefined
  previousTaskIndex: number
  previousTaskRecord: TaskRecord | undefined
}

interface SphereMutationContext {
  optimisticSphereId: string | undefined
  previousSphereIndex: number
  previousSphereRecord: LifeSphereRecord | undefined
}

interface TaskTemplateMutationContext {
  optimisticTemplateId: string | undefined
  previousTemplateIndex: number
  previousTemplateRecord: TaskTemplateRecord | undefined
}

interface UpdateSphereMutationVariables {
  input: LifeSphereUpdateInput
  sphereId: string
}

export interface ScheduleMutationVariables {
  mutationId: string
  expectedVersion: number
  schedule: TaskScheduleInput
  taskId: string
}

export interface StatusMutationVariables {
  mutationId: string
  completion?: TaskNextStageInput['completion']
  confirmedUncheckedIds?: string[] | undefined
  expectedVersion: number
  status: TaskStatus
  taskId: string
}

export interface UpdateTaskMutationVariables {
  expectedVersion: number
  input: TaskUpdateInput
  taskId: string
}

export interface RemoveTaskMutationVariables {
  expectedVersion: number
  taskId: string
}

export interface TransferTaskToPersonalMutationVariables {
  expectedVersion: number
  taskId: string
}

export interface CreateNextTaskStageMutationVariables {
  completion?: TaskNextStageInput['completion']
  confirmedUncheckedIds?: string[] | undefined
  chainId: string
  completeCurrent: boolean
  expectedVersion: number
  nextTaskId: string
  note?: string | undefined
  plannedDate?: string | null | undefined
  stageType?: TaskStageType | undefined
  taskId: string
  title?: string | undefined
}

export interface UndoNextTaskStageMutationVariables {
  input: TaskNextStageUndoInput
  taskId: string
}

export interface DetachTaskChainMutationVariables {
  expectedVersion: number
  taskId: string
}

export interface CloseTaskChainMutationVariables {
  expectedVersion: number
  taskId: string
}

interface PlannerMutationSession {
  actor: {
    displayName: string
  }
  actorUserId: string
  workspaceId: string
}

interface PlannerMutationsParams {
  plannerApi: PlannerApiClient | null
  queryClient: QueryClient
  session: PlannerMutationSession | undefined
  setMutationErrorMessage: (message: string | null) => void
  sphereQueryKey: PlannerSphereQueryKey
  taskQueryKey: PlannerTaskQueryKey
  taskTemplateQueryKey: PlannerTaskTemplateQueryKey
}

export function usePlannerMutations({
  plannerApi,
  queryClient,
  session,
  setMutationErrorMessage,
  sphereQueryKey,
  taskQueryKey,
  taskTemplateQueryKey,
}: PlannerMutationsParams) {
  const createLifeSphereMutation = useMutation({
    mutationFn: (input: NewLifeSphereInput) =>
      requirePlannerApi(plannerApi).createLifeSphere(input),
    onMutate: async (input): Promise<SphereMutationContext> => {
      setMutationErrorMessage(null)
      await queryClient.cancelQueries({ queryKey: sphereQueryKey })

      const optimisticSphere = createOptimisticLifeSphereRecord(input, {
        actorUserId: session?.actorUserId ?? 'pending',
        workspaceId: session?.workspaceId ?? 'pending',
      })

      queryClient.setQueryData<LifeSphereRecord[]>(
        sphereQueryKey,
        (current = []) => sortSpheres([optimisticSphere, ...current]),
      )

      return {
        optimisticSphereId: optimisticSphere.id,
        previousSphereIndex: -1,
        previousSphereRecord: undefined,
      }
    },
    onError: (error, _input, context) => {
      if (shouldKeepOptimisticMutation(error)) {
        return
      }

      rollbackSphereMutation(queryClient, sphereQueryKey, context)
    },
    onSuccess: (sphere, _input, context) => {
      queryClient.setQueryData<LifeSphereRecord[]>(
        sphereQueryKey,
        (current = []) =>
          replaceOptimisticLifeSphereRecord(
            current,
            context?.optimisticSphereId,
            sphere,
          ),
      )
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: sphereQueryKey })
    },
  })

  const updateLifeSphereMutation = useMutation({
    mutationFn: ({ input, sphereId }: UpdateSphereMutationVariables) =>
      requirePlannerApi(plannerApi).updateLifeSphere(sphereId, input),
    onMutate: async ({ input, sphereId }): Promise<SphereMutationContext> => {
      setMutationErrorMessage(null)
      await queryClient.cancelQueries({ queryKey: sphereQueryKey })

      const previousSphereRecords =
        queryClient.getQueryData<LifeSphereRecord[]>(sphereQueryKey) ?? []
      const now = new Date().toISOString()

      queryClient.setQueryData<LifeSphereRecord[]>(
        sphereQueryKey,
        (current = []) =>
          sortSpheres(
            current.map((sphere) =>
              sphere.id === sphereId
                ? {
                    ...sphere,
                    ...(input.name !== undefined
                      ? { name: input.name.trim() }
                      : {}),
                    ...(input.description !== undefined
                      ? { description: input.description.trim() }
                      : {}),
                    ...(input.color !== undefined
                      ? { color: input.color.trim() }
                      : {}),
                    ...(input.icon !== undefined
                      ? { icon: input.icon.trim() }
                      : {}),
                    ...(input.isActive !== undefined
                      ? { isActive: input.isActive }
                      : {}),
                    ...(input.sortOrder !== undefined
                      ? { sortOrder: input.sortOrder }
                      : {}),
                    updatedAt: now,
                    version: sphere.version + 1,
                  }
                : sphere,
            ),
          ),
      )

      return {
        optimisticSphereId: undefined,
        ...captureSphereMutationContext(previousSphereRecords, sphereId),
      }
    },
    onError: (error, _variables, context) => {
      if (shouldKeepOptimisticMutation(error)) {
        return
      }

      rollbackSphereMutation(queryClient, sphereQueryKey, context)
    },
    onSuccess: (sphere) => {
      queryClient.setQueryData<LifeSphereRecord[]>(
        sphereQueryKey,
        (current = []) => replaceLifeSphereRecord(current, sphere),
      )
      setPlannerTaskQueryData(queryClient, taskQueryKey, (current = []) =>
        updateTaskLifeSphereRecords(current, sphere),
      )
      queryClient.setQueryData<TaskTemplateRecord[]>(
        taskTemplateQueryKey,
        (current = []) => updateTaskTemplateLifeSphereRecords(current, sphere),
      )
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: sphereQueryKey })
      void queryClient.invalidateQueries({ queryKey: taskTemplateQueryKey })
      void queryClient.invalidateQueries({ queryKey: taskQueryKey })
    },
  })

  const removeLifeSphereMutation = useMutation({
    mutationFn: (sphereId: string) =>
      requirePlannerApi(plannerApi).removeLifeSphere(sphereId),
    onSuccess: (_result, sphereId) => {
      queryClient.setQueryData<LifeSphereRecord[]>(
        sphereQueryKey,
        (current = []) => removeLifeSphereRecord(current, sphereId),
      )
      setPlannerTaskQueryData(queryClient, taskQueryKey, (current = []) =>
        detachLifeSphereFromTaskRecords(current, sphereId),
      )
      queryClient.setQueryData<TaskTemplateRecord[]>(
        taskTemplateQueryKey,
        (current = []) =>
          detachLifeSphereFromTaskTemplateRecords(current, sphereId),
      )
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: sphereQueryKey })
      void queryClient.invalidateQueries({ queryKey: taskTemplateQueryKey })
      void queryClient.invalidateQueries({ queryKey: taskQueryKey })
    },
  })

  const createTaskMutation = useMutation({
    mutationFn: (input: NewTaskInput) =>
      requirePlannerApi(plannerApi).createTask(input),
    onMutate: async (input): Promise<PlannerMutationContext> => {
      setMutationErrorMessage(null)
      await queryClient.cancelQueries({ queryKey: taskQueryKey })

      const optimisticTask = createOptimisticTaskRecord(input, {
        authorDisplayName: session?.actor.displayName ?? null,
        authorUserId: session?.actorUserId ?? null,
        workspaceId: session?.workspaceId ?? 'pending',
      })

      setPlannerTaskQueryData(queryClient, taskQueryKey, (current = []) =>
        replaceTaskRecord(current, optimisticTask),
      )

      return {
        optimisticTaskId: optimisticTask.id,
        previousTaskIndex: -1,
        previousTaskRecord: undefined,
      }
    },
    onError: (error, _input, context) => {
      if (shouldKeepOptimisticMutation(error)) {
        return
      }

      rollbackTaskMutation(queryClient, taskQueryKey, context)
    },
    onSuccess: (task, _input, context) => {
      setPlannerTaskQueryData(queryClient, taskQueryKey, (current = []) =>
        replaceOptimisticTaskRecord(current, context?.optimisticTaskId, task),
      )
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: taskQueryKey })
    },
  })

  const updateTaskMutation = useMutation({
    mutationFn: ({
      expectedVersion,
      input,
      taskId,
    }: UpdateTaskMutationVariables) =>
      requirePlannerApi(plannerApi).updateTask(taskId, {
        ...input,
        expectedVersion,
      }),
    onMutate: async ({
      input,
      taskId,
    }: UpdateTaskMutationVariables): Promise<PlannerMutationContext> => {
      setMutationErrorMessage(null)
      await queryClient.cancelQueries({ queryKey: taskQueryKey })

      const previousTaskRecords =
        queryClient.getQueryData<TaskRecord[]>(taskQueryKey) ?? []
      const now = new Date().toISOString()

      setPlannerTaskQueryData(queryClient, taskQueryKey, (current = []) =>
        updateTaskRecord(current, taskId, (task) =>
          createOptimisticUpdatedTaskRecord(task, input, now),
        ),
      )

      return {
        optimisticTaskId: undefined,
        ...captureTaskMutationContext(previousTaskRecords, taskId),
      }
    },
    onError: (error, _variables, context) => {
      if (shouldKeepOptimisticMutation(error)) {
        return
      }

      rollbackTaskMutation(queryClient, taskQueryKey, context)
    },
    onSuccess: (task) => {
      setPlannerTaskQueryData(queryClient, taskQueryKey, (current = []) =>
        replaceTaskRecord(current, task),
      )
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: taskQueryKey })
    },
  })

  const createNextTaskStageMutation = useMutation({
    mutationFn: ({
      chainId,
      completeCurrent,
      completion,
      confirmedUncheckedIds,
      expectedVersion,
      nextTaskId,
      note,
      plannedDate,
      stageType,
      taskId,
      title,
    }: CreateNextTaskStageMutationVariables) =>
      requirePlannerApi(plannerApi).createNextTaskStage(taskId, {
        chainId,
        completeCurrent,
        completion,
        confirmedUncheckedIds,
        expectedVersion,
        nextTaskId,
        ...(note !== undefined ? { note } : {}),
        ...(plannedDate !== undefined ? { plannedDate } : {}),
        ...(stageType !== undefined ? { stageType } : {}),
        ...(title !== undefined ? { title } : {}),
      }),
    onSuccess: (result) => {
      setPlannerTaskQueryData(queryClient, taskQueryKey, (current = []) =>
        replaceTaskRecord(
          replaceTaskRecord(current, result.currentTask),
          result.nextTask,
        ),
      )
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: taskQueryKey })
    },
  })

  const undoNextTaskStageMutation = useMutation({
    mutationFn: ({ input, taskId }: UndoNextTaskStageMutationVariables) =>
      requirePlannerApi(plannerApi).undoCreateNextTaskStage(taskId, input),
    onSuccess: (result) => {
      setPlannerTaskQueryData(queryClient, taskQueryKey, (current = []) =>
        replaceTaskRecord(
          removeTaskRecord(current, result.removedTaskId),
          result.currentTask,
        ),
      )
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: taskQueryKey })
    },
  })

  const detachTaskChainMutation = useMutation({
    mutationFn: ({
      expectedVersion,
      taskId,
    }: DetachTaskChainMutationVariables) =>
      requirePlannerApi(plannerApi).detachTaskFromChain(taskId, {
        expectedVersion,
      }),
    onSuccess: (task) => {
      setPlannerTaskQueryData(queryClient, taskQueryKey, (current = []) =>
        replaceTaskRecord(current, task),
      )
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: taskQueryKey })
    },
  })

  const closeTaskChainMutation = useMutation({
    mutationFn: ({
      expectedVersion,
      taskId,
    }: CloseTaskChainMutationVariables) =>
      requirePlannerApi(plannerApi).closeTaskChain(taskId, {
        expectedVersion,
      }),
    onSuccess: (task) => {
      setPlannerTaskQueryData(queryClient, taskQueryKey, (current = []) =>
        replaceTaskRecord(current, task),
      )
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: taskQueryKey })
    },
  })

  const createTaskTemplateMutation = useMutation({
    mutationFn: (input: NewTaskTemplateInput) =>
      requirePlannerApi(plannerApi).createTaskTemplate(input),
    onMutate: async (input): Promise<TaskTemplateMutationContext> => {
      setMutationErrorMessage(null)
      await queryClient.cancelQueries({ queryKey: taskTemplateQueryKey })

      const optimisticTemplate = createOptimisticTaskTemplateRecord(
        input,
        session?.workspaceId ?? 'pending',
      )

      queryClient.setQueryData<TaskTemplateRecord[]>(
        taskTemplateQueryKey,
        (current = []) => sortTaskTemplates([optimisticTemplate, ...current]),
      )

      return {
        optimisticTemplateId: optimisticTemplate.id,
        previousTemplateIndex: -1,
        previousTemplateRecord: undefined,
      }
    },
    onError: (_error, _input, context) => {
      rollbackTemplateMutation(queryClient, taskTemplateQueryKey, context)
    },
    onSuccess: (template, _input, context) => {
      queryClient.setQueryData<TaskTemplateRecord[]>(
        taskTemplateQueryKey,
        (current = []) =>
          replaceOptimisticTaskTemplateRecord(
            current,
            context?.optimisticTemplateId,
            template,
          ),
      )
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: taskTemplateQueryKey })
    },
  })

  const setTaskStatusMutation = useMutation({
    mutationFn: ({
      mutationId,
      expectedVersion,
      completion,
      confirmedUncheckedIds,
      status,
      taskId,
    }: StatusMutationVariables) =>
      requirePlannerApi(plannerApi).setTaskStatus(taskId, {
        mutationId,
        expectedVersion,
        completion,
        confirmedUncheckedIds,
        status,
      }),
    onMutate: async ({
      status,
      taskId,
      completion,
    }): Promise<PlannerMutationContext> => {
      setMutationErrorMessage(null)
      await queryClient.cancelQueries({ queryKey: taskQueryKey })

      const previousTaskRecords =
        queryClient.getQueryData<TaskRecord[]>(taskQueryKey) ?? []
      setPlannerTaskQueryData(queryClient, taskQueryKey, (current = []) =>
        updateTaskRecord(current, taskId, (task) =>
          createOptimisticTaskStatusRecord(
            task,
            status,
            undefined,
            completion?.instantUtc,
          ),
        ),
      )

      return {
        optimisticTaskId: undefined,
        ...captureTaskMutationContext(previousTaskRecords, taskId),
      }
    },
    onError: (error, _variables, context) => {
      if (shouldKeepOptimisticMutation(error)) {
        return
      }

      rollbackTaskMutation(queryClient, taskQueryKey, context)
    },
    onSuccess: (task) => {
      setPlannerTaskQueryData(queryClient, taskQueryKey, (current = []) =>
        replaceTaskRecord(current, task),
      )
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: taskQueryKey })
    },
  })

  const setTaskScheduleMutation = useMutation({
    mutationFn: ({
      expectedVersion,
      mutationId,
      schedule,
      taskId,
    }: ScheduleMutationVariables) =>
      requirePlannerApi(plannerApi).setTaskSchedule(taskId, {
        expectedVersion,
        mutationId,
        schedule,
      }),
    onMutate: async ({ schedule, taskId }): Promise<PlannerMutationContext> => {
      setMutationErrorMessage(null)
      await queryClient.cancelQueries({ queryKey: taskQueryKey })

      const previousTaskRecords =
        queryClient.getQueryData<TaskRecord[]>(taskQueryKey) ?? []
      setPlannerTaskQueryData(queryClient, taskQueryKey, (current = []) =>
        updateTaskRecord(current, taskId, (task) =>
          createOptimisticTaskScheduleRecord(task, schedule),
        ),
      )

      return {
        optimisticTaskId: undefined,
        ...captureTaskMutationContext(previousTaskRecords, taskId),
      }
    },
    onError: (error, _variables, context) => {
      if (shouldKeepOptimisticMutation(error)) {
        return
      }

      rollbackTaskMutation(queryClient, taskQueryKey, context)
    },
    onSuccess: (task) => {
      setPlannerTaskQueryData(queryClient, taskQueryKey, (current = []) =>
        replaceTaskRecord(current, task),
      )
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: taskQueryKey })
    },
  })

  const removeTaskMutation = useMutation({
    mutationFn: ({ expectedVersion, taskId }: RemoveTaskMutationVariables) =>
      requirePlannerApi(plannerApi).removeTask(taskId, expectedVersion),
    onMutate: async ({
      taskId,
    }: RemoveTaskMutationVariables): Promise<PlannerMutationContext> => {
      setMutationErrorMessage(null)
      await queryClient.cancelQueries({ queryKey: taskQueryKey })

      const previousTaskRecords =
        queryClient.getQueryData<TaskRecord[]>(taskQueryKey) ?? []

      setPlannerTaskQueryData(queryClient, taskQueryKey, (current = []) =>
        removeTaskRecord(current, taskId),
      )

      return {
        optimisticTaskId: undefined,
        ...captureTaskMutationContext(previousTaskRecords, taskId),
      }
    },
    onError: (error, _taskId, context) => {
      if (shouldKeepOptimisticMutation(error)) {
        return
      }

      rollbackTaskMutation(queryClient, taskQueryKey, context)
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: taskQueryKey })
    },
  })

  const copyTaskToPersonalMutation = useMutation({
    mutationFn: ({
      expectedVersion,
      taskId,
    }: TransferTaskToPersonalMutationVariables) =>
      requirePlannerApi(plannerApi).copyTaskToPersonal(taskId, {
        expectedVersion,
      }),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: taskQueryKey })
    },
  })

  const moveTaskToPersonalMutation = useMutation({
    mutationFn: ({
      expectedVersion,
      taskId,
    }: TransferTaskToPersonalMutationVariables) =>
      requirePlannerApi(plannerApi).moveTaskToPersonal(taskId, {
        expectedVersion,
      }),
    onMutate: async ({
      taskId,
    }: TransferTaskToPersonalMutationVariables): Promise<PlannerMutationContext> => {
      setMutationErrorMessage(null)
      await queryClient.cancelQueries({ queryKey: taskQueryKey })

      const previousTaskRecords =
        queryClient.getQueryData<TaskRecord[]>(taskQueryKey) ?? []

      setPlannerTaskQueryData(queryClient, taskQueryKey, (current = []) =>
        removeTaskRecord(current, taskId),
      )

      return {
        optimisticTaskId: undefined,
        ...captureTaskMutationContext(previousTaskRecords, taskId),
      }
    },
    onError: (_error, _variables, context) => {
      rollbackTaskMutation(queryClient, taskQueryKey, context)
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: taskQueryKey })
    },
  })

  const removeTaskTemplateMutation = useMutation({
    mutationFn: (templateId: string) =>
      requirePlannerApi(plannerApi).removeTaskTemplate(templateId),
    onMutate: async (
      templateId: string,
    ): Promise<TaskTemplateMutationContext> => {
      setMutationErrorMessage(null)
      await queryClient.cancelQueries({ queryKey: taskTemplateQueryKey })

      const previousTemplateRecords =
        queryClient.getQueryData<TaskTemplateRecord[]>(taskTemplateQueryKey) ??
        []

      queryClient.setQueryData<TaskTemplateRecord[]>(
        taskTemplateQueryKey,
        (current = []) => removeTaskTemplateRecord(current, templateId),
      )

      return {
        optimisticTemplateId: undefined,
        ...captureTemplateMutationContext(previousTemplateRecords, templateId),
      }
    },
    onError: (_error, _templateId, context) => {
      rollbackTemplateMutation(queryClient, taskTemplateQueryKey, context)
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: taskTemplateQueryKey })
    },
  })

  return {
    closeTaskChainMutation,
    createLifeSphereMutation,
    createNextTaskStageMutation,
    copyTaskToPersonalMutation,
    createTaskMutation,
    createTaskTemplateMutation,
    detachTaskChainMutation,
    removeLifeSphereMutation,
    removeTaskMutation,
    removeTaskTemplateMutation,
    moveTaskToPersonalMutation,
    setTaskScheduleMutation,
    setTaskStatusMutation,
    undoNextTaskStageMutation,
    updateLifeSphereMutation,
    updateTaskMutation,
  }
}

function captureTaskMutationContext(
  records: TaskRecord[],
  taskId: string,
): Pick<PlannerMutationContext, 'previousTaskIndex' | 'previousTaskRecord'> {
  const previousTaskIndex = records.findIndex((task) => task.id === taskId)

  return {
    previousTaskIndex,
    previousTaskRecord:
      previousTaskIndex >= 0 ? records[previousTaskIndex] : undefined,
  }
}

function captureSphereMutationContext(
  records: LifeSphereRecord[],
  sphereId: string,
): Pick<SphereMutationContext, 'previousSphereIndex' | 'previousSphereRecord'> {
  const previousSphereIndex = records.findIndex(
    (sphere) => sphere.id === sphereId,
  )

  return {
    previousSphereIndex,
    previousSphereRecord:
      previousSphereIndex >= 0 ? records[previousSphereIndex] : undefined,
  }
}

function captureTemplateMutationContext(
  records: TaskTemplateRecord[],
  templateId: string,
): Pick<
  TaskTemplateMutationContext,
  'previousTemplateIndex' | 'previousTemplateRecord'
> {
  const previousTemplateIndex = records.findIndex(
    (template) => template.id === templateId,
  )

  return {
    previousTemplateIndex,
    previousTemplateRecord:
      previousTemplateIndex >= 0 ? records[previousTemplateIndex] : undefined,
  }
}

function rollbackSphereMutation(
  queryClient: QueryClient,
  sphereQueryKey: PlannerSphereQueryKey,
  context: SphereMutationContext | undefined,
): void {
  if (!context) {
    return
  }

  queryClient.setQueryData<LifeSphereRecord[]>(
    sphereQueryKey,
    (current = []) => {
      if (!context.previousSphereRecord) {
        return context.optimisticSphereId
          ? removeLifeSphereRecord(current, context.optimisticSphereId)
          : current
      }

      return restoreEntityAtIndex(
        current,
        context.previousSphereRecord,
        context.previousSphereIndex,
      )
    },
  )
}

function rollbackTemplateMutation(
  queryClient: QueryClient,
  templateQueryKey: PlannerTaskTemplateQueryKey,
  context: TaskTemplateMutationContext | undefined,
): void {
  if (!context) {
    return
  }

  queryClient.setQueryData<TaskTemplateRecord[]>(
    templateQueryKey,
    (current = []) => {
      if (!context.previousTemplateRecord) {
        return context.optimisticTemplateId
          ? removeTaskTemplateRecord(current, context.optimisticTemplateId)
          : current
      }

      return restoreEntityAtIndex(
        current,
        context.previousTemplateRecord,
        context.previousTemplateIndex,
      )
    },
  )
}

function restoreEntityAtIndex<T extends { id: string }>(
  records: T[],
  record: T,
  index: number,
): T[] {
  const withoutRecord = records.filter(
    (candidate) => candidate.id !== record.id,
  )
  const insertionIndex = Math.min(Math.max(index, 0), withoutRecord.length)

  return [
    ...withoutRecord.slice(0, insertionIndex),
    record,
    ...withoutRecord.slice(insertionIndex),
  ]
}

function rollbackTaskMutation(
  queryClient: QueryClient,
  taskQueryKey: PlannerTaskQueryKey,
  context: PlannerMutationContext | undefined,
): void {
  if (!context) {
    return
  }

  setPlannerTaskQueryData(queryClient, taskQueryKey, (current = []) => {
    if (!context.previousTaskRecord) {
      return context.optimisticTaskId
        ? removeTaskRecord(current, context.optimisticTaskId)
        : current
    }

    return restoreTaskRecordAtIndex(
      current,
      context.previousTaskRecord,
      context.previousTaskIndex,
    )
  })
}
