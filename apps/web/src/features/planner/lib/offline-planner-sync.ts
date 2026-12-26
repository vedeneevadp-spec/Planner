import type { LifeSphereRecord, TaskRecord } from '@planner/contracts'

import { isActiveTaskStatus } from '@/entities/task'
import {
  assertOfflineWorkspaceEpoch,
  readWorkspaceWriteEpoch,
} from '@/shared/lib/api-client'
import {
  createOfflineDrainResult,
  getOfflineErrorMessage,
  readOfflineConflictDetails,
} from '@/shared/lib/offline-sync'

import {
  damagedChecklistFields,
  findCompletionReturns,
  followUp,
  getPlannerMutationDependencies,
  getPlannerMutationTargets,
  isSavedStage,
  lookupStage,
} from './offline-planner-conflicts'
import {
  completePlannerOfflineMutation,
  getPlannerOfflineWorkspaceWriteGeneration,
  isPlannerOfflineWorkspaceWriteGenerationCurrent,
  listPlannerOfflineMutations,
  listRetryablePlannerOfflineMutations,
  markPlannerOfflineMutationConflicted,
  markPlannerOfflineMutationFailed,
  markPlannerOfflineMutationSyncing,
  type PlannerOfflineMutationRecord,
  removeCachedTaskRecord,
  replaceUnsentTaskMutations,
  upsertCachedLifeSphereRecord,
  upsertCachedTaskRecord,
  upsertCachedTaskRecords,
} from './offline-planner-store'
import { type PlannerApiClient, PlannerApiError } from './planner-api'

export interface PlannerOfflineDrainResult {
  conflicted: number
  failed: number
  processed: number
  synced: number
}

export interface DrainPlannerOfflineQueueOptions {
  actorUserId: string
  api: PlannerApiClient
  onLifeSphereSynced?: (sphere: LifeSphereRecord) => void
  onTaskDeleted?: (taskId: string) => void
  onTaskSynced?: (task: TaskRecord) => void
  workspaceId: string
}

interface OfflineMutationCallbacks {
  onLifeSphereSynced?: (sphere: LifeSphereRecord) => void
  onTaskDeleted?: (taskId: string) => void
  onTaskSynced?: (task: TaskRecord) => void
}

export async function drainPlannerOfflineQueue({
  actorUserId,
  api,
  onLifeSphereSynced,
  onTaskDeleted,
  onTaskSynced,
  workspaceId,
}: DrainPlannerOfflineQueueOptions): Promise<PlannerOfflineDrainResult> {
  const result = createOfflineDrainResult<PlannerOfflineDrainResult>({
    conflicted: 0,
  })
  const callbacks: OfflineMutationCallbacks = {}
  const expectedWriteGeneration =
    getPlannerOfflineWorkspaceWriteGeneration(workspaceId)

  if (onLifeSphereSynced) {
    callbacks.onLifeSphereSynced = onLifeSphereSynced
  }

  if (onTaskDeleted) {
    callbacks.onTaskDeleted = onTaskDeleted
  }

  if (onTaskSynced) {
    callbacks.onTaskSynced = onTaskSynced
  }

  let mutations = await listPlannerOfflineMutations(
    workspaceId,
    actorUserId,
    expectedWriteGeneration,
  )
  const blockedTargets = new Set<string>()
  const block = (mutation: PlannerOfflineMutationRecord) => {
    getPlannerMutationTargets(mutation).forEach((key) =>
      blockedTargets.add(key),
    )
  }

  for (let index = 0; index < mutations.length; index++) {
    const mutation = mutations[index]!
    if (
      !isPlannerOfflineWorkspaceWriteGenerationCurrent(
        workspaceId,
        expectedWriteGeneration,
      )
    )
      break
    // A replacement client is created when /session advances the epoch.
    // A drain already running with the previous client must not turn a
    // freshly queued write into a permanent restore conflict.
    if ((api.writeEpoch ?? '0') !== readWorkspaceWriteEpoch(workspaceId)) break
    if (mutation.status === 'conflicted') {
      block(mutation)
      continue
    }
    if (
      getPlannerMutationDependencies(mutation).some((key) =>
        blockedTargets.has(key),
      )
    ) {
      await markPlannerOfflineMutationConflicted(
        mutation.id,
        {
          actualVersion: null,
          code: 'dependency_blocked',
          expectedVersion: null,
          message: 'Ожидает решения по предыдущему связанному изменению.',
        },
        workspaceId,
        expectedWriteGeneration,
      )
      block(mutation)
      result.conflicted += 1
      continue
    }
    result.processed += 1
    try {
      assertOfflineWorkspaceEpoch(
        mutation,
        api.writeEpoch,
        (message, options) => new PlannerApiError(message, options),
      )
      const cancelled = await cancelledCompletion(
        api,
        mutations,
        index,
        expectedWriteGeneration,
      )
      if (cancelled) {
        const { server, original, remaining } = cancelled
        if (
          !(await replaceUnsentTaskMutations(
            original,
            remaining,
            server,
            expectedWriteGeneration,
          ))
        )
          break
        assertPlannerOfflineDrainIsCurrent(mutation, expectedWriteGeneration)
        const removed = original.length - remaining.length
        result.processed += removed - 1
        result.synced += removed
        if (!remaining.length) callbacks.onTaskSynced?.(server)
        // Keep interleaved commands for other tasks in their original positions.
        const replacements = new Map(remaining.map((op) => [op.id, op]))
        const seen = new Set(original.map((op) => op.id))
        mutations = mutations.flatMap((op) =>
          seen.has(op.id) ? (replacements.get(op.id) ?? []) : op,
        )
        index--
        continue
      }
      const claim = await markPlannerOfflineMutationSyncing(
        mutation,
        workspaceId,
        expectedWriteGeneration,
        completesTask(mutation)
          ? taskSequence(mutations, index, mutation.taskId)
          : undefined,
      )
      if (claim === 'changed') {
        // A return may have been queued while a previous request was in flight.
        // Re-read the whole ordered queue, including unrelated work and conflicts.
        mutations = await listPlannerOfflineMutations(
          workspaceId,
          actorUserId,
          expectedWriteGeneration,
        )
        blockedTargets.clear()
        result.processed--
        index = -1
        continue
      }
      if (!claim) break
      await applyOfflineMutation(
        api,
        mutation,
        callbacks,
        expectedWriteGeneration,
      )
      await completePlannerOfflineMutation(
        mutation.id,
        workspaceId,
        expectedWriteGeneration,
      )
      result.synced += 1
    } catch (error) {
      if (
        error instanceof PlannerOfflineDrainInvalidatedError ||
        !isPlannerOfflineWorkspaceWriteGenerationCurrent(
          workspaceId,
          expectedWriteGeneration,
        )
      )
        break
      // Первый 500 может быть кратким сбоем. После повторного 500 для
      // этой же записи изолируем её группу до ручного повтора.
      const repeatedServerError =
        error instanceof PlannerApiError &&
        error.status === 500 &&
        mutation.status === 'failed' &&
        mutation.lastFailureStatus === 500
      if (repeatedServerError || isTerminalPlannerSyncError(error)) {
        await markPlannerOfflineMutationConflicted(
          mutation.id,
          {
            ...readOfflineConflictDetails(error.details),
            code: repeatedServerError ? 'sync_server_error' : error.code,
            message: repeatedServerError
              ? 'Не удалось подтвердить сохранение после двух попыток. Повторите синхронизацию позже.'
              : getErrorMessage(error),
          },
          workspaceId,
          expectedWriteGeneration,
        )
        block(mutation)
        result.conflicted += 1
        continue
      }
      await markPlannerOfflineMutationFailed(
        mutation.id,
        getErrorMessage(error),
        error instanceof PlannerApiError ? error.status : null,
        workspaceId,
        expectedWriteGeneration,
      )
      result.failed += 1
      break
    }
  }
  return result
}

function unsent(op: PlannerOfflineMutationRecord) {
  // A lost response can mean a recurrence already exists. Retry with the
  // original idempotency key in that case, including on legacy queues.
  return (
    op.attemptCount === 0 &&
    (op.status === 'pending' || op.status === 'failed') &&
    !(
      op.type === 'task.status.update' &&
      (op.possiblySent ?? Boolean(op.mutationId))
    )
  )
}

function completesTask(
  op: PlannerOfflineMutationRecord,
): op is Extract<
  PlannerOfflineMutationRecord,
  { type: 'task.status.update' | 'task.next-stage' }
> {
  return (
    (op.type === 'task.status.update' && op.statusValue === 'done') ||
    (op.type === 'task.next-stage' && op.input.completeCurrent === true)
  )
}

function taskSequence(
  ops: PlannerOfflineMutationRecord[],
  index: number,
  taskId: string,
) {
  return ops.slice(index).filter((op) => 'taskId' in op && op.taskId === taskId)
}

async function cancelledCompletion(
  api: PlannerApiClient,
  mutations: PlannerOfflineMutationRecord[],
  index: number,
  generation: number,
) {
  const first = mutations[index]!
  if (!completesTask(first)) return null
  const original = taskSequence(mutations, index, first.taskId)
  const back = findCompletionReturns(original).get(first)
  if (!back || !unsent(back) || back.writeEpoch !== first.writeEpoch)
    return null
  const server = await api.getTask(first.taskId)
  assertPlannerOfflineDrainIsCurrent(first, generation)
  if ((api.writeEpoch ?? '0') !== readWorkspaceWriteEpoch(first.workspaceId))
    throw new PlannerOfflineDrainInvalidatedError()
  // A failed request with a lost response may have reached the server.
  // If the original version is still current, no write took effect. Otherwise
  // let the normal idempotent retry distinguish our write from another device.
  if (!unsent(first) && server.version !== first.expectedVersion) return null
  // Do not complete a stale task even transiently. A concurrent change
  // must be reviewed before any of the dependent actions are sent.
  if (
    server.id !== first.taskId ||
    server.workspaceId !== first.workspaceId ||
    server.deletedAt ||
    server.version !== first.expectedVersion ||
    !isActiveTaskStatus(server.status) ||
    original.some(
      (op, i) =>
        (i > 0 && !unsent(op)) ||
        op.writeEpoch !== first.writeEpoch ||
        !('expectedVersion' in op) ||
        op.expectedVersion !== first.expectedVersion + i,
    )
  ) {
    throw new PlannerApiError('Версия задачи изменилась.', {
      status: 409,
      code: 'task_version_conflict',
      details: {
        expectedVersion: first.expectedVersion,
        actualVersion: server.version,
      },
    })
  }
  const remaining: PlannerOfflineMutationRecord[] = []
  if (first.type === 'task.next-stage')
    remaining.push(followUp(first, server.version))
  for (const op of original.slice(1)) {
    if (op === back && server.status === 'todo') continue
    const expectedVersion = server.version + remaining.length
    if (op.type === 'task.next-stage') {
      remaining.push({
        ...op,
        expectedVersion,
        input: { ...op.input, expectedVersion },
      })
    } else if (op.type === 'task.update') {
      remaining.push({
        ...op,
        expectedVersion,
        input: { ...op.input, expectedVersion },
      })
    } else if ('expectedVersion' in op) {
      remaining.push({ ...op, expectedVersion })
    }
  }
  return { original, remaining, server }
}

async function applyOfflineMutation(
  api: PlannerApiClient,
  mutation: PlannerOfflineMutationRecord,
  callbacks: OfflineMutationCallbacks,
  expectedWriteGeneration: number,
): Promise<void> {
  assertPlannerOfflineDrainIsCurrent(mutation, expectedWriteGeneration)

  if (mutation.type === 'lifeSphere.create') {
    const sphere = await api.createLifeSphere(mutation.input)

    assertPlannerOfflineDrainIsCurrent(mutation, expectedWriteGeneration)
    await upsertCachedLifeSphereRecord(
      mutation.workspaceId,
      sphere,
      expectedWriteGeneration,
    )
    assertPlannerOfflineDrainIsCurrent(mutation, expectedWriteGeneration)
    callbacks.onLifeSphereSynced?.(sphere)

    return
  }

  if (mutation.type === 'lifeSphere.update') {
    const sphere = await api.updateLifeSphere(mutation.sphereId, mutation.input)

    assertPlannerOfflineDrainIsCurrent(mutation, expectedWriteGeneration)
    await upsertCachedLifeSphereRecord(
      mutation.workspaceId,
      sphere,
      expectedWriteGeneration,
    )
    assertPlannerOfflineDrainIsCurrent(mutation, expectedWriteGeneration)
    callbacks.onLifeSphereSynced?.(sphere)

    return
  }

  if (damagedChecklistFields(mutation).length) {
    throw new PlannerApiError(
      'В списке есть повреждённые символы. Исправьте текст, чтобы сохранить задачу.',
      { status: 422, code: 'invalid_checklist_text' },
    )
  }

  if (mutation.type === 'task.create') {
    const task = await api.createTask(mutation.input)

    await commitSyncedTask(mutation, task, callbacks, expectedWriteGeneration)

    return
  }

  if (mutation.type === 'task.next-stage') {
    const result = await createNextTaskStageOrReconcile(
      api,
      mutation,
      expectedWriteGeneration,
    )

    await commitSyncedTaskStage(
      mutation,
      result,
      callbacks,
      expectedWriteGeneration,
    )

    return
  }

  if (mutation.type === 'task.update') {
    const task = await api.updateTask(mutation.taskId, {
      ...mutation.input,
      expectedVersion: mutation.expectedVersion,
    })

    await commitSyncedTask(mutation, task, callbacks, expectedWriteGeneration)

    return
  }

  if (mutation.type === 'task.checklist.update') {
    const task = await api.updateChecklist(mutation.taskId, {
      mutationId: mutation.id,
      expectedVersion: mutation.expectedVersion,
      itemId: mutation.itemId,
      checked: mutation.checked,
    })
    await commitSyncedTask(mutation, task, callbacks, expectedWriteGeneration)
    return
  }

  if (mutation.type === 'task.status.update') {
    const task = await api.setTaskStatus(mutation.taskId, {
      mutationId: mutation.mutationId ?? mutation.id,
      ...(mutation.completion ? { completion: mutation.completion } : {}),
      expectedVersion: mutation.expectedVersion,
      ...(mutation.confirmedUncheckedIds
        ? { confirmedUncheckedIds: mutation.confirmedUncheckedIds }
        : {}),
      status: mutation.statusValue,
    })

    await commitSyncedTask(mutation, task, callbacks, expectedWriteGeneration)

    return
  }

  if (mutation.type === 'task.schedule.update') {
    const task = await api.setTaskSchedule(mutation.taskId, {
      mutationId: mutation.mutationId ?? mutation.id,
      expectedVersion: mutation.expectedVersion,
      schedule: mutation.schedule,
    })

    await commitSyncedTask(mutation, task, callbacks, expectedWriteGeneration)

    return
  }

  if (mutation.type === 'task.delete') {
    try {
      await api.removeTask(mutation.taskId, mutation.expectedVersion)
    } catch (error) {
      if (!isMissingTaskError(error)) {
        throw error
      }
    }
    assertPlannerOfflineDrainIsCurrent(mutation, expectedWriteGeneration)
    await removeCachedTaskRecord(
      mutation.workspaceId,
      mutation.taskId,
      expectedWriteGeneration,
    )
    assertPlannerOfflineDrainIsCurrent(mutation, expectedWriteGeneration)
    callbacks.onTaskDeleted?.(mutation.taskId)

    return
  }

  const unsupportedMutation = mutation as { type: string }
  throw new Error(
    `Unsupported offline mutation type "${unsupportedMutation.type}".`,
  )
}

type PlannerTaskOfflineMutation = Extract<
  PlannerOfflineMutationRecord,
  { taskId: string }
>

async function commitSyncedTask(
  mutation: PlannerTaskOfflineMutation,
  task: TaskRecord,
  callbacks: OfflineMutationCallbacks,
  expectedWriteGeneration: number,
): Promise<void> {
  assertPlannerOfflineDrainIsCurrent(mutation, expectedWriteGeneration)

  if (await hasLaterTaskMutation(mutation, expectedWriteGeneration)) {
    return
  }

  assertPlannerOfflineDrainIsCurrent(mutation, expectedWriteGeneration)
  await upsertCachedTaskRecord(
    mutation.workspaceId,
    task,
    expectedWriteGeneration,
  )
  assertPlannerOfflineDrainIsCurrent(mutation, expectedWriteGeneration)
  callbacks.onTaskSynced?.(task)
}

async function commitSyncedTaskStage(
  mutation: Extract<PlannerOfflineMutationRecord, { type: 'task.next-stage' }>,
  result: { currentTask: TaskRecord; nextTask: TaskRecord },
  callbacks: OfflineMutationCallbacks,
  expectedWriteGeneration: number,
): Promise<void> {
  assertPlannerOfflineDrainIsCurrent(mutation, expectedWriteGeneration)

  const tasks: TaskRecord[] = []

  if (
    !(await hasLaterTaskMutationForId(
      mutation,
      result.currentTask.id,
      expectedWriteGeneration,
    ))
  ) {
    tasks.push(result.currentTask)
  }

  if (
    !(await hasLaterTaskMutationForId(
      mutation,
      result.nextTask.id,
      expectedWriteGeneration,
    ))
  ) {
    tasks.push(result.nextTask)
  }

  assertPlannerOfflineDrainIsCurrent(mutation, expectedWriteGeneration)
  await upsertCachedTaskRecords(
    mutation.workspaceId,
    tasks,
    expectedWriteGeneration,
  )
  assertPlannerOfflineDrainIsCurrent(mutation, expectedWriteGeneration)

  for (const task of tasks) {
    callbacks.onTaskSynced?.(task)
  }
}

type StageMutation = Extract<
  PlannerOfflineMutationRecord,
  { type: 'task.next-stage' }
>

async function readSavedStage(api: PlannerApiClient, mutation: StageMutation) {
  const nextTask = await lookupStage(api, mutation.nextTaskId)
  if (nextTask === 'deleted') {
    throw new PlannerApiError(
      'Этап уже удалён. Можно создать новый с сохранёнными изменениями.',
      {
        status: 409,
        code: 'task_stage_deleted',
      },
    )
  }
  if (!nextTask) return null
  const currentTask = await api.getTask(mutation.taskId)
  if (!(await isSavedStage(api, mutation, currentTask, nextTask))) {
    throw new PlannerApiError(
      'Идентификатор этапа уже занят. Проверьте цепочку задач.',
      {
        status: 409,
        code: 'task_stage_mismatch',
      },
    )
  }
  return { currentTask, nextTask }
}

async function createNextTaskStageOrReconcile(
  api: PlannerApiClient,
  mutation: StageMutation,
  generation: number,
): Promise<{ currentTask: TaskRecord; nextTask: TaskRecord }> {
  if (mutation.attemptCount > 0) {
    // Мог потеряться только ответ. Не отправляем повторно уже принятый этап.
    const saved = await readSavedStage(api, mutation)
    if (saved) return saved
    assertPlannerOfflineDrainIsCurrent(mutation, generation)
    if (
      (api.writeEpoch ?? '0') !== readWorkspaceWriteEpoch(mutation.workspaceId)
    )
      throw new PlannerOfflineDrainInvalidatedError()
  }
  try {
    return await api.createNextTaskStage(mutation.taskId, {
      ...mutation.input,
      expectedVersion: mutation.expectedVersion,
      nextTaskId: mutation.nextTaskId,
    })
  } catch (error) {
    if (!(
      error instanceof PlannerApiError &&
      (error.code === 'task_version_conflict' ||
        error.code === 'task_id_conflict')
    )) {
      throw error
    }

    // Вторая вкладка могла завершить запись между чтением и POST.
    // При недоступности сервера отложим сверку до восстановления связи.
    const saved = await readSavedStage(api, mutation)
    if (saved) return saved
    throw error
  }
}

async function hasLaterTaskMutation(
  mutation: PlannerTaskOfflineMutation,
  expectedWriteGeneration: number,
): Promise<boolean> {
  return hasLaterTaskMutationForId(
    mutation,
    mutation.taskId,
    expectedWriteGeneration,
  )
}

async function hasLaterTaskMutationForId(
  mutation: PlannerTaskOfflineMutation,
  taskId: string,
  expectedWriteGeneration: number,
): Promise<boolean> {
  const queuedMutations = await listRetryablePlannerOfflineMutations(
    mutation.workspaceId,
    mutation.actorUserId,
    expectedWriteGeneration,
  )
  const currentIndex = queuedMutations.findIndex(
    (queuedMutation) => queuedMutation.id === mutation.id,
  )

  if (currentIndex === -1) {
    return false
  }

  return queuedMutations
    .slice(currentIndex + 1)
    .some((queuedMutation) =>
      plannerMutationTouchesTask(queuedMutation, taskId),
    )
}

function plannerMutationTouchesTask(
  mutation: PlannerOfflineMutationRecord,
  taskId: string,
): boolean {
  if (!('taskId' in mutation)) {
    return false
  }

  return (
    mutation.taskId === taskId ||
    (mutation.type === 'task.next-stage' && mutation.nextTaskId === taskId)
  )
}

function isMissingTaskError(error: unknown): error is PlannerApiError {
  return error instanceof PlannerApiError && error.code === 'task_not_found'
}

class PlannerOfflineDrainInvalidatedError extends Error {}

function assertPlannerOfflineDrainIsCurrent(
  mutation: PlannerOfflineMutationRecord,
  expectedWriteGeneration: number,
): void {
  if (
    !isPlannerOfflineWorkspaceWriteGenerationCurrent(
      mutation.workspaceId,
      expectedWriteGeneration,
    )
  ) {
    throw new PlannerOfflineDrainInvalidatedError()
  }
}

function isTerminalPlannerSyncError(error: unknown): error is PlannerApiError {
  if (!(error instanceof PlannerApiError)) return false
  // Authentication, throttling and transport/server failures need recovery or
  // backoff. A refusal of this command needs an explicit user decision.
  return (
    error.status >= 400 &&
    error.status < 500 &&
    ![401, 408, 429].includes(error.status) &&
    error.code !== 'workspace_access_denied' &&
    error.code !== 'workspace_write_forbidden' &&
    error.code !== 'session_not_found'
  )
}

function getErrorMessage(error: unknown): string {
  return getOfflineErrorMessage(
    error,
    'Не удалось синхронизировать offline-операцию.',
  )
}
