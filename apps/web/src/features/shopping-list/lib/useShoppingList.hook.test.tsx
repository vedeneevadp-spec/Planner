import 'fake-indexeddb/auto'

import type { ChaosInboxItemRecord, SessionResponse } from '@planner/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import type { PropsWithChildren } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { useSessionFeatureReadiness } from '@/features/session'

type SessionFeatureReadinessResult = ReturnType<
  typeof useSessionFeatureReadiness
>

const mocks = vi.hoisted(() => ({
  useSessionFeatureReadiness: vi.fn<() => SessionFeatureReadinessResult>(),
}))

vi.mock('@/features/session', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()

  return {
    ...actual,
    useSessionFeatureReadiness: mocks.useSessionFeatureReadiness,
  }
})

import {
  countConflictedShoppingListOfflineMutations,
  countRetryableShoppingListOfflineMutations,
  enqueueShoppingListOfflineMutation,
  listRetryableShoppingListOfflineMutations,
  loadCachedShoppingListItems,
  markShoppingListOfflineMutationConflicted,
  replaceCachedShoppingListItems,
  resetShoppingListOfflineDatabaseForTests,
  type ShoppingListChange,
} from './offline-shopping-list-store'
import {
  applyShoppingChange,
  useCreateShoppingListItem,
  useRemoveShoppingListItem,
  useShoppingListSummary,
  useShoppingListSyncStatus,
  useUpdateShoppingListItem,
} from './useShoppingList'

describe('useShoppingList hooks', () => {
  let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>

  beforeEach(async () => {
    await resetShoppingListOfflineDatabaseForTests()
    fetchMock = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetchMock)
    mocks.useSessionFeatureReadiness.mockReturnValue(
      createFeatureReadinessResult(),
    )
  })

  afterEach(async () => {
    cleanup()
    await resetShoppingListOfflineDatabaseForTests()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    mocks.useSessionFeatureReadiness.mockReset()
  })

  it('принимает только следующую версию покупки без несохранённых правок', async () => {
    const { queryClient } = createQueryHarness()
    const item = createShoppingItemRecord({
      id: 'milk',
      text: 'Молоко',
      priority: 'high',
    })
    const { workspaceId } = item
    const key = ['shopping-list', workspaceId]
    queryClient.setQueryData(key, [])
    queryClient.setQueryData([...key, 'read-error'], null)
    await replaceCachedShoppingListItems(workspaceId, [])
    const apply = (change: ShoppingListChange) =>
      applyShoppingChange(queryClient, workspaceId, change)
    expect(await apply({ ...item, workspaceId: 'other' })).toBe(false)
    expect(await apply(item)).toBe(true)
    expect(await apply(item)).toBe(false)
    expect(await apply({ ...item, version: 3 })).toBe(false)
    const marked = { ...item, isFavorite: true, priority: null, version: 2 }
    expect(await apply(marked)).toBe(true)
    const other = { ...item, id: 'bread', text: 'Хлеб' }
    expect(await apply(other)).toBe(true)
    expect(await apply({ workspaceId, deletedId: other.id })).toBe(true)
    const restored = { ...other, version: 4 }
    expect(await apply(restored)).toBe(false)
    expect(await apply({ ...restored, restored: true })).toBe(true)
    expect(await loadCachedShoppingListItems(workspaceId)).toContainEqual(
      restored,
    )
    expect(await apply({ ...restored, restored: true })).toBe(false)
    expect(await apply({ workspaceId, deletedId: other.id })).toBe(true)
    const queued = await enqueueShoppingListOfflineMutation({
      actorUserId: item.userId,
      workspaceId,
      itemId: item.id,
      type: 'shopping.update',
      patch: { text: 'Кефир' },
    })
    expect(await apply({ ...marked, version: 3 })).toBe(false)
    expect(await apply({ workspaceId, deletedId: marked.id })).toBe(false)
    if (!queued) throw new Error('Покупка не попала в очередь')
    await markShoppingListOfflineMutationConflicted(queued.id, 'Конфликт')
    expect(await apply({ ...marked, version: 3 })).toBe(false)
    expect(await apply(other)).toBe(true)
    expect(await apply({ workspaceId, deletedId: other.id })).toBe(true)
    expect(await countConflictedShoppingListOfflineMutations(workspaceId)).toBe(
      1,
    )
    expect(queryClient.getQueryData(key)).toEqual([marked])
    expect(await loadCachedShoppingListItems(workspaceId)).toEqual([marked])
  })

  it('loads and summarizes shopping list items through the protected API', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const activeItem = createShoppingItemRecord({
      id: 'item-active',
      status: 'new',
      text: 'Молоко',
    })
    const completedItem = createShoppingItemRecord({
      id: 'item-completed',
      status: 'archived',
      text: 'Хлеб',
    })

    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        items: [completedItem, activeItem],
        limit: 200,
        page: 1,
        total: 2,
      }),
    )

    const { result } = renderHook(() => useShoppingListSummary(), {
      wrapper: createQueryWrapper(),
    })

    await waitFor(() => {
      expect(result.current.totalItemCount).toBe(2)
    })

    const [url, init] = fetchMock.mock.calls[0]!
    const headers = new Headers(init?.headers)

    expect(getRequestUrl(url)).toBe(
      'https://api.chaotika.test/api/v1/chaos-inbox?kind=shopping&limit=200',
    )
    expect(headers.get('authorization')).toBe('Bearer access-token')
    expect(headers.get('x-workspace-id')).toBe('workspace-1')
    expect(result.current.activeItems).toEqual([activeItem])
    expect(result.current.completedItems).toEqual([completedItem])
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('keeps the shopping query idle when there is no planner session', () => {
    mocks.useSessionFeatureReadiness.mockReturnValue(
      createFeatureReadinessResult({
        apiConfig: null,
        isApiEnabled: false,
        session: undefined,
        workspaceId: 'pending',
      }),
    )

    const { result } = renderHook(() => useShoppingListSummary(), {
      wrapper: createQueryWrapper(),
    })

    expect(result.current.fetchStatus).toBe('idle')
    expect(result.current.totalItemCount).toBe(0)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('marks a successful cache fallback as stale and clears its read error after recovery', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const cachedItem = createShoppingItemRecord({
      id: 'item-cached',
      status: 'new',
      text: 'Молоко из кеша',
    })
    await replaceCachedShoppingListItems(
      'workspace-1',
      [cachedItem],
      '2026-09-16T06:00:00.000Z',
    )
    const networkError = new TypeError('Failed to fetch')
    fetchMock.mockRejectedValue(networkError)
    const wrapper = createQueryWrapper()
    const { result } = renderHook(() => useShoppingListSummary(), {
      wrapper,
    })
    const secondObserver = renderHook(() => useShoppingListSummary(), {
      wrapper,
    })

    await waitFor(() => {
      expect(result.current.isShowingCachedData).toBe(true)
      expect(secondObserver.result.current.isShowingCachedData).toBe(true)
    })
    expect(result.current.isSuccess).toBe(true)
    expect(result.current.error).toBeNull()
    expect(result.current.readError).toBe(networkError)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(result.current.activeItems).toEqual([cachedItem])
    expect(result.current.lastSuccessfulSyncAt).toBe('2026-09-16T06:00:00.000Z')

    const updatedItem = { ...cachedItem, text: 'Свежий ответ сервера' }
    fetchMock.mockResolvedValue(
      jsonResponse({
        items: [updatedItem],
        limit: 200,
        page: 1,
        total: 1,
      }),
    )
    await act(async () => {
      await result.current.refetch()
    })

    await waitFor(() => {
      expect(result.current.activeItems).toEqual([updatedItem])
      expect(result.current.isShowingCachedData).toBe(false)
      expect(result.current.readError).toBeNull()
      expect(secondObserver.result.current.readError).toBeNull()
    })
    expect(consoleError).not.toHaveBeenCalled()
  })

  it.each([true, false])(
    'recovers from a transient startup failure without a settled error (cache: %s)',
    async (hasCache) => {
      const cachedItem = createShoppingItemRecord({
        id: 'item-startup',
        text: 'Сохранённая покупка',
      })
      if (hasCache) {
        await replaceCachedShoppingListItems('workspace-1', [cachedItem])
      }
      const freshItem = { ...cachedItem, text: 'Обновлённая покупка' }
      let finishRequest!: (response: Response) => void
      fetchMock
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockImplementationOnce(
          () =>
            new Promise<Response>((resolve) => {
              finishRequest = resolve
            }),
        )
      const { result } = renderHook(() => useShoppingListSummary(), {
        wrapper: createQueryWrapper(),
      })

      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
      expect(result.current.isFetching).toBe(true)
      expect(result.current.error).toBeNull()
      expect(result.current.readError).toBeNull()
      expect(result.current.activeItems).toEqual(hasCache ? [cachedItem] : [])

      act(() => {
        finishRequest(
          jsonResponse({ items: [freshItem], limit: 200, page: 1, total: 1 }),
        )
      })

      await waitFor(() => expect(result.current.isFetching).toBe(false))
      expect(result.current.activeItems).toEqual([freshItem])
      expect(result.current.error).toBeNull()
      expect(result.current.readError).toBeNull()
      expect(result.current.isShowingCachedData).toBe(false)
    },
  )

  it('does not publish a cancelled request as a shared shopping read failure', async () => {
    const cachedItem = createShoppingItemRecord({
      id: 'item-cancelled',
      text: 'Сохранённая покупка',
    })
    await replaceCachedShoppingListItems('workspace-1', [cachedItem])
    let aborted = false
    fetchMock.mockImplementationOnce(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            aborted = true
            reject(new DOMException('Request cancelled', 'AbortError'))
          })
        }),
    )
    const { queryClient, wrapper } = createQueryHarness()
    const { result } = renderHook(() => useShoppingListSummary(), { wrapper })

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledOnce()
      expect(result.current.activeItems).toEqual([cachedItem])
    })
    await act(async () => {
      await queryClient.cancelQueries({
        queryKey: ['shopping-list', 'workspace-1'],
      })
      // Let the cancelled request finish its asynchronous cache handling.
      await new Promise((resolve) => setTimeout(resolve, 20))
    })

    expect(aborted).toBe(true)
    expect(result.current.readError).toBeNull()
    expect(result.current.isShowingCachedData).toBe(false)
    expect(result.current.activeItems).toEqual([cachedItem])
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('reports a persistent network failure after bounded retries without a cache', async () => {
    const networkError = new TypeError('Failed to fetch')
    fetchMock.mockRejectedValue(networkError)
    const { result } = renderHook(() => useShoppingListSummary(), {
      wrapper: createQueryWrapper(),
    })

    await waitFor(() => expect(result.current.isError).toBe(true))

    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(result.current.error).toBe(networkError)
    expect(result.current.hasNetworkReadError).toBe(true)
    expect(result.current.isFetching).toBe(false)
    expect(result.current.data).toBeUndefined()
  })

  it('refreshes a failed cache fallback immediately when Today is opened again', async () => {
    const cachedItem = createShoppingItemRecord({
      id: 'item-reopened',
      text: 'Сохранённая покупка',
    })
    await replaceCachedShoppingListItems('workspace-1', [cachedItem])
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    const wrapper = createQueryWrapper()
    const firstVisit = renderHook(() => useShoppingListSummary(), { wrapper })

    await waitFor(() =>
      expect(firstVisit.result.current.isShowingCachedData).toBe(true),
    )
    firstVisit.unmount()
    const freshItem = { ...cachedItem, text: 'Обновлённая покупка' }
    fetchMock.mockResolvedValue(
      jsonResponse({ items: [freshItem], limit: 200, page: 1, total: 1 }),
    )
    const nextVisit = renderHook(() => useShoppingListSummary(), { wrapper })

    await waitFor(() =>
      expect(nextVisit.result.current.activeItems).toEqual([freshItem]),
    )
    expect(nextVisit.result.current.readError).toBeNull()
    expect(nextVisit.result.current.isShowingCachedData).toBe(false)
  })

  it('creates a shopping item with normalized API payload', async () => {
    fetchMock.mockImplementationOnce((_url, init) => {
      const body = parseRequestBody<{
        items: Array<{ id: string }>
      }>(init)

      return Promise.resolve(
        jsonResponse({
          items: [
            createShoppingItemRecord({
              id: body.items[0]!.id,
              isFavorite: true,
              priority: 'high',
              shoppingCategory: 'groceries',
              text: 'Сыр',
            }),
          ],
        }),
      )
    })

    const { result } = renderHook(() => useCreateShoppingListItem(), {
      wrapper: createQueryWrapper(),
    })

    let optimisticItem: ChaosInboxItemRecord | undefined

    await act(async () => {
      optimisticItem = await result.current.mutateAsync({
        isFavorite: true,
        priority: 'high',
        shoppingCategory: 'groceries',
        text: '  сыр  ',
      })
    })

    expect(optimisticItem).toMatchObject({
      isFavorite: true,
      priority: 'high',
      shoppingCategory: 'groceries',
      status: 'new',
      text: 'Сыр',
    })

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    const [url, init] = fetchMock.mock.calls[0]!
    const body = parseRequestBody<{
      items: Array<Record<string, unknown>>
    }>(init)

    expect(getRequestUrl(url)).toBe(
      'https://api.chaotika.test/api/v1/chaos-inbox',
    )
    expect(init?.method).toBe('POST')
    expect(body.items[0]).toMatchObject({
      isFavorite: true,
      kind: 'shopping',
      priority: 'high',
      shoppingCategory: 'groceries',
      source: 'manual',
      text: 'Сыр',
    })
    expect(typeof body.items[0]?.id).toBe('string')
    expect(body.items[0]?.id).toBe(optimisticItem?.id)
    await waitFor(async () => {
      expect(
        await countRetryableShoppingListOfflineMutations('workspace-1'),
      ).toBe(0)
    })
  })

  it('не перечитывает открытый список после подтверждения новой покупки', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({ items: [], limit: 200, page: 1, total: 0 }),
      )
      .mockImplementationOnce((_url, init) => {
        const { items } = parseRequestBody<{ items: { id: string }[] }>(init)
        return Promise.resolve(
          jsonResponse({
            items: [
              createShoppingItemRecord({ id: items[0]!.id, text: 'Хлеб' }),
            ],
          }),
        )
      })
    const { result } = renderHook(
      () => ({
        list: useShoppingListSummary(),
        create: useCreateShoppingListItem(),
      }),
      { wrapper: createQueryWrapper() },
    )
    await waitFor(() =>
      expect(result.current.list.lastSuccessfulSyncAt).toBeTruthy(),
    )
    await act(async () => {
      await result.current.create.mutateAsync({ text: 'Хлеб' })
    })
    await waitFor(async () => {
      expect(
        await countRetryableShoppingListOfflineMutations('workspace-1'),
      ).toBe(0)
      expect(result.current.list.activeItems[0]?.text).toBe('Хлеб')
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('при обновлении списка сохраняет неотправленные покупки и правки без дублей', async () => {
    const workspaceId = 'workspace-1'
    const owner = { workspaceId, actorUserId: 'user-1' }
    const milk = createShoppingItemRecord({ id: 'milk', text: 'Молоко' })
    const bread = createShoppingItemRecord({ id: 'bread', text: 'Хлеб' })
    const cheese = createShoppingItemRecord({ id: 'cheese', text: 'Сыр' })
    await replaceCachedShoppingListItems(workspaceId, [milk, bread])
    await enqueueShoppingListOfflineMutation({
      ...owner,
      itemId: milk.id,
      type: 'shopping.update',
      patch: { isFavorite: true },
    })
    await enqueueShoppingListOfflineMutation({
      ...owner,
      itemId: bread.id,
      type: 'shopping.delete',
    })
    fetchMock.mockImplementation((_url, init) => {
      if (init?.method !== 'GET')
        return Promise.reject(new TypeError('offline'))
      return Promise.resolve(
        jsonResponse({
          items: [{ ...milk, priority: 'high' }, bread, cheese],
          limit: 200,
          page: 1,
          total: 3,
        }),
      )
    })
    const { result } = renderHook(
      () => ({
        list: useShoppingListSummary(),
        create: useCreateShoppingListItem(),
      }),
      { wrapper: createQueryWrapper() },
    )
    await waitFor(() =>
      expect(result.current.list.activeItems).toContainEqual(cheese),
    )
    await act(async () => {
      await result.current.create.mutateAsync('Кефир')
    })
    await act(async () => {
      await result.current.list.refetch()
    })
    const items = result.current.list.activeItems
    expect(items.map((x) => x.text).sort()).toEqual(['Кефир', 'Молоко', 'Сыр'])
    expect(items.find((x) => x.id === milk.id)).toMatchObject({
      isFavorite: true,
      priority: 'high',
    })
    expect(await loadCachedShoppingListItems(workspaceId)).toEqual(
      expect.arrayContaining(items),
    )
  })

  it('creates one durable item for concurrent duplicate submissions while offline', async () => {
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false)
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    const { result } = renderHook(() => useCreateShoppingListItem(), {
      wrapper: createQueryWrapper(),
    })
    let createdItems: ChaosInboxItemRecord[] = []

    await act(async () => {
      createdItems = await Promise.all([
        result.current.mutateAsync('молоко'),
        result.current.mutateAsync('  Молоко  '),
      ])
    })

    expect(createdItems[0]?.id).toBe(createdItems[1]?.id)
    expect(await loadCachedShoppingListItems('workspace-1')).toHaveLength(1)
    expect(
      await countRetryableShoppingListOfflineMutations('workspace-1'),
    ).toBe(1)
    await waitFor(async () => {
      expect(
        await listRetryableShoppingListOfflineMutations('workspace-1'),
      ).toMatchObject([{ lastFailureWasNetworkError: true, status: 'failed' }])
    })
    await waitFor(() => {
      expect(result.current.isPending).toBe(false)
    })
  })

  it('adds a URL to an existing purchase, keeps different products separate, and queues in the selected workspace', async () => {
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false)
    const session = createSessionResponse()
    session.workspaces.push({
      id: 'family',
      slug: 'family',
      name: 'Семья',
      kind: 'shared',
      role: 'user',
      groupRole: 'member',
    })
    mocks.useSessionFeatureReadiness.mockReturnValue(
      createFeatureReadinessResult({ session }),
    )
    const existing = createShoppingItemRecord({
      id: 'existing',
      text: 'Чашка',
      workspaceId: 'family',
    })
    await replaceCachedShoppingListItems('family', [existing])
    const { result } = renderHook(() => useCreateShoppingListItem(), {
      wrapper: createQueryWrapper(),
    })
    await act(async () => {
      const first = {
        workspaceId: 'family',
        text: 'Чашка',
        productUrl: 'https://shop.example/Red',
      }
      expect(await result.current.mutateAsync(first)).toMatchObject({
        id: existing.id,
        creationOutcome: 'updated',
      })
      expect(
        await result.current.mutateAsync({ ...first, text: 'Новое имя' }),
      ).toMatchObject({
        id: existing.id,
        text: 'Чашка',
        creationOutcome: 'duplicate',
      })
      const second = {
        ...first,
        id: '0196941c-62c1-7d84-9fdb-f5fd1d7540f1',
        productUrl: 'https://shop.example/Blue',
      }
      expect(await result.current.mutateAsync(second)).toMatchObject({
        id: second.id,
        creationOutcome: 'created',
      })
      expect(await result.current.mutateAsync(second)).toMatchObject({
        id: second.id,
        creationOutcome: 'duplicate',
      })
      await expect(
        result.current.mutateAsync({ ...second, workspaceId: 'unknown' }),
      ).rejects.toThrow('Нет доступа')
    })
    const queue = await listRetryableShoppingListOfflineMutations(
      'family',
      'user-1',
    )
    const saved = await loadCachedShoppingListItems('family')
    const revision = saved.find(
      (item) => item.id === existing.id,
    )?.shoppingRevision
    expect(revision).toBeTypeOf('string')
    expect(queue).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'shopping.update',
          patch: {
            productUrl: 'https://shop.example/Red',
            expectedVersion: existing.version,
            shoppingRevision: revision,
          },
        }),
        expect.objectContaining({
          type: 'shopping.create',
          productUrl: 'https://shop.example/Blue',
        }),
      ]),
    )
    expect(queue).toHaveLength(2)
    expect(await loadCachedShoppingListItems('workspace-1')).toEqual([])
    expect(saved.map((item) => item.productUrl).sort()).toEqual([
      'https://shop.example/Blue',
      'https://shop.example/Red',
    ])
  })

  it('does not create a duplicate active shopping item', async () => {
    const activeItem = createShoppingItemRecord({
      id: 'item-active',
      status: 'new',
      text: 'Молоко',
    })

    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        items: [activeItem],
        limit: 200,
        page: 1,
        total: 1,
      }),
    )

    const { result } = renderHook(
      () => ({
        createItem: useCreateShoppingListItem(),
        summary: useShoppingListSummary(),
      }),
      {
        wrapper: createQueryWrapper(),
      },
    )

    await waitFor(() => {
      expect(result.current.summary.totalItemCount).toBe(1)
    })

    await act(async () => {
      await expect(
        result.current.createItem.mutateAsync('молоко'),
      ).resolves.toEqual({ ...activeItem, creationOutcome: 'duplicate' })
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('syncs a shared purchase after reopening the planner in another workspace', async () => {
    const session = createSessionResponse()
    session.workspaces.push({
      id: 'family',
      slug: 'family',
      name: 'Семья',
      kind: 'shared',
      role: 'user',
      groupRole: 'member',
    })
    mocks.useSessionFeatureReadiness.mockReturnValue(
      createFeatureReadinessResult({ session }),
    )
    const id = '0196941c-62c1-7d84-9fdb-f5fd1d7540f1'
    const productUrl = 'https://shop.example/Blue'
    await enqueueShoppingListOfflineMutation({
      actorUserId: 'user-1',
      workspaceId: 'family',
      itemId: id,
      type: 'shopping.create',
      text: 'Чашка',
      productUrl,
    })
    fetchMock.mockImplementation((_request, init) => {
      if (init?.method === 'POST') {
        expect(new Headers(init.headers).get('x-workspace-id')).toBe('family')
        expect(
          parseRequestBody<{ items: Array<{ productUrl: string }> }>(init)
            .items[0]?.productUrl,
        ).toBe(productUrl)
        return Promise.resolve(
          jsonResponse({
            items: [
              createShoppingItemRecord({
                id,
                text: 'Чашка',
                productUrl,
                workspaceId: 'family',
              }),
            ],
          }),
        )
      }
      return Promise.resolve(
        jsonResponse({ items: [], total: 0, limit: 200, page: 1 }),
      )
    })
    renderHook(() => useShoppingListSummary(), {
      wrapper: createQueryWrapper(),
    })
    await waitFor(async () => {
      expect(
        await countRetryableShoppingListOfflineMutations('family', 'user-1'),
      ).toBe(0)
    })
    expect((await loadCachedShoppingListItems('family'))[0]?.productUrl).toBe(
      productUrl,
    )
    expect(await loadCachedShoppingListItems('workspace-1')).toEqual([])
  })

  const archiveCases = [
    [1, false],
    [2, false],
    [2, true],
  ] as const
  it.each(archiveCases)('архив +%i, избранное %s', async (step, favorite) => {
    const activeItem = createShoppingItemRecord({
      id: 'item-active',
      status: 'new',
      text: 'Молоко',
    })
    const archivedItem = {
      ...activeItem,
      isFavorite: favorite,
      completedAt: '2026-05-26T01:00:00.000Z',
      status: 'archived' as const,
      version: activeItem.version + step,
    }
    let resolveUpdateResponse: ((response: Response) => void) | undefined

    fetchMock
      .mockResolvedValue(
        jsonResponse({
          items: [archivedItem],
          limit: 200,
          page: 1,
          total: 1,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          items: [activeItem],
          limit: 200,
          page: 1,
          total: 1,
        }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveUpdateResponse = resolve
          }),
      )

    const { result } = renderHook(
      () => ({
        summary: useShoppingListSummary(),
        updateItem: useUpdateShoppingListItem(),
      }),
      {
        wrapper: createQueryWrapper(),
      },
    )

    await waitFor(() => {
      expect(result.current.summary.activeItemCount).toBe(1)
    })

    let optimisticItem: ChaosInboxItemRecord | undefined

    await act(async () => {
      optimisticItem = await result.current.updateItem.mutateAsync({
        itemId: activeItem.id,
        patch: {
          priority: null,
          status: 'archived',
        },
      })
    })

    expect(optimisticItem?.status).toBe('archived')
    await waitFor(() => {
      expect(result.current.summary.activeItemCount).toBe(0)
    })
    expect(result.current.updateItem.isPending).toBe(false)

    await waitFor(() => {
      expect(resolveUpdateResponse).toBeTypeOf('function')
    })

    const resolveUpdate = resolveUpdateResponse

    if (!resolveUpdate) {
      throw new Error('Expected the shopping update request to start.')
    }

    expect(parseRequestBody(fetchMock.mock.calls[1]?.[1])).toMatchObject({
      status: 'archived',
      expectedVersion: activeItem.version,
      expectedFavorite: activeItem.isFavorite,
    })

    act(() => {
      resolveUpdate(jsonResponse(archivedItem))
    })
    await waitFor(async () => {
      expect(
        await countRetryableShoppingListOfflineMutations('workspace-1'),
      ).toBe(0)
      expect(result.current.summary.completedItems).toEqual([archivedItem])
      expect(fetchMock).toHaveBeenCalledTimes(step === 1 || favorite ? 2 : 3)
    })
  })

  it('updates and removes cached shopping items without waiting for the network while offline', async () => {
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false)
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    const activeItem = createShoppingItemRecord({
      id: 'item-offline',
      shoppingRevision: '01952465-1c13-7425-a172-abcdaa6926ef',
      status: 'new',
      text: 'Молоко',
    })
    await replaceCachedShoppingListItems('workspace-1', [activeItem])
    const { queryClient, wrapper } = createQueryHarness()
    queryClient.setQueryData(['shopping-list', 'workspace-1'], [activeItem])
    const { result } = renderHook(
      () => ({
        removeItem: useRemoveShoppingListItem(),
        updateItem: useUpdateShoppingListItem(),
      }),
      { wrapper },
    )

    await act(async () => {
      await expect(
        result.current.updateItem.mutateAsync({
          itemId: activeItem.id,
          patch: { priority: 'high' },
        }),
      ).resolves.toMatchObject({ priority: 'high' })
    })
    expect(
      (await loadCachedShoppingListItems('workspace-1'))[0]?.priority,
    ).toBe('high')

    await act(async () => {
      await Promise.all([
        result.current.removeItem.mutateAsync(activeItem.id),
        result.current.removeItem.mutateAsync(activeItem.id),
      ])
    })

    expect(await loadCachedShoppingListItems('workspace-1')).toEqual([])
    expect(
      await countRetryableShoppingListOfflineMutations('workspace-1'),
    ).toBe(2)
    await waitFor(async () => {
      const mutations =
        await listRetryableShoppingListOfflineMutations('workspace-1')
      const update = mutations[0]
      if (update?.type !== 'shopping.update') throw new Error('Expected update')
      expect(update.patch.expectedShoppingRevision).toBe(
        activeItem.shoppingRevision,
      )
      expect(update.patch.shoppingRevision).toBeUndefined()
      expect(mutations[1]).toMatchObject({
        type: 'shopping.delete',
        expectedShoppingRevision: activeItem.shoppingRevision,
        expectedVersion: activeItem.version + 1,
      })
      expect(mutations[0]).toMatchObject({
        lastFailureWasNetworkError: true,
        status: 'failed',
      })
      expect(mutations.some((mutation) => mutation.status === 'syncing')).toBe(
        false,
      )
    })
    await waitFor(() => {
      expect(result.current.removeItem.isPending).toBe(false)
    })
  })

  it('reports pending and conflicted shopping offline mutations', async () => {
    await enqueueShoppingListOfflineMutation({
      actorUserId: 'user-1',
      itemId: 'item-pending',
      text: 'Молоко',
      type: 'shopping.create',
      workspaceId: 'workspace-1',
    })
    const conflictedMutation = await enqueueShoppingListOfflineMutation({
      actorUserId: 'user-1',
      itemId: 'item-conflicted',
      type: 'shopping.delete',
      workspaceId: 'workspace-1',
    })

    if (!conflictedMutation) {
      throw new Error('Expected offline shopping mutation to be queued.')
    }

    await markShoppingListOfflineMutationConflicted(
      conflictedMutation.id,
      'Item no longer exists.',
    )

    const { result } = renderHook(() => useShoppingListSyncStatus(), {
      wrapper: createQueryWrapper(),
    })

    await waitFor(() => {
      expect(result.current.queuedMutationCount).toBe(1)
      expect(result.current.conflictedMutationCount).toBe(1)
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(result.current.hasNetworkError).toBe(false)
    expect(result.current.hasSyncError).toBe(false)
  })

  it('снимает только выбранный конфликт старой очереди без повтора записи', async () => {
    const owner = { workspaceId: 'workspace-1', actorUserId: 'user-1' }
    const change = {
      ...owner,
      itemId: 'milk',
      type: 'shopping.update' as const,
      patch: { status: 'new' as const, shoppingCategory: 'groceries' as const },
    }
    const first = await enqueueShoppingListOfflineMutation(change)
    await enqueueShoppingListOfflineMutation({ ...change, itemId: 'tea' })
    await enqueueShoppingListOfflineMutation({
      ...change,
      actorUserId: 'other',
    })
    await enqueueShoppingListOfflineMutation({
      ...change,
      workspaceId: 'other',
    })
    const { result } = renderHook(() => useShoppingListSyncStatus(), {
      wrapper: createQueryWrapper(),
    })
    await act(async () => {
      await result.current.retry()
    })
    await waitFor(() => {
      expect(result.current.conflictedMutationCount).toBe(2)
      expect(result.current.review?.id).toBe(first?.id)
    })
    await enqueueShoppingListOfflineMutation(change)
    act(() => result.current.acceptServerItem(first!.id))
    await waitFor(() => {
      expect(result.current.conflictedMutationCount).toBe(1)
      expect(result.current.review?.itemId).toBe('tea')
    })
    expect(
      await countRetryableShoppingListOfflineMutations(
        owner.workspaceId,
        owner.actorUserId,
      ),
    ).toBe(1)
    expect(
      await countRetryableShoppingListOfflineMutations(
        owner.workspaceId,
        'other',
      ),
    ).toBe(1)
    expect(await countRetryableShoppingListOfflineMutations('other')).toBe(1)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reports an outage only after a failed request and keeps it until a retry succeeds', async () => {
    const item = createShoppingItemRecord({
      id: 'item-network-failure',
      text: 'Молоко',
    })
    const { queryClient, wrapper } = createQueryHarness()
    queryClient.setQueryData(['shopping-list', 'workspace-1'], [item])
    let rejectRequest!: (error: Error) => void
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((_resolve, reject) => {
          rejectRequest = reject
        }),
    )
    const { result } = renderHook(
      () => ({
        syncStatus: useShoppingListSyncStatus(),
        updateItem: useUpdateShoppingListItem(),
      }),
      { wrapper },
    )

    await act(async () => {
      await result.current.updateItem.mutateAsync({
        itemId: item.id,
        patch: { priority: 'high' },
      })
    })
    await waitFor(() => {
      expect(result.current.syncStatus.queuedMutationCount).toBe(1)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })
    expect(result.current.syncStatus.hasNetworkError).toBe(false)
    expect(result.current.syncStatus.hasSyncError).toBe(false)

    act(() => rejectRequest(new TypeError('Failed to fetch')))
    await waitFor(() => {
      expect(result.current.syncStatus.hasNetworkError).toBe(true)
      expect(result.current.syncStatus.hasSyncError).toBe(true)
    })

    let resolveRetry!: (response: Response) => void
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveRetry = resolve
        }),
    )
    let retry!: ReturnType<typeof result.current.syncStatus.retry>
    act(() => {
      retry = result.current.syncStatus.retry()
    })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: ['shopping-list-offline-status', 'workspace-1'],
      })
    })
    expect(result.current.syncStatus.hasNetworkError).toBe(true)
    expect(result.current.syncStatus.hasSyncError).toBe(true)
    await act(async () => {
      resolveRetry(jsonResponse({ ...item, priority: 'high', version: 2 }))
      await retry
    })
    await waitFor(() => {
      expect(result.current.syncStatus.hasNetworkError).toBe(false)
      expect(result.current.syncStatus.hasSyncError).toBe(false)
      expect(result.current.syncStatus.queuedMutationCount).toBe(0)
    })
  })

  it('reactivates a completed duplicate shopping item', async () => {
    const completedItem = createShoppingItemRecord({
      id: 'item-completed',
      status: 'archived',
      text: 'Хлеб',
    })
    const reactivatedItem = {
      ...completedItem,
      status: 'new' as const,
      version: completedItem.version + 1,
    }

    fetchMock
      .mockResolvedValue(
        jsonResponse({
          items: [reactivatedItem],
          limit: 200,
          page: 1,
          total: 1,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          items: [completedItem],
          limit: 200,
          page: 1,
          total: 1,
        }),
      )
      .mockResolvedValueOnce(jsonResponse(reactivatedItem))

    const { result } = renderHook(
      () => ({
        createItem: useCreateShoppingListItem(),
        summary: useShoppingListSummary(),
      }),
      {
        wrapper: createQueryWrapper(),
      },
    )

    await waitFor(() => {
      expect(result.current.summary.totalItemCount).toBe(1)
    })

    let optimisticItem: ChaosInboxItemRecord | undefined

    await act(async () => {
      optimisticItem = await result.current.createItem.mutateAsync('хлеб')
    })

    expect(optimisticItem).toMatchObject({
      id: completedItem.id,
      status: 'new',
    })

    let updateRequest: (typeof fetchMock.mock.calls)[number] | undefined

    await waitFor(() => {
      updateRequest = fetchMock.mock.calls.find(
        ([request, init]) =>
          getRequestUrl(request).endsWith('/item-completed') &&
          init?.method === 'PATCH',
      )
      expect(updateRequest).toBeDefined()
    })

    const [url, init] = updateRequest!
    const body = parseRequestBody<Record<string, unknown>>(init)

    expect(getRequestUrl(url)).toBe(
      'https://api.chaotika.test/api/v1/chaos-inbox/item-completed',
    )
    expect(init?.method).toBe('PATCH')
    expect(body.shoppingRevision).toBeTypeOf('string')
    expect(body).toMatchObject({
      status: 'new',
      expectedVersion: completedItem.version,
      expectedFavorite: completedItem.isFavorite,
    })
    await waitFor(async () => {
      expect(
        await countRetryableShoppingListOfflineMutations('workspace-1'),
      ).toBe(0)
    })
  })
})

function createQueryWrapper() {
  return createQueryHarness().wrapper
}

function createQueryHarness() {
  const queryClient = new QueryClient({
    defaultOptions: {
      mutations: {
        retry: false,
      },
      queries: {
        retry: false,
        retryDelay: 0,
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

function createShoppingItemRecord(
  overrides: Pick<ChaosInboxItemRecord, 'id' | 'text'> &
    Partial<ChaosInboxItemRecord>,
): ChaosInboxItemRecord {
  const { id, text, ...rest } = overrides

  return {
    activatedAt: '2026-05-26T00:00:00.000Z',
    completedAt: null,
    convertedNoteId: null,
    convertedTaskId: null,
    createdAt: '2026-05-26T00:00:00.000Z',
    deletedAt: null,
    dueDate: null,
    id,
    isFavorite: false,
    kind: 'shopping',
    linkedTaskDeleted: false,
    priority: null,
    shoppingCategory: 'other',
    source: 'manual',
    sphereId: null,
    status: 'new',
    text,
    updatedAt: '2026-05-26T00:00:00.000Z',
    userId: 'user-1',
    version: 1,
    workspaceId: 'workspace-1',
    ...rest,
  }
}
