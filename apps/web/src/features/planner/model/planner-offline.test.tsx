import 'fake-indexeddb/auto'

import { QueryClient } from '@tanstack/react-query'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import * as plannerOfflineStore from '../lib/offline-planner-store'
import {
  createPlannerApiClient,
  type PlannerApiClient,
  PlannerApiError,
} from '../lib/planner-api'
import { usePlannerOfflineSync } from './planner-offline'

const plannerOfflineStoreMocks = vi.hoisted(() => ({
  countConflictedPlannerOfflineMutations: vi.fn(),
  countRetryablePlannerOfflineMutations: vi.fn(),
}))

vi.mock('../lib/offline-planner-store', async (importOriginal) => {
  const actual = await importOriginal<typeof plannerOfflineStore>()

  return {
    ...actual,
    countConflictedPlannerOfflineMutations:
      plannerOfflineStoreMocks.countConflictedPlannerOfflineMutations,
    countRetryablePlannerOfflineMutations:
      plannerOfflineStoreMocks.countRetryablePlannerOfflineMutations,
  }
})

describe('usePlannerOfflineSync cache hydration', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    plannerOfflineStoreMocks.countConflictedPlannerOfflineMutations.mockResolvedValue(
      0,
    )
    plannerOfflineStoreMocks.countRetryablePlannerOfflineMutations.mockResolvedValue(
      0,
    )
    await plannerOfflineStore.resetPlannerOfflineDatabaseForTests()
  })

  afterEach(async () => {
    cleanup()
    await plannerOfflineStore.resetPlannerOfflineDatabaseForTests()
    vi.restoreAllMocks()
  })

  it('handles a queue-read rejection from mount and online events without an unhandled promise', async () => {
    vi.spyOn(
      plannerOfflineStore,
      'listPlannerOfflineMutations',
    ).mockRejectedValue(new Error('Database has been closed'))
    const queryClient = new QueryClient()
    const setMutationErrorMessage = vi.fn()
    const params = {
      ...createSyncParams(queryClient),
      plannerApi: {
        listTaskEvents: vi.fn().mockResolvedValue({ nextEventId: 0 }),
      } as unknown as PlannerApiClient,
      setMutationErrorMessage,
    }
    const { unmount } = renderHook(() => usePlannerOfflineSync(params))
    await waitFor(() =>
      expect(setMutationErrorMessage).toHaveBeenCalledWith(
        'Database has been closed',
      ),
    )
    setMutationErrorMessage.mockClear()
    act(() => {
      window.dispatchEvent(new Event('online'))
    })
    await waitFor(() =>
      expect(setMutationErrorMessage).toHaveBeenCalledWith(
        'Database has been closed',
      ),
    )
    unmount()
    queryClient.clear()
  })

  it('обновляет сессию при исключении из группы без ошибки синхронизации в личном пространстве', async () => {
    const queryClient = new QueryClient()
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
    const params = createSyncParams(queryClient)
    const plannerApi = createPlannerApiClient({
      actorUserId: 'user-1',
      apiBaseUrl: 'https://api.example.test',
      workspaceId: 'workspace-1',
    })
    vi.spyOn(plannerApi, 'listTaskEvents').mockRejectedValue(
      new PlannerApiError('Access denied', {
        code: 'workspace_access_denied',
        status: 403,
      }),
    )
    vi.spyOn(plannerApi, 'watchWorkspaceChanges').mockRejectedValue(
      new Error('Offline'),
    )
    renderHook(() =>
      usePlannerOfflineSync({ ...params, plannerApi, taskEventCursor: 0 }),
    )

    await waitFor(() => {
      expect(invalidate).toHaveBeenCalledWith(
        { queryKey: ['planner', 'session'] },
        { cancelRefetch: false },
      )
    })
    expect(params.setMutationErrorMessage).not.toHaveBeenCalled()
    queryClient.clear()
  })

  it('keeps each cache scope pending until its local read finishes', async () => {
    const queryClient = new QueryClient()
    const params = createSyncParams(queryClient)
    const { result } = renderHook(() => usePlannerOfflineSync(params))

    expect(result.current.isTaskCacheHydrating).toBe(true)
    expect(result.current.isLifeSphereCacheHydrating).toBe(true)
    expect(result.current.isTaskTemplateCacheHydrating).toBe(true)

    await waitFor(() => {
      expect(result.current.isTaskCacheHydrating).toBe(false)
      expect(result.current.isLifeSphereCacheHydrating).toBe(false)
      expect(result.current.isTaskTemplateCacheHydrating).toBe(false)
    })

    queryClient.clear()
  })

  it('contains a background queue-count failure during storage teardown', async () => {
    const queueReadError = new Error('IndexedDB connection closed')
    plannerOfflineStoreMocks.countRetryablePlannerOfflineMutations.mockRejectedValueOnce(
      queueReadError,
    )
    const warn = console.warn.bind(console)
    const consoleWarn = vi
      .spyOn(console, 'warn')
      .mockImplementation((...args: unknown[]) => {
        if (args[1] !== queueReadError) warn(...args)
      })
    const queryClient = new QueryClient()
    const params = createSyncParams(queryClient)
    const { result } = renderHook(() => usePlannerOfflineSync(params))

    await waitFor(() => {
      expect(result.current.isTaskCacheHydrating).toBe(false)
      expect(result.current.isLifeSphereCacheHydrating).toBe(false)
      expect(result.current.isTaskTemplateCacheHydrating).toBe(false)
      expect(consoleWarn).toHaveBeenCalledWith(
        'Failed to refresh queued planner mutation counts.',
        queueReadError,
      )
    })

    expect(consoleWarn).toHaveBeenCalledOnce()
    expect(result.current.queuedMutationCount).toBe(0)
    expect(result.current.conflictedMutationCount).toBe(0)
    queryClient.clear()
  })
})

function createSyncParams(
  queryClient: QueryClient,
): Parameters<typeof usePlannerOfflineSync>[0] {
  return {
    actorUserId: 'user-1',
    invalidatePlannerQueries: vi.fn().mockResolvedValue(undefined),
    plannerApi: null,
    queryClient,
    readiness: {
      canReadCachedData: true,
      canRenderAppContent: true,
      canUseProtectedApi: true,
      canWriteProtectedData: true,
      reason: 'ready',
      status: 'ready',
    },
    recoverSession: vi.fn().mockResolvedValue(undefined),
    setMutationErrorMessage: vi.fn(),
    sphereQueryKey: ['planner', 'spheres', 'workspace-1', 1],
    spheres: undefined,
    taskEventCursor: null,
    taskQueryKey: ['planner', 'tasks', 'workspace-1', 1],
    taskTemplateQueryKey: ['planner', 'task-templates', 'workspace-1', 1],
    taskTemplates: undefined,
    tasks: undefined,
    workspaceId: 'workspace-1',
  }
}
