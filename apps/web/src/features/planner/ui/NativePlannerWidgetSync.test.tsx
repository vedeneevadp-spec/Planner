import type { TaskRecord } from '@planner/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Task } from '@/entities/task'
import { rememberWorkspaceWriteEpoch } from '@/shared/lib/api-client'

import type { readPendingNativePlannerWidgetCompletedTasks } from '../lib/native-planner-widget'
import type * as PlannerApi from '../lib/planner-api'
import { PlannerApiUnavailableError } from '../model/planner-error-policy'
import { NativePlannerWidgetSync } from './NativePlannerWidgetSync'

interface PlannerStub {
  isLoading: boolean
  isSyncing: boolean
  refresh: () => Promise<void>
  setTaskStatus: (taskId: string, status: 'done') => Promise<boolean>
  spheres: []
  tasks: Task[]
}

interface SessionAuthStub {
  lifecycleStatus:
    'authenticated' | 'deferred' | 'disabled' | 'restoring' | 'signed_out'
  sessionVersion: number
}

interface PlannerSessionStub {
  actorUserId: string
  workspace: {
    id: string
    kind: 'personal' | 'shared'
  }
  workspaceId: string
  workspaces: Array<{
    id: string
    kind: 'personal' | 'shared'
  }>
}

interface WidgetListenerHandle {
  remove: () => Promise<void> | void
}

const mocks = vi.hoisted(() => ({
  ackPendingNativePlannerWidgetCompletedTasks:
    vi.fn<(taskIds: string[], writeEpoch: string) => Promise<void>>(),
  addNativePlannerWidgetResumeListener:
    vi.fn<(listener: () => void) => Promise<WidgetListenerHandle>>(),
  buildNativePlannerWidgetSnapshot:
    vi.fn<
      (
        tasks: Task[],
        spheres: unknown[],
        now?: Date,
        supplementalData?: unknown,
      ) => unknown
    >(),
  completeCleaningTask:
    vi.fn<(taskId: string, input: unknown) => Promise<unknown>>(),
  queueCleaningTaskCompletion:
    vi.fn<
      (input: Record<string, unknown>) => Promise<Record<string, unknown>>
    >(),
  consumePendingNativePlannerWidgetRoute: vi.fn<() => Promise<string | null>>(),
  configureNativePlannerWidgetBackgroundSync:
    vi.fn<(input: Record<string, string>) => Promise<void>>(),
  disableNativePlannerWidgetBackgroundSync: vi.fn<() => Promise<void>>(),
  isAndroidPlannerWidgetRuntime: vi.fn<() => boolean>(),
  persistNativePlannerWidgetSnapshot:
    vi.fn<(snapshot: unknown) => Promise<void>>(),
  readPendingNativePlannerWidgetCompletedTasks:
    vi.fn<typeof readPendingNativePlannerWidgetCompletedTasks>(),
  createPlannerApiClient: vi.fn<() => unknown>(),
  createCleaningApiClient: vi.fn<() => unknown>(),
  createSelfCareSyncClient: vi.fn<() => unknown>(),
  enqueuePlannerOfflineMutation:
    vi.fn<(input: unknown, options: unknown) => Promise<unknown>>(),
  loadCachedLifeSphereRecords: vi.fn<(workspaceId: string) => Promise<[]>>(),
  loadCachedTaskRecords: vi.fn<(workspaceId: string) => Promise<[]>>(),
  replaceCachedLifeSphereRecords:
    vi.fn<(workspaceId: string, records: unknown[]) => Promise<void>>(),
  replaceCachedTaskRecords:
    vi.fn<(workspaceId: string, records: unknown[]) => Promise<void>>(),
  upsertCachedTaskRecord:
    vi.fn<(workspaceId: string, record: unknown) => Promise<void>>(),
  usePlanner: vi.fn<() => PlannerStub>(),
  useSessionFeatureReadiness: vi.fn<
    () => {
      apiConfig: {
        accessToken: string
        actorUserId: string
        apiBaseUrl: string
        clientTimeZone: string
        workspaceId: string
      }
      session: PlannerSessionStub
    }
  >(),
  useSessionAuth: vi.fn<() => SessionAuthStub>(),
}))

vi.mock('@/features/cleaning', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  cleaningTodayQueryKey: (
    workspaceId: string,
    actorUserId: string,
    date: string,
  ) => ['cleaning', workspaceId, actorUserId, 'today', date],
  createCleaningApiClient: () => mocks.createCleaningApiClient(),
  queueCleaningTaskCompletion: (input: Record<string, unknown>) =>
    mocks.queueCleaningTaskCompletion(input),
}))

vi.mock('@/features/self-care', () => ({
  createSelfCareQueryOwnerId: (workspaceId: string, actorUserId: string) =>
    JSON.stringify([workspaceId, actorUserId]),
  createSelfCareSyncClient: () => mocks.createSelfCareSyncClient(),
  selfCareDashboardQueryKey: (ownerId: string, date: string) => [
    'self-care',
    ownerId,
    'dashboard',
    date,
  ],
}))

vi.mock('@/features/session', () => ({
  useSessionFeatureReadiness: () => mocks.useSessionFeatureReadiness(),
  useSessionAuth: () => mocks.useSessionAuth(),
}))

vi.mock('../lib/planner-api', async (importOriginal) => ({
  ...(await importOriginal<typeof PlannerApi>()),
  createPlannerApiClient: () => mocks.createPlannerApiClient(),
}))

vi.mock('../lib/offline-planner-store', () => ({
  enqueuePlannerOfflineMutation: (input: unknown, options: unknown) =>
    mocks.enqueuePlannerOfflineMutation(input, options),
  isPlannerOfflineStorageAvailable: () => true,
  loadCachedLifeSphereRecords: (workspaceId: string) =>
    mocks.loadCachedLifeSphereRecords(workspaceId),
  loadCachedTaskRecords: (workspaceId: string) =>
    mocks.loadCachedTaskRecords(workspaceId),
  replaceCachedLifeSphereRecords: (workspaceId: string, records: unknown[]) =>
    mocks.replaceCachedLifeSphereRecords(workspaceId, records),
  replaceCachedTaskRecords: (workspaceId: string, records: unknown[]) =>
    mocks.replaceCachedTaskRecords(workspaceId, records),
  upsertCachedTaskRecord: (workspaceId: string, record: unknown) =>
    mocks.upsertCachedTaskRecord(workspaceId, record),
}))

vi.mock('../lib/usePlanner', () => ({
  usePlanner: () => mocks.usePlanner(),
}))

vi.mock('../lib/native-planner-widget', () => ({
  ackPendingNativePlannerWidgetCompletedTasks: (
    taskIds: string[],
    writeEpoch: string,
  ): Promise<void> =>
    mocks.ackPendingNativePlannerWidgetCompletedTasks(taskIds, writeEpoch),
  addNativePlannerWidgetResumeListener: (listener: () => void) =>
    mocks.addNativePlannerWidgetResumeListener(listener),
  buildNativePlannerWidgetSnapshot: (
    tasks: Task[],
    spheres: unknown[],
    now?: Date,
    supplementalData?: unknown,
  ) =>
    mocks.buildNativePlannerWidgetSnapshot(
      tasks,
      spheres,
      now,
      supplementalData,
    ),
  configureNativePlannerWidgetBackgroundSync: (input: Record<string, string>) =>
    mocks.configureNativePlannerWidgetBackgroundSync(input),
  consumePendingNativePlannerWidgetRoute: () =>
    mocks.consumePendingNativePlannerWidgetRoute(),
  disableNativePlannerWidgetBackgroundSync: () =>
    mocks.disableNativePlannerWidgetBackgroundSync(),
  getNativePlannerWidgetCleaningTaskId: (taskId: string) =>
    taskId.startsWith('cleaning:') ? taskId.slice('cleaning:'.length) : null,
  isAndroidPlannerWidgetRuntime: () => mocks.isAndroidPlannerWidgetRuntime(),
  persistNativePlannerWidgetSnapshot: (snapshot: unknown) =>
    mocks.persistNativePlannerWidgetSnapshot(snapshot),
  readPendingNativePlannerWidgetCompletedTasks: () =>
    mocks.readPendingNativePlannerWidgetCompletedTasks(),
}))

const baseTask: Task = {
  assigneeDisplayName: null,
  assigneeUserId: null,
  authorDisplayName: null,
  authorUserId: null,
  completedAt: null,
  createdAt: '2026-05-09T09:00:00.000Z',
  dueDate: null,
  icon: '',
  id: 'task-1',
  importance: 'not_important',
  necessity: 'desired',
  note: '',
  plannedDate: '2026-05-09',
  plannedEndTime: null,
  plannedStartTime: null,
  project: '',
  projectId: null,
  remindBeforeStart: undefined,
  requiresConfirmation: false,
  resource: null,
  sphereId: null,
  status: 'todo',
  title: 'Widget task',
  urgency: 'not_urgent',
}

describe('NativePlannerWidgetSync', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    mocks.ackPendingNativePlannerWidgetCompletedTasks.mockResolvedValue(
      undefined,
    )
    mocks.addNativePlannerWidgetResumeListener.mockResolvedValue({
      remove: vi.fn(),
    })
    mocks.buildNativePlannerWidgetSnapshot.mockReturnValue({
      dateKey: '2026-05-09',
      doneTodayCount: 0,
      generatedAt: '2026-05-09T09:00:00.000Z',
      hiddenCleaningTaskCount: 0,
      hiddenSelfCareTaskCount: 0,
      hiddenTaskCount: 0,
      overdueCount: 0,
      tasks: [],
      todayCount: 0,
      version: 5,
    })
    mocks.consumePendingNativePlannerWidgetRoute.mockResolvedValue(null)
    mocks.configureNativePlannerWidgetBackgroundSync.mockResolvedValue(
      undefined,
    )
    mocks.disableNativePlannerWidgetBackgroundSync.mockResolvedValue(undefined)
    mocks.isAndroidPlannerWidgetRuntime.mockReturnValue(true)
    mocks.persistNativePlannerWidgetSnapshot.mockResolvedValue(undefined)
    mocks.readPendingNativePlannerWidgetCompletedTasks.mockResolvedValue([])
    mocks.createPlannerApiClient.mockReturnValue({
      getTaskReadModel: vi.fn().mockResolvedValue({ items: [] }),
      listLifeSpheres: vi.fn().mockResolvedValue([]),
      setTaskStatus: vi.fn(),
    })
    mocks.completeCleaningTask.mockResolvedValue({})
    mocks.queueCleaningTaskCompletion.mockImplementation((input) =>
      Promise.resolve({
        operationId: '0198a620-1d00-7000-8000-000000000001',
        queued: true,
        today: input.today,
      }),
    )
    mocks.createCleaningApiClient.mockReturnValue({
      completeTask: mocks.completeCleaningTask,
      getToday: vi.fn().mockResolvedValue({ generalItems: [], items: [] }),
    })
    mocks.createSelfCareSyncClient.mockReturnValue({
      getDashboard: vi.fn().mockResolvedValue({
        flexibleGoals: [],
        overdueItems: [],
        todayItems: [],
      }),
    })
    mocks.enqueuePlannerOfflineMutation.mockResolvedValue(null)
    mocks.loadCachedLifeSphereRecords.mockResolvedValue([])
    mocks.loadCachedTaskRecords.mockResolvedValue([])
    mocks.replaceCachedLifeSphereRecords.mockResolvedValue(undefined)
    mocks.replaceCachedTaskRecords.mockResolvedValue(undefined)
    mocks.upsertCachedTaskRecord.mockResolvedValue(undefined)
    mocks.useSessionFeatureReadiness.mockReturnValue(
      createSessionFeatureReadinessStub(createSessionStub('personal')),
    )
    mocks.useSessionAuth.mockReturnValue({
      lifecycleStatus: 'authenticated',
      sessionVersion: 1,
    })
  })

  afterEach(() => {
    cleanup()
  })

  it('configures native background sync for the personal workspace', async () => {
    mocks.usePlanner.mockReturnValue(createPlannerStub())

    renderSync()

    await waitFor(() => {
      expect(
        mocks.configureNativePlannerWidgetBackgroundSync,
      ).toHaveBeenCalledWith({
        apiBaseUrl: 'http://localhost:3000',
        writeEpoch: '0',
        timeZone: 'Europe/Astrakhan',
        workspaceId: 'personal-workspace',
      })
    })
  })

  it('does not reconfigure background sync during a shared-workspace auth refresh', async () => {
    mocks.usePlanner.mockReturnValue(createPlannerStub())
    mocks.useSessionFeatureReadiness.mockReturnValue(
      createSessionFeatureReadinessStub(createSessionStub('shared')),
    )

    const { rerenderSync } = renderSync()

    await waitFor(() => {
      expect(
        mocks.configureNativePlannerWidgetBackgroundSync,
      ).toHaveBeenCalledTimes(1)
    })

    const refreshedReadiness = createSessionFeatureReadinessStub(
      createSessionStub('shared'),
    )
    refreshedReadiness.apiConfig.accessToken = 'refreshed-access-token'
    mocks.useSessionFeatureReadiness.mockReturnValue(refreshedReadiness)
    mocks.useSessionAuth.mockReturnValue({
      lifecycleStatus: 'restoring',
      sessionVersion: 2,
    })

    rerenderSync()

    expect(
      mocks.configureNativePlannerWidgetBackgroundSync,
    ).toHaveBeenCalledTimes(1)
  })

  it('disables background sync on sign-out even if stale config remains', async () => {
    mocks.usePlanner.mockReturnValue(createPlannerStub())
    mocks.useSessionAuth.mockReturnValue({
      lifecycleStatus: 'signed_out',
      sessionVersion: 2,
    })

    renderSync()

    await waitFor(() => {
      expect(mocks.disableNativePlannerWidgetBackgroundSync).toHaveBeenCalled()
    })
    expect(
      mocks.configureNativePlannerWidgetBackgroundSync,
    ).not.toHaveBeenCalled()
  })

  it('refetches planner, self-care, and cleaning data when the app resumes', async () => {
    const refresh = vi.fn().mockResolvedValue(undefined)
    const getToday = vi.fn().mockResolvedValue({ generalItems: [], items: [] })
    const getDashboard = vi.fn().mockResolvedValue({
      flexibleGoals: [],
      overdueItems: [],
      todayItems: [],
    })

    mocks.usePlanner.mockReturnValue(createPlannerStub({ refresh }))
    mocks.createCleaningApiClient.mockReturnValue({
      completeTask: mocks.completeCleaningTask,
      getToday,
    })
    mocks.createSelfCareSyncClient.mockReturnValue({ getDashboard })

    renderSync()

    await waitFor(() => {
      expect(mocks.addNativePlannerWidgetResumeListener).toHaveBeenCalled()
      expect(getToday).toHaveBeenCalled()
      expect(getDashboard).toHaveBeenCalled()
    })
    refresh.mockClear()
    getToday.mockClear()
    getDashboard.mockClear()

    const resumeListener =
      mocks.addNativePlannerWidgetResumeListener.mock.calls[0]?.[0]

    if (!resumeListener) {
      throw new Error('Expected Android widget resume listener.')
    }

    resumeListener()

    await waitFor(() => {
      expect(refresh).toHaveBeenCalledTimes(1)
      expect(getToday).toHaveBeenCalledTimes(1)
      expect(getDashboard).toHaveBeenCalledTimes(1)
    })
  })

  it('acknowledges widget completions after a successful task update', async () => {
    const setTaskStatus = vi.fn().mockResolvedValue(true)

    mocks.readPendingNativePlannerWidgetCompletedTasks.mockResolvedValue([
      'task-1',
    ])
    mocks.usePlanner.mockReturnValue(createPlannerStub({ setTaskStatus }))

    renderSync()

    await waitFor(() => {
      expect(setTaskStatus).toHaveBeenCalledWith('task-1', 'done')
    })
    await waitFor(() => {
      expect(
        mocks.ackPendingNativePlannerWidgetCompletedTasks,
      ).toHaveBeenCalledWith(['task-1'], '0')
    })
  })

  it('drops a delayed bridge response when restore changes the generation', async () => {
    let release!: (ids: string[]) => void
    const pending = new Promise<string[]>((resolve) => {
      release = resolve
    })
    mocks.readPendingNativePlannerWidgetCompletedTasks.mockReturnValueOnce(
      pending,
    )
    const setTaskStatus = vi.fn().mockResolvedValue(true)
    mocks.usePlanner.mockReturnValue(createPlannerStub({ setTaskStatus }))
    renderSync()
    await waitFor(() =>
      expect(
        mocks.readPendingNativePlannerWidgetCompletedTasks,
      ).toHaveBeenCalled(),
    )
    const workspaceId = mocks.useSessionFeatureReadiness().session.workspaceId
    await act(async () => {
      rememberWorkspaceWriteEpoch(
        new Response('{}', {
          headers: { 'x-workspace-id': workspaceId, 'x-workspace-epoch': '1' },
        }),
      )
      release(['task-1'])
      await pending
    })
    expect(setTaskStatus).not.toHaveBeenCalled()
    expect(
      mocks.ackPendingNativePlannerWidgetCompletedTasks,
    ).not.toHaveBeenCalled()
  })

  it('stops between native completions if restore finishes during the first write', async () => {
    let release!: (result: boolean) => void
    const pending = new Promise<boolean>((resolve) => {
      release = resolve
    })
    const setTaskStatus = vi
      .fn()
      .mockReturnValueOnce(pending)
      .mockResolvedValue(true)
    mocks.usePlanner.mockReturnValue(
      createPlannerStub({
        setTaskStatus,
        tasks: [baseTask, { ...baseTask, id: 'task-2' }],
      }),
    )
    mocks.readPendingNativePlannerWidgetCompletedTasks.mockResolvedValue([
      'task-1',
      'task-2',
    ])
    renderSync()
    await waitFor(() => expect(setTaskStatus).toHaveBeenCalledTimes(1))
    const workspaceId = mocks.useSessionFeatureReadiness().session.workspaceId
    await act(async () => {
      rememberWorkspaceWriteEpoch(
        new Response('{}', {
          headers: { 'x-workspace-id': workspaceId, 'x-workspace-epoch': '1' },
        }),
      )
      release(true)
      await pending
    })
    expect(setTaskStatus).toHaveBeenCalledTimes(1)
    expect(
      mocks.ackPendingNativePlannerWidgetCompletedTasks,
    ).not.toHaveBeenCalled()
  })

  it('does not defer a fresh native command because the same task failed before restore', async () => {
    const setTaskStatus = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true)
    mocks.usePlanner.mockReturnValue(createPlannerStub({ setTaskStatus }))
    mocks.readPendingNativePlannerWidgetCompletedTasks.mockResolvedValue([
      'task-1',
    ])
    const rendered = renderSync()
    await waitFor(() => expect(setTaskStatus).toHaveBeenCalledTimes(1))
    const readiness = mocks.useSessionFeatureReadiness()
    const oldApi = mocks.createPlannerApiClient() as Record<string, unknown>
    act(() => {
      rememberWorkspaceWriteEpoch(
        new Response('{}', {
          headers: {
            'x-workspace-id': readiness.session.workspaceId,
            'x-workspace-epoch': '1',
          },
        }),
      )
      mocks.createPlannerApiClient.mockReturnValue({
        ...oldApi,
        writeEpoch: '1',
      })
      mocks.useSessionFeatureReadiness.mockReturnValue({
        ...readiness,
        apiConfig: { ...readiness.apiConfig },
      })
      mocks.usePlanner.mockReturnValue(
        createPlannerStub({ setTaskStatus, tasks: [baseTask] }),
      )
      rendered.rerenderSync()
    })
    await waitFor(() => expect(setTaskStatus).toHaveBeenCalledTimes(2))
    await waitFor(() =>
      expect(
        mocks.ackPendingNativePlannerWidgetCompletedTasks,
      ).toHaveBeenCalledWith(['task-1'], '1'),
    )
  })

  it('keeps failed widget completions pending and does not overwrite the widget snapshot', async () => {
    const setTaskStatus = vi.fn().mockResolvedValue(false)

    mocks.readPendingNativePlannerWidgetCompletedTasks.mockResolvedValue([
      'task-1',
    ])
    mocks.usePlanner.mockReturnValue(createPlannerStub({ setTaskStatus }))

    renderSync()

    await waitFor(() => {
      expect(setTaskStatus).toHaveBeenCalledWith('task-1', 'done')
    })
    await Promise.resolve()

    expect(
      mocks.ackPendingNativePlannerWidgetCompletedTasks,
    ).not.toHaveBeenCalled()
    expect(mocks.persistNativePlannerWidgetSnapshot).not.toHaveBeenCalled()
  })

  it.each(['fresh', 'offline', 'stale', 'returned-again'])(
    'проверяет более свежее нажатие виджета при завершённой задаче в кэше (%s)',
    async (mode) => {
      const task = {
        ...createTaskRecord({ id: baseTask.id, title: baseTask.title }),
        version: 3,
      }
      const action = {
        expectedVersion: 3,
        mutationId: '01922222-2222-7222-8222-222222222222',
        completion: { instantUtc: '2026-12-25T20:57:00.000Z', timeZone: 'UTC' },
      }
      const getTask =
        mode === 'offline'
          ? vi.fn().mockRejectedValue(new PlannerApiUnavailableError())
          : vi
              .fn()
              .mockResolvedValue(
                mode === 'stale'
                  ? { ...task, status: 'done', version: 2 }
                  : { ...task, version: mode === 'returned-again' ? 5 : 3 },
              )
      const setTaskStatus = vi
        .fn()
        .mockResolvedValue({ ...task, status: 'done', version: 4 })
      const setActive = vi.fn()
      mocks.createPlannerApiClient.mockReturnValue({ getTask, setTaskStatus })
      mocks.usePlanner.mockReturnValue(
        createPlannerStub({
          tasks: [{ ...baseTask, status: 'done', version: 2 }],
          setTaskStatus: setActive,
        }),
      )
      mocks.readPendingNativePlannerWidgetCompletedTasks.mockResolvedValue([
        { taskId: task.id, action },
      ])
      mocks.enqueuePlannerOfflineMutation.mockResolvedValue({ id: 'queued' })
      renderSync()
      await waitFor(() => expect(getTask).toHaveBeenCalledWith(task.id))
      const ack = mocks.ackPendingNativePlannerWidgetCompletedTasks
      if (mode === 'fresh' || mode === 'returned-again') {
        await waitFor(() => expect(ack).toHaveBeenCalledWith([task.id], '0'))
      } else {
        expect(ack).not.toHaveBeenCalled()
      }
      expect(setActive).not.toHaveBeenCalled()
      if (mode === 'fresh') {
        expect(setTaskStatus).toHaveBeenCalledExactlyOnceWith(task.id, {
          ...action,
          status: 'done',
        })
      } else expect(setTaskStatus).not.toHaveBeenCalled()
      if (mode === 'returned-again') {
        expect(mocks.enqueuePlannerOfflineMutation).toHaveBeenCalledWith(
          expect.objectContaining({ expectedVersion: 3, taskId: task.id }),
          { widgetConflictVersion: 5 },
        )
      }
    },
  )

  it('acknowledges pending ids that are already completed locally', async () => {
    const setTaskStatus = vi.fn()

    mocks.readPendingNativePlannerWidgetCompletedTasks.mockResolvedValue([
      'task-1',
    ])
    mocks.usePlanner.mockReturnValue(
      createPlannerStub({
        setTaskStatus,
        tasks: [{ ...baseTask, status: 'done' }],
      }),
    )

    renderSync()

    await waitFor(() => {
      expect(
        mocks.ackPendingNativePlannerWidgetCompletedTasks,
      ).toHaveBeenCalledWith(['task-1'], '0')
    })
    expect(setTaskStatus).not.toHaveBeenCalled()
  })

  it.each([1, undefined])(
    'не перезаписывает возврат задачи в личном пространстве из общего, версия %s',
    async (expectedVersion) => {
      const task = {
        ...createTaskRecord({ id: 'new-task', title: 'Показания' }),
        version: 3,
      }
      const setTaskStatus = vi.fn()
      mocks.createPlannerApiClient.mockReturnValue({
        getTaskReadModel: vi.fn().mockResolvedValue({ items: [task] }),
        listLifeSpheres: vi.fn().mockResolvedValue([]),
        setTaskStatus,
      })
      mocks.useSessionFeatureReadiness.mockReturnValue(
        createSessionFeatureReadinessStub(createSessionStub('shared')),
      )
      mocks.usePlanner.mockReturnValue(createPlannerStub())
      mocks.enqueuePlannerOfflineMutation.mockResolvedValue({ id: 'queued' })
      mocks.readPendingNativePlannerWidgetCompletedTasks.mockResolvedValue([
        {
          taskId: task.id,
          action: {
            ...(expectedVersion ? { expectedVersion } : {}),
            mutationId: '01922222-2222-7222-8222-222222222222',
            completion: {
              instantUtc: '2026-12-25T20:57:00.000Z',
              timeZone: 'UTC',
            },
          },
        },
      ])
      renderSync()
      await waitFor(() =>
        expect(
          mocks.ackPendingNativePlannerWidgetCompletedTasks,
        ).toHaveBeenCalledWith([task.id], '0'),
      )
      expect(mocks.enqueuePlannerOfflineMutation).toHaveBeenCalledWith(
        expect.objectContaining({
          taskId: task.id,
          statusValue: 'done',
          expectedVersion: expectedVersion ?? task.version,
        }),
        { widgetConflictVersion: 3 },
      )
      expect(setTaskStatus).not.toHaveBeenCalled()
    },
  )

  it.each([true, false])(
    'запрашивает отсутствующую в кэше задачу и подтверждает только сохранённое действие, сеть %s',
    async (online) => {
      const task = createTaskRecord({ id: 'new-task', title: 'Показания' })
      const getTask = online
        ? vi.fn().mockResolvedValue(task)
        : vi.fn().mockRejectedValue(new PlannerApiUnavailableError())
      const setTaskStatus = vi
        .fn()
        .mockResolvedValue({ ...task, status: 'done', version: 2 })
      mocks.createPlannerApiClient.mockReturnValue({ getTask, setTaskStatus })
      mocks.usePlanner.mockReturnValue(createPlannerStub({ tasks: [] }))
      mocks.readPendingNativePlannerWidgetCompletedTasks.mockResolvedValue([
        task.id,
      ])
      renderSync()
      await waitFor(() => expect(getTask).toHaveBeenCalledWith(task.id))
      if (online) {
        await waitFor(() =>
          expect(
            mocks.ackPendingNativePlannerWidgetCompletedTasks,
          ).toHaveBeenCalledWith([task.id], '0'),
        )
        expect(setTaskStatus).toHaveBeenCalledWith(task.id, {
          expectedVersion: 1,
          status: 'done',
        })
      } else {
        expect(setTaskStatus).not.toHaveBeenCalled()
        expect(
          mocks.ackPendingNativePlannerWidgetCompletedTasks,
        ).not.toHaveBeenCalled()
      }
    },
  )

  it('builds the widget from personal workspace tasks when a shared workspace is open', async () => {
    const personalTask = createTaskRecord({
      id: 'personal-task',
      title: 'Personal task',
      workspaceId: 'personal-workspace',
    })
    const getTaskReadModel = vi.fn().mockResolvedValue({
      items: [personalTask],
    })
    const listLifeSpheres = vi.fn().mockResolvedValue([])

    mocks.createPlannerApiClient.mockReturnValue({
      getTaskReadModel,
      listLifeSpheres,
      setTaskStatus: vi.fn(),
    })
    mocks.useSessionFeatureReadiness.mockReturnValue(
      createSessionFeatureReadinessStub(createSessionStub('shared')),
    )
    mocks.usePlanner.mockReturnValue(
      createPlannerStub({
        tasks: [{ ...baseTask, id: 'shared-task', title: 'Shared task' }],
      }),
    )

    renderSync()

    await waitFor(() => {
      expect(mocks.buildNativePlannerWidgetSnapshot).toHaveBeenCalled()
    })
    const buildCall = mocks.buildNativePlannerWidgetSnapshot.mock.calls.at(-1)
    const supplementalData = buildCall?.[3]

    expect(buildCall?.[0][0]?.id).toBe('personal-task')
    expect(buildCall?.[1]).toEqual([])
    expect(buildCall?.[2]).toBeUndefined()
    expect(isRecord(supplementalData)).toBe(true)

    if (!isRecord(supplementalData)) {
      throw new Error('Expected widget supplemental data.')
    }

    expect(isRecord(supplementalData.cleaning)).toBe(true)
    expect(isRecord(supplementalData.selfCare)).toBe(true)
  })

  it.each(['online', 'offline', 'unavailable'])(
    'завершение виджета при открытом общем пространстве, режим %s',
    async (mode) => {
      const personalTask = createTaskRecord({
        id: 'personal-task',
        title: 'Personal task',
        workspaceId: 'personal-workspace',
      })
      const completedPersonalTask = {
        ...personalTask,
        completedAt: '2026-05-09T10:00:00.000Z',
        status: 'done' as const,
        updatedAt: '2026-05-09T10:00:00.000Z',
        version: 2,
      }
      const setTaskStatus = vi.fn().mockResolvedValue(completedPersonalTask)
      if (mode !== 'online')
        setTaskStatus.mockRejectedValue(new PlannerApiUnavailableError())
      if (mode === 'offline')
        mocks.enqueuePlannerOfflineMutation.mockResolvedValue({ id: 'stored' })

      mocks.createPlannerApiClient.mockReturnValue({
        getTaskReadModel: vi.fn().mockResolvedValue({
          items: [personalTask],
        }),
        listLifeSpheres: vi.fn().mockResolvedValue([]),
        setTaskStatus,
      })
      const action = {
        mutationId: '01922222-2222-7222-8222-222222222222',
        completion: {
          instantUtc: '2026-12-25T20:57:00.000Z',
          timeZone: 'Europe/Moscow',
        },
      }
      mocks.readPendingNativePlannerWidgetCompletedTasks.mockResolvedValue([
        { taskId: 'personal-task', action },
      ])
      mocks.useSessionFeatureReadiness.mockReturnValue(
        createSessionFeatureReadinessStub(createSessionStub('shared')),
      )
      mocks.usePlanner.mockReturnValue(
        createPlannerStub({
          tasks: [{ ...baseTask, id: 'shared-task', title: 'Shared task' }],
        }),
      )

      renderSync()

      await waitFor(() => {
        expect(setTaskStatus).toHaveBeenCalledWith('personal-task', {
          ...action,
          expectedVersion: 1,
          status: 'done',
        })
      })
      if (mode !== 'online') {
        await waitFor(() =>
          expect(
            mocks.enqueuePlannerOfflineMutation.mock.calls[0],
          ).toMatchObject([
            {
              ...action,
              taskId: 'personal-task',
              expectedVersion: 1,
            },
            {
              optimisticTask: {
                completedAt: action.completion.instantUtc,
                status: 'done',
              },
            },
          ]),
        )
        expect(mocks.upsertCachedTaskRecord).not.toHaveBeenCalled()
      } else expect(mocks.enqueuePlannerOfflineMutation).not.toHaveBeenCalled()
      if (mode === 'unavailable') {
        expect(
          mocks.ackPendingNativePlannerWidgetCompletedTasks,
        ).not.toHaveBeenCalled()
      } else {
        await waitFor(() => {
          expect(
            mocks.ackPendingNativePlannerWidgetCompletedTasks,
          ).toHaveBeenCalledWith(['personal-task'], '0')
        })
      }
    },
  )

  it('completes and acknowledges cleaning tasks queued by the widget', async () => {
    const cleaningApi = {
      completeTask: mocks.completeCleaningTask,
      getToday: vi.fn().mockResolvedValue({
        generalItems: [],
        items: [{ task: { id: 'kitchen' } }],
      }),
    }
    mocks.createCleaningApiClient.mockReturnValue(cleaningApi)
    mocks.readPendingNativePlannerWidgetCompletedTasks.mockResolvedValue([
      'cleaning:kitchen',
    ])
    mocks.usePlanner.mockReturnValue(createPlannerStub())

    renderSync()

    await waitFor(() => {
      expect(mocks.queueCleaningTaskCompletion).toHaveBeenCalled()
    })
    const queuedCompletion =
      mocks.queueCleaningTaskCompletion.mock.calls[0]?.[0]
    expect(queuedCompletion).toMatchObject({
      actorUserId: 'actor-user-1',
      taskId: 'kitchen',
      workspaceId: 'personal-workspace',
    })
    expect(queuedCompletion?.api).toBe(cleaningApi)
    expect(queuedCompletion?.date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(mocks.completeCleaningTask).not.toHaveBeenCalled()
    await waitFor(() => {
      expect(
        mocks.ackPendingNativePlannerWidgetCompletedTasks,
      ).toHaveBeenCalledWith(['cleaning:kitchen'], '0')
    })
  })
})

function renderSync() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  })

  const renderTree = () => (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <NativePlannerWidgetSync />
      </MemoryRouter>
    </QueryClientProvider>
  )
  const rendered = render(renderTree())

  return {
    ...rendered,
    rerenderSync: () => rendered.rerender(renderTree()),
  }
}

function createSessionStub(kind: 'personal' | 'shared'): PlannerSessionStub {
  const workspaceId =
    kind === 'personal' ? 'personal-workspace' : 'shared-workspace'

  return {
    actorUserId: 'actor-user-1',
    workspace: {
      id: workspaceId,
      kind,
    },
    workspaceId,
    workspaces: [
      {
        id: 'personal-workspace',
        kind: 'personal',
      },
      {
        id: 'shared-workspace',
        kind: 'shared',
      },
    ],
  }
}

function createSessionFeatureReadinessStub(session: PlannerSessionStub) {
  return {
    apiConfig: {
      accessToken: 'access-token',
      actorUserId: session.actorUserId,
      apiBaseUrl: 'http://localhost:3000',
      clientTimeZone: 'Europe/Astrakhan',
      workspaceId: session.workspaceId,
    },
    session,
  }
}

function createPlannerStub(
  overrides: {
    isLoading?: boolean
    isSyncing?: boolean
    refresh?: () => Promise<void>
    setTaskStatus?: (taskId: string, status: 'done') => Promise<boolean>
    tasks?: Task[]
  } = {},
): PlannerStub {
  return {
    isLoading: false,
    isSyncing: false,
    refresh: vi.fn().mockResolvedValue(undefined),
    setTaskStatus: vi.fn().mockResolvedValue(true),
    spheres: [],
    tasks: [baseTask],
    ...overrides,
  }
}

function createTaskRecord(
  overrides: Partial<TaskRecord> & Pick<TaskRecord, 'id' | 'title'>,
): TaskRecord {
  return {
    ...baseTask,
    ...overrides,
    deletedAt: null,
    updatedAt: '2026-05-09T09:00:00.000Z',
    version: 1,
    workspaceId: overrides.workspaceId ?? 'personal-workspace',
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
