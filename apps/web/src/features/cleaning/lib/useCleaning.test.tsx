import 'fake-indexeddb/auto'

import type {
  CleaningListResponse,
  CleaningTaskActionResponse,
  CleaningTaskRecord,
  CleaningTodayResponse,
  CleaningZoneRecord,
  SessionResponse,
} from '@planner/contracts'
import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from '@tanstack/react-query'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import Dexie from 'dexie'
import type { PropsWithChildren } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { useSessionFeatureReadiness } from '@/features/session'

type SessionFeatureReadinessResult = ReturnType<
  typeof useSessionFeatureReadiness
>

const mocks = vi.hoisted(() => ({
  usePlannerTimeZone: vi.fn<() => string>(),
  useSessionFeatureReadiness:
    vi.fn<(options?: { enabled?: boolean }) => SessionFeatureReadinessResult>(),
}))

vi.mock('@/features/session', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()

  return {
    ...actual,
    usePlannerTimeZone: mocks.usePlannerTimeZone,
    useSessionFeatureReadiness: mocks.useSessionFeatureReadiness,
  }
})

import {
  applyCachedCleaningChange,
  enqueueCleaningOfflineMutation,
  getCleaningOfflineWorkspaceWriteGeneration,
  listCleaningOfflineMutations,
  loadCachedCleaningPlan,
  loadCachedCleaningToday,
  markCleaningOfflineMutationConflicted,
  probeCleaningOfflineStorage,
  replaceCachedCleaningPlan,
  replaceCachedCleaningToday,
  resetCleaningOfflineDatabaseForTests,
  retryConflictedCleaningMutations,
} from './offline-cleaning-store'
import {
  canSessionWriteCleaning,
  cleaningQueryKey,
  getCleaningErrorMessage,
  useCleaningPlan,
  useCleaningSummary,
  useCleaningToday,
  useCompleteCleaningTask,
  useCreateCleaningTask,
  useCreateCleaningZone,
  useRemoveCleaningTask,
  useRemoveCleaningZone,
  useUpdateCleaningTask,
  useUpdateCleaningZone,
} from './useCleaning'

type TestDexieTransaction = (this: Dexie, ...args: unknown[]) => unknown
const testDexiePrototype = Dexie.prototype as unknown as {
  transaction: TestDexieTransaction
}

describe('useCleaning', () => {
  let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>

  beforeEach(async () => {
    await resetCleaningOfflineDatabaseForTests()
    fetchMock = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetchMock)
    // Как и в реальном хуке, apiConfig стабилен между рендерами одной сессии.
    const readiness = createFeatureReadinessResult()
    mocks.useSessionFeatureReadiness.mockImplementation((options) => ({
      ...readiness,
      isApiEnabled: options?.enabled !== false,
    }))
    mocks.usePlannerTimeZone.mockReturnValue('Europe/Astrakhan')
  })

  afterEach(() => {
    cleanup()
    onlineManager.setOnline(true)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    mocks.usePlannerTimeZone.mockReset()
    mocks.useSessionFeatureReadiness.mockReset()
  })

  it('restores a successful plan read from persistent cache without calling the API', async () => {
    const plan = createCleaningPlan()
    fetchMock.mockResolvedValueOnce(jsonResponse(plan))

    const onlineHook = renderHook(() => useCleaningPlan(), {
      wrapper: createQueryWrapper(),
    })

    await waitFor(() => {
      expect(onlineHook.result.current.data).toEqual(plan)
      expect(onlineHook.result.current.lastSuccessfulSyncAt).not.toBeNull()
    })
    onlineHook.unmount()

    mocks.useSessionFeatureReadiness.mockReturnValue(
      createFeatureReadinessResult({
        apiConfig: null,
        isApiEnabled: false,
        readiness: {
          canReadCachedData: true,
          canRenderAppContent: true,
          canUseProtectedApi: false,
          canWriteProtectedData: false,
          reason: 'planner_error',
          status: 'offlineWithCache',
        },
      }),
    )

    const cachedHook = renderHook(() => useCleaningPlan(), {
      wrapper: createQueryWrapper(),
    })

    await waitFor(() => {
      expect(cachedHook.result.current.data).toEqual(plan)
      expect(cachedHook.result.current.lastSuccessfulSyncAt).not.toBeNull()
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('принимает переименование задачи только без пропуска версии и пересчёта расписания', async () => {
    const plan = createCleaningPlan()
    plan.states.push(createCleaningActionResponse().state)
    await replaceCachedCleaningPlan(...owner, plan)
    const task = { ...plan.tasks[0]!, title: 'Вымыть раковину', version: 2 }
    expect(
      await applyCachedCleaningChange(...owner, { ...task, version: 3 }),
    ).toBe(false)
    expect(
      await applyCachedCleaningChange(...owner, {
        ...task,
        frequencyInterval: 3,
      }),
    ).toBe(false)
    expect(
      await applyCachedCleaningChange(...owner, { ...task, titleOnly: true }),
    ).toBe(true)
    expect((await loadCachedCleaningPlan(...owner))?.data).toEqual({
      ...plan,
      tasks: [task],
    })
  })

  it('обновляет название во всех списках дня без полного плана, сохраняя состояние и итоги', async () => {
    const day = createCleaningTodayResponse()
    const task = createCleaningTaskRecord()
    const entry = {
      task,
      zone: createCleaningZoneRecord(),
      state: createCleaningActionResponse().state,
      score: 9,
      isDue: true,
      isOverdue: false,
    }
    day.items = [entry]
    day.quickItems = [{ ...entry }]
    day.summary.activeZoneCount = 4
    await replaceCachedCleaningToday(...owner, day.date, day)
    const rename = {
      ...task,
      title: 'Кран',
      version: 2,
      titleOnly: true as const,
    }
    expect(
      await applyCachedCleaningChange(...owner, { ...rename, version: 3 }),
    ).toBe(false)
    expect(
      await applyCachedCleaningChange(...owner, {
        ...task,
        version: 2,
        isActive: false,
      }),
    ).toBe(false)
    expect(await applyCachedCleaningChange(...owner, rename)).toBe(true)
    const updated = { ...entry, task: { ...task, title: 'Кран', version: 2 } }
    expect((await loadCachedCleaningToday(...owner, day.date))?.data).toEqual({
      ...day,
      items: [updated],
      quickItems: [updated],
    })
    expect(await loadCachedCleaningPlan(...owner)).toBeNull()
  })

  it('обновляет только день без полного плана и не прибавляет повторное событие дважды', async () => {
    const today = createCleaningTodayResponse()
    const zone = createCleaningZoneRecord()
    await replaceCachedCleaningToday(...owner, today.date, today)
    expect(await applyCachedCleaningChange(...owner, zone)).toBe(false)
    const change = { ...zone, activeZoneCount: 2 }
    expect(await applyCachedCleaningChange(...owner, change)).toBe(true)
    const other = { ...zone, id: 'other', dayOfWeek: 3, activeZoneCount: 3 }
    expect(await applyCachedCleaningChange(...owner, other)).toBe(true)
    await applyCachedCleaningChange(...owner, other)
    expect((await loadCachedCleaningToday(...owner, today.date))?.data).toEqual(
      {
        ...today,
        zones: [zone],
        summary: { ...today.summary, activeZoneCount: 3 },
      },
    )
    expect(await loadCachedCleaningPlan(...owner)).toBeNull()
  })

  it('добавляет новую зону в план и сегодняшний день ровно один раз', async () => {
    const today = createCleaningTodayResponse()
    const zone = createCleaningZoneRecord()
    await replaceCachedCleaningPlan(...owner, {
      ...createCleaningPlan(),
      tasks: [],
      zones: [],
    })
    await replaceCachedCleaningToday(...owner, today.date, today)
    expect(
      await applyCachedCleaningChange(...owner, { ...zone, version: 2 }),
    ).toBe(false)
    expect(await applyCachedCleaningChange(...owner, zone)).toBe(true)
    expect(await applyCachedCleaningChange(...owner, zone)).toBe(false)
    expect((await loadCachedCleaningPlan(...owner))?.data.zones).toEqual([zone])
    expect(
      (await loadCachedCleaningToday(...owner, today.date))?.data,
    ).toMatchObject({
      zones: [zone],
      summary: { activeZoneCount: 1 },
    })
  })

  it('применяет одиночные подтверждения уборки только к предыдущей версии плана', async () => {
    const owner = ['workspace-1', 'user-1'] as const
    const plan = createCleaningPlan()
    const action = createCleaningActionResponse()
    plan.states.push({
      ...action.state,
      version: 1,
      lastCompletedAt: null,
      nextDueAt: null,
    })
    await replaceCachedCleaningPlan(...owner, plan)
    const zone = { ...createCleaningZoneRecord(), title: 'Зал', version: 2 }
    expect(
      await applyCachedCleaningChange(...owner, { ...zone, version: 3 }),
    ).toBe(false)
    expect(
      await applyCachedCleaningChange(...owner, { ...zone, dayOfWeek: 3 }),
    ).toBe(false)
    expect(await applyCachedCleaningChange(...owner, zone)).toBe(true)
    expect(await applyCachedCleaningChange(...owner, action)).toBe(true)
    expect(await applyCachedCleaningChange(...owner, action)).toBe(false)
    expect((await loadCachedCleaningPlan(...owner))?.data).toMatchObject({
      zones: [zone],
      states: [action.state],
      history: [action.historyItem],
    })
  })

  it('получает изменения задач даже после двух подтверждений зоны во время чтения', async () => {
    const plan = createCleaningPlan()
    const zone = { ...plan.zones[0]!, title: 'Зал', version: 2 }
    const updated = { ...zone, title: 'Гостиная', version: 3 }
    const tasks = [{ ...plan.tasks[0]!, title: 'Стол', version: 2 }]
    fetchMock
      .mockResolvedValueOnce(jsonResponse(plan))
      .mockImplementationOnce(async () => {
        await applyCachedCleaningChange('workspace-1', 'user-1', zone)
        return jsonResponse({ ...plan, tasks })
      })
      .mockImplementationOnce(async () => {
        await applyCachedCleaningChange('workspace-1', 'user-1', updated)
        return jsonResponse({ ...plan, tasks, zones: [zone] })
      })
      .mockResolvedValueOnce(jsonResponse({ ...plan, tasks, zones: [updated] }))
    const { queryClient, wrapper } = createQueryWrapperWithClient()
    const { result } = renderHook(() => useCleaningPlan(), { wrapper })
    await waitFor(() => expect(result.current.data).toEqual(plan))
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['cleaning'] })
    })
    await waitFor(() =>
      expect(result.current.data).toMatchObject({ tasks, zones: [updated] }),
    )
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('explains that a first offline write needs a cached cleaning plan', async () => {
    mocks.useSessionFeatureReadiness.mockReturnValue(
      createFeatureReadinessResult({
        apiConfig: null,
        isApiEnabled: false,
        readiness: {
          canReadCachedData: true,
          canRenderAppContent: true,
          canUseProtectedApi: false,
          canWriteProtectedData: false,
          reason: 'planner_error',
          status: 'offlineWithCache',
        },
      }),
    )

    const { result } = renderHook(() => useCreateCleaningZone(), {
      wrapper: createQueryWrapper(),
    })

    let thrown: unknown

    await act(async () => {
      try {
        await result.current.mutateAsync({
          dayOfWeek: 2,
          description: '',
          isActive: true,
          title: 'Ванная',
        })
      } catch (error) {
        thrown = error
      }
    })

    expect(getCleaningErrorMessage(thrown)).toContain(
      'сначала откройте этот раздел при подключении',
    )
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('never leaves a write paused for automatic replay', async () => {
    onlineManager.setOnline(false)
    const zone = createCleaningZoneRecord()
    fetchMock.mockResolvedValueOnce(jsonResponse(zone))
    const { result } = renderHook(() => useCreateCleaningZone(), {
      wrapper: createQueryWrapper(),
    })

    await act(async () => {
      await expect(
        result.current.mutateAsync({
          dayOfWeek: 2,
          description: '',
          isActive: true,
          title: 'Ванная',
        }),
      ).resolves.toEqual(zone)
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(result.current.isPaused).toBe(false)
  })

  it('does not reuse another date freshness when a cached day is missing', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(createCleaningTodayResponse()))

    const { rerender, result } = renderHook(
      ({ date }) => useCleaningToday(date),
      {
        initialProps: { date: '2026-05-26' },
        wrapper: createQueryWrapper(),
      },
    )

    await waitFor(() => {
      expect(result.current.data).toBeDefined()
      expect(result.current.lastSuccessfulSyncAt).not.toBeNull()
    })

    mocks.useSessionFeatureReadiness.mockReturnValue(
      createFeatureReadinessResult({
        apiConfig: null,
        isApiEnabled: false,
      }),
    )
    rerender({ date: '2026-05-27' })

    await waitFor(() => {
      expect(result.current.data).toBeUndefined()
      expect(result.current.lastSuccessfulSyncAt).toBeNull()
    })
  })

  it('loads the cleaning plan with protected session headers', async () => {
    const plan = createCleaningPlan()

    fetchMock.mockResolvedValueOnce(jsonResponse(plan))

    const { result } = renderHook(() => useCleaningPlan(), {
      wrapper: createQueryWrapper(),
    })

    await waitFor(() => {
      expect(result.current.data).toEqual(plan)
    })

    const [url, init] = fetchMock.mock.calls[0]!
    const headers = new Headers(init?.headers)

    expect(getRequestUrl(url)).toBe('https://api.chaotika.test/api/v1/cleaning')
    expect(headers.get('authorization')).toBe('Bearer access-token')
    expect(headers.get('x-workspace-id')).toBe('workspace-1')
  })

  it('does not call the API when session readiness disables the feature', async () => {
    mocks.useSessionFeatureReadiness.mockReturnValue(
      createFeatureReadinessResult({
        apiConfig: null,
        isApiEnabled: false,
      }),
    )

    const { result } = renderHook(() => useCleaningPlan(), {
      wrapper: createQueryWrapper(),
    })

    await waitFor(() => {
      expect(result.current.isCacheHydrating).toBe(false)
    })
    expect(result.current.fetchStatus).toBe('idle')
    expect(result.current.data).toBeUndefined()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([
    { expected: true, groupRole: null, kind: 'personal', role: 'owner' },
    { expected: true, groupRole: null, kind: 'personal', role: 'user' },
    { expected: false, groupRole: null, kind: 'personal', role: 'guest' },
    { expected: true, groupRole: null, kind: 'shared', role: 'owner' },
    {
      expected: true,
      groupRole: 'group_admin',
      kind: 'shared',
      role: 'user',
    },
    {
      expected: true,
      groupRole: 'senior_member',
      kind: 'shared',
      role: 'user',
    },
    { expected: true, groupRole: 'member', kind: 'shared', role: 'user' },
    { expected: false, groupRole: null, kind: 'shared', role: 'guest' },
  ] as const)(
    'mirrors workspace write access for $kind $role/$groupRole',
    ({ expected, groupRole, kind, role }) => {
      const session = createSessionResponse()

      expect(
        canSessionWriteCleaning({
          ...session,
          groupRole,
          role,
          workspace: { ...session.workspace, kind },
        }),
      ).toBe(expected)
    },
  )

  it('creates a zone through the cleaning API and invalidates cleaning queries', async () => {
    const zone = createCleaningZoneRecord()

    fetchMock.mockResolvedValueOnce(jsonResponse(zone))

    const { queryClient, wrapper } = createQueryWrapperWithClient()
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')
    const { result } = renderHook(() => useCreateCleaningZone(), { wrapper })

    await act(async () => {
      await expect(
        result.current.mutateAsync({
          dayOfWeek: 2,
          description: '',
          isActive: true,
          title: 'Ванная',
        }),
      ).resolves.toEqual(zone)
    })

    const [url, init] = fetchMock.mock.calls[0]!
    const body = parseRequestBody<Record<string, unknown>>(init)

    expect(getRequestUrl(url)).toBe(
      'https://api.chaotika.test/api/v1/cleaning/zones',
    )
    expect(init?.method).toBe('POST')
    expect(body).toMatchObject({
      dayOfWeek: 2,
      description: '',
      isActive: true,
      title: 'Ванная',
    })
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['cleaning', 'workspace-1'],
    })
  })

  it('waits for the shared storage probe before the first online send', async () => {
    const zone = createCleaningZoneRecord()
    const probeStarted = createDeferred<void>()
    const releaseProbe = createDeferred<void>()
    const originalTransaction = testDexiePrototype.transaction
    vi.spyOn(testDexiePrototype, 'transaction').mockImplementationOnce(
      function (this: Dexie, ...args: unknown[]): unknown {
        probeStarted.resolve()
        return releaseProbe.promise.then(() =>
          callTestDexieTransaction(originalTransaction, this, args),
        )
      },
    )
    fetchMock.mockImplementation(async (_request, init) => {
      const queued = await listCleaningOfflineMutations('workspace-1', 'user-1')
      expect(queued).toHaveLength(1)
      expect(queued[0]?.status).toBe('syncing')
      const body = parseRequestBody<{ id: string }>(init)
      return jsonResponse({ ...zone, id: body.id })
    })
    const { queryClient, wrapper } = createQueryWrapperWithClient()
    queryClient.setQueryData(
      ['cleaning', 'workspace-1', 'user-1'],
      createCleaningPlan(),
    )
    const { result } = renderHook(() => useCreateCleaningZone(), { wrapper })
    let mutation!: Promise<CleaningZoneRecord>

    act(() => {
      mutation = result.current.mutateAsync({
        dayOfWeek: 2,
        description: '',
        isActive: true,
        title: 'Ванная',
      })
    })
    await probeStarted.promise
    expect(fetchMock).not.toHaveBeenCalled()

    releaseProbe.resolve()
    await act(async () => {
      await expect(mutation).resolves.toMatchObject({ title: zone.title })
    })
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledOnce()
    })
  })

  it('creates once and resolves from the durable queue while the online request is stalled', async () => {
    const plan = createCleaningPlan()
    const request = createDeferred<Response>()
    let requestReleased = false
    fetchMock.mockImplementation(() => request.promise)
    const { queryClient, wrapper } = createQueryWrapperWithClient()
    await seedCleaningWriteBase(queryClient, plan)
    const { result } = renderHook(() => useCreateCleaningTask(), { wrapper })
    const input = {
      assignee: 'anyone' as const,
      customIntervalDays: null,
      depth: 'regular' as const,
      description: '',
      energy: 'normal' as const,
      estimatedMinutes: 10,
      frequencyInterval: 1,
      frequencyType: 'weekly' as const,
      impactScore: 3,
      isActive: true,
      isSeasonal: false,
      priority: 'normal' as const,
      scope: 'zone' as const,
      seasonMonths: [],
      tags: [],
      title: 'Протереть зеркало',
      zoneId: 'zone-1',
    }
    let first!: Promise<CleaningTaskRecord>
    let duplicate!: Promise<CleaningTaskRecord>

    act(() => {
      first = result.current.mutateAsync(input)
      duplicate = result.current.mutateAsync({ ...input })
    })

    let created!: CleaningTaskRecord
    await act(async () => {
      const results = await Promise.all([first, duplicate])
      expect(results[0]?.id).toBe(results[1]?.id)
      created = results[0]!
    })
    expect(requestReleased).toBe(false)
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledOnce()
    })
    await expect(
      listCleaningOfflineMutations('workspace-1', 'user-1'),
    ).resolves.toHaveLength(1)

    requestReleased = true
    request.resolve(jsonResponse({ ...createCleaningTaskRecord(), ...created }))
    await waitFor(async () => {
      expect(
        await listCleaningOfflineMutations('workspace-1', 'user-1'),
      ).toEqual([])
    })
  })

  const owner = ['workspace-1', 'user-1'] as const

  async function markQueuedEditConflicted() {
    const [queued] = await listCleaningOfflineMutations(...owner)
    await markCleaningOfflineMutationConflicted(
      queued!.operationId,
      { actualVersion: 2, expectedVersion: 1, message: 'conflict' },
      ...owner,
      getCleaningOfflineWorkspaceWriteGeneration(owner[0]),
    )
  }

  it.each([
    { local: { title: 'Пол' }, remote: { frequencyInterval: 3 }, merged: true },
    {
      local: { frequencyInterval: 2 },
      remote: { title: 'Стены' },
      merged: true,
    },
    { local: { title: 'Пол' }, remote: { title: 'Стены' }, merged: false },
    {
      local: { frequencyInterval: 2 },
      remote: { frequencyType: 'monthly' },
      merged: false,
    },
  ] as const)(
    'сверяет правку задачи $local с изменениями $remote',
    async ({ local, remote, merged }) => {
      vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false)
      const plan = createCleaningPlan()
      const task = plan.tasks[0]!
      const { queryClient, wrapper } = createQueryWrapperWithClient()
      await seedCleaningWriteBase(queryClient, plan)
      const { result } = renderHook(() => useUpdateCleaningTask(), { wrapper })
      await act(async () => {
        await result.current.mutateAsync({
          taskId: task.id,
          input: {
            title: task.title,
            frequencyType: task.frequencyType,
            frequencyInterval: task.frequencyInterval,
            customIntervalDays: task.customIntervalDays,
            expectedVersion: task.version,
            ...local,
          },
        })
      })
      await markQueuedEditConflicted()
      await replaceCachedCleaningPlan(
        ...owner,
        { ...plan, tasks: [{ ...task, ...remote, version: 2 }] },
        '2026-05-27T00:00:00.000Z',
      )
      expect(await retryConflictedCleaningMutations(...owner)).toBe(
        merged ? 1 : 0,
      )
      expect(await listCleaningOfflineMutations(...owner)).toMatchObject([
        merged
          ? {
              status: 'pending',
              expectedVersion: 2,
              input: { ...local, ...remote },
            }
          : { status: 'conflicted', expectedVersion: 1, input: local },
      ])
    },
  )

  it('принимает новую задачу во время переименования зоны без повторной загрузки', async () => {
    const zone = createCleaningZoneRecord()
    const task = createCleaningTaskRecord()
    await replaceCachedCleaningPlan(...owner, {
      ...createCleaningPlan(),
      tasks: [],
    })
    await enqueueCleaningOfflineMutation({
      workspaceId: owner[0],
      actorUserId: owner[1],
      type: 'zone.update',
      zoneId: zone.id,
      expectedVersion: zone.version,
      input: { title: 'Душевая' },
      entityKeys: [`zone:${zone.id}`],
    })
    expect(
      await applyCachedCleaningChange(...owner, { ...task, version: 2 }),
    ).toBe(false)
    expect(await applyCachedCleaningChange(...owner, task)).toBe(true)
    expect(await applyCachedCleaningChange(...owner, task)).toBe(false)
    expect((await loadCachedCleaningPlan(...owner))?.data).toMatchObject({
      tasks: [task],
      states: [{ taskId: task.id, version: 1 }],
      zones: [{ title: 'Душевая' }],
    })
  })

  it('сохраняет перенос и название в очереди до освобождения дня', async () => {
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false)
    const plan = createCleaningPlan()
    const zone = plan.zones[0]!
    const { queryClient, wrapper } = createQueryWrapperWithClient()
    await seedCleaningWriteBase(queryClient, plan)
    const { result } = renderHook(() => useUpdateCleaningZone(), { wrapper })
    await act(async () => {
      await result.current.mutateAsync({
        input: {
          title: 'Душевая',
          dayOfWeek: 7,
          expectedVersion: zone.version,
        },
        zoneId: zone.id,
      })
    })
    await markQueuedEditConflicted()
    await replaceCachedCleaningPlan(
      ...owner,
      { ...plan, zones: [zone, { ...zone, id: 'other', dayOfWeek: 7 }] },
      '2026-05-27T00:00:00.000Z',
    )
    expect(await retryConflictedCleaningMutations(...owner)).toBe(0)
    await replaceCachedCleaningPlan(...owner, plan, '2026-05-28T00:00:00.000Z')
    expect(await retryConflictedCleaningMutations(...owner)).toBe(1)
    expect(await listCleaningOfflineMutations(...owner)).toMatchObject([
      { input: { title: 'Душевая', dayOfWeek: 7 } },
    ])
  })

  it('при сверке зоны сохраняет чужое описание и не затирает спорное название', async () => {
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false)
    const plan = createCleaningPlan()
    const zone = plan.zones[0]!
    const { queryClient, wrapper } = createQueryWrapperWithClient()
    await seedCleaningWriteBase(queryClient, plan)
    const { result } = renderHook(() => useUpdateCleaningZone(), { wrapper })
    await act(async () => {
      await result.current.mutateAsync({
        input: {
          title: 'Душевая',
          description: zone.description,
          dayOfWeek: zone.dayOfWeek,
          expectedVersion: zone.version,
        },
        zoneId: zone.id,
      })
    })
    await markQueuedEditConflicted()
    const retry = async (title: string, version: number) => {
      await replaceCachedCleaningPlan(
        ...owner,
        {
          ...plan,
          zones: [
            {
              ...zone,
              version,
              title,
              description: 'С телефона',
              dayOfWeek: 4,
            },
          ],
        },
        '2026-05-27T00:00:00.000Z',
      )
      return retryConflictedCleaningMutations(...owner)
    }
    expect(await retry('Гостевая', 2)).toBe(0)
    expect(await retry(zone.title, 3)).toBe(1)
    expect(await listCleaningOfflineMutations(...owner)).toMatchObject([
      {
        status: 'pending',
        expectedVersion: 3,
        input: { title: 'Душевая', description: 'С телефона', dayOfWeek: 4 },
      },
    ])
  })

  it('оставляет перенос в очереди без повтора, когда целевую зону удалили', async () => {
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false)
    const plan = createCleaningPlan()
    const other = { ...plan.zones[0]!, id: 'other', dayOfWeek: 6 }
    const { queryClient, wrapper } = createQueryWrapperWithClient()
    await seedCleaningWriteBase(queryClient, {
      ...plan,
      zones: [...plan.zones, other],
    })
    const { result } = renderHook(() => useUpdateCleaningTask(), { wrapper })
    await act(() =>
      result.current.mutateAsync({
        taskId: plan.tasks[0]!.id,
        input: { title: 'Пол', scope: 'zone', zoneId: other.id },
      }),
    )
    await markQueuedEditConflicted()
    const original = await listCleaningOfflineMutations(...owner)
    await replaceCachedCleaningPlan(...owner, plan)
    expect(await retryConflictedCleaningMutations(...owner)).toBe(0)
    expect(await listCleaningOfflineMutations(...owner)).toEqual(original)
  })

  it('не переносит удаление на новую версию задачи при повторе', async () => {
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false)
    const plan = createCleaningPlan()
    const task = plan.tasks[0]!
    const { queryClient, wrapper } = createQueryWrapperWithClient()
    await seedCleaningWriteBase(queryClient, plan)
    const { result } = renderHook(() => useRemoveCleaningTask(), { wrapper })
    await act(() => result.current.mutateAsync(task.id))
    await markQueuedEditConflicted()
    const original = await listCleaningOfflineMutations(...owner)
    await replaceCachedCleaningPlan(...owner, {
      ...plan,
      tasks: [{ ...task, version: task.version + 1, title: 'С телефона' }],
    })
    expect(await retryConflictedCleaningMutations(...owner)).toBe(0)
    expect(await listCleaningOfflineMutations(...owner)).toEqual(original)
    await replaceCachedCleaningPlan(...owner, plan)
    expect(await retryConflictedCleaningMutations(...owner)).toBe(1)
  })

  it('повторяет удаление зоны только с подтверждённым составом и версиями задач', async () => {
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false)
    const plan = createCleaningPlan()
    const zone = plan.zones[0]!
    const task = plan.tasks[0]!
    const { queryClient, wrapper } = createQueryWrapperWithClient()
    await seedCleaningWriteBase(queryClient, plan)
    const { result } = renderHook(() => useRemoveCleaningZone(), { wrapper })
    await act(() => result.current.mutateAsync(zone.id))
    await markQueuedEditConflicted()
    const original = await listCleaningOfflineMutations(...owner)
    const retry = async (
      tasks: CleaningTaskRecord[],
      version = zone.version,
    ) => {
      await replaceCachedCleaningPlan(...owner, {
        ...plan,
        tasks,
        zones: [{ ...zone, version }],
      })
      return retryConflictedCleaningMutations(...owner)
    }
    const added = { ...task, id: 'task-2' }
    expect(await retry([task, added])).toBe(0)
    expect(await retry([added])).toBe(0)
    expect(await retry([{ ...task, version: 2 }])).toBe(0)
    expect(await retry([task], 2)).toBe(0)
    expect(await listCleaningOfflineMutations(...owner)).toEqual(original)
    expect(await retry([task])).toBe(1)
  })

  it('не записывает старые формы после обновления задачи и зоны извне', async () => {
    const { queryClient, wrapper } = createQueryWrapperWithClient()
    const plan = createCleaningPlan()
    await seedCleaningWriteBase(queryClient, plan)
    const { result } = renderHook(
      () => ({
        task: useUpdateCleaningTask(),
        zone: useUpdateCleaningZone(),
      }),
      { wrapper },
    )
    const input = { title: 'Черновик', expectedVersion: 1 }
    queryClient.setQueryData(cleaningQueryKey('workspace-1', 'user-1'), {
      ...plan,
      tasks: plan.tasks.map((task) => ({ ...task, version: 2 })),
      zones: plan.zones.map((zone) => ({ ...zone, version: 2 })),
    })
    await act(async () => {
      await expect(
        result.current.task.mutateAsync({ input, taskId: plan.tasks[0]!.id }),
      ).rejects.toThrow(/изменилась/)
      await expect(
        result.current.zone.mutateAsync({ input, zoneId: plan.zones[0]!.id }),
      ).rejects.toThrow(/изменилась/)
    })
    expect(await listCleaningOfflineMutations('workspace-1', 'user-1')).toEqual(
      [],
    )
  })

  it('edits once and resolves from the durable queue while the online request is stalled', async () => {
    const plan = createCleaningPlan()
    const request = createDeferred<Response>()
    let requestReleased = false
    fetchMock.mockImplementation(() => request.promise)
    const { queryClient, wrapper } = createQueryWrapperWithClient()
    await seedCleaningWriteBase(queryClient, plan)
    const { result } = renderHook(() => useUpdateCleaningTask(), { wrapper })
    const variables = {
      input: { title: 'Протереть зеркало' },
      taskId: 'task-1',
    }
    let first!: Promise<CleaningTaskRecord>
    let duplicate!: Promise<CleaningTaskRecord>

    act(() => {
      first = result.current.mutateAsync(variables)
      duplicate = result.current.mutateAsync({
        input: { ...variables.input },
        taskId: variables.taskId,
      })
    })

    await act(async () => {
      const results = await Promise.all([first, duplicate])
      expect(results[0]?.title).toBe('Протереть зеркало')
      expect(results[1]?.title).toBe('Протереть зеркало')
    })
    expect(requestReleased).toBe(false)
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledOnce()
    })

    requestReleased = true
    request.resolve(
      jsonResponse({
        ...createCleaningTaskRecord(),
        title: 'Протереть зеркало',
        version: 2,
      }),
    )
    await waitFor(async () => {
      expect(
        await listCleaningOfflineMutations('workspace-1', 'user-1'),
      ).toEqual([])
    })
  })

  it('serializes distinct offline edits so the second one uses the first projected version', async () => {
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false)
    const plan = createCleaningPlan()
    const { queryClient, wrapper } = createQueryWrapperWithClient()
    await seedCleaningWriteBase(queryClient, plan)
    const { result } = renderHook(() => useUpdateCleaningTask(), { wrapper })
    let first!: Promise<CleaningTaskRecord>
    let second!: Promise<CleaningTaskRecord>

    act(() => {
      first = result.current.mutateAsync({
        input: { title: 'Сначала зеркало' },
        taskId: 'task-1',
      })
      second = result.current.mutateAsync({
        input: { title: 'Потом раковина' },
        taskId: 'task-1',
      })
    })

    await act(async () => {
      await Promise.all([first, second])
    })
    const queued = await listCleaningOfflineMutations('workspace-1', 'user-1')
    expect(queued).toHaveLength(2)
    expect(queued[0]).toMatchObject({ expectedVersion: 1 })
    expect(queued[1]).toMatchObject({
      dependsOnOperationIds: [queued[0]!.operationId],
      expectedVersion: 2,
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('marks completion once and resolves from the durable queue while the online request is stalled', async () => {
    const plan = createCleaningPlan()
    const request = createDeferred<Response>()
    let requestReleased = false
    fetchMock.mockImplementation(() => request.promise)
    const { queryClient, wrapper } = createQueryWrapperWithClient()
    await seedCleaningWriteBase(queryClient, plan)
    const { result } = renderHook(() => useCompleteCleaningTask(), { wrapper })
    const variables = {
      input: {
        date: '2026-05-26',
        mode: 'next_cycle' as const,
        note: '',
        occurredAt: '2026-05-26T08:00:00.000Z',
        targetDate: null,
      },
      taskId: 'task-1',
    }
    let first!: Promise<CleaningTaskActionResponse>
    let duplicate!: Promise<CleaningTaskActionResponse>

    act(() => {
      first = result.current.mutateAsync(variables)
      duplicate = result.current.mutateAsync({
        input: { ...variables.input },
        taskId: variables.taskId,
      })
    })

    await act(async () => {
      const results = await Promise.all([first, duplicate])
      expect(results[0]?.historyItem.id).toBe(results[1]?.historyItem.id)
    })
    expect(requestReleased).toBe(false)
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledOnce()
    })

    requestReleased = true
    request.resolve(jsonResponse(createCleaningActionResponse()))
    await waitFor(async () => {
      expect(
        await listCleaningOfflineMutations('workspace-1', 'user-1'),
      ).toEqual([])
    })
  })

  it('sends a second completion made while the first one is still being confirmed', async () => {
    const plan = createCleaningPlan()
    plan.tasks.push({ ...plan.tasks[0]!, id: 'task-2' })
    const { queryClient, wrapper } = createQueryWrapperWithClient()
    await seedCleaningWriteBase(queryClient, plan)
    const first = createDeferred<Response>()
    const response = createCleaningActionResponse()
    fetchMock.mockReturnValueOnce(first.promise).mockResolvedValueOnce(
      jsonResponse({
        historyItem: {
          ...response.historyItem,
          id: 'history-2',
          taskId: 'task-2',
        },
        state: { ...response.state, taskId: 'task-2' },
      }),
    )
    const { result } = renderHook(() => useCompleteCleaningTask(), { wrapper })
    const input = {
      date: response.historyItem.date,
      mode: 'next_cycle' as const,
      note: '',
      targetDate: null,
    }
    await act(async () => {
      await result.current.mutateAsync({ input, taskId: 'task-1' })
    })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
    await act(async () => {
      await result.current.mutateAsync({ input, taskId: 'task-2' })
    })
    first.resolve(jsonResponse(response))
    await waitFor(async () => {
      expect(
        await listCleaningOfflineMutations('workspace-1', 'user-1'),
      ).toHaveLength(0)
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('falls back to one direct online request after an unpersisted enqueue failure', async () => {
    const zone = createCleaningZoneRecord()
    const plan = createCleaningPlan()
    await replaceCachedCleaningPlan(
      'workspace-1',
      'user-1',
      plan,
      '2026-05-26T00:00:00.000Z',
    )
    await expect(probeCleaningOfflineStorage()).resolves.toBe('ready')
    fetchMock.mockResolvedValueOnce(jsonResponse(zone))
    const { queryClient, wrapper } = createQueryWrapperWithClient()
    queryClient.setQueryData(['cleaning', 'workspace-1', 'user-1'], plan)
    const { result } = renderHook(() => useCreateCleaningZone(), { wrapper })
    const storageError = new Error('IndexedDB write failed')
    storageError.name = 'QuotaExceededError'
    const originalTransaction = testDexiePrototype.transaction
    let failedEnqueue = false
    const transactionSpy = vi
      .spyOn(testDexiePrototype, 'transaction')
      .mockImplementation(function (this: Dexie, ...args: unknown[]): unknown {
        const [mode, table] = args

        if (
          !failedEnqueue &&
          mode === 'rw' &&
          typeof table === 'object' &&
          table !== null &&
          'name' in table &&
          table.name === 'mutationQueue'
        ) {
          failedEnqueue = true
          throw storageError
        }

        return callTestDexieTransaction(originalTransaction, this, args)
      })

    await act(async () => {
      await expect(
        result.current.mutateAsync({
          dayOfWeek: 2,
          description: '',
          isActive: true,
          title: 'Ванная',
        }),
      ).resolves.toEqual(zone)
    })
    transactionSpy.mockRestore()

    expect(failedEnqueue).toBe(true)
    expect(fetchMock).toHaveBeenCalledOnce()
    const [, init] = fetchMock.mock.calls[0]!
    expect(new Headers(init?.headers).get('idempotency-key')).toMatch(
      /^[0-9a-f-]+$/,
    )
    await expect(
      listCleaningOfflineMutations('workspace-1', 'user-1'),
    ).resolves.toEqual([])
  })

  it('maps an empty today response to a zero summary', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(createCleaningTodayResponse()))

    const { result } = renderHook(() => useCleaningSummary('2026-05-26'), {
      wrapper: createQueryWrapper(),
    })

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false)
    })
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(result.current.error).toBeNull()
    expect(result.current.activeZoneCount).toBe(0)
    expect(result.current.dueCount).toBe(0)
    expect(result.current.urgentCount).toBe(0)
  })

  it('sends a saved completion when connectivity returns on Today without opening the cleaning plan', async () => {
    const response = createCleaningActionResponse()
    const date = response.historyItem.date
    let online = false
    vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online)
    onlineManager.setOnline(false)
    await replaceCachedCleaningPlan(
      'workspace-1',
      'user-1',
      createCleaningPlan(),
    )
    await enqueueCleaningOfflineMutation({
      action: 'completed',
      actorUserId: 'user-1',
      entityKeys: ['task:task-1'],
      expectedStateVersion: 1,
      expectedTaskVersion: 1,
      input: {
        date,
        mode: 'next_cycle',
        note: '',
        occurredAt: response.historyItem.createdAt,
        targetDate: null,
      },
      taskId: 'task-1',
      type: 'task.action',
      workspaceId: 'workspace-1',
    })
    fetchMock.mockImplementation((_request, init) =>
      Promise.resolve(
        jsonResponse(
          init?.method === 'POST' ? response : createCleaningTodayResponse(),
        ),
      ),
    )
    renderHook(() => useCleaningToday(date), { wrapper: createQueryWrapper() })
    expect(fetchMock).not.toHaveBeenCalled()
    act(() => {
      online = true
      window.dispatchEvent(new Event('online'))
    })
    await waitFor(async () =>
      expect(
        await listCleaningOfflineMutations('workspace-1', 'user-1'),
      ).toHaveLength(0),
    )
    expect(
      fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST'),
    ).toHaveLength(1)
  })

  it('keeps the today summary idle when it is explicitly deferred', () => {
    const { result } = renderHook(
      () => useCleaningSummary('2026-05-26', { enabled: false }),
      { wrapper: createQueryWrapper() },
    )

    expect(result.current.isLoading).toBe(false)
    expect(mocks.useSessionFeatureReadiness).toHaveBeenCalledWith({
      enabled: false,
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

function createQueryWrapper() {
  return createQueryWrapperWithClient().wrapper
}

function createQueryWrapperWithClient() {
  const queryClient = new QueryClient({
    defaultOptions: {
      mutations: {
        retry: false,
      },
      queries: {
        retry: false,
      },
    },
  })

  function TestQueryWrapper({ children }: PropsWithChildren) {
    return (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
  }

  return {
    queryClient,
    wrapper: TestQueryWrapper,
  }
}

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    headers: {
      'content-type': 'application/json',
    },
    status: 200,
  })
}

function getRequestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') {
    return input
  }

  if (input instanceof URL) {
    return input.toString()
  }

  return input.url
}

function parseRequestBody<T>(init: RequestInit | undefined): T {
  const body = init?.body

  if (typeof body !== 'string') {
    throw new Error('Expected string request body.')
  }

  return JSON.parse(body) as T
}

function createFeatureReadinessResult(
  overrides: Partial<SessionFeatureReadinessResult> = {},
): SessionFeatureReadinessResult {
  const session = createSessionResponse()

  return {
    apiConfig: {
      accessToken: 'access-token',
      actorUserId: session.actorUserId,
      apiBaseUrl: 'https://api.chaotika.test',
      clientTimeZone: 'Europe/Astrakhan',
      workspaceId: session.workspaceId,
    },
    getReadiness: () => ({
      canReadCachedData: true,
      canRenderAppContent: true,
      canUseProtectedApi: true,
      canWriteProtectedData: true,
      reason: 'ready',
      status: 'ready',
    }),
    isApiEnabled: true,
    readiness: {
      canReadCachedData: true,
      canRenderAppContent: true,
      canUseProtectedApi: true,
      canWriteProtectedData: true,
      reason: 'ready',
      status: 'ready',
    },
    session,
    sessionQuery: {} as SessionFeatureReadinessResult['sessionQuery'],
    workspaceId: session.workspaceId,
    ...overrides,
  }
}

function createSessionResponse(): SessionResponse {
  return {
    actor: {
      avatarUrl: null,
      displayName: 'Planner User',
      email: 'user@example.test',
      id: 'user-1',
    },
    actorUserId: 'user-1',
    appRole: 'user',
    groupRole: null,
    role: 'owner',
    source: 'access_token',
    userPreferences: {
      calendarViewMode: 'week',
      defaultTimeZone: null,
      energyMode: 'normal',
      lastSeenTimeZone: null,
      timeZoneMode: 'device',
    },
    workspace: {
      id: 'workspace-1',
      kind: 'personal',
      name: 'Planner Workspace',
      slug: 'planner-workspace',
    },
    workspaceId: 'workspace-1',
    workspaceSettings: {
      defaultTimeZone: null,
      taskCompletionConfettiEnabled: true,
    },
    workspaces: [
      {
        groupRole: null,
        id: 'workspace-1',
        kind: 'personal',
        name: 'Planner Workspace',
        role: 'owner',
        slug: 'planner-workspace',
      },
    ],
  }
}

function createCleaningPlan(): CleaningListResponse {
  return {
    history: [],
    states: [],
    tasks: [createCleaningTaskRecord()],
    zones: [createCleaningZoneRecord()],
  }
}

function createCleaningTodayResponse(): CleaningTodayResponse {
  return {
    accumulatedItems: [],
    date: '2026-05-26',
    dayOfWeek: 2,
    generalItems: [],
    history: [],
    items: [],
    quickItems: [],
    seasonalItems: [],
    summary: {
      accumulatedCount: 0,
      activeZoneCount: 0,
      completedTodayCount: 0,
      dueCount: 0,
      generalCount: 0,
      quickCount: 0,
      seasonalCount: 0,
      urgentCount: 0,
    },
    urgentItems: [],
    zones: [],
  }
}

function createCleaningZoneRecord(): CleaningZoneRecord {
  return {
    createdAt: '2026-05-26T00:00:00.000Z',
    dayOfWeek: 2,
    deletedAt: null,
    description: '',
    id: 'zone-1',
    isActive: true,
    sortOrder: 0,
    title: 'Ванная',
    updatedAt: '2026-05-26T00:00:00.000Z',
    userId: 'user-1',
    version: 1,
    workspaceId: 'workspace-1',
  }
}

function createCleaningTaskRecord(): CleaningTaskRecord {
  return {
    assignee: 'anyone',
    createdAt: '2026-05-26T00:00:00.000Z',
    customIntervalDays: null,
    deletedAt: null,
    depth: 'regular',
    description: '',
    energy: 'normal',
    estimatedMinutes: 15,
    frequencyInterval: 1,
    frequencyType: 'weekly',
    id: 'task-1',
    impactScore: 3,
    isActive: true,
    isSeasonal: false,
    priority: 'normal',
    seasonMonths: [],
    sortOrder: 0,
    scope: 'zone',
    tags: [],
    title: 'Протереть раковину',
    updatedAt: '2026-05-26T00:00:00.000Z',
    userId: 'user-1',
    version: 1,
    workspaceId: 'workspace-1',
    zoneId: 'zone-1',
  }
}

async function seedCleaningWriteBase(
  queryClient: QueryClient,
  plan: CleaningListResponse,
): Promise<void> {
  await replaceCachedCleaningPlan(
    'workspace-1',
    'user-1',
    plan,
    '2026-05-26T00:00:00.000Z',
  )
  await probeCleaningOfflineStorage()
  queryClient.setQueryData(['cleaning', 'workspace-1', 'user-1'], plan)
}

function createCleaningActionResponse(): CleaningTaskActionResponse {
  return {
    historyItem: {
      action: 'completed',
      createdAt: '2026-05-26T08:00:00.000Z',
      date: '2026-05-26',
      id: 'history-1',
      note: '',
      targetDate: null,
      taskId: 'task-1',
      userId: 'user-1',
      workspaceId: 'workspace-1',
      zoneId: 'zone-1',
    },
    state: {
      lastCompletedAt: '2026-05-26T08:00:00.000Z',
      lastPostponedAt: null,
      lastSkippedAt: null,
      nextDueAt: '2026-06-02',
      postponeCount: 0,
      taskId: 'task-1',
      updatedAt: '2026-05-26T08:00:00.000Z',
      version: 2,
      workspaceId: 'workspace-1',
    },
  }
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })

  return { promise, reject, resolve }
}

function callTestDexieTransaction(
  transaction: TestDexieTransaction,
  database: Dexie,
  args: unknown[],
): unknown {
  return Reflect.apply(transaction, database, args)
}
