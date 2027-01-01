import 'fake-indexeddb/auto'

import {
  makeFixedZoneDateTime,
  type TaskCursorListResponse,
  type TaskReadModelResponse,
  type TaskRecord,
  taskRecurrenceInputSchema,
  taskUpdateInputSchema,
} from '@planner/contracts'
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from '@tanstack/react-query'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import type { PropsWithChildren } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import * as offlineStore from '../lib/offline-planner-store'
import { type PlannerApiClient, PlannerApiError } from '../lib/planner-api'
import {
  usePlannerTaskCursor,
  usePlannerTaskInfiniteCursor,
} from '../lib/usePlannerTaskCursor'
import { getPlannerTaskQueryKey } from './planner-queries'
import {
  getPlannerCachedTaskRecord,
  mergePlannerTaskSnapshot,
} from './planner-task-cache'
import { usePlannerState } from './usePlannerState'
import { useWorkspaceChanges } from './useWorkspaceChanges'

const mocks = vi.hoisted(() => ({
  plannerTimeZone: 'UTC',
  api: {
    getTaskReadModel: vi.fn(),
    listLifeSpheres: vi.fn(),
    listTaskTemplates: vi.fn(),
    listTaskEvents: vi.fn(),
    watchWorkspaceChanges: vi.fn<PlannerApiClient['watchWorkspaceChanges']>(),
    listTasksCursor: vi.fn(),
    updateTask: vi.fn<PlannerApiClient['updateTask']>(),
    removeTask: vi.fn(),
    setTaskStatus: vi.fn<PlannerApiClient['setTaskStatus']>(),
  },
  apiConfig: { workspaceId: 'workspace-1' },
  sessionVersion: 1,
  session: {
    actorUserId: 'user-1',
    actor: { displayName: 'Test' },
    workspaceId: 'workspace-1',
    workspaceSettings: { taskCompletionConfettiEnabled: false },
  },
  readiness: {
    canReadCachedData: true,
    canRenderAppContent: true,
    canUseProtectedApi: true,
    canWriteProtectedData: true,
    reason: 'ready',
    status: 'ready',
  },
  recoverSession: vi.fn(),
}))

vi.mock('../lib/planner-api', async (original) => ({
  ...(await original<object>()),
  createPlannerApiClient: () => mocks.api,
}))
vi.mock('@/features/session', async (original) => ({
  ...(await original<object>()),
  usePlannerTimeZone: () => mocks.plannerTimeZone,
  useSessionAuth: () => ({
    isAuthEnabled: false,
    recoverSession: mocks.recoverSession,
    sessionVersion: mocks.sessionVersion,
  }),
  useSessionFeatureReadiness: () => ({
    apiConfig: mocks.apiConfig,
    getReadiness: () => mocks.readiness,
    session: mocks.session,
    sessionQuery: {
      isPending: false,
      isSuccess: true,
      isFetching: false,
      error: null,
    },
  }),
}))

const taskKey = getPlannerTaskQueryKey('workspace-1', 1)
const pageFilters = {
  dateFrom: '2027-01-01',
  dateTo: '2027-01-31',
  dateMode: 'planned',
  direction: 'asc',
  scope: 'all',
  limit: 500,
} as const
const historyFilters = {
  dateMode: 'planned',
  direction: 'desc',
  scope: 'closed',
  limit: 100,
} as const
let queryClient: QueryClient
let serverTask: TaskRecord | undefined

function page(items: TaskRecord[]): TaskCursorListResponse {
  return {
    items,
    returnedCount: items.length,
    nextCursor: null,
    hasMore: false,
    limit: 500,
    totalCount: items.length,
    truncated: false,
  }
}

function Wrapper({ children }: PropsWithChildren) {
  return (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
}

function usePagedPlanner() {
  const planner = usePlannerState()
  const calendar = usePlannerTaskCursor(pageFilters)
  const history = usePlannerTaskInfiniteCursor(historyFilters, {
    initialCursor: 'older',
  })
  return { planner, calendar, history }
}

async function setup() {
  const hook = renderHook(usePagedPlanner, { wrapper: Wrapper })
  await waitFor(() => {
    expect(hook.result.current.planner.isLoading).toBe(false)
    expect(hook.result.current.calendar.isSuccess).toBe(true)
    expect(hook.result.current.history.isSuccess).toBe(true)
    expect(hook.result.current.planner.isTaskCacheHydrating).toBe(false)
  })
  expect(queryClient.getQueryData(taskKey)).toEqual([])
  return hook
}

describe('commands on tasks loaded only by cursor pages', () => {
  beforeEach(async () => {
    mocks.plannerTimeZone = 'UTC'
    vi.clearAllMocks()
    await offlineStore.resetPlannerOfflineDatabaseForTests()
    mocks.sessionVersion = 1
    mocks.apiConfig.workspaceId = mocks.session.workspaceId = 'workspace-1'
    queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Infinity },
        mutations: { retry: false },
      },
    })
    serverTask = createTaskRecord()
    const empty = { returnedCount: 0, totalCount: 0, truncated: false }
    mocks.api.getTaskReadModel.mockResolvedValue({
      items: [],
      eventCursor: 0,
      historyNextCursor: 'older',
      returnedCount: 0,
      totalCount: 600,
      truncated: true,
      sources: {
        active: { ...empty, totalCount: 600, truncated: true },
        history: empty,
        range: empty,
      },
    } satisfies TaskReadModelResponse)
    mocks.api.listLifeSpheres.mockResolvedValue([])
    mocks.api.watchWorkspaceChanges.mockImplementation(
      () => new Promise(() => {}),
    )
    mocks.api.listTaskTemplates.mockResolvedValue([])
    mocks.api.listTaskEvents.mockResolvedValue({
      items: [],
      nextEventId: 0,
      hasMore: false,
    })
    mocks.api.listTasksCursor.mockImplementation(() =>
      Promise.resolve(page(serverTask ? [serverTask] : [])),
    )
    mocks.api.updateTask.mockImplementation((_id, input) => {
      serverTask = {
        ...serverTask!,
        title: input.title,
        version: (input.expectedVersion ?? 0) + 1,
      }
      return Promise.resolve(serverTask)
    })
    mocks.api.removeTask.mockImplementation(() => {
      serverTask = undefined
      return Promise.resolve()
    })
    mocks.api.setTaskStatus.mockImplementation((_id, input) => {
      serverTask = {
        ...serverTask!,
        status: input.status,
        version: (input.expectedVersion ?? 0) + 1,
      }
      return Promise.resolve(serverTask)
    })
  })

  afterEach(async () => {
    cleanup()
    queryClient.clear()
    vi.unstubAllGlobals()
    await offlineStore.resetPlannerOfflineDatabaseForTests()
    vi.restoreAllMocks()
  })

  it('keeps unchanged cards when a new task shifts the snapshot and the server reorders it', async () => {
    const { result } = await setup()
    const original = createTaskRecord()
    const other = { ...original, id: 'task-2', title: 'Other' }
    const added = { ...original, id: 'task-3', title: 'Added' }
    const update = async (records: TaskRecord[]) => {
      act(() => {
        queryClient.setQueryData(taskKey, records)
      })
      await waitFor(() => {
        expect(result.current.planner.tasks.map((task) => task.title)).toEqual(
          records.map((record) => record.title),
        )
      })
    }

    await update([original, other])
    const card = result.current.planner.tasks[0]
    await update([added, original, other])
    expect(result.current.planner.tasks[1]).toBe(card)
    await update([{ ...original }, { ...added, title: 'Confirmed' }])
    expect(result.current.planner.tasks[0]).toBe(card)
  })

  it.each([true, false])(
    'edits a paged task and refreshes both page caches (offline storage: %s)',
    async (withStorage) => {
      if (!withStorage) vi.stubGlobal('indexedDB', undefined)
      const { result } = await setup()
      await act(async () => {
        expect(
          await result.current.planner.updateTask(
            'task-1',
            taskUpdateInputSchema.parse({ ...serverTask, title: 'Saved' }),
          ),
        ).toBe(true)
      })
      await waitFor(() => {
        expect(mocks.api.updateTask).toHaveBeenCalledWith(
          'task-1',
          expect.objectContaining({ title: 'Saved', expectedVersion: 7 }),
        )
        expect(result.current.calendar.data?.items[0]).toMatchObject({
          title: 'Saved',
          version: 8,
        })
        expect(result.current.history.data?.pages[0]?.items[0]).toMatchObject({
          title: 'Saved',
          version: 8,
        })
        expect(result.current.planner.queuedMutationCount).toBe(0)
      })
      expect(mocks.api.listTasksCursor.mock.calls.length).toBeGreaterThan(2)
    },
  )

  it('rolls a rejected edit back in the calendar and history', async () => {
    vi.stubGlobal('indexedDB', undefined)
    mocks.api.updateTask.mockRejectedValue(
      new PlannerApiError('Rejected', { status: 403, code: 'forbidden' }),
    )
    const { result } = await setup()
    await act(async () => {
      expect(
        await result.current.planner.updateTask(
          'task-1',
          taskUpdateInputSchema.parse({ ...serverTask, title: 'Rejected' }),
        ),
      ).toBe(false)
    })
    await waitFor(() => {
      expect(result.current.calendar.data?.items[0]?.title).toBe('Original')
      expect(result.current.history.data?.pages[0]?.items[0]?.title).toBe(
        'Original',
      )
    })
  })

  it('persists an offline edit of a paged task and replays it after reconnecting', async () => {
    const { result } = await setup()
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await act(async () => {
      expect(
        await result.current.planner.updateTask(
          'task-1',
          taskUpdateInputSchema.parse({ ...serverTask, title: 'Offline edit' }),
        ),
      ).toBe(true)
    })
    expect(mocks.api.updateTask).not.toHaveBeenCalled()
    expect(await offlineStore.loadCachedTaskRecords('workspace-1')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'task-1', title: 'Offline edit' }),
      ]),
    )
    await waitFor(() => {
      expect(result.current.calendar.data?.items[0]?.title).toBe('Offline edit')
      expect(result.current.history.data?.pages[0]?.items[0]?.title).toBe(
        'Offline edit',
      )
    })
    online.mockReturnValue(true)
    act(() => {
      window.dispatchEvent(new Event('online'))
    })
    await waitFor(() => {
      expect(mocks.api.updateTask).toHaveBeenCalledWith(
        'task-1',
        expect.objectContaining({ title: 'Offline edit', expectedVersion: 7 }),
      )
      expect(result.current.planner.queuedMutationCount).toBe(0)
      expect(result.current.calendar.data?.items[0]?.version).toBe(8)
    })
  })

  it.each([
    {
      start: '10:00',
      end: '11:00',
      storedStart: '07:00',
      zone: 'Europe/Samara',
      instantUtc: '2027-01-15T03:00:00.000Z',
    },
    {
      start: '12:00',
      end: '13:00',
      storedStart: '12:00',
      zone: 'Asia/Novosibirsk',
      instantUtc: '2027-01-15T05:00:00.000Z',
    },
  ])(
    'keeps the edit timezone through offline replay after the planner zone changes ($start)',
    async ({ start, end, storedStart, zone, instantUtc }) => {
      mocks.plannerTimeZone = 'Asia/Novosibirsk'
      serverTask = {
        ...serverTask!,
        plannedStartTime: '07:00',
        plannedEndTime: '08:00',
        schedule: makeFixedZoneDateTime({
          localDate: '2027-01-15',
          localTime: '07:00',
          timeZone: 'Europe/Samara',
        }),
      }
      const { result, rerender } = await setup()
      const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
      await act(async () => {
        expect(
          await result.current.planner.updateTask(
            'task-1',
            taskUpdateInputSchema.parse({
              ...serverTask,
              title: 'Queued rename',
              plannedStartTime: start,
              plannedEndTime: end,
            }),
          ),
        ).toBe(true)
      })
      expect(mocks.api.updateTask).not.toHaveBeenCalled()
      const cachedTask = (
        await offlineStore.loadCachedTaskRecords('workspace-1')
      ).find((task) => task.id === 'task-1')
      expect(cachedTask?.schedule).toMatchObject({ instantUtc, timeZone: zone })

      mocks.plannerTimeZone = 'America/New_York'
      rerender()
      online.mockReturnValue(true)
      act(() => {
        window.dispatchEvent(new Event('online'))
      })

      await waitFor(() => {
        expect(mocks.api.updateTask).toHaveBeenCalledWith(
          'task-1',
          expect.objectContaining({
            title: 'Queued rename',
            plannedStartTime: storedStart,
            reminderTimeZone: zone,
            expectedVersion: 7,
          }),
        )
        expect(result.current.planner.queuedMutationCount).toBe(0)
      })
    },
  )

  it('hydrates the snapshot from disk while its server read is pending', async () => {
    await offlineStore.replaceCachedTaskRecords('workspace-1', [serverTask!])
    mocks.api.getTaskReadModel.mockReturnValue(new Promise(() => {}))
    const { result } = renderHook(usePagedPlanner, { wrapper: Wrapper })
    await waitFor(() => {
      expect(result.current.planner.isTaskCacheHydrating).toBe(false)
      expect(queryClient.getQueryData(taskKey)).toEqual([serverTask])
      expect(result.current.planner.tasks[0]?.title).toBe('Original')
    })
  })

  it('removes a task absent from the snapshot from both loaded pages', async () => {
    vi.stubGlobal('indexedDB', undefined)
    const { result } = await setup()
    await act(async () => {
      expect(await result.current.planner.removeTask('task-1')).toBe(true)
    })
    await waitFor(() => {
      expect(mocks.api.removeTask).toHaveBeenCalledWith('task-1', 7)
      expect(result.current.calendar.data?.items).toEqual([])
      expect(result.current.history.data?.pages[0]?.items).toEqual([])
    })
  })

  it('uses the latest version from later history pages when changing status', async () => {
    vi.stubGlobal('indexedDB', undefined)
    const { result } = await setup()
    queryClient.setQueryData(
      [...taskKey, 'cursor', 'infinite', historyFilters, 'older'],
      {
        pages: [
          page([]),
          page([{ ...serverTask!, version: 9, status: 'done' }]),
        ],
        pageParams: ['older', 'next'],
      },
    )
    await act(async () => {
      expect(await result.current.planner.setTaskStatus('task-1', 'todo')).toBe(
        true,
      )
    })
    expect(mocks.api.setTaskStatus).toHaveBeenCalledWith(
      'task-1',
      expect.objectContaining({ expectedVersion: 9, status: 'todo' }),
    )
  })

  it('does not let a stale cursor response overwrite a newer snapshot record', async () => {
    const { result } = await setup()
    act(() => {
      queryClient.setQueryData(taskKey, [
        { ...serverTask!, title: 'Newer', version: 8 },
      ])
    })
    await act(async () => {
      await result.current.calendar.refetch()
      await result.current.history.refetch()
    })
    await waitFor(() => {
      expect(result.current.calendar.data?.items[0]?.title).toBe('Newer')
      expect(result.current.history.data?.pages[0]?.items[0]?.title).toBe(
        'Newer',
      )
    })
  })

  it('обновляет только изменённые разделы без перезагрузки и останавливается в фоне', async () => {
    const visibility = vi
      .spyOn(document, 'visibilityState', 'get')
      .mockReturnValue('visible')
    const shopping = ['shopping-list', 'workspace-1']
    const other = ['shopping-list', 'workspace-2']
    const owner = JSON.stringify(['workspace-1', 'user-1'])
    const plan = ['self-care', owner, 'plan']
    const dashboard = ['self-care', owner, 'dashboard']
    const drafts = ['self-care', owner, 'ritual-step-drafts']
    const care = ['self-care', owner, 'items']
    const cleaning = ['cleaning', 'workspace-1', 'user-1']
    for (const key of [
      shopping,
      other,
      care,
      cleaning,
      plan,
      dashboard,
      drafts,
    ])
      queryClient.setQueryData(key, [])
    const { result } = await setup()
    const [, signal, update] = mocks.api.watchWorkspaceChanges.mock.calls[0]!
    serverTask = { ...serverTask!, title: 'На другом устройстве', version: 8 }
    await act(() =>
      update({
        revision: 'batch',
        nextEventId: 7,
        tasks: [serverTask!],
        changed: ['shopping', 'cleaning', 'self-care-created'],
      }),
    )
    expect(mocks.api.getTaskReadModel).toHaveBeenCalledOnce()
    await waitFor(() =>
      expect(result.current.calendar.data?.items[0]?.title).toBe(
        'На другом устройстве',
      ),
    )
    for (const key of [shopping, care, cleaning, plan, dashboard])
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true)
    expect(queryClient.getQueryState(other)?.isInvalidated).toBe(false)
    expect(queryClient.getQueryState(drafts)?.isInvalidated).toBe(false)
    await act(() =>
      update({
        revision: 'batch',
        nextEventId: 7,
        changed: [],
        tasks: [{ ...serverTask!, version: 7, title: 'Устаревшая версия' }],
      }),
    )
    expect(
      getPlannerCachedTaskRecord(queryClient, taskKey, serverTask.id)?.title,
    ).toBe('На другом устройстве')
    expect(mocks.api.watchWorkspaceChanges).toHaveBeenCalledOnce()
    visibility.mockReturnValue('hidden')
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(signal.aborted).toBe(true)
    visibility.mockReturnValue('visible')
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await waitFor(() =>
      expect(mocks.api.watchWorkspaceChanges).toHaveBeenCalledTimes(2),
    )
    expect(mocks.api.watchWorkspaceChanges.mock.calls[1]![0]).toBe(7)
    expect(mocks.api.watchWorkspaceChanges.mock.calls[1]![3]).toBe('batch')
  })

  const owner = JSON.stringify(['workspace-1', 'user-1'])
  it.each([
    ['cleaning', ['cleaning', 'workspace-1', 'user-1']],
    ['shopping', ['shopping-list', 'workspace-1']],
    ['self-care', ['self-care', owner, 'dashboard']],
    ['self-care-created', ['self-care', owner, 'items']],
    ['self-care-drafts', ['self-care', owner, 'ritual-step-drafts']],
  ] as const)(
    'обновляет %s при событии во время первой загрузки',
    async (area, queryKey) => {
      await setup()
      const [, , update] = mocks.api.watchWorkspaceChanges.mock.calls[0]!
      let finish!: (value: string) => void
      const first = new Promise<string>((resolve) => {
        finish = resolve
      })
      const queryFn = vi
        .fn(() => Promise.resolve('Новые данные'))
        .mockReturnValueOnce(first)
      renderHook(() => useQuery({ queryKey, queryFn }), { wrapper: Wrapper })
      await act(async () => {
        const applied = update({
          revision: 'new',
          nextEventId: 0,
          tasks: [],
          changed: [area],
        })
        finish('Старые данные')
        await applied
      })
      expect(queryClient.getQueryData(queryKey)).toBe('Новые данные')
      expect(queryFn).toHaveBeenCalledTimes(2)
    },
  )

  it('загружает следующий повтор сразу при завершении на другом устройстве', async () => {
    const { result } = await setup()
    const [, , update] = mocks.api.watchWorkspaceChanges.mock.calls[0]!
    const recurrence = taskRecurrenceInputSchema.parse({
      startDate: '2027-01-15',
    })
    const next = {
      ...serverTask!,
      id: 'next',
      plannedDate: '2027-01-16',
      recurrence,
    }
    serverTask = { ...serverTask!, status: 'done', version: 8, recurrence }
    mocks.api.getTaskReadModel.mockResolvedValue({
      ...createTaskSnapshot(next),
      eventCursor: 2,
    })
    await act(() =>
      update({
        revision: 'same',
        nextEventId: 0,
        tasks: [serverTask!],
        changed: [],
      }),
    )
    await waitFor(() => {
      expect(result.current.planner.tasks.map((task) => task.id)).toContain(
        next.id,
      )
    })
    await act(() =>
      update({
        revision: 'same',
        nextEventId: 2,
        tasks: [],
        changed: ['tasks'],
      }),
    )
    expect(mocks.api.getTaskReadModel).toHaveBeenCalledTimes(2)
  })

  it.each(['EOF', 'сбой сети', 'обрыв после кадра'] as const)(
    'чередует резервный опрос и подключение при повторных обрывах (%s)',
    async (mode) => {
      vi.useFakeTimers()
      try {
        const poll = vi.fn().mockResolvedValue(undefined)
        const watch = mocks.api.watchWorkspaceChanges.mockImplementation(
          async (_cursor, _signal, apply) => {
            if (mode === 'EOF') return
            if (mode === 'обрыв после кадра') {
              await apply({
                revision: 'batch',
                nextEventId: 7,
                tasks: [],
                changed: [],
              })
            }
            throw new TypeError('Failed to fetch')
          },
        )
        const { unmount } = renderHook(() =>
          useWorkspaceChanges(
            mocks.api,
            queryClient,
            taskKey,
            'user-1',
            0,
            poll,
          ),
        )
        await vi.advanceTimersByTimeAsync(91_000)
        expect(watch.mock.calls.length + poll.mock.calls.length).toBe(7)
        expect(watch).toHaveBeenCalledTimes(3)
        expect(poll).toHaveBeenCalledTimes(4)
        if (mode === 'обрыв после кадра') {
          expect(watch.mock.calls[2]![0]).toBe(7)
          expect(watch.mock.calls[2]![3]).toBe('batch')
        }
        watch.mockImplementation(() => new Promise(() => {}))
        await vi.advanceTimersByTimeAsync(90_000)
        expect(watch).toHaveBeenCalledTimes(4)
        expect(poll).toHaveBeenCalledTimes(6)
        unmount()
      } finally {
        vi.useRealTimers()
      }
    },
  )

  it.each([404, 429, 500, 502, 503, 504])(
    'после %i чередует опрос с переподключением и прекращает опрос при восстановлении',
    async (status) => {
      vi.useFakeTimers()
      try {
        const poll = vi.fn().mockResolvedValue(undefined)
        mocks.api.watchWorkspaceChanges.mockRejectedValueOnce(
          new PlannerApiError('Unavailable', {
            status,
            code: 'workspace_stream_unavailable',
          }),
        )
        const { unmount } = renderHook(() =>
          useWorkspaceChanges(
            mocks.api,
            queryClient,
            taskKey,
            'user-1',
            0,
            poll,
          ),
        )
        await vi.advanceTimersByTimeAsync(31_000)
        expect(mocks.api.watchWorkspaceChanges).toHaveBeenCalledOnce()
        expect(poll).toHaveBeenCalledTimes(2)
        await vi.advanceTimersByTimeAsync(60_000)
        expect(mocks.api.watchWorkspaceChanges).toHaveBeenCalledTimes(2)
        expect(poll).toHaveBeenCalledTimes(2)
        unmount()
      } finally {
        vi.useRealTimers()
      }
    },
  )

  it('invalidates paged tasks when the server event cursor advances', async () => {
    const { result } = await setup()
    serverTask = { ...serverTask!, title: 'Changed elsewhere', version: 8 }
    mocks.api.listTaskEvents.mockResolvedValue({
      items: [],
      nextEventId: 1,
      hasMore: false,
    })
    mocks.api.watchWorkspaceChanges.mockRejectedValueOnce(
      new Error('stream interrupted'),
    )
    const visibility = vi
      .spyOn(document, 'visibilityState', 'get')
      .mockReturnValue('hidden')
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    visibility.mockReturnValue('visible')
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await waitFor(() => {
      expect(result.current.calendar.data?.items[0]?.title).toBe(
        'Changed elsewhere',
      )
      expect(result.current.history.data?.pages[0]?.items[0]?.title).toBe(
        'Changed elsewhere',
      )
    })
  })

  it.each(['before', 'after'] as const)(
    'keeps a completed task completed when a stale snapshot arrives %s the mutation response',
    async (snapshotTiming) => {
      const originalTask = serverTask!
      mocks.api.getTaskReadModel.mockImplementation(() =>
        Promise.resolve(createTaskSnapshot(serverTask!)),
      )
      let finishCompletion!: () => void
      mocks.api.setTaskStatus.mockImplementationOnce(
        () =>
          new Promise<TaskRecord>((resolve) => {
            finishCompletion = () => {
              serverTask = { ...originalTask, status: 'done', version: 8 }
              resolve(serverTask)
            }
          }),
      )
      const { result } = renderHook(usePlannerState, { wrapper: Wrapper })
      await waitFor(() => expect(result.current.tasks[0]?.status).toBe('todo'))

      await act(async () => {
        expect(
          await result.current.setTaskStatus(originalTask.id, 'done'),
        ).toBe(true)
      })
      await waitFor(() => {
        expect(result.current.tasks[0]?.status).toBe('done')
        expect(mocks.api.setTaskStatus).toHaveBeenCalledOnce()
      })

      let deliverStaleSnapshot!: () => void
      mocks.api.getTaskReadModel.mockImplementationOnce(
        () =>
          new Promise<TaskReadModelResponse>((resolve) => {
            deliverStaleSnapshot = () =>
              resolve(createTaskSnapshot(originalTask))
          }),
      )
      let refresh!: Promise<void>
      act(() => {
        refresh = queryClient.invalidateQueries({
          queryKey: taskKey,
          exact: true,
        })
      })
      await waitFor(() => expect(deliverStaleSnapshot).toBeTypeOf('function'))

      try {
        if (snapshotTiming === 'after') {
          // Hold the post-sync sphere refresh so this already-started task
          // request is allowed to finish after the status acknowledgement.
          mocks.api.listLifeSpheres.mockReturnValueOnce(new Promise(() => {}))
          act(() => finishCompletion())
          await waitFor(async () => {
            expect(
              await offlineStore.listPlannerOfflineMutations(
                'workspace-1',
                'user-1',
              ),
            ).toEqual([])
          })
        }
        await act(async () => {
          deliverStaleSnapshot()
          await refresh
        })
        expect(result.current.tasks[0]?.status).toBe('done')
        expect(
          queryClient.getQueryData<TaskRecord[]>(taskKey)?.[0]?.version,
        ).toBe(8)
        await waitFor(async () => {
          expect(
            (await offlineStore.loadCachedTaskRecords('workspace-1'))[0]
              ?.status,
          ).toBe('done')
        })
      } finally {
        if (snapshotTiming === 'before') act(() => finishCompletion())
        await queryClient.cancelQueries()
        await waitFor(() => expect(result.current.isSyncing).toBe(false))
      }
    },
  )

  it('accepts the server state and reports the conflict after a rejected completion', async () => {
    mocks.api.getTaskReadModel.mockImplementation(() =>
      Promise.resolve(createTaskSnapshot(serverTask!)),
    )
    mocks.api.setTaskStatus.mockRejectedValueOnce(
      new PlannerApiError('Completion rejected.', {
        status: 403,
        code: 'forbidden',
      }),
    )
    const { result } = renderHook(usePlannerState, { wrapper: Wrapper })
    await waitFor(() => expect(result.current.tasks[0]?.status).toBe('todo'))

    await act(async () => {
      expect(await result.current.setTaskStatus('task-1', 'done')).toBe(true)
    })

    await waitFor(() => {
      expect(result.current.conflictedMutationCount).toBe(1)
      expect(result.current.tasks[0]?.status).toBe('todo')
      expect(result.current.errorMessage).toContain(
        'Некоторые изменения не синхронизированы',
      )
      expect(result.current.isSyncing).toBe(false)
    })
  })

  it('preserves a queued completion missing from a bounded snapshot while accepting unrelated updates', async () => {
    const completed = { ...serverTask!, status: 'done' as const, version: 8 }
    await offlineStore.enqueuePlannerOfflineMutation(
      {
        actorUserId: 'user-1',
        workspaceId: 'workspace-1',
        type: 'task.status.update',
        taskId: completed.id,
        expectedVersion: 7,
        statusValue: 'done',
      },
      { optimisticTask: completed },
    )
    const other = {
      ...serverTask!,
      id: 'other',
      version: 9,
      title: 'Updated elsewhere',
    }
    const records = mergePlannerTaskSnapshot(
      [other],
      [completed, { ...other, version: 8, title: 'Old title' }],
      await offlineStore.listPlannerOfflineMutations('workspace-1', 'user-1'),
    )

    expect(records).toEqual([other, completed])
    // Once no local command is waiting, a newer server edit is authoritative,
    // and records outside the bounded snapshot are not retained indefinitely.
    expect(mergePlannerTaskSnapshot([other], records, [])).toEqual([other])
    const reopened = { ...completed, status: 'todo' as const, version: 9 }
    expect(mergePlannerTaskSnapshot([reopened], records, [])).toEqual([
      reopened,
    ])
  })

  it('does not reuse page records from another workspace or auth session', async () => {
    const { rerender, result } = await setup()
    expect(
      getPlannerCachedTaskRecord(
        queryClient,
        getPlannerTaskQueryKey('workspace-1', 2),
        'task-1',
      ),
    ).toBeUndefined()
    expect(
      getPlannerCachedTaskRecord(
        queryClient,
        getPlannerTaskQueryKey('workspace-2', 1),
        'task-1',
      ),
    ).toBeUndefined()
    mocks.sessionVersion = 2
    serverTask = undefined
    rerender()
    await waitFor(() => {
      expect(result.current.calendar.data?.items).toEqual([])
    })
  })
})

function createTaskSnapshot(task: TaskRecord): TaskReadModelResponse {
  const empty = { returnedCount: 0, totalCount: 0, truncated: false }
  return {
    items: [task],
    eventCursor: 0,
    historyNextCursor: null,
    returnedCount: 1,
    totalCount: 1,
    truncated: false,
    sources: { active: empty, history: empty, range: empty },
  }
}

function createTaskRecord(): TaskRecord {
  return {
    assigneeDisplayName: null,
    assigneeUserId: null,
    authorDisplayName: null,
    authorUserId: null,
    completedAt: null,
    createdAt: '2026-05-01T10:00:00.000Z',
    deletedAt: null,
    dueDate: null,
    icon: '',
    id: 'task-1',
    importance: 'not_important',
    necessity: 'desired',
    linkedTask: null,
    note: '',
    plannedDate: '2027-01-15',
    plannedEndTime: null,
    plannedStartTime: null,
    project: '',
    projectId: null,
    recurrence: null,
    requiresConfirmation: false,
    resource: null,
    routine: null,
    sourceWorkspace: null,
    sphereId: null,
    status: 'todo',
    title: 'Original',
    updatedAt: '2026-05-01T10:00:00.000Z',
    urgency: 'not_urgent',
    version: 7,
    workspaceId: 'workspace-1',
  }
}
