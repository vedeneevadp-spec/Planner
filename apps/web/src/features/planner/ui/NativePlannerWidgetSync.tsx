import type {
  CleaningTodayResponse,
  SelfCareDashboardResponse,
  TaskRecord,
} from '@planner/contracts'
import { uncheckedItems } from '@planner/contracts'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useMemo, useRef } from 'react'
import { useNavigate } from 'react-router'

import type { Sphere } from '@/entities/sphere'
import {
  isActiveTaskStatus,
  sortTasks,
  type Task,
  type TaskStatus,
} from '@/entities/task'
import {
  type CleaningApiClient,
  cleaningTodayQueryKey,
  createCleaningApiClient,
  fetchCleaningToday,
  queueCleaningTaskCompletion,
} from '@/features/cleaning'
import {
  createSelfCareQueryOwnerId,
  createSelfCareSyncClient,
  selfCareDashboardQueryKey,
  type SelfCareSyncClient,
} from '@/features/self-care'
import { useSessionAuth, useSessionFeatureReadiness } from '@/features/session'
import { readWorkspaceWriteEpoch } from '@/shared/lib/api-client'
import { recordClientEvent } from '@/shared/lib/observability'
import {
  getDateKeyInTimeZone,
  getDeviceTimeZone,
} from '@/shared/time/time.service'

import type { NativeCompletionAction } from '../lib/native-planner-widget'
import {
  ackPendingNativePlannerWidgetCompletedTasks,
  addNativePlannerWidgetResumeListener,
  buildNativePlannerWidgetSnapshot,
  configureNativePlannerWidgetBackgroundSync,
  consumePendingNativePlannerWidgetRoute,
  disableNativePlannerWidgetBackgroundSync,
  getNativePlannerWidgetCleaningTaskId,
  isAndroidPlannerWidgetRuntime,
  persistNativePlannerWidgetSnapshot,
  readPendingNativePlannerWidgetCompletedTasks,
} from '../lib/native-planner-widget'
import {
  enqueuePlannerOfflineMutation,
  loadCachedLifeSphereRecords,
  loadCachedTaskRecords,
  replaceCachedLifeSphereRecords,
  replaceCachedTaskRecords,
  upsertCachedTaskRecord,
} from '../lib/offline-planner-store'
import {
  createPlannerApiClient,
  type PlannerApiClient,
  PlannerApiError,
} from '../lib/planner-api'
import { usePlanner } from '../lib/usePlanner'
import {
  PlannerApiUnavailableError,
  shouldKeepOptimisticMutation,
} from '../model/planner-error-policy'
import {
  createOptimisticTaskStatusRecord,
  replaceTaskRecord,
  toPlannerTask,
} from '../model/planner-records'

interface NativeCompletionSyncResult {
  didCompleteTask: boolean
  hasPendingCompletions: boolean
}

type NativeWidgetTaskQueryKey = readonly [
  'planner',
  'native-widget',
  'personal-tasks',
  string,
  number,
]

type NativeWidgetSphereQueryKey = readonly [
  'planner',
  'native-widget',
  'personal-spheres',
  string,
  number,
]

type NativeWidgetSelfCareQueryKey = ReturnType<typeof selfCareDashboardQueryKey>

type NativeWidgetCleaningQueryKey = ReturnType<typeof cleaningTodayQueryKey>

interface NativeWidgetPlannerRef {
  actorUserId: string | undefined
  cleaningApi: CleaningApiClient | null
  cleaningQueryKey: NativeWidgetCleaningQueryKey
  cleaningToday: CleaningTodayResponse | undefined
  isActivePersonalWorkspace: boolean
  refreshActive: () => Promise<void>
  isLoading: boolean
  personalApi: PlannerApiClient | null
  personalTaskQueryKey: NativeWidgetTaskQueryKey
  personalWorkspaceId: string | undefined
  selfCareDashboard: SelfCareDashboardResponse | undefined
  setActiveTaskStatus: (
    taskId: string,
    status: TaskStatus,
    action?: NativeCompletionAction,
  ) => Promise<boolean>
  spheres: Sphere[]
  taskRecords: TaskRecord[]
  tasks: Task[]
  widgetDateKey: string
}

const EMPTY_PERSONAL_TASK_RECORDS: TaskRecord[] = []
const EMPTY_PERSONAL_SPHERES: Sphere[] = []

export function NativePlannerWidgetSync() {
  const activePlanner = usePlanner()
  const { lifecycleStatus, sessionVersion } = useSessionAuth()
  const { apiConfig, session } = useSessionFeatureReadiness()
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const personalWorkspaceId =
    session?.workspaces.find((workspace) => workspace.kind === 'personal')
      ?.id ??
    (session?.workspace.kind === 'personal' ? session.workspaceId : undefined)
  const isActivePersonalWorkspace =
    Boolean(personalWorkspaceId) &&
    session?.workspace.kind === 'personal' &&
    session.workspaceId === personalWorkspaceId
  const personalApi = useMemo(() => {
    if (!apiConfig || !personalWorkspaceId) {
      return null
    }

    return createPlannerApiClient({
      ...apiConfig,
      workspaceId: personalWorkspaceId,
    })
  }, [apiConfig, personalWorkspaceId])
  const personalCleaningApi = useMemo(() => {
    if (!apiConfig || !personalWorkspaceId) {
      return null
    }

    return createCleaningApiClient({
      ...apiConfig,
      workspaceId: personalWorkspaceId,
    })
  }, [apiConfig, personalWorkspaceId])
  const personalSelfCareApi = useMemo(() => {
    if (!apiConfig || !personalWorkspaceId) {
      return null
    }

    return createSelfCareSyncClient({
      ...apiConfig,
      workspaceId: personalWorkspaceId,
    })
  }, [apiConfig, personalWorkspaceId])
  const widgetApiBaseUrl = apiConfig?.apiBaseUrl
  const widgetTimeZone =
    apiConfig?.clientTimeZone ?? getDeviceTimeZone() ?? 'UTC'
  const shouldDisableNativeBackgroundSync =
    lifecycleStatus === 'disabled' || lifecycleStatus === 'signed_out'
  const widgetDateKey = getDateKeyInTimeZone(new Date(), widgetTimeZone)
  const personalTaskQueryKey = useMemo<NativeWidgetTaskQueryKey>(
    () => [
      'planner',
      'native-widget',
      'personal-tasks',
      personalWorkspaceId ?? 'pending',
      sessionVersion,
    ],
    [personalWorkspaceId, sessionVersion],
  )
  const personalSphereQueryKey = useMemo<NativeWidgetSphereQueryKey>(
    () => [
      'planner',
      'native-widget',
      'personal-spheres',
      personalWorkspaceId ?? 'pending',
      sessionVersion,
    ],
    [personalWorkspaceId, sessionVersion],
  )
  const selfCareQueryOwnerId = useMemo(
    () =>
      createSelfCareQueryOwnerId(
        personalWorkspaceId ?? 'pending',
        session?.actorUserId ?? 'pending',
      ),
    [personalWorkspaceId, session?.actorUserId],
  )
  const selfCareQueryKey = useMemo<NativeWidgetSelfCareQueryKey>(
    () => selfCareDashboardQueryKey(selfCareQueryOwnerId, widgetDateKey),
    [selfCareQueryOwnerId, widgetDateKey],
  )
  const cleaningQueryKey = useMemo<NativeWidgetCleaningQueryKey>(
    () =>
      cleaningTodayQueryKey(
        personalWorkspaceId ?? 'pending',
        session?.actorUserId ?? 'pending',
        widgetDateKey,
      ),
    [personalWorkspaceId, session?.actorUserId, widgetDateKey],
  )
  const shouldLoadPersonalWorkspace =
    isAndroidPlannerWidgetRuntime() &&
    Boolean(personalApi && personalWorkspaceId) &&
    !isActivePersonalWorkspace
  const personalTasksQuery = useQuery({
    enabled: shouldLoadPersonalWorkspace,
    queryFn: () =>
      loadPersonalWidgetTaskRecords(
        personalApi,
        personalWorkspaceId,
        widgetDateKey,
      ),
    queryKey: personalTaskQueryKey,
    retry: 1,
    staleTime: 30_000,
  })
  const personalSpheresQuery = useQuery({
    enabled: shouldLoadPersonalWorkspace,
    queryFn: () =>
      loadPersonalWidgetSphereRecords(personalApi, personalWorkspaceId),
    queryKey: personalSphereQueryKey,
    retry: 1,
    staleTime: 30_000,
  })
  const shouldLoadSupplementalData =
    isAndroidPlannerWidgetRuntime() &&
    Boolean(personalWorkspaceId && personalCleaningApi && personalSelfCareApi)
  const selfCareQuery = useQuery({
    enabled: shouldLoadSupplementalData,
    queryFn: ({ signal }) =>
      loadPersonalWidgetSelfCareDashboard(
        personalSelfCareApi,
        widgetDateKey,
        signal,
      ),
    queryKey: selfCareQueryKey,
    retry: 1,
    staleTime: 20_000,
  })
  const cleaningQuery = useQuery({
    enabled: shouldLoadSupplementalData,
    queryFn: ({ signal }) =>
      loadPersonalWidgetCleaningToday(
        personalCleaningApi,
        cleaningQueryKey,
        signal,
      ),
    queryKey: cleaningQueryKey,
    retry: 1,
    staleTime: 20_000,
  })
  const refetchPersonalTasks = personalTasksQuery.refetch
  const refetchPersonalSpheres = personalSpheresQuery.refetch
  const refetchSelfCare = selfCareQuery.refetch
  const refetchCleaning = cleaningQuery.refetch
  const refreshActivePlanner = activePlanner.refresh
  const personalTaskRecords =
    personalTasksQuery.data ?? EMPTY_PERSONAL_TASK_RECORDS
  const widgetTasks = useMemo(
    () =>
      isActivePersonalWorkspace
        ? activePlanner.tasks
        : sortTasks(
            personalTaskRecords.map((task) =>
              toPlannerTask(task, widgetTimeZone),
            ),
          ),
    [
      activePlanner.tasks,
      isActivePersonalWorkspace,
      personalTaskRecords,
      widgetTimeZone,
    ],
  )
  const widgetSpheres = isActivePersonalWorkspace
    ? activePlanner.spheres
    : (personalSpheresQuery.data ?? EMPTY_PERSONAL_SPHERES)
  const isWidgetLoading = isActivePersonalWorkspace
    ? activePlanner.isLoading
    : !personalWorkspaceId ||
      personalTasksQuery.data === undefined ||
      personalSpheresQuery.data === undefined
  const isSupplementalDataLoading =
    shouldLoadSupplementalData &&
    (selfCareQuery.isLoading || cleaningQuery.isLoading)
  const isWidgetSyncing = isActivePersonalWorkspace
    ? activePlanner.isSyncing
    : personalTasksQuery.isFetching || personalSpheresQuery.isFetching
  const isAnyWidgetDataSyncing =
    isWidgetSyncing || selfCareQuery.isFetching || cleaningQuery.isFetching
  const plannerRef = useRef<NativeWidgetPlannerRef>({
    actorUserId: session?.actorUserId,
    cleaningApi: personalCleaningApi,
    cleaningQueryKey,
    cleaningToday: cleaningQuery.data,
    isActivePersonalWorkspace,
    isLoading: isWidgetLoading || isSupplementalDataLoading,
    personalApi,
    personalTaskQueryKey,
    personalWorkspaceId,
    selfCareDashboard: selfCareQuery.data,
    refreshActive: refreshActivePlanner,
    setActiveTaskStatus: activePlanner.setTaskStatus,
    spheres: widgetSpheres,
    taskRecords: isActivePersonalWorkspace ? [] : personalTaskRecords,
    tasks: widgetTasks,
    widgetDateKey,
  })
  const deferredCompletedTaskIdsRef = useRef<Set<string>>(new Set())
  const completionSyncPromiseRef =
    useRef<Promise<NativeCompletionSyncResult> | null>(null)
  const previousSessionVersionRef = useRef(sessionVersion)
  const wasSyncingRef = useRef(false)

  const refreshWidgetData = useCallback(async () => {
    if (!isAndroidPlannerWidgetRuntime()) {
      return
    }

    const requests: Promise<unknown>[] = []

    if (isActivePersonalWorkspace) {
      requests.push(refreshActivePlanner())
    } else if (shouldLoadPersonalWorkspace) {
      requests.push(refetchPersonalTasks(), refetchPersonalSpheres())
    }

    if (shouldLoadSupplementalData) {
      requests.push(refetchSelfCare(), refetchCleaning())
    }

    await Promise.allSettled(requests)
  }, [
    isActivePersonalWorkspace,
    refetchCleaning,
    refetchPersonalSpheres,
    refetchPersonalTasks,
    refetchSelfCare,
    refreshActivePlanner,
    shouldLoadPersonalWorkspace,
    shouldLoadSupplementalData,
  ])

  useEffect(() => {
    plannerRef.current = {
      actorUserId: session?.actorUserId,
      cleaningApi: personalCleaningApi,
      cleaningQueryKey,
      cleaningToday: cleaningQuery.data,
      isActivePersonalWorkspace,
      isLoading: isWidgetLoading || isSupplementalDataLoading,
      personalApi,
      personalTaskQueryKey,
      personalWorkspaceId,
      selfCareDashboard: selfCareQuery.data,
      refreshActive: refreshActivePlanner,
      setActiveTaskStatus: activePlanner.setTaskStatus,
      spheres: widgetSpheres,
      taskRecords: isActivePersonalWorkspace ? [] : personalTaskRecords,
      tasks: widgetTasks,
      widgetDateKey,
    }
  }, [
    activePlanner.setTaskStatus,
    refreshActivePlanner,
    cleaningQuery.data,
    cleaningQueryKey,
    isActivePersonalWorkspace,
    isWidgetLoading,
    isSupplementalDataLoading,
    personalCleaningApi,
    personalApi,
    personalTaskQueryKey,
    personalTaskRecords,
    personalWorkspaceId,
    session?.actorUserId,
    selfCareQuery.data,
    widgetSpheres,
    widgetTasks,
    widgetDateKey,
  ])

  const syncSnapshot = useCallback(() => {
    const planner = plannerRef.current

    if (planner.isLoading || !isAndroidPlannerWidgetRuntime()) {
      return
    }

    const snapshot = buildNativePlannerWidgetSnapshot(
      planner.tasks,
      planner.spheres,
      undefined,
      {
        cleaning: planner.cleaningToday,
        selfCare: planner.selfCareDashboard,
      },
    )

    void persistNativePlannerWidgetSnapshot(snapshot).catch((error) => {
      console.warn('Failed to update Android planner widget.', error)
    })
  }, [])

  const completeWidgetTask = useCallback(
    async (
      taskId: string,
      planner: NativeWidgetPlannerRef,
      action?: NativeCompletionAction,
    ): Promise<boolean> => {
      const cleaningTaskId = getNativePlannerWidgetCleaningTaskId(taskId)

      if (cleaningTaskId) {
        if (!planner.cleaningToday) {
          return false
        }

        const cleaningItems = [
          ...planner.cleaningToday.items,
          ...planner.cleaningToday.generalItems,
        ]
        const cleaningTask = cleaningItems.find(
          (candidate) => candidate.task.id === cleaningTaskId,
        )

        if (!cleaningTask) {
          return true
        }

        if (!planner.actorUserId || !planner.personalWorkspaceId) {
          return false
        }

        try {
          const result = await queueCleaningTaskCompletion({
            actorUserId: planner.actorUserId,
            api: planner.cleaningApi,
            date: planner.widgetDateKey,
            taskId: cleaningTaskId,
            today: planner.cleaningToday,
            workspaceId: planner.personalWorkspaceId,
          })
          queryClient.setQueryData(planner.cleaningQueryKey, result.today)

          if (result.queued) {
            recordClientEvent('widget_completion_queued', {
              reason: 'durable_cleaning_outbox',
              source: 'cleaning',
            })
          }

          return true
        } catch {
          return false
        }
      }

      const {
        personalApi: api,
        actorUserId,
        personalWorkspaceId: workspaceId,
      } = planner
      if (!actorUserId || !workspaceId) return false
      const epoch = api?.writeEpoch ?? '0'
      // Фоновое обновление виджета могло увидеть возврат раньше приложения.
      // Старый статус «выполнено» не подтверждает более новое нажатие.
      const expected = action?.expectedVersion ?? 1
      const cached = planner.tasks.find(
        (candidate) =>
          candidate.id === taskId && (candidate.version ?? 1) >= expected,
      )
      let record = planner.taskRecords.find(
        (candidate) => candidate.id === taskId,
      )
      if (!cached) {
        // Фоновая загрузка виджета может опередить кэш приложения.
        if (!api) return false
        try {
          record = await api.getTask(taskId)
        } catch (error) {
          return (
            error instanceof PlannerApiError &&
            error.status === 404 &&
            error.code === 'task_not_found' &&
            plannerRef.current.actorUserId === actorUserId &&
            plannerRef.current.personalWorkspaceId === workspaceId &&
            readWorkspaceWriteEpoch(workspaceId) === epoch
          )
        }
        const current = plannerRef.current
        if (
          !record ||
          record.id !== taskId ||
          record.version < expected ||
          record.workspaceId !== workspaceId ||
          current.actorUserId !== actorUserId ||
          current.personalWorkspaceId !== workspaceId ||
          readWorkspaceWriteEpoch(workspaceId) !== epoch
        )
          return false
      }
      const task = cached ?? record
      if (!task) return false
      if (task.status === 'done' || record?.deletedAt) return true

      // Старые клиенты не сохраняли версию. Только у первой версии точно
      // не было более позднего возврата или изменения с другого устройства.
      const version = task.version ?? 1
      if (
        !isActiveTaskStatus(task.status) ||
        version !== expected ||
        ((!cached || !planner.isActivePersonalWorkspace) &&
          uncheckedItems(task.checklist).length)
      ) {
        const saved = await enqueuePlannerOfflineMutation(
          {
            ...action,
            actorUserId,
            workspaceId,
            taskId,
            type: 'task.status.update',
            statusValue: 'done',
            expectedVersion: action?.expectedVersion ?? version,
            possiblySent: false,
          },
          { widgetConflictVersion: version },
        )
        if (saved && planner.isActivePersonalWorkspace)
          void planner.refreshActive()
        return Boolean(saved)
      }
      if (cached && planner.isActivePersonalWorkspace) {
        return action
          ? planner.setActiveTaskStatus(taskId, 'done', action)
          : planner.setActiveTaskStatus(taskId, 'done')
      }
      if (!record) return false
      const completed = await completePersonalWidgetTask({
        action,
        actorUserId,
        api,
        queryClient,
        taskQueryKey: planner.personalTaskQueryKey,
        taskRecord: record,
        workspaceId,
      })
      if (completed && planner.isActivePersonalWorkspace)
        void planner.refreshActive()
      return completed
    },
    [queryClient],
  )

  const consumePendingCompletedTasks =
    useCallback(async (): Promise<NativeCompletionSyncResult> => {
      if (completionSyncPromiseRef.current) {
        return completionSyncPromiseRef.current
      }

      const planner = plannerRef.current

      if (planner.isLoading || !isAndroidPlannerWidgetRuntime()) {
        return {
          didCompleteTask: false,
          hasPendingCompletions: false,
        }
      }

      completionSyncPromiseRef.current = (async () => {
        const writeEpoch = planner.personalApi?.writeEpoch ?? '0'
        const pendingTasks =
          await readPendingNativePlannerWidgetCompletedTasks(writeEpoch)
        const actions = new Map(
          pendingTasks.map((entry) =>
            typeof entry === 'string'
              ? ([entry, undefined] as const)
              : ([entry.taskId, entry.action] as const),
          ),
        )
        const taskIds = [...actions.keys()]
        const acknowledgedTaskIds: string[] = []
        let didCompleteTask = false

        const isCurrent = () => {
          const current = plannerRef.current
          return (
            planner.personalWorkspaceId &&
            current.personalWorkspaceId === planner.personalWorkspaceId &&
            current.actorUserId === planner.actorUserId &&
            (current.personalApi?.writeEpoch ?? '0') === writeEpoch &&
            readWorkspaceWriteEpoch(planner.personalWorkspaceId) === writeEpoch
          )
        }
        for (const taskId of taskIds) {
          if (!isCurrent()) {
            // A bridge response or a previous command can finish after restore.
            // Never hand the old IDs to a newly created client or acknowledge
            // IDs that may now belong to a newer native queue generation.
            return { didCompleteTask, hasPendingCompletions: false }
          }
          const completionKey = JSON.stringify([
            planner.actorUserId,
            planner.personalWorkspaceId,
            writeEpoch,
            taskId,
          ])
          if (deferredCompletedTaskIdsRef.current.has(completionKey)) {
            continue
          }

          const didUpdateTask = await completeWidgetTask(
            taskId,
            planner,
            actions.get(taskId),
          )

          if (!isCurrent())
            return { didCompleteTask, hasPendingCompletions: false }

          if (didUpdateTask) {
            didCompleteTask = true
            acknowledgedTaskIds.push(taskId)
            deferredCompletedTaskIdsRef.current.delete(completionKey)
          } else {
            deferredCompletedTaskIdsRef.current.add(completionKey)
          }
        }

        if (acknowledgedTaskIds.length > 0) {
          await ackPendingNativePlannerWidgetCompletedTasks(
            acknowledgedTaskIds,
            writeEpoch,
          )
          recordClientEvent('widget_completion_acknowledged', {
            count: acknowledgedTaskIds.length,
            pendingCount: taskIds.length,
          })
        }

        return {
          didCompleteTask,
          hasPendingCompletions: acknowledgedTaskIds.length < taskIds.length,
        }
      })().finally(() => {
        completionSyncPromiseRef.current = null
      })

      return completionSyncPromiseRef.current
    }, [completeWidgetTask])

  const syncFromNativeWidget = useCallback(() => {
    if (!isAndroidPlannerWidgetRuntime()) {
      return
    }

    void consumePendingCompletedTasks()
      .then(({ didCompleteTask, hasPendingCompletions }) => {
        if (!didCompleteTask && !hasPendingCompletions) {
          syncSnapshot()
        }
      })
      .catch((error) => {
        console.warn('Failed to sync Android planner widget.', error)
      })
  }, [consumePendingCompletedTasks, syncSnapshot])

  const consumePendingRoute = useCallback(() => {
    if (!isAndroidPlannerWidgetRuntime()) {
      return
    }

    void consumePendingNativePlannerWidgetRoute()
      .then((path) => {
        if (path) {
          void navigate(path)
        }
      })
      .catch((error) => {
        console.warn('Failed to open planner widget route.', error)
      })
  }, [navigate])

  useEffect(() => {
    syncFromNativeWidget()
  }, [
    cleaningQuery.data,
    isSupplementalDataLoading,
    isWidgetLoading,
    selfCareQuery.data,
    syncFromNativeWidget,
    widgetSpheres,
    widgetTasks,
  ])

  useEffect(() => {
    consumePendingRoute()
  }, [consumePendingRoute])

  useEffect(() => {
    if (!isAndroidPlannerWidgetRuntime()) {
      return
    }

    if (shouldDisableNativeBackgroundSync) {
      void disableNativePlannerWidgetBackgroundSync().catch((error) => {
        console.warn('Failed to disable Android widget background sync.', error)
      })
      return
    }

    if (widgetApiBaseUrl && personalWorkspaceId) {
      void configureNativePlannerWidgetBackgroundSync({
        apiBaseUrl: widgetApiBaseUrl,
        writeEpoch: personalApi?.writeEpoch ?? '0',
        timeZone: widgetTimeZone,
        workspaceId: personalWorkspaceId,
      }).catch((error) => {
        console.warn(
          'Failed to configure Android widget background sync.',
          error,
        )
      })
    }
  }, [
    personalWorkspaceId,
    personalApi?.writeEpoch,
    shouldDisableNativeBackgroundSync,
    widgetApiBaseUrl,
    widgetTimeZone,
  ])

  useEffect(() => {
    if (previousSessionVersionRef.current === sessionVersion) {
      return
    }

    previousSessionVersionRef.current = sessionVersion
    deferredCompletedTaskIdsRef.current.clear()
    syncFromNativeWidget()
  }, [sessionVersion, syncFromNativeWidget])

  useEffect(() => {
    if (!isAndroidPlannerWidgetRuntime()) {
      return
    }

    if (wasSyncingRef.current && !isAnyWidgetDataSyncing) {
      syncFromNativeWidget()
    }

    wasSyncingRef.current = isAnyWidgetDataSyncing
  }, [isAnyWidgetDataSyncing, syncFromNativeWidget])

  useEffect(() => {
    if (!isAndroidPlannerWidgetRuntime()) {
      return
    }

    let timeoutId: number | undefined

    function scheduleNextDaySync() {
      const now = new Date()
      const nextDay = new Date(now)

      nextDay.setHours(24, 0, 5, 0)

      timeoutId = window.setTimeout(
        () => {
          void refreshWidgetData()
          scheduleNextDaySync()
        },
        Math.max(1_000, nextDay.getTime() - now.getTime()),
      )
    }

    scheduleNextDaySync()

    return () => {
      if (timeoutId !== undefined) {
        window.clearTimeout(timeoutId)
      }
    }
  }, [refreshWidgetData])

  useEffect(() => {
    if (!isAndroidPlannerWidgetRuntime()) {
      return
    }

    let isDisposed = false
    function retryPending() {
      deferredCompletedTaskIdsRef.current.clear()
      syncFromNativeWidget()
    }
    window.addEventListener('online', retryPending)
    const listenerHandlePromise = addNativePlannerWidgetResumeListener(() => {
      if (isDisposed) {
        return
      }

      consumePendingRoute()
      void refreshWidgetData()
      retryPending()
    })

    return () => {
      isDisposed = true
      window.removeEventListener('online', retryPending)
      void listenerHandlePromise
        .then((handle) => {
          void handle.remove()
        })
        .catch((error) => {
          console.warn('Failed to remove planner widget listener.', error)
        })
    }
  }, [consumePendingRoute, refreshWidgetData, syncFromNativeWidget])

  return null
}

async function loadPersonalWidgetTaskRecords(
  api: PlannerApiClient | null,
  workspaceId: string | undefined,
  date: string,
): Promise<TaskRecord[]> {
  if (!api || !workspaceId) {
    return []
  }

  try {
    const response = await api.getTaskReadModel({
      activeLimit: 500,
      dateFrom: date,
      dateTo: date,
      historyLimit: 0,
      rangeLimit: 250,
    })
    const records = response.items
    await replaceCachedTaskRecords(workspaceId, records)

    return records
  } catch (error) {
    const cachedRecords = await loadCachedTaskRecords(workspaceId)

    if (cachedRecords.length > 0) {
      return cachedRecords
    }

    throw error
  }
}

async function loadPersonalWidgetSphereRecords(
  api: PlannerApiClient | null,
  workspaceId: string | undefined,
): Promise<Sphere[]> {
  if (!api || !workspaceId) {
    return []
  }

  try {
    const records = await api.listLifeSpheres()
    await replaceCachedLifeSphereRecords(workspaceId, records)

    return records
  } catch (error) {
    const cachedRecords = await loadCachedLifeSphereRecords(workspaceId)

    if (cachedRecords.length > 0) {
      return cachedRecords
    }

    throw error
  }
}

async function loadPersonalWidgetSelfCareDashboard(
  api: SelfCareSyncClient | null,
  date: string,
  signal: AbortSignal,
): Promise<SelfCareDashboardResponse> {
  if (!api) {
    throw new Error('Self-care API is not ready for the Android widget.')
  }

  return api.getDashboard(date, signal)
}

async function loadPersonalWidgetCleaningToday(
  api: CleaningApiClient | null,
  [, workspaceId, actorUserId, , date]: NativeWidgetCleaningQueryKey,
  signal: AbortSignal,
): Promise<CleaningTodayResponse> {
  if (!api) {
    throw new Error('Cleaning API is not ready for the Android widget.')
  }

  const day = await fetchCleaningToday({
    actorUserId,
    api,
    date,
    signal,
    workspaceId,
  })
  return day.data
}

async function completePersonalWidgetTask({
  action,
  actorUserId,
  api,
  queryClient,
  taskQueryKey,
  taskRecord,
  workspaceId,
}: {
  action: NativeCompletionAction | undefined
  actorUserId: string
  api: PlannerApiClient | null
  queryClient: ReturnType<typeof useQueryClient>
  taskQueryKey: NativeWidgetTaskQueryKey
  taskRecord: TaskRecord
  workspaceId: string
}): Promise<boolean> {
  const epoch = api?.writeEpoch ?? '0'
  let nextTask: TaskRecord
  try {
    if (!api) throw new PlannerApiUnavailableError()
    nextTask = await api.setTaskStatus(taskRecord.id, {
      ...action,
      expectedVersion: action?.expectedVersion ?? taskRecord.version,
      status: 'done',
    })
  } catch (error) {
    if (
      error instanceof PlannerApiError &&
      error.code === 'task_version_conflict' &&
      readWorkspaceWriteEpoch(workspaceId) === epoch
    ) {
      const queued = await enqueuePlannerOfflineMutation(
        {
          ...action,
          actorUserId,
          workspaceId,
          taskId: taskRecord.id,
          type: 'task.status.update',
          statusValue: 'done',
          expectedVersion: action?.expectedVersion ?? taskRecord.version,
        },
        { widgetConflictVersion: taskRecord.version },
      )
      return Boolean(queued)
    }
    if (
      !shouldKeepOptimisticMutation(error) ||
      readWorkspaceWriteEpoch(workspaceId) !== epoch
    )
      return false
    // Commit the cached status and the outbox entry together before telling
    // Android to forget the tap. Either one on its own can lose a completion.
    const optimisticTask = createOptimisticTaskStatusRecord(
      taskRecord,
      'done',
      undefined,
      action?.completion.instantUtc,
    )
    const queued = await enqueuePlannerOfflineMutation(
      {
        ...action,
        actorUserId,
        expectedVersion: action?.expectedVersion ?? taskRecord.version,
        statusValue: 'done',
        taskId: taskRecord.id,
        type: 'task.status.update',
        workspaceId,
      },
      { optimisticTask },
    )
    if (!queued) return false
    recordClientEvent(
      'widget_completion_queued',
      { reason: 'offline_or_auth_deferred' },
      { level: 'warn' },
    )
    queryClient.setQueryData<TaskRecord[]>(taskQueryKey, (current = []) =>
      replaceTaskRecord(current, optimisticTask),
    )
    return true
  }
  if (readWorkspaceWriteEpoch(workspaceId) !== epoch) return false
  queryClient.setQueryData<TaskRecord[]>(taskQueryKey, (current = []) =>
    replaceTaskRecord(current, nextTask),
  )
  await upsertCachedTaskRecord(workspaceId, nextTask)
  return true
}
