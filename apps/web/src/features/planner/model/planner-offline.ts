import {
  type LifeSphereRecord,
  type TaskRecord,
  type TaskTemplateRecord,
} from '@planner/contracts'
import type { QueryClient } from '@tanstack/react-query'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'

import type { SessionReadiness } from '@/features/session'
import { recordClientEvent } from '@/shared/lib/observability'
import {
  createOfflineDrainCoordinator,
  useOfflineQueueDrain,
} from '@/shared/lib/offline-sync'

import type {
  PlannerConflictResolution,
  PlannerOfflineConflictGroup,
} from '../lib/offline-planner-conflicts'
import {
  countConflictedPlannerOfflineMutations,
  countRetryablePlannerOfflineMutations,
  getLastTaskEventId,
  getPlannerDataLastSuccessfulSyncAt,
  getPlannerOfflineWorkspaceWriteGeneration,
  listPlannerOfflineMutations,
  loadCachedLifeSphereRecords,
  loadCachedTaskRecords,
  loadCachedTaskTemplateRecords,
  replaceCachedLifeSphereRecords,
  replaceCachedTaskRecords,
  replaceCachedTaskTemplateRecords,
  resolvePlannerOfflineConflict,
} from '../lib/offline-planner-store'
import {
  isUnauthorizedPlannerApiError,
  type PlannerApiClient,
  PlannerApiError,
} from '../lib/planner-api'
import {
  getErrorMessage,
  isRetryablePlannerConnectionError,
} from './planner-error-policy'
import {
  type PlannerSphereQueryKey,
  type PlannerTaskQueryKey,
  type PlannerTaskTemplateQueryKey,
  TASK_EVENT_POLL_INTERVAL_MS,
} from './planner-queries'
import {
  removeTaskRecord,
  replaceLifeSphereRecord,
  replaceTaskRecord,
  updateTaskLifeSphereRecords,
  updateTaskTemplateLifeSphereRecords,
} from './planner-records'
import { setPlannerTaskQueryData } from './planner-task-cache'

interface PlannerOfflineSyncParams {
  actorUserId: string | undefined
  invalidatePlannerQueries: () => Promise<void>
  plannerApi: PlannerApiClient | null
  queryClient: QueryClient
  recoverSession: () => Promise<unknown>
  readiness: SessionReadiness
  setMutationErrorMessage: (message: string | null) => void
  sphereQueryKey: PlannerSphereQueryKey
  spheres: LifeSphereRecord[] | undefined
  taskQueryKey: PlannerTaskQueryKey
  taskTemplateQueryKey: PlannerTaskTemplateQueryKey
  taskTemplates: TaskTemplateRecord[] | undefined
  tasks: TaskRecord[] | undefined
  workspaceId: string | undefined
}

interface PlannerOfflineSync {
  conflictedMutationCount: number
  flushQueuedMutationQueue: () => Promise<void>
  isDrainingOfflineQueue: boolean
  isLifeSphereCacheHydrating: boolean
  isTaskCacheHydrating: boolean
  isTaskTemplateCacheHydrating: boolean
  persistCurrentLifeSphereRecords: () => Promise<void>
  persistCurrentTaskRecords: () => Promise<void>
  persistCurrentTaskTemplateRecords: () => Promise<void>
  queuedMutationCount: number
  refreshQueuedMutationCount: () => Promise<void>
  requestQueuedMutationDrain: () => void
  loadOfflineConflictGroups: () => Promise<PlannerOfflineConflictGroup[]>
  resolveOfflineConflict: (
    mutationId: string,
    action: PlannerConflictResolution,
  ) => Promise<void>
}

type PlannerCacheHydrationScope = 'life-spheres' | 'task-templates' | 'tasks'

interface PlannerCacheHydrationState {
  completedScopes: ReadonlySet<PlannerCacheHydrationScope>
  workspaceId: string
}

const plannerDrainCoordinator = createOfflineDrainCoordinator<string, void>()

export function usePlannerOfflineSync({
  actorUserId,
  invalidatePlannerQueries,
  plannerApi,
  queryClient,
  recoverSession,
  readiness,
  setMutationErrorMessage,
  sphereQueryKey,
  spheres,
  taskQueryKey,
  taskTemplateQueryKey,
  taskTemplates,
  tasks,
  workspaceId,
}: PlannerOfflineSyncParams): PlannerOfflineSync {
  const scope = `${actorUserId ?? ''}:${workspaceId ?? ''}`
  const scopeRef = useRef(scope)
  useLayoutEffect(() => {
    scopeRef.current = scope
    return () => {
      scopeRef.current = ''
    }
  }, [scope])
  const taskEventCursorSyncRef = useRef<Promise<void> | null>(null)
  const [isDrainingOfflineQueue, setIsDrainingOfflineQueue] = useState(false)
  const [queuedMutationCount, setQueuedMutationCount] = useState(0)
  const [conflictedMutationCount, setConflictedMutationCount] = useState(0)
  const [cacheHydration, setCacheHydration] =
    useState<PlannerCacheHydrationState | null>(null)
  const completedHydrationScopes =
    cacheHydration && cacheHydration.workspaceId === workspaceId
      ? cacheHydration.completedScopes
      : EMPTY_CACHE_HYDRATION_SCOPES
  const isTaskCacheHydrating = Boolean(
    workspaceId && !completedHydrationScopes.has('tasks'),
  )
  const isLifeSphereCacheHydrating = Boolean(
    workspaceId && !completedHydrationScopes.has('life-spheres'),
  )
  const isTaskTemplateCacheHydrating = Boolean(
    workspaceId && !completedHydrationScopes.has('task-templates'),
  )

  const refreshQueuedMutationCount = useCallback(async () => {
    if (!actorUserId || !workspaceId) {
      setQueuedMutationCount(0)
      setConflictedMutationCount(0)

      return
    }

    try {
      const [nextQueuedMutationCount, nextConflictedMutationCount] =
        await Promise.all([
          countRetryablePlannerOfflineMutations(workspaceId, actorUserId),
          countConflictedPlannerOfflineMutations(workspaceId, actorUserId),
        ])

      setQueuedMutationCount(nextQueuedMutationCount)
      setConflictedMutationCount(nextConflictedMutationCount)
    } catch (error) {
      // Queue counters are diagnostic UI. A transient IndexedDB lifecycle
      // failure must not reject a successfully queued mutation or leak from a
      // fire-and-forget refresh while the app is switching sessions.
      console.warn('Failed to refresh queued planner mutation counts.', error)
    }
  }, [actorUserId, workspaceId])

  const persistCurrentTaskRecords = useCallback(async () => {
    if (!workspaceId) {
      return
    }

    const currentTaskRecords =
      queryClient.getQueryData<TaskRecord[]>(taskQueryKey)

    if (currentTaskRecords) {
      await replaceCachedTaskRecords(workspaceId, currentTaskRecords)
    }
  }, [queryClient, taskQueryKey, workspaceId])

  const persistCurrentLifeSphereRecords = useCallback(async () => {
    if (!workspaceId) {
      return
    }

    const currentLifeSphereRecords =
      queryClient.getQueryData<LifeSphereRecord[]>(sphereQueryKey)

    if (currentLifeSphereRecords) {
      await replaceCachedLifeSphereRecords(
        workspaceId,
        currentLifeSphereRecords,
      )
    }
  }, [queryClient, sphereQueryKey, workspaceId])

  const persistCurrentTaskTemplateRecords = useCallback(async () => {
    if (!workspaceId) {
      return
    }

    const currentTemplateRecords =
      queryClient.getQueryData<TaskTemplateRecord[]>(taskTemplateQueryKey)

    if (currentTemplateRecords) {
      await replaceCachedTaskTemplateRecords(
        workspaceId,
        currentTemplateRecords,
      )
    }
  }, [queryClient, taskTemplateQueryKey, workspaceId])

  const syncTaskEventCursor = useCallback(async () => {
    if (taskEventCursorSyncRef.current) {
      try {
        await taskEventCursorSyncRef.current
      } catch {
        // The owner call reports the sync error.
      }

      return
    }

    if (
      !actorUserId ||
      !plannerApi ||
      !workspaceId ||
      !readiness.canWriteProtectedData
    ) {
      return
    }

    taskEventCursorSyncRef.current = (async () => {
      const afterEventId = await getLastTaskEventId(workspaceId)
      const result = await plannerApi.listTaskEvents({
        afterEventId,
        limit: 500,
      })

      if (result.nextEventId > afterEventId) {
        await queryClient.invalidateQueries({ queryKey: taskQueryKey })
      }
    })()

    try {
      await taskEventCursorSyncRef.current
    } catch (error) {
      if (scopeRef.current !== scope) return
      if (
        error instanceof PlannerApiError &&
        error.code === 'workspace_access_denied' &&
        error.status === 403
      ) {
        // Участника исключили из группы. Обновляем доступные пространства.
        await queryClient.invalidateQueries(
          { queryKey: ['planner', 'session'] },
          { cancelRefetch: false },
        )
        return
      }

      if (isUnauthorizedPlannerApiError(error)) {
        const recoveryResult = await recoverSession()

        if (recoveryResult === 'recovered') {
          await invalidatePlannerQueries()
        }

        return
      }

      if (!isRetryablePlannerConnectionError(error)) {
        setMutationErrorMessage(getErrorMessage(error))
      }
    } finally {
      taskEventCursorSyncRef.current = null
    }
  }, [
    actorUserId,
    invalidatePlannerQueries,
    plannerApi,
    queryClient,
    recoverSession,
    readiness.canWriteProtectedData,
    scope,
    setMutationErrorMessage,
    taskQueryKey,
    workspaceId,
  ])

  const drainQueuedMutations = useCallback(async () => {
    const currentActorUserId = actorUserId

    if (
      !currentActorUserId ||
      !plannerApi ||
      !workspaceId ||
      !readiness.canWriteProtectedData
    ) {
      return
    }

    await plannerDrainCoordinator
      .drain(`${currentActorUserId}:${workspaceId}`, async () => {
        const queued = await listPlannerOfflineMutations(
          workspaceId,
          currentActorUserId,
        )
        if (!queued.some((mutation) => mutation.status !== 'conflicted')) return
        // Replay is needed only for a non-empty queue. Keep it off the normal
        // application entry path; its input is already durable before loading.
        const { drainPlannerOfflineQueue } =
          await import('../lib/offline-planner-sync')
        setIsDrainingOfflineQueue(true)
        const result = await drainPlannerOfflineQueue({
          actorUserId: currentActorUserId,
          api: plannerApi,
          onLifeSphereSynced: (sphere) => {
            queryClient.setQueryData<LifeSphereRecord[]>(
              sphereQueryKey,
              (current = []) => replaceLifeSphereRecord(current, sphere),
            )
            setPlannerTaskQueryData(queryClient, taskQueryKey, (current = []) =>
              updateTaskLifeSphereRecords(current, sphere),
            )
            queryClient.setQueryData<TaskTemplateRecord[]>(
              taskTemplateQueryKey,
              (current = []) =>
                updateTaskTemplateLifeSphereRecords(current, sphere),
            )
          },
          onTaskDeleted: (taskId) => {
            setPlannerTaskQueryData(queryClient, taskQueryKey, (current = []) =>
              removeTaskRecord(current, taskId),
            )
          },
          onTaskSynced: (task) => {
            setPlannerTaskQueryData(queryClient, taskQueryKey, (current = []) =>
              replaceTaskRecord(current, task),
            )
          },
          workspaceId,
        })
        const remainingRetryableCount =
          await countRetryablePlannerOfflineMutations(
            workspaceId,
            currentActorUserId,
          )

        if (
          remainingRetryableCount === 0 &&
          (result.synced > 0 || result.conflicted > 0)
        ) {
          await queryClient.invalidateQueries({ queryKey: sphereQueryKey })
          await queryClient.invalidateQueries({
            queryKey: taskTemplateQueryKey,
          })
          await queryClient.invalidateQueries({ queryKey: taskQueryKey })
        }

        if (result.conflicted > 0) {
          recordClientEvent(
            'offline_mutation_conflicted',
            {
              conflicted: result.conflicted,
              failed: result.failed,
              processed: result.processed,
              scope: 'planner',
              synced: result.synced,
            },
            { level: 'warn' },
          )
          setMutationErrorMessage(
            'Некоторые изменения не синхронизированы. Ввод сохранён: откройте «Несинхронизированные изменения».',
          )
        }

        if (
          remainingRetryableCount === 0 &&
          result.processed > 0 &&
          result.failed === 0
        ) {
          await syncTaskEventCursor()
        }
      })
      .finally(async () => {
        await refreshQueuedMutationCount()
        setIsDrainingOfflineQueue(false)
      })
  }, [
    actorUserId,
    plannerApi,
    queryClient,
    readiness.canWriteProtectedData,
    refreshQueuedMutationCount,
    setMutationErrorMessage,
    sphereQueryKey,
    syncTaskEventCursor,
    taskTemplateQueryKey,
    taskQueryKey,
    workspaceId,
  ])

  const flushQueuedMutationQueue = useCallback(async () => {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return
    }

    await drainQueuedMutations()
    await drainQueuedMutations()
  }, [drainQueuedMutations])

  const requestQueuedMutationDrain = useCallback(() => {
    void flushQueuedMutationQueue().catch((error) => {
      if (scopeRef.current === scope)
        setMutationErrorMessage(getErrorMessage(error))
    })
  }, [flushQueuedMutationQueue, scope, setMutationErrorMessage])

  const loadOfflineConflictGroups = useCallback(async () => {
    if (!actorUserId || !workspaceId || scopeRef.current !== scope) return []
    const {
      canReviewTaskConflict,
      groupPlannerOfflineConflicts,
      inspectStageConflicts,
    } = await import('../lib/offline-planner-conflicts')
    const mutations = await listPlannerOfflineMutations(
      workspaceId,
      actorUserId,
    )
    const groups = groupPlannerOfflineConflicts(mutations)
    if (
      plannerApi &&
      readiness.canWriteProtectedData &&
      scopeRef.current === scope
    ) {
      await Promise.all(
        groups.map(async (group) => {
          const first = group.mutations[0]
          if (
            !first ||
            !canReviewTaskConflict(first) ||
            (first.type !== 'task.update' &&
              first.type !== 'task.schedule.update' &&
              first.type !== 'task.checklist.update' &&
              first.type !== 'task.next-stage' &&
              !(
                first.type === 'task.status.update' &&
                (first.statusValue === 'done' || first.statusValue === 'todo')
              ))
          )
            return
          try {
            const server = await plannerApi.getTask(first.taskId)
            Object.assign(
              group,
              await inspectStageConflicts(plannerApi, group.mutations, server),
            )
          } catch {
            // The local snapshot remains available when the server is unreachable.
          }
        }),
      )
    }
    return scopeRef.current === scope ? groups : []
  }, [
    actorUserId,
    plannerApi,
    readiness.canWriteProtectedData,
    scope,
    workspaceId,
  ])

  const resolveOfflineConflict = useCallback(
    async (mutationId: string, action: PlannerConflictResolution) => {
      if (!actorUserId || !workspaceId || scopeRef.current !== scope) return
      const generation = getPlannerOfflineWorkspaceWriteGeneration(workspaceId)
      const discarding = typeof action === 'object' && action.type === 'discard'
      try {
        await plannerDrainCoordinator.drain(
          `${scope}:resolve:${mutationId}:${typeof action === 'string' ? action : action.type}`,
          async () => {
            if (scopeRef.current !== scope) return
            // До возврата родителя сверяем этапы повторно. За время выбора
            // другая вкладка могла сохранить или удалить один из них.
            if (
              typeof action === 'object' &&
              action.type === 'review-checklist' &&
              action.recreateStageIds
            ) {
              const latest = (await loadOfflineConflictGroups()).find(
                (group) => group.id === mutationId,
              )
              if (scopeRef.current !== scope) return
              const approved = action.recreateStageIds
              if (
                !latest?.serverTask ||
                latest.serverTask.version !== action.serverTask.version ||
                latest.replacementStageIds?.length !== approved.length ||
                latest.replacementStageIds.some((id) => !approved.includes(id))
              ) {
                const { PlannerConflictChangedError } =
                  await import('../lib/offline-planner-conflicts')
                throw new PlannerConflictChangedError(
                  'Данные об этапах изменились или недоступны. Обновите данные и сверьте этапы ещё раз.',
                )
              }
            }
            if (discarding) {
              if (
                !readiness.canWriteProtectedData ||
                navigator.onLine === false
              )
                throw new Error('Нет сети.')
              // While the conflict still exists the snapshot merge favours the
              // server, even over a higher optimistic version in this tab.
              await queryClient.refetchQueries(
                { queryKey: taskQueryKey, exact: true, type: 'active' },
                { throwOnError: true },
              )
              if (scopeRef.current !== scope) return
            }
            await resolvePlannerOfflineConflict(
              workspaceId,
              actorUserId,
              mutationId,
              action,
              generation,
            )
          },
        )
      } finally {
        if (scopeRef.current === scope) await refreshQueuedMutationCount()
      }
      if (scopeRef.current !== scope) return
      setMutationErrorMessage(null)
      if (!discarding) await flushQueuedMutationQueue()
      if (action !== 'retry') await invalidatePlannerQueries()
    },
    [
      actorUserId,
      flushQueuedMutationQueue,
      invalidatePlannerQueries,
      loadOfflineConflictGroups,
      queryClient,
      taskQueryKey,
      readiness.canWriteProtectedData,
      refreshQueuedMutationCount,
      scope,
      setMutationErrorMessage,
      workspaceId,
    ],
  )

  useEffect(() => {
    if (!workspaceId) {
      return
    }

    let isActive = true

    void Promise.all([
      loadCachedTaskRecords(workspaceId),
      getPlannerDataLastSuccessfulSyncAt(workspaceId, 'tasks'),
    ])
      .then(([cachedTaskRecords, lastSuccessfulSyncAt]) => {
        if (
          !isActive ||
          (cachedTaskRecords.length === 0 && !lastSuccessfulSyncAt)
        ) {
          return
        }

        if (queryClient.getQueryData(taskQueryKey) === undefined) {
          setPlannerTaskQueryData(
            queryClient,
            taskQueryKey,
            () => cachedTaskRecords,
          )
        }
      })
      .catch((error) => {
        console.warn('Failed to hydrate cached planner tasks.', error)
      })
      .finally(() => {
        if (isActive) {
          setCacheHydration((current) =>
            completeCacheHydration(current, workspaceId, 'tasks'),
          )
        }
      })
    void Promise.all([
      loadCachedLifeSphereRecords(workspaceId),
      getPlannerDataLastSuccessfulSyncAt(workspaceId, 'life-spheres'),
    ])
      .then(([cachedLifeSphereRecords, lastSuccessfulSyncAt]) => {
        if (
          !isActive ||
          (cachedLifeSphereRecords.length === 0 && !lastSuccessfulSyncAt)
        ) {
          return
        }

        queryClient.setQueryData<LifeSphereRecord[]>(
          sphereQueryKey,
          (currentLifeSphereRecords) =>
            currentLifeSphereRecords ?? cachedLifeSphereRecords,
        )
      })
      .catch((error) => {
        console.warn('Failed to hydrate cached planner spheres.', error)
      })
      .finally(() => {
        if (isActive) {
          setCacheHydration((current) =>
            completeCacheHydration(current, workspaceId, 'life-spheres'),
          )
        }
      })
    void Promise.all([
      loadCachedTaskTemplateRecords(workspaceId),
      getPlannerDataLastSuccessfulSyncAt(workspaceId, 'task-templates'),
    ])
      .then(([cachedTemplateRecords, lastSuccessfulSyncAt]) => {
        if (
          !isActive ||
          (cachedTemplateRecords.length === 0 && !lastSuccessfulSyncAt)
        ) {
          return
        }

        queryClient.setQueryData<TaskTemplateRecord[]>(
          taskTemplateQueryKey,
          (currentTemplateRecords) =>
            currentTemplateRecords ?? cachedTemplateRecords,
        )
      })
      .catch((error) => {
        console.warn('Failed to hydrate cached planner templates.', error)
      })
      .finally(() => {
        if (isActive) {
          setCacheHydration((current) =>
            completeCacheHydration(current, workspaceId, 'task-templates'),
          )
        }
      })
    const refreshQueuedMutationTimer = window.setTimeout(() => {
      void refreshQueuedMutationCount()
    }, 0)

    return () => {
      isActive = false
      window.clearTimeout(refreshQueuedMutationTimer)
    }
  }, [
    queryClient,
    refreshQueuedMutationCount,
    sphereQueryKey,
    taskTemplateQueryKey,
    taskQueryKey,
    workspaceId,
  ])

  useEffect(() => {
    if (!workspaceId || !tasks) {
      return
    }

    void replaceCachedTaskRecords(workspaceId, tasks).catch((error) => {
      console.warn('Failed to persist cached planner tasks.', error)
    })
  }, [tasks, workspaceId])

  useEffect(() => {
    if (!workspaceId || !spheres) {
      return
    }

    void replaceCachedLifeSphereRecords(workspaceId, spheres).catch((error) => {
      console.warn('Failed to persist cached planner spheres.', error)
    })
  }, [spheres, workspaceId])

  useEffect(() => {
    if (!workspaceId || !taskTemplates) {
      return
    }

    void replaceCachedTaskTemplateRecords(workspaceId, taskTemplates).catch(
      (error) => {
        console.warn('Failed to persist cached planner templates.', error)
      },
    )
  }, [taskTemplates, workspaceId])

  useOfflineQueueDrain({
    drain: requestQueuedMutationDrain,
    enabled: Boolean(
      plannerApi && workspaceId && readiness.canWriteProtectedData,
    ),
  })

  useEffect(() => {
    if (
      !workspaceId ||
      typeof window === 'undefined' ||
      typeof document === 'undefined'
    ) {
      return
    }

    void syncTaskEventCursor()

    const intervalId = window.setInterval(() => {
      if (document.visibilityState === 'hidden') {
        return
      }

      void syncTaskEventCursor()
    }, TASK_EVENT_POLL_INTERVAL_MS)

    function handleVisibilityChange() {
      if (document.visibilityState === 'visible') {
        void syncTaskEventCursor()
      }
    }

    document.addEventListener('visibilitychange', handleVisibilityChange)

    return () => {
      window.clearInterval(intervalId)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [syncTaskEventCursor, workspaceId])

  return {
    conflictedMutationCount,
    flushQueuedMutationQueue,
    isDrainingOfflineQueue,
    isLifeSphereCacheHydrating,
    isTaskCacheHydrating,
    isTaskTemplateCacheHydrating,
    persistCurrentLifeSphereRecords,
    persistCurrentTaskRecords,
    persistCurrentTaskTemplateRecords,
    queuedMutationCount,
    refreshQueuedMutationCount,
    requestQueuedMutationDrain,
    loadOfflineConflictGroups,
    resolveOfflineConflict,
  }
}

const EMPTY_CACHE_HYDRATION_SCOPES: ReadonlySet<PlannerCacheHydrationScope> =
  new Set()

function completeCacheHydration(
  current: PlannerCacheHydrationState | null,
  workspaceId: string,
  scope: PlannerCacheHydrationScope,
): PlannerCacheHydrationState {
  const completedScopes =
    current?.workspaceId === workspaceId
      ? new Set(current.completedScopes)
      : new Set<PlannerCacheHydrationScope>()

  completedScopes.add(scope)

  return { completedScopes, workspaceId }
}
