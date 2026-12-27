import type { PlannerConflictResolution } from './offline-planner-conflicts'
import {
  type EnqueuePlannerOfflineMutationOptions,
  PLANNER_DATA_SYNC_SCOPES,
  PLANNER_OFFLINE_DATABASE_NAME,
  PLANNER_OFFLINE_LIFECYCLE_STORAGE_KEY,
  PLANNER_OFFLINE_LIFECYCLE_STORAGE_KEY_PREFIX,
  type PlannerCachedLifeSphereRow,
  type PlannerCachedTaskRow,
  type PlannerCachedTaskTemplateRow,
  type PlannerDataSyncScope,
  PlannerOfflineDatabase,
  type PlannerOfflineLifecycleState,
  type PlannerOfflineMutationInput,
  type PlannerOfflineMutationRecord,
  type PlannerOfflineWorkspaceLifecycleState,
  type PlannerWorkspaceWriteScope,
  RETRYABLE_QUEUE_STATUSES,
} from './offline-planner-schema'
export {
  PLANNER_OFFLINE_DATABASE_NAME,
  PLANNER_OFFLINE_LIFECYCLE_STORAGE_KEY,
  PLANNER_OFFLINE_LIFECYCLE_STORAGE_KEY_PREFIX,
  PLANNER_OFFLINE_SCHEMA_VERSION,
  type PlannerDataSyncScope,
  type PlannerOfflineMutationInput,
  type PlannerOfflineMutationRecord,
  type PlannerOfflineMutationStatus,
} from './offline-planner-schema'
import {
  generateUuidV7,
  getCurrentInstantMs,
  type LifeSphereRecord,
  type TaskRecord,
  type TaskTemplateRecord,
  toIsoUtc,
} from '@planner/contracts'
import Dexie, { type Table } from 'dexie'

import { readWorkspaceWriteEpoch } from '@/shared/lib/api-client'
import { getInstantMs } from '@/shared/time/time.service'

import { mergePlannerTaskSnapshot } from './merge-planner-task-snapshot'

export class PlannerOfflinePurgeUnavailableError extends Error {
  constructor(options?: ErrorOptions) {
    super(
      'Не удалось безопасно очистить локальные данные планировщика. Повторите действие после перезапуска приложения.',
      options,
    )
    this.name = 'PlannerOfflinePurgeUnavailableError'
  }
}

let database: PlannerOfflineDatabase | null = null
let lifecycleFlush: Promise<void> | null = null
let lifecycleStorageListenerAttached = false
const pendingCacheWrites = new Map<string, Promise<unknown>>()
const workspaceWriteGenerations = new Map<string, number>()
const localPendingPurgeWorkspaces = new Map<string, number>()
const runtimeInvalidatedWorkspaces = new Map<string, number>()
let runtimeLifecycleBaseline = readStoredPlannerOfflineLifecycleState()

export function isPlannerOfflineStorageAvailable(): boolean {
  return typeof indexedDB !== 'undefined'
}

export function getPlannerOfflineWorkspaceWriteGeneration(
  workspaceId: string,
): number {
  ensurePlannerOfflineLifecycleStorageListener()
  const runtimeGeneration = workspaceWriteGenerations.get(workspaceId) ?? 0
  const persistedGeneration =
    readStoredPlannerOfflineWorkspaceLifecycleState(workspaceId)
      ?.writeGeneration ?? 0
  const generation = Math.max(runtimeGeneration, persistedGeneration)
  const baselineGeneration =
    runtimeLifecycleBaseline.writeGenerations[workspaceId] ?? 0

  if (generation !== runtimeGeneration) {
    workspaceWriteGenerations.set(workspaceId, generation)
  }

  if (persistedGeneration > baselineGeneration) {
    runtimeInvalidatedWorkspaces.set(workspaceId, persistedGeneration)
  }

  return generation
}

export function isPlannerOfflineWorkspaceWriteGenerationCurrent(
  workspaceId: string,
  expectedWriteGeneration: number,
): boolean {
  return (
    expectedWriteGeneration ===
      getPlannerOfflineWorkspaceWriteGeneration(workspaceId) &&
    !isPlannerOfflineWorkspaceRuntimeInvalidated(workspaceId)
  )
}

export async function resetPlannerOfflineDatabaseForTests(): Promise<void> {
  database?.close()
  database = null
  lifecycleFlush = null
  pendingCacheWrites.clear()
  workspaceWriteGenerations.clear()
  localPendingPurgeWorkspaces.clear()
  runtimeInvalidatedWorkspaces.clear()

  if (isPlannerOfflineStorageAvailable()) {
    await Dexie.delete(PLANNER_OFFLINE_DATABASE_NAME)
  }

  removeStoredPlannerOfflineLifecycleState()
  runtimeLifecycleBaseline = readStoredPlannerOfflineLifecycleState()
}

export function resetPlannerOfflineRuntimeForTests(): void {
  database?.close()
  database = null
  lifecycleFlush = null
  pendingCacheWrites.clear()
  workspaceWriteGenerations.clear()
  localPendingPurgeWorkspaces.clear()
  runtimeInvalidatedWorkspaces.clear()
  runtimeLifecycleBaseline = readStoredPlannerOfflineLifecycleState()
}

export async function clearPlannerOfflineWorkspaceData(
  workspaceId: string,
): Promise<void> {
  let generation = getPlannerOfflineWorkspaceWriteGeneration(workspaceId) + 1
  let markerPersisted = beginPlannerOfflineWorkspacePurge(
    workspaceId,
    generation,
  )
  await waitForPlannerWorkspaceWrites(workspaceId)
  const db = getPlannerOfflineLifecycleDatabase()

  if (!db) {
    throw new PlannerOfflinePurgeUnavailableError()
  }

  try {
    const databaseGeneration =
      (
        await db.syncMetadata.get(
          createWorkspaceLifecycleMetadataKey(workspaceId),
        )
      )?.value ?? 0

    if (databaseGeneration >= generation) {
      generation = databaseGeneration + 1
      markerPersisted = beginPlannerOfflineWorkspacePurge(
        workspaceId,
        generation,
      )
      await waitForPlannerWorkspaceWrites(workspaceId)
    }

    await purgePlannerOfflineWorkspaces(db, { [workspaceId]: generation })

    if (
      !markerPersisted ||
      !completePlannerOfflineWorkspacePurges({ [workspaceId]: generation })
    ) {
      throw new PlannerOfflinePurgeUnavailableError()
    }
  } catch (error) {
    if (error instanceof PlannerOfflinePurgeUnavailableError) {
      throw error
    }

    throw new PlannerOfflinePurgeUnavailableError({ cause: error })
  }
}

export async function loadCachedTaskRecords(
  workspaceId: string,
): Promise<TaskRecord[]> {
  const readGeneration = getPlannerOfflineWorkspaceWriteGeneration(workspaceId)
  const db = await getPlannerOfflineDatabase(workspaceId)

  if (!db) {
    return []
  }

  const rows = await db.cachedTasks
    .where('workspaceId')
    .equals(workspaceId)
    .toArray()

  if (
    !isPlannerOfflineWorkspaceWriteGenerationCurrent(
      workspaceId,
      readGeneration,
    )
  ) {
    return []
  }

  return rows.map((row) => row.task)
}

export async function loadCachedLifeSphereRecords(
  workspaceId: string,
): Promise<LifeSphereRecord[]> {
  const readGeneration = getPlannerOfflineWorkspaceWriteGeneration(workspaceId)
  const db = await getPlannerOfflineDatabase(workspaceId)

  if (!db) {
    return []
  }

  const rows = await db.cachedLifeSpheres
    .where('workspaceId')
    .equals(workspaceId)
    .toArray()

  if (
    !isPlannerOfflineWorkspaceWriteGenerationCurrent(
      workspaceId,
      readGeneration,
    )
  ) {
    return []
  }

  return rows.map((row) => row.sphere)
}

export async function loadCachedTaskTemplateRecords(
  workspaceId: string,
): Promise<TaskTemplateRecord[]> {
  const readGeneration = getPlannerOfflineWorkspaceWriteGeneration(workspaceId)
  const db = await getPlannerOfflineDatabase(workspaceId)

  if (!db) {
    return []
  }

  const rows = await db.cachedTaskTemplates
    .where('workspaceId')
    .equals(workspaceId)
    .toArray()

  if (
    !isPlannerOfflineWorkspaceWriteGenerationCurrent(
      workspaceId,
      readGeneration,
    )
  ) {
    return []
  }

  return rows.map((row) => row.template)
}

export async function getPlannerDataLastSuccessfulSyncAt(
  workspaceId: string,
  scope?: PlannerDataSyncScope,
): Promise<string | null> {
  const readGeneration = getPlannerOfflineWorkspaceWriteGeneration(workspaceId)
  const db = await getPlannerOfflineDatabase(workspaceId)

  if (!db) {
    return null
  }

  const rows = scope
    ? await db.dataSyncMetadata
        .where('[workspaceId+scope]')
        .equals([workspaceId, scope])
        .toArray()
    : await db.dataSyncMetadata
        .where('workspaceId')
        .equals(workspaceId)
        .toArray()

  if (
    !isPlannerOfflineWorkspaceWriteGenerationCurrent(
      workspaceId,
      readGeneration,
    )
  ) {
    return null
  }

  if (
    rows.length === 0 ||
    (!scope &&
      new Set(rows.map((row) => row.scope)).size !==
        PLANNER_DATA_SYNC_SCOPES.length)
  ) {
    return null
  }

  return rows.reduce(
    (oldest, row) =>
      row.lastSuccessfulSyncAt < oldest ? row.lastSuccessfulSyncAt : oldest,
    rows[0]!.lastSuccessfulSyncAt,
  )
}

export async function setPlannerDataLastSuccessfulSyncAt(
  workspaceId: string,
  scope: PlannerDataSyncScope,
  lastSuccessfulSyncAt = toIsoUtc(getCurrentInstantMs()),
  expectedWriteGeneration = getPlannerOfflineWorkspaceWriteGeneration(
    workspaceId,
  ),
): Promise<void> {
  const db = await getPlannerOfflineDatabase(workspaceId)

  if (!db) {
    return
  }

  await runPlannerCacheWrite(
    db,
    workspaceId,
    scope,
    expectedWriteGeneration,
    [db.dataSyncMetadata],
    () =>
      putPlannerDataSyncMetadata(db, workspaceId, scope, lastSuccessfulSyncAt),
  )
}

export async function replaceCachedTaskRecords(
  workspaceId: string,
  tasks: TaskRecord[],
  expectedWriteGeneration = getPlannerOfflineWorkspaceWriteGeneration(
    workspaceId,
  ),
): Promise<void> {
  const db = await getPlannerOfflineDatabase(workspaceId)

  if (!db) {
    return
  }

  await runPlannerCacheWrite(
    db,
    workspaceId,
    'tasks',
    expectedWriteGeneration,
    [db.cachedTasks, db.mutationQueue],
    () =>
      writeTaskSnapshot(
        db,
        workspaceId,
        tasks,
        toIsoUtc(getCurrentInstantMs()),
      ),
  )
}

export async function replaceCachedTaskRecordsFromServer(
  workspaceId: string,
  tasks: TaskRecord[],
  lastSuccessfulSyncAt = toIsoUtc(getCurrentInstantMs()),
  expectedWriteGeneration = getPlannerOfflineWorkspaceWriteGeneration(
    workspaceId,
  ),
  taskEventCursor?: number,
): Promise<void> {
  const db = await getPlannerOfflineDatabase(workspaceId)

  if (!db) {
    return
  }

  await runPlannerCacheWrite(
    db,
    workspaceId,
    'tasks',
    expectedWriteGeneration,
    [db.cachedTasks, db.mutationQueue, db.dataSyncMetadata],
    async () => {
      const taskEventKey = createSyncMetadataKey(workspaceId)
      const currentTaskEventCursor =
        taskEventCursor === undefined
          ? undefined
          : await db.syncMetadata.get(taskEventKey)

      if (
        taskEventCursor !== undefined &&
        (currentTaskEventCursor?.value ?? 0) > taskEventCursor
      ) {
        return
      }

      await writeTaskSnapshot(db, workspaceId, tasks, lastSuccessfulSyncAt)

      await putPlannerDataSyncMetadata(
        db,
        workspaceId,
        'tasks',
        lastSuccessfulSyncAt,
      )

      if (taskEventCursor !== undefined) {
        await db.syncMetadata.put({
          key: taskEventKey,
          updatedAt: lastSuccessfulSyncAt,
          value: taskEventCursor,
          workspaceId,
        })
      }
    },
  )
}

async function writeTaskSnapshot(
  db: PlannerOfflineDatabase,
  workspaceId: string,
  tasks: TaskRecord[],
  updatedAt: string,
): Promise<void> {
  // A render or server response can reach disk after a newer queued edit.
  // Read its durable projection in the same transaction as the replacement.
  const queued = await db.mutationQueue
    .where('workspaceId')
    .equals(workspaceId)
    .toArray()
  const projections = queued.filter(
    (mutation) =>
      'taskId' in mutation && mutation.hasCachedTaskProjection !== false,
  )
  const cache = db.cachedTasks.where('workspaceId').equals(workspaceId)
  const snapshot = projections.length
    ? mergePlannerTaskSnapshot(
        tasks,
        (await cache.toArray()).map((row) => row.task),
        projections,
      )
    : tasks
  await cache.delete()
  if (snapshot.length) {
    await db.cachedTasks.bulkPut(
      snapshot.map((task): PlannerCachedTaskRow => ({
        key: createCachedTaskKey(workspaceId, task.id),
        task,
        taskId: task.id,
        updatedAt,
        workspaceId,
      })),
    )
  }
}

export async function replaceCachedLifeSphereRecords(
  workspaceId: string,
  spheres: LifeSphereRecord[],
  expectedWriteGeneration = getPlannerOfflineWorkspaceWriteGeneration(
    workspaceId,
  ),
): Promise<void> {
  const db = await getPlannerOfflineDatabase(workspaceId)

  if (!db) {
    return
  }

  const updatedAt = toIsoUtc(getCurrentInstantMs())
  const rows = spheres.map((sphere): PlannerCachedLifeSphereRow => ({
    key: createCachedLifeSphereKey(workspaceId, sphere.id),
    sphere,
    sphereId: sphere.id,
    updatedAt,
    workspaceId,
  }))

  await runPlannerCacheWrite(
    db,
    workspaceId,
    'life-spheres',
    expectedWriteGeneration,
    [db.cachedLifeSpheres],
    async () => {
      await db.cachedLifeSpheres
        .where('workspaceId')
        .equals(workspaceId)
        .delete()

      if (rows.length > 0) {
        await db.cachedLifeSpheres.bulkPut(rows)
      }
    },
  )
}

export async function replaceCachedLifeSphereRecordsFromServer(
  workspaceId: string,
  spheres: LifeSphereRecord[],
  lastSuccessfulSyncAt = toIsoUtc(getCurrentInstantMs()),
  expectedWriteGeneration = getPlannerOfflineWorkspaceWriteGeneration(
    workspaceId,
  ),
): Promise<void> {
  const db = await getPlannerOfflineDatabase(workspaceId)

  if (!db) {
    return
  }

  const rows = spheres.map((sphere): PlannerCachedLifeSphereRow => ({
    key: createCachedLifeSphereKey(workspaceId, sphere.id),
    sphere,
    sphereId: sphere.id,
    updatedAt: lastSuccessfulSyncAt,
    workspaceId,
  }))

  await runPlannerCacheWrite(
    db,
    workspaceId,
    'life-spheres',
    expectedWriteGeneration,
    [db.cachedLifeSpheres, db.dataSyncMetadata],
    async () => {
      await db.cachedLifeSpheres
        .where('workspaceId')
        .equals(workspaceId)
        .delete()

      if (rows.length > 0) {
        await db.cachedLifeSpheres.bulkPut(rows)
      }

      await putPlannerDataSyncMetadata(
        db,
        workspaceId,
        'life-spheres',
        lastSuccessfulSyncAt,
      )
    },
  )
}

export async function replaceCachedTaskTemplateRecords(
  workspaceId: string,
  templates: TaskTemplateRecord[],
  expectedWriteGeneration = getPlannerOfflineWorkspaceWriteGeneration(
    workspaceId,
  ),
): Promise<void> {
  const db = await getPlannerOfflineDatabase(workspaceId)

  if (!db) {
    return
  }

  const updatedAt = toIsoUtc(getCurrentInstantMs())
  const rows = templates.map((template): PlannerCachedTaskTemplateRow => ({
    key: createCachedTaskTemplateKey(workspaceId, template.id),
    template,
    templateId: template.id,
    updatedAt,
    workspaceId,
  }))

  await runPlannerCacheWrite(
    db,
    workspaceId,
    'task-templates',
    expectedWriteGeneration,
    [db.cachedTaskTemplates],
    async () => {
      await db.cachedTaskTemplates
        .where('workspaceId')
        .equals(workspaceId)
        .delete()

      if (rows.length > 0) {
        await db.cachedTaskTemplates.bulkPut(rows)
      }
    },
  )
}

export async function replaceCachedTaskTemplateRecordsFromServer(
  workspaceId: string,
  templates: TaskTemplateRecord[],
  lastSuccessfulSyncAt = toIsoUtc(getCurrentInstantMs()),
  expectedWriteGeneration = getPlannerOfflineWorkspaceWriteGeneration(
    workspaceId,
  ),
): Promise<void> {
  const db = await getPlannerOfflineDatabase(workspaceId)

  if (!db) {
    return
  }

  const rows = templates.map((template): PlannerCachedTaskTemplateRow => ({
    key: createCachedTaskTemplateKey(workspaceId, template.id),
    template,
    templateId: template.id,
    updatedAt: lastSuccessfulSyncAt,
    workspaceId,
  }))

  await runPlannerCacheWrite(
    db,
    workspaceId,
    'task-templates',
    expectedWriteGeneration,
    [db.cachedTaskTemplates, db.dataSyncMetadata],
    async () => {
      await db.cachedTaskTemplates
        .where('workspaceId')
        .equals(workspaceId)
        .delete()

      if (rows.length > 0) {
        await db.cachedTaskTemplates.bulkPut(rows)
      }

      await putPlannerDataSyncMetadata(
        db,
        workspaceId,
        'task-templates',
        lastSuccessfulSyncAt,
      )
    },
  )
}

export async function upsertCachedTaskRecord(
  workspaceId: string,
  task: TaskRecord,
  expectedWriteGeneration = getPlannerOfflineWorkspaceWriteGeneration(
    workspaceId,
  ),
): Promise<void> {
  await upsertCachedTaskRecords(workspaceId, [task], expectedWriteGeneration)
}

export async function upsertCachedTaskRecords(
  workspaceId: string,
  tasks: readonly TaskRecord[],
  expectedWriteGeneration = getPlannerOfflineWorkspaceWriteGeneration(
    workspaceId,
  ),
): Promise<void> {
  if (!tasks.length) {
    return
  }

  const db = await getPlannerOfflineDatabase(workspaceId)

  if (!db) {
    return
  }

  await runPlannerCacheWrite(
    db,
    workspaceId,
    'tasks',
    expectedWriteGeneration,
    [db.cachedTasks],
    async () => {
      const updatedAt = toIsoUtc(getCurrentInstantMs())

      await db.cachedTasks.bulkPut(
        tasks.map((task) => ({
          key: createCachedTaskKey(workspaceId, task.id),
          task,
          taskId: task.id,
          updatedAt,
          workspaceId,
        })),
      )
    },
  )
}

export async function upsertCachedLifeSphereRecord(
  workspaceId: string,
  sphere: LifeSphereRecord,
  expectedWriteGeneration = getPlannerOfflineWorkspaceWriteGeneration(
    workspaceId,
  ),
): Promise<void> {
  const db = await getPlannerOfflineDatabase(workspaceId)

  if (!db) {
    return
  }

  await runPlannerCacheWrite(
    db,
    workspaceId,
    'life-spheres',
    expectedWriteGeneration,
    [db.cachedLifeSpheres],
    () =>
      db.cachedLifeSpheres.put({
        key: createCachedLifeSphereKey(workspaceId, sphere.id),
        sphere,
        sphereId: sphere.id,
        updatedAt: toIsoUtc(getCurrentInstantMs()),
        workspaceId,
      }),
  )
}

export async function removeCachedTaskRecord(
  workspaceId: string,
  taskId: string,
  expectedWriteGeneration = getPlannerOfflineWorkspaceWriteGeneration(
    workspaceId,
  ),
): Promise<void> {
  const db = await getPlannerOfflineDatabase(workspaceId)

  if (!db) {
    return
  }

  await runPlannerCacheWrite(
    db,
    workspaceId,
    'tasks',
    expectedWriteGeneration,
    [db.cachedTasks],
    () => db.cachedTasks.delete(createCachedTaskKey(workspaceId, taskId)),
  )
}

export async function enqueuePlannerOfflineMutation(
  input: PlannerOfflineMutationInput,
  options: EnqueuePlannerOfflineMutationOptions = {},
): Promise<PlannerOfflineMutationRecord | null> {
  const writeEpoch = readWorkspaceWriteEpoch(input.workspaceId)
  const expectedWriteGeneration = getPlannerOfflineWorkspaceWriteGeneration(
    input.workspaceId,
  )
  const db = await getPlannerOfflineDatabase(input.workspaceId)

  if (!db) {
    return null
  }

  if (options.optimisticTask && options.optimisticTasks) {
    throw new Error(
      'Use either optimisticTask or optimisticTasks for a planner mutation.',
    )
  }

  const optimisticTasks = options.optimisticTasks
    ? [...options.optimisticTasks]
    : options.optimisticTask
      ? [options.optimisticTask]
      : []
  const removeCachedTaskId = options.removeCachedTaskId

  if (optimisticTasks.some((task) => task.workspaceId !== input.workspaceId)) {
    throw new Error('Optimistic task belongs to a different workspace.')
  }

  if (input.type === 'task.next-stage') {
    const optimisticTaskIds = new Set(optimisticTasks.map((task) => task.id))

    if (
      optimisticTasks.length !== 2 ||
      optimisticTaskIds.size !== 2 ||
      !optimisticTaskIds.has(input.taskId) ||
      !optimisticTaskIds.has(input.nextTaskId)
    ) {
      throw new Error(
        'Next-stage mutation must persist its current and next task together.',
      )
    }
  } else if (
    optimisticTasks.length > 0 &&
    (!('taskId' in input) ||
      optimisticTasks.length !== 1 ||
      optimisticTasks[0]?.id !== input.taskId)
  ) {
    throw new Error('Optimistic task does not match the queued mutation.')
  }

  if (
    removeCachedTaskId &&
    (!('taskId' in input) || removeCachedTaskId !== input.taskId)
  ) {
    throw new Error('Removed task does not match the queued mutation.')
  }

  if (optimisticTasks.length > 0 && removeCachedTaskId) {
    throw new Error(
      'A planner mutation cannot upsert and remove the cached task together.',
    )
  }

  const updatesCachedTask = Boolean(
    optimisticTasks.length > 0 || removeCachedTaskId,
  )

  // Queue-only callers persist their optimistic view separately. Older queue
  // records have no flag and keep their existing cached task when available.
  const now = toIsoUtc(getCurrentInstantMs())
  const widgetConflict =
    input.type === 'task.status.update' &&
    options.widgetConflictVersion !== undefined
  const mutation = {
    ...input,
    ...('taskId' in input && { hasCachedTaskProjection: updatesCachedTask }),
    writeEpoch,
    attemptCount: 0,
    conflictActualVersion: options.widgetConflictVersion ?? null,
    conflictExpectedVersion: widgetConflict ? input.expectedVersion : null,
    ...(widgetConflict && { conflictCode: 'task_version_conflict' }),
    createdAt: now,
    id: generateUuidV7(),
    lastError: null,
    status: widgetConflict ? 'conflicted' : 'pending',
    updatedAt: now,
  } satisfies PlannerOfflineMutationRecord
  const stored = await runPlannerCacheWrite(
    db,
    input.workspaceId,
    'mutation-queue',
    expectedWriteGeneration,
    updatesCachedTask ? [db.mutationQueue, db.cachedTasks] : [db.mutationQueue],
    async () => {
      // Allocate queue order inside the write transaction, including across tabs.
      // Wall-clock ties and clock rollback must not reorder dependent commands.
      const queued = await db.mutationQueue
        .where('workspaceId')
        .equals(input.workspaceId)
        .toArray()
      // Повтор чтения одной команды после перезапуска не должен дублировать очередь.
      if (
        input.type === 'task.status.update' &&
        input.mutationId &&
        queued.some(
          (op) =>
            op.type === input.type &&
            op.taskId === input.taskId &&
            op.actorUserId === input.actorUserId &&
            op.mutationId === input.mutationId &&
            (op.writeEpoch ?? '0') === writeEpoch,
        )
      )
        return true
      const orderedTimestamp = queued.reduce((timestamp, candidate) => {
        const candidateTimestamp = getInstantMs(candidate.createdAt)
        return Number.isFinite(candidateTimestamp)
          ? Math.max(timestamp, candidateTimestamp + 1)
          : timestamp
      }, getInstantMs(now))
      mutation.createdAt = toIsoUtc(orderedTimestamp)
      mutation.updatedAt = mutation.createdAt
      await db.mutationQueue.put(mutation)

      if (optimisticTasks.length > 0) {
        await db.cachedTasks.bulkPut(
          optimisticTasks.map((task) => ({
            key: createCachedTaskKey(input.workspaceId, task.id),
            task,
            taskId: task.id,
            updatedAt: now,
            workspaceId: input.workspaceId,
          })),
        )
      } else if (removeCachedTaskId) {
        await db.cachedTasks.delete(
          createCachedTaskKey(input.workspaceId, removeCachedTaskId),
        )
      }

      return true
    },
  )

  return stored ? mutation : null
}

export async function listRetryablePlannerOfflineMutations(
  workspaceId: string,
  actorUserId?: string,
  expectedReadGeneration = getPlannerOfflineWorkspaceWriteGeneration(
    workspaceId,
  ),
): Promise<PlannerOfflineMutationRecord[]> {
  return (
    await listPlannerOfflineMutations(
      workspaceId,
      actorUserId,
      expectedReadGeneration,
    )
  ).filter((mutation) => RETRYABLE_QUEUE_STATUSES.includes(mutation.status))
}

export async function listPlannerOfflineMutations(
  workspaceId: string,
  actorUserId?: string,
  expectedReadGeneration = getPlannerOfflineWorkspaceWriteGeneration(
    workspaceId,
  ),
): Promise<PlannerOfflineMutationRecord[]> {
  const db = await getPlannerOfflineDatabase(workspaceId)

  if (!db) {
    return []
  }

  const rows = await db.mutationQueue
    .where('workspaceId')
    .equals(workspaceId)
    .filter((mutation) => !actorUserId || mutation.actorUserId === actorUserId)
    .toArray()

  if (
    !isPlannerOfflineWorkspaceWriteGenerationCurrent(
      workspaceId,
      expectedReadGeneration,
    )
  ) {
    return []
  }

  return rows.sort(compareOfflineMutations)
}

export async function resolvePlannerOfflineConflict(
  workspaceId: string,
  actorUserId: string,
  mutationId: string,
  action: PlannerConflictResolution,
  expectedWriteGeneration = getPlannerOfflineWorkspaceWriteGeneration(
    workspaceId,
  ),
): Promise<void> {
  const { applyPlannerOfflineConflictResolution } =
    await import('./offline-planner-conflicts')
  const db = await getPlannerOfflineDatabase(workspaceId)
  if (!db) return
  await runPlannerCacheWrite(
    db,
    workspaceId,
    'mutation-queue',
    expectedWriteGeneration,
    [db.mutationQueue, db.cachedTasks],
    async () => {
      const replacements = await applyPlannerOfflineConflictResolution(
        db.mutationQueue,
        workspaceId,
        actorUserId,
        mutationId,
        action,
        compareOfflineMutations,
      )
      if (!replacements?.size) return
      // Меняем проекцию и очередь одной транзакцией, в том числе ссылки
      // на родителя у созданных без сети дочерних этапов.
      const rows = await db.cachedTasks
        .where('workspaceId')
        .equals(workspaceId)
        .filter(
          ({ taskId, task }) =>
            replacements.has(taskId) ||
            Boolean(
              task.previousTaskId && replacements.has(task.previousTaskId),
            ),
        )
        .toArray()
      for (const row of rows) {
        const taskId = replacements.get(row.taskId) ?? row.taskId
        const previous = row.task.previousTaskId
        const task = { ...row.task, id: taskId }
        if (previous)
          task.previousTaskId = replacements.get(previous) ?? previous
        if (taskId !== row.taskId) await db.cachedTasks.delete(row.key)
        await db.cachedTasks.put({
          ...row,
          key: createCachedTaskKey(workspaceId, taskId),
          taskId,
          task,
        })
      }
    },
  )
}

export async function countRetryablePlannerOfflineMutations(
  workspaceId: string,
  actorUserId?: string,
): Promise<number> {
  const mutations = await listRetryablePlannerOfflineMutations(
    workspaceId,
    actorUserId,
  )

  return mutations.length
}

export async function countConflictedPlannerOfflineMutations(
  workspaceId: string,
  actorUserId?: string,
): Promise<number> {
  const readGeneration = getPlannerOfflineWorkspaceWriteGeneration(workspaceId)
  const db = await getPlannerOfflineDatabase(workspaceId)

  if (!db) {
    return 0
  }

  const count = await db.mutationQueue
    .where('workspaceId')
    .equals(workspaceId)
    .filter(
      (mutation) =>
        (!actorUserId || mutation.actorUserId === actorUserId) &&
        mutation.status === 'conflicted',
    )
    .count()

  return isPlannerOfflineWorkspaceWriteGenerationCurrent(
    workspaceId,
    readGeneration,
  )
    ? count
    : 0
}

export async function getLastTaskEventId(workspaceId: string): Promise<number> {
  const readGeneration = getPlannerOfflineWorkspaceWriteGeneration(workspaceId)
  const db = await getPlannerOfflineDatabase(workspaceId)

  if (!db) {
    return 0
  }

  const row = await db.syncMetadata.get(createSyncMetadataKey(workspaceId))

  if (
    !isPlannerOfflineWorkspaceWriteGenerationCurrent(
      workspaceId,
      readGeneration,
    )
  ) {
    return 0
  }

  return row?.value ?? 0
}

export async function setLastTaskEventId(
  workspaceId: string,
  value: number,
  expectedWriteGeneration = getPlannerOfflineWorkspaceWriteGeneration(
    workspaceId,
  ),
): Promise<void> {
  const db = await getPlannerOfflineDatabase(workspaceId)

  if (!db) {
    return
  }

  await runPlannerCacheWrite(
    db,
    workspaceId,
    'sync-metadata',
    expectedWriteGeneration,
    [db.syncMetadata],
    async () => {
      const key = createSyncMetadataKey(workspaceId)
      const current = await db.syncMetadata.get(key)

      await db.syncMetadata.put({
        key,
        updatedAt: toIsoUtc(getCurrentInstantMs()),
        value: Math.max(current?.value ?? 0, value),
        workspaceId,
      })
    },
  )
}

function sameQueuedMutation(
  current: PlannerOfflineMutationRecord,
  seen: PlannerOfflineMutationRecord,
) {
  return (
    current.id === seen.id &&
    current.updatedAt === seen.updatedAt &&
    current.status === seen.status &&
    current.attemptCount === seen.attemptCount &&
    current.writeEpoch === seen.writeEpoch &&
    (!('expectedVersion' in current) ||
      ('expectedVersion' in seen &&
        current.expectedVersion === seen.expectedVersion))
  )
}

async function taskQueueMatches(
  db: PlannerOfflineDatabase,
  workspaceId: string,
  taskId: string,
  expected: PlannerOfflineMutationRecord[],
) {
  const current = (
    await db.mutationQueue
      .where('workspaceId')
      .equals(workspaceId)
      .filter(
        (op) =>
          op.actorUserId === expected[0]?.actorUserId &&
          'taskId' in op &&
          op.taskId === taskId,
      )
      .toArray()
  ).sort(compareOfflineMutations)
  return (
    current.length === expected.length &&
    current.every((op, i) => sameQueuedMutation(op, expected[i]!))
  )
}

// Replace only the exact, still unsent sequence read before the version check.
// A concurrent edit, another drain or a workspace reset invalidates that read.
export async function replaceUnsentTaskMutations(
  original: PlannerOfflineMutationRecord[],
  remaining: PlannerOfflineMutationRecord[],
  server: TaskRecord,
  expectedWriteGeneration: number,
) {
  const { workspaceId } = server
  const db = await getPlannerOfflineDatabase(workspaceId)
  if (!db) return false
  return runPlannerCacheWrite(
    db,
    workspaceId,
    'mutation-queue',
    expectedWriteGeneration,
    [db.mutationQueue, db.cachedTasks],
    async () => {
      if (!(await taskQueueMatches(db, workspaceId, server.id, original)))
        return false
      await db.mutationQueue.bulkDelete(original.map((op) => op.id))
      await db.mutationQueue.bulkPut(remaining)
      const key = createCachedTaskKey(workspaceId, server.id)
      const cached = await db.cachedTasks.get(key)
      const last = original.at(-1)
      if (
        cached &&
        last &&
        'expectedVersion' in last &&
        cached.task.version === last.expectedVersion + 1
      ) {
        const task = remaining.length
          ? {
              ...cached.task,
              version:
                cached.task.version - (original.length - remaining.length),
            }
          : server
        await db.cachedTasks.update(key, {
          task,
          updatedAt: toIsoUtc(getCurrentInstantMs()),
        })
      }
      return true
    },
  )
}

export async function markPlannerOfflineMutationSyncing(
  seen: PlannerOfflineMutationRecord,
  expectedWorkspaceId: string,
  expectedWriteGeneration: number,
  expectedTaskQueue?: PlannerOfflineMutationRecord[],
) {
  const db = await getPlannerOfflineDatabase(expectedWorkspaceId)
  if (!db) return false
  return runPlannerMutationQueueWrite(
    db,
    seen.id,
    expectedWorkspaceId,
    expectedWriteGeneration,
    async (mutation) => {
      if (!sameQueuedMutation(mutation, seen)) return false
      // Check the tail and claim the operation in the same IndexedDB transaction.
      if (
        expectedTaskQueue &&
        'taskId' in seen &&
        !(await taskQueueMatches(
          db,
          expectedWorkspaceId,
          seen.taskId,
          expectedTaskQueue,
        ))
      )
        return 'changed' as const
      await db.mutationQueue.update(seen.id, {
        attemptCount: mutation.attemptCount + 1,
        conflictActualVersion: null,
        conflictExpectedVersion: null,
        lastError: null,
        status: 'syncing',
        updatedAt: toIsoUtc(getCurrentInstantMs()),
      })
      return true
    },
  )
}

export async function completePlannerOfflineMutation(
  mutationId: string,
  expectedWorkspaceId?: string,
  expectedWriteGeneration?: number,
): Promise<void> {
  const db = await getPlannerOfflineDatabase(expectedWorkspaceId)

  if (!db) {
    return
  }

  await runPlannerMutationQueueWrite(
    db,
    mutationId,
    expectedWorkspaceId,
    expectedWriteGeneration,
    () => db.mutationQueue.delete(mutationId),
  )
}

export async function markPlannerOfflineMutationFailed(
  mutationId: string,
  errorMessage: string,
  failureStatus: number | null,
  expectedWorkspaceId?: string,
  expectedWriteGeneration?: number,
): Promise<void> {
  const db = await getPlannerOfflineDatabase(expectedWorkspaceId)

  if (!db) {
    return
  }

  await runPlannerMutationQueueWrite(
    db,
    mutationId,
    expectedWorkspaceId,
    expectedWriteGeneration,
    () =>
      db.mutationQueue.update(mutationId, {
        lastError: errorMessage,
        lastFailureStatus: failureStatus,
        status: 'failed',
        updatedAt: toIsoUtc(getCurrentInstantMs()),
      }),
  )
}

export async function markPlannerOfflineMutationConflicted(
  mutationId: string,
  details: {
    actualVersion: number | null
    code?: string
    expectedVersion: number | null
    message: string
  },
  expectedWorkspaceId?: string,
  expectedWriteGeneration?: number,
): Promise<void> {
  const db = await getPlannerOfflineDatabase(expectedWorkspaceId)

  if (!db) {
    return
  }

  await runPlannerMutationQueueWrite(
    db,
    mutationId,
    expectedWorkspaceId,
    expectedWriteGeneration,
    () =>
      db.mutationQueue.update(mutationId, {
        conflictActualVersion: details.actualVersion,
        conflictCode: details.code ?? null,
        conflictExpectedVersion: details.expectedVersion,
        lastError: details.message,
        status: 'conflicted',
        updatedAt: toIsoUtc(getCurrentInstantMs()),
      }),
  )
}

async function getPlannerOfflineDatabase(
  workspaceId?: string,
): Promise<PlannerOfflineDatabase | null> {
  ensurePlannerOfflineLifecycleStorageListener()
  const db = getPlannerOfflineLifecycleDatabase()

  if (!db) {
    return null
  }

  try {
    await ensurePendingPlannerOfflinePurgesFlushed(db)
  } catch {
    return null
  }

  if (workspaceId) {
    await reconcilePlannerOfflineDatabaseGeneration(db, workspaceId)

    if (isPlannerOfflineWorkspaceRuntimeInvalidated(workspaceId)) {
      return null
    }
  }

  return db
}

function getPlannerOfflineLifecycleDatabase(): PlannerOfflineDatabase | null {
  if (!isPlannerOfflineStorageAvailable()) {
    return null
  }

  database ??= new PlannerOfflineDatabase()

  return database
}

async function runPlannerCacheWrite<T>(
  db: PlannerOfflineDatabase,
  workspaceId: string,
  scope: PlannerWorkspaceWriteScope,
  expectedWriteGeneration: number,
  tables: readonly Table[],
  write: () => Promise<T>,
): Promise<T | undefined> {
  const writeKey = `${workspaceId}:${scope}`
  const previous = pendingCacheWrites.get(writeKey) ?? Promise.resolve()
  const current = previous
    .catch(() => undefined)
    .then(async () => {
      if (
        !isPlannerOfflineWorkspaceWriteGenerationCurrent(
          workspaceId,
          expectedWriteGeneration,
        )
      ) {
        return undefined
      }

      const transactionTables = tables.includes(db.syncMetadata)
        ? tables
        : [db.syncMetadata, ...tables]

      return db.transaction('rw', transactionTables, async () => {
        if (
          !isPlannerOfflineWorkspaceWriteGenerationCurrent(
            workspaceId,
            expectedWriteGeneration,
          )
        ) {
          return undefined
        }

        const persistedGeneration =
          (
            await db.syncMetadata.get(
              createWorkspaceLifecycleMetadataKey(workspaceId),
            )
          )?.value ?? 0

        if (persistedGeneration > expectedWriteGeneration) {
          invalidatePlannerOfflineWorkspaceRuntime(
            workspaceId,
            persistedGeneration,
          )
          return undefined
        }

        if (persistedGeneration < expectedWriteGeneration) {
          const baselineGeneration =
            runtimeLifecycleBaseline.writeGenerations[workspaceId] ?? 0

          if (baselineGeneration < expectedWriteGeneration) {
            invalidatePlannerOfflineWorkspaceRuntime(
              workspaceId,
              expectedWriteGeneration,
            )
            return undefined
          }

          await putPlannerWorkspaceLifecycleGeneration(
            db,
            workspaceId,
            expectedWriteGeneration,
          )
        }

        return write()
      })
    })
  pendingCacheWrites.set(writeKey, current)

  try {
    return await current
  } finally {
    if (pendingCacheWrites.get(writeKey) === current) {
      pendingCacheWrites.delete(writeKey)
    }
  }
}

async function runPlannerMutationQueueWrite<T>(
  db: PlannerOfflineDatabase,
  mutationId: string,
  expectedWorkspaceId: string | undefined,
  expectedWriteGeneration: number | undefined,
  write: (mutation: PlannerOfflineMutationRecord) => Promise<T>,
): Promise<T | undefined> {
  const mutation = await db.mutationQueue.get(mutationId)

  if (
    !mutation ||
    (expectedWorkspaceId && mutation.workspaceId !== expectedWorkspaceId)
  ) {
    return undefined
  }

  const workspaceId = expectedWorkspaceId ?? mutation.workspaceId
  const writeGeneration =
    expectedWriteGeneration ??
    getPlannerOfflineWorkspaceWriteGeneration(workspaceId)

  return runPlannerCacheWrite(
    db,
    workspaceId,
    'mutation-queue',
    writeGeneration,
    [db.mutationQueue],
    async () => {
      const currentMutation = await db.mutationQueue.get(mutationId)

      if (!currentMutation || currentMutation.workspaceId !== workspaceId) {
        return undefined
      }

      return write(currentMutation)
    },
  )
}

async function waitForPlannerWorkspaceWrites(
  workspaceId: string,
): Promise<void> {
  const prefix = `${workspaceId}:`
  const writes = [...pendingCacheWrites.entries()]
    .filter(([key]) => key.startsWith(prefix))
    .map(([, write]) => write)

  await Promise.allSettled(writes)
}

async function ensurePendingPlannerOfflinePurgesFlushed(
  db: PlannerOfflineDatabase,
): Promise<void> {
  if (!hasPendingPlannerOfflinePurges()) {
    return
  }

  lifecycleFlush ??= flushPendingPlannerOfflinePurges(db).finally(() => {
    lifecycleFlush = null
  })
  await lifecycleFlush
}

async function flushPendingPlannerOfflinePurges(
  db: PlannerOfflineDatabase,
): Promise<void> {
  for (;;) {
    const pendingPurges = {
      ...readStoredPlannerOfflineLifecycleState().pendingPurges,
    }

    for (const [workspaceId, generation] of localPendingPurgeWorkspaces) {
      pendingPurges[workspaceId] = Math.max(
        pendingPurges[workspaceId] ?? 0,
        generation,
      )
    }

    const workspaceIds = Object.keys(pendingPurges)

    if (workspaceIds.length === 0) {
      return
    }

    if (!persistPlannerOfflinePendingPurges(pendingPurges)) {
      throw new PlannerOfflinePurgeUnavailableError()
    }

    await Promise.all(
      workspaceIds.map((workspaceId) =>
        waitForPlannerWorkspaceWrites(workspaceId),
      ),
    )
    await purgePlannerOfflineWorkspaces(db, pendingPurges)

    if (!completePlannerOfflineWorkspacePurges(pendingPurges)) {
      throw new PlannerOfflinePurgeUnavailableError()
    }
  }
}

function beginPlannerOfflineWorkspacePurge(
  workspaceId: string,
  generation: number,
): boolean {
  workspaceWriteGenerations.set(workspaceId, generation)
  localPendingPurgeWorkspaces.set(workspaceId, generation)
  invalidatePlannerOfflineWorkspaceRuntime(workspaceId, generation)

  return persistPlannerOfflinePendingPurges({ [workspaceId]: generation })
}

function persistPlannerOfflinePendingPurges(
  pendingPurges: Readonly<Record<string, number>>,
): boolean {
  let persistedEveryWorkspace = true

  for (const [workspaceId, generation] of Object.entries(pendingPurges)) {
    const current = readStoredPlannerOfflineWorkspaceLifecycleState(workspaceId)
    const next: PlannerOfflineWorkspaceLifecycleState = {
      pendingPurgeGeneration: Math.max(
        current?.pendingPurgeGeneration ?? 0,
        generation,
      ),
      writeGeneration: Math.max(current?.writeGeneration ?? 0, generation),
    }

    if (!writeStoredPlannerOfflineWorkspaceLifecycleState(workspaceId, next)) {
      persistedEveryWorkspace = false
    }
  }

  return persistedEveryWorkspace
}

async function purgePlannerOfflineWorkspaces(
  db: PlannerOfflineDatabase,
  pendingPurges: Readonly<Record<string, number>>,
): Promise<void> {
  await db.transaction(
    'rw',
    [
      db.cachedLifeSpheres,
      db.cachedTaskTemplates,
      db.cachedTasks,
      db.dataSyncMetadata,
      db.mutationQueue,
      db.syncMetadata,
    ],
    async () => {
      for (const [workspaceId, generation] of Object.entries(pendingPurges)) {
        const lifecycleKey = createWorkspaceLifecycleMetadataKey(workspaceId)
        const persistedGeneration =
          (await db.syncMetadata.get(lifecycleKey))?.value ?? 0

        await putPlannerWorkspaceLifecycleGeneration(
          db,
          workspaceId,
          Math.max(generation, persistedGeneration),
        )
        await Promise.all([
          db.cachedLifeSpheres
            .where('workspaceId')
            .equals(workspaceId)
            .delete(),
          db.cachedTaskTemplates
            .where('workspaceId')
            .equals(workspaceId)
            .delete(),
          db.cachedTasks.where('workspaceId').equals(workspaceId).delete(),
          db.dataSyncMetadata.where('workspaceId').equals(workspaceId).delete(),
          db.mutationQueue.where('workspaceId').equals(workspaceId).delete(),
          db.syncMetadata
            .where('workspaceId')
            .equals(workspaceId)
            .filter((row) => row.key !== lifecycleKey)
            .delete(),
        ])
      }
    },
  )
}

function completePlannerOfflineWorkspacePurges(
  completedPurges: Readonly<Record<string, number>>,
): boolean {
  let completedEveryWorkspace = true

  for (const [workspaceId, generation] of Object.entries(completedPurges)) {
    const current = readStoredPlannerOfflineWorkspaceLifecycleState(workspaceId)

    if (!current || current.writeGeneration < generation) {
      completedEveryWorkspace = false
      continue
    }

    if (
      current.pendingPurgeGeneration !== null &&
      current.pendingPurgeGeneration <= generation &&
      !writeStoredPlannerOfflineWorkspaceLifecycleState(workspaceId, {
        pendingPurgeGeneration: null,
        writeGeneration: current.writeGeneration,
      })
    ) {
      completedEveryWorkspace = false
      continue
    }

    const persisted =
      readStoredPlannerOfflineWorkspaceLifecycleState(workspaceId)

    if (
      !persisted ||
      persisted.writeGeneration < generation ||
      (persisted.pendingPurgeGeneration !== null &&
        persisted.pendingPurgeGeneration <= generation)
    ) {
      completedEveryWorkspace = false
    }
  }

  if (!completedEveryWorkspace) {
    return false
  }

  for (const [workspaceId, generation] of Object.entries(completedPurges)) {
    const localGeneration = localPendingPurgeWorkspaces.get(workspaceId)

    if (localGeneration !== undefined && localGeneration <= generation) {
      localPendingPurgeWorkspaces.delete(workspaceId)
    }
  }

  return true
}

function hasPendingPlannerOfflinePurges(): boolean {
  return (
    localPendingPurgeWorkspaces.size > 0 ||
    Object.keys(readStoredPlannerOfflineLifecycleState().pendingPurges).length >
      0
  )
}

function readStoredPlannerOfflineLifecycleState(): PlannerOfflineLifecycleState {
  if (typeof window === 'undefined') {
    return { pendingPurges: {}, writeGenerations: {} }
  }

  const lifecycle: PlannerOfflineLifecycleState = {
    pendingPurges: {},
    writeGenerations: {},
  }

  try {
    migrateLegacyPlannerOfflineLifecycleState()

    for (let index = 0; index < window.localStorage.length; index += 1) {
      const storageKey = window.localStorage.key(index)
      const workspaceId =
        readPlannerOfflineWorkspaceIdFromStorageKey(storageKey)

      if (!workspaceId || !storageKey) {
        continue
      }

      const workspaceLifecycle = parsePlannerOfflineWorkspaceLifecycleState(
        window.localStorage.getItem(storageKey),
      )

      if (!workspaceLifecycle) {
        continue
      }

      lifecycle.writeGenerations[workspaceId] =
        workspaceLifecycle.writeGeneration

      if (workspaceLifecycle.pendingPurgeGeneration !== null) {
        lifecycle.pendingPurges[workspaceId] =
          workspaceLifecycle.pendingPurgeGeneration
      }
    }
  } catch {
    return lifecycle
  }

  return lifecycle
}

function readStoredPlannerOfflineWorkspaceLifecycleState(
  workspaceId: string,
): PlannerOfflineWorkspaceLifecycleState | null {
  if (typeof window === 'undefined') {
    return null
  }

  try {
    return parsePlannerOfflineWorkspaceLifecycleState(
      window.localStorage.getItem(
        createPlannerOfflineWorkspaceLifecycleStorageKey(workspaceId),
      ),
    )
  } catch {
    return null
  }
}

function parsePlannerOfflineWorkspaceLifecycleState(
  rawValue: string | null,
): PlannerOfflineWorkspaceLifecycleState | null {
  if (!rawValue) {
    return null
  }

  try {
    const parsed = JSON.parse(rawValue) as unknown

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null
    }

    const lifecycle = parsed as Record<string, unknown>
    const writeGeneration = readPlannerOfflineGeneration(
      lifecycle.writeGeneration,
    )
    let pendingPurgeGeneration: number | null | undefined

    if (lifecycle.pendingPurgeGeneration === null) {
      pendingPurgeGeneration = null
    } else {
      pendingPurgeGeneration =
        readPlannerOfflineGeneration(lifecycle.pendingPurgeGeneration) ??
        undefined
    }

    if (writeGeneration === null || pendingPurgeGeneration === undefined) {
      return null
    }

    return {
      pendingPurgeGeneration,
      writeGeneration: Math.max(writeGeneration, pendingPurgeGeneration ?? 0),
    }
  } catch {
    return null
  }
}

function readPlannerOfflineGeneration(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : null
}

function parseLegacyPlannerOfflineLifecycleState(
  value: unknown,
): PlannerOfflineLifecycleState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { pendingPurges: {}, writeGenerations: {} }
  }

  const lifecycle = value as Record<string, unknown>
  return {
    pendingPurges: sanitizeLegacyPlannerOfflineGenerationRecord(
      lifecycle.pendingPurges,
    ),
    writeGenerations: sanitizeLegacyPlannerOfflineGenerationRecord(
      lifecycle.writeGenerations,
    ),
  }
}

function sanitizeLegacyPlannerOfflineGenerationRecord(
  value: unknown,
): Record<string, number> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {}
  }

  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, number] =>
        readPlannerOfflineGeneration(entry[1]) !== null,
    ),
  )
}

function migrateLegacyPlannerOfflineLifecycleState(): void {
  if (typeof window === 'undefined') {
    return
  }

  const rawValue = window.localStorage.getItem(
    PLANNER_OFFLINE_LIFECYCLE_STORAGE_KEY,
  )

  if (!rawValue) {
    return
  }

  let parsed: unknown

  try {
    parsed = JSON.parse(rawValue) as unknown
  } catch {
    return
  }

  const legacy = parseLegacyPlannerOfflineLifecycleState(parsed)
  const workspaceIds = new Set([
    ...Object.keys(legacy.writeGenerations),
    ...Object.keys(legacy.pendingPurges),
  ])
  let migratedEveryWorkspace = true

  for (const workspaceId of workspaceIds) {
    const current = readStoredPlannerOfflineWorkspaceLifecycleState(workspaceId)
    const pendingPurgeGeneration = Math.max(
      current?.pendingPurgeGeneration ?? 0,
      legacy.pendingPurges[workspaceId] ?? 0,
    )
    const next: PlannerOfflineWorkspaceLifecycleState = {
      pendingPurgeGeneration:
        pendingPurgeGeneration > 0 ? pendingPurgeGeneration : null,
      writeGeneration: Math.max(
        current?.writeGeneration ?? 0,
        legacy.writeGenerations[workspaceId] ?? 0,
        pendingPurgeGeneration,
      ),
    }

    if (!writeStoredPlannerOfflineWorkspaceLifecycleState(workspaceId, next)) {
      migratedEveryWorkspace = false
    }
  }

  if (migratedEveryWorkspace) {
    window.localStorage.removeItem(PLANNER_OFFLINE_LIFECYCLE_STORAGE_KEY)
  }
}

function writeStoredPlannerOfflineWorkspaceLifecycleState(
  workspaceId: string,
  lifecycle: PlannerOfflineWorkspaceLifecycleState,
): boolean {
  if (typeof window === 'undefined') {
    return false
  }

  try {
    window.localStorage.setItem(
      createPlannerOfflineWorkspaceLifecycleStorageKey(workspaceId),
      JSON.stringify(lifecycle),
    )
    const persisted =
      readStoredPlannerOfflineWorkspaceLifecycleState(workspaceId)

    return Boolean(
      persisted &&
      persisted.writeGeneration >= lifecycle.writeGeneration &&
      (lifecycle.pendingPurgeGeneration === null
        ? persisted.pendingPurgeGeneration === null ||
          persisted.pendingPurgeGeneration > lifecycle.writeGeneration
        : persisted.pendingPurgeGeneration !== null &&
          persisted.pendingPurgeGeneration >= lifecycle.pendingPurgeGeneration),
    )
  } catch {
    return false
  }
}

function createPlannerOfflineWorkspaceLifecycleStorageKey(
  workspaceId: string,
): string {
  return `${PLANNER_OFFLINE_LIFECYCLE_STORAGE_KEY_PREFIX}${encodeURIComponent(workspaceId)}`
}

function readPlannerOfflineWorkspaceIdFromStorageKey(
  storageKey: string | null,
): string | null {
  if (!storageKey?.startsWith(PLANNER_OFFLINE_LIFECYCLE_STORAGE_KEY_PREFIX)) {
    return null
  }

  const encodedWorkspaceId = storageKey.slice(
    PLANNER_OFFLINE_LIFECYCLE_STORAGE_KEY_PREFIX.length,
  )

  if (!encodedWorkspaceId) {
    return null
  }

  try {
    return decodeURIComponent(encodedWorkspaceId)
  } catch {
    return null
  }
}

function removeStoredPlannerOfflineLifecycleState(): void {
  if (typeof window === 'undefined') {
    return
  }

  try {
    const keysToRemove: string[] = []

    for (let index = 0; index < window.localStorage.length; index += 1) {
      const storageKey = window.localStorage.key(index)

      if (
        storageKey === PLANNER_OFFLINE_LIFECYCLE_STORAGE_KEY ||
        storageKey?.startsWith(PLANNER_OFFLINE_LIFECYCLE_STORAGE_KEY_PREFIX)
      ) {
        keysToRemove.push(storageKey)
      }
    }

    for (const storageKey of keysToRemove) {
      window.localStorage.removeItem(storageKey)
    }
  } catch {
    // Test cleanup remains best-effort when localStorage is unavailable.
  }
}

function ensurePlannerOfflineLifecycleStorageListener(): void {
  if (lifecycleStorageListenerAttached || typeof window === 'undefined') {
    return
  }

  window.addEventListener('storage', handlePlannerOfflineLifecycleStorage)
  lifecycleStorageListenerAttached = true
}

function handlePlannerOfflineLifecycleStorage(event: StorageEvent): void {
  if (event.key === PLANNER_OFFLINE_LIFECYCLE_STORAGE_KEY) {
    if (!event.newValue) {
      return
    }

    try {
      const lifecycle = parseLegacyPlannerOfflineLifecycleState(
        JSON.parse(event.newValue) as unknown,
      )

      for (const [workspaceId, generation] of Object.entries(
        lifecycle.writeGenerations,
      )) {
        observePlannerOfflineLifecycleGeneration(workspaceId, generation)
      }
    } catch {
      // Ignore malformed lifecycle events from obsolete app versions.
    }

    return
  }

  const workspaceId = readPlannerOfflineWorkspaceIdFromStorageKey(event.key)
  const lifecycle = parsePlannerOfflineWorkspaceLifecycleState(event.newValue)

  if (!workspaceId || !lifecycle) {
    return
  }

  observePlannerOfflineLifecycleGeneration(
    workspaceId,
    lifecycle.writeGeneration,
  )
}

function observePlannerOfflineLifecycleGeneration(
  workspaceId: string,
  generation: number,
): void {
  const baselineGeneration =
    runtimeLifecycleBaseline.writeGenerations[workspaceId] ?? 0

  if (generation > baselineGeneration) {
    invalidatePlannerOfflineWorkspaceRuntime(workspaceId, generation)
  }

  workspaceWriteGenerations.set(
    workspaceId,
    Math.max(workspaceWriteGenerations.get(workspaceId) ?? 0, generation),
  )
}

function isPlannerOfflineWorkspaceRuntimeInvalidated(
  workspaceId: string,
): boolean {
  return runtimeInvalidatedWorkspaces.has(workspaceId)
}

function invalidatePlannerOfflineWorkspaceRuntime(
  workspaceId: string,
  generation: number,
): void {
  runtimeInvalidatedWorkspaces.set(
    workspaceId,
    Math.max(runtimeInvalidatedWorkspaces.get(workspaceId) ?? 0, generation),
  )
  workspaceWriteGenerations.set(
    workspaceId,
    Math.max(workspaceWriteGenerations.get(workspaceId) ?? 0, generation),
  )
}

async function reconcilePlannerOfflineDatabaseGeneration(
  db: PlannerOfflineDatabase,
  workspaceId: string,
): Promise<void> {
  const persistedGeneration =
    (
      await db.syncMetadata.get(
        createWorkspaceLifecycleMetadataKey(workspaceId),
      )
    )?.value ?? 0
  const runtimeGeneration =
    getPlannerOfflineWorkspaceWriteGeneration(workspaceId)

  if (persistedGeneration > runtimeGeneration) {
    invalidatePlannerOfflineWorkspaceRuntime(workspaceId, persistedGeneration)
  }
}

function createCachedTaskKey(workspaceId: string, taskId: string): string {
  return `${workspaceId}:${taskId}`
}

function createCachedLifeSphereKey(
  workspaceId: string,
  sphereId: string,
): string {
  return `${workspaceId}:${sphereId}`
}

function createCachedTaskTemplateKey(
  workspaceId: string,
  templateId: string,
): string {
  return `${workspaceId}:${templateId}`
}

function createSyncMetadataKey(workspaceId: string): string {
  return `${workspaceId}:task-events:last-id`
}

function createWorkspaceLifecycleMetadataKey(workspaceId: string): string {
  return `${workspaceId}:offline-write-generation`
}

async function putPlannerWorkspaceLifecycleGeneration(
  db: PlannerOfflineDatabase,
  workspaceId: string,
  generation: number,
): Promise<void> {
  await db.syncMetadata.put({
    key: createWorkspaceLifecycleMetadataKey(workspaceId),
    updatedAt: toIsoUtc(getCurrentInstantMs()),
    value: generation,
    workspaceId,
  })
}

function createDataSyncMetadataKey(
  workspaceId: string,
  scope: PlannerDataSyncScope,
): string {
  return `${workspaceId}:data-sync:${scope}`
}

async function putPlannerDataSyncMetadata(
  db: PlannerOfflineDatabase,
  workspaceId: string,
  scope: PlannerDataSyncScope,
  lastSuccessfulSyncAt: string,
): Promise<void> {
  await db.dataSyncMetadata.put({
    key: createDataSyncMetadataKey(workspaceId, scope),
    lastSuccessfulSyncAt,
    scope,
    workspaceId,
  })
}

function compareOfflineMutations(
  left: PlannerOfflineMutationRecord,
  right: PlannerOfflineMutationRecord,
): number {
  if (left.createdAt !== right.createdAt) {
    return left.createdAt < right.createdAt ? -1 : 1
  }

  if (left.id === right.id) {
    return 0
  }

  return left.id < right.id ? -1 : 1
}
