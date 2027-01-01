import 'fake-indexeddb/auto'

import type { ChaosInboxItemRecord } from '@planner/contracts'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  countConflictedShoppingListOfflineMutations,
  countRetryableShoppingListOfflineMutations,
  enqueueShoppingListOfflineMutation,
  listRetryableShoppingListOfflineMutations,
  loadCachedShoppingListItems,
  replaceCachedShoppingListItems,
  resetShoppingListOfflineDatabaseForTests,
  resetShoppingListOfflineRuntimeForTests,
} from './offline-shopping-list-store'
import { drainShoppingListOfflineQueue } from './offline-shopping-list-sync'
import {
  type ShoppingListApiClient,
  ShoppingListApiError,
} from './shopping-list-api'

const WORKSPACE_ID = 'workspace-1'
const ACTOR_USER_ID = 'user-1'

describe('offline shopping list sync', () => {
  beforeEach(async () => {
    await resetShoppingListOfflineDatabaseForTests()
  })

  it('replays queued creates through the API and caches the server record', async () => {
    const item = createShoppingListItemRecord('item-1', 'Milk')
    const api = createShoppingListApiClientMock({
      createItem: vi.fn().mockResolvedValue(item),
    })

    await enqueueShoppingListOfflineMutation({
      actorUserId: ACTOR_USER_ID,
      isFavorite: true,
      itemId: item.id,
      priority: 'high',
      shoppingCategory: 'groceries',
      text: item.text,
      type: 'shopping.create',
      workspaceId: WORKSPACE_ID,
    })

    const result = await drainShoppingListOfflineQueue({
      actorUserId: ACTOR_USER_ID,
      api,
      workspaceId: WORKSPACE_ID,
    })

    expect(result).toEqual({
      conflicted: 0,
      failed: 0,
      processed: 1,
      synced: 1,
    })
    expect(api.createItem).toHaveBeenCalledWith({
      id: item.id,
      isFavorite: true,
      priority: 'high',
      shoppingCategory: 'groceries',
      text: item.text,
    })
    expect(await loadCachedShoppingListItems(WORKSPACE_ID)).toEqual([item])
  })

  it('reconciles an ambiguous create retry by its stable item id', async () => {
    const item = createShoppingListItemRecord('item-existing', 'Milk')
    const api = createShoppingListApiClientMock({
      createItem: vi.fn().mockRejectedValue(
        new ShoppingListApiError('Duplicate key.', {
          code: 'internal_error',
          status: 500,
        }),
      ),
      listItems: vi.fn().mockResolvedValue([item]),
    })

    await enqueueShoppingListOfflineMutation(
      {
        actorUserId: ACTOR_USER_ID,
        itemId: item.id,
        text: item.text,
        type: 'shopping.create',
        workspaceId: WORKSPACE_ID,
      },
      { optimisticItem: item },
    )

    const result = await drainShoppingListOfflineQueue({
      actorUserId: ACTOR_USER_ID,
      api,
      workspaceId: WORKSPACE_ID,
    })

    expect(result).toEqual({
      conflicted: 0,
      failed: 0,
      processed: 1,
      synced: 1,
    })
    expect(api.listItems).toHaveBeenCalledTimes(1)
    expect(await loadCachedShoppingListItems(WORKSPACE_ID)).toEqual([item])
  })

  it('never replays another actor mutation from the same workspace', async () => {
    const otherActorUserId = 'user-2'
    const item = createShoppingListItemRecord('item-current', 'Milk')
    const api = createShoppingListApiClientMock({
      createItem: vi.fn().mockResolvedValue(item),
    })

    await enqueueShoppingListOfflineMutation({
      actorUserId: otherActorUserId,
      itemId: 'item-other',
      text: 'Other actor item',
      type: 'shopping.create',
      workspaceId: WORKSPACE_ID,
    })
    await enqueueShoppingListOfflineMutation({
      actorUserId: ACTOR_USER_ID,
      itemId: item.id,
      text: item.text,
      type: 'shopping.create',
      workspaceId: WORKSPACE_ID,
    })

    const result = await drainShoppingListOfflineQueue({
      actorUserId: ACTOR_USER_ID,
      api,
      workspaceId: WORKSPACE_ID,
    })

    expect(result.processed).toBe(1)
    expect(api.createItem).toHaveBeenCalledTimes(1)
    expect(
      await countRetryableShoppingListOfflineMutations(
        WORKSPACE_ID,
        otherActorUserId,
      ),
    ).toBe(1)
  })

  it.each([
    { error: new TypeError('Failed to fetch'), isNetworkError: true },
    {
      error: new ShoppingListApiError('Service unavailable.', {
        code: 'service_unavailable',
        status: 503,
      }),
      isNetworkError: false,
    },
    {
      error: new DOMException('Storage full.', 'QuotaExceededError'),
      isNetworkError: false,
    },
    {
      error: new DOMException('Request cancelled.', 'AbortError'),
      isNetworkError: false,
    },
  ])(
    'records whether a failed attempt is a network failure: $error.name',
    async ({ error, isNetworkError }) => {
      const item = createShoppingListItemRecord('item-failed', 'Milk')
      const api = createShoppingListApiClientMock({
        updateItem: vi.fn().mockRejectedValue(error),
      })
      await enqueueShoppingListOfflineMutation({
        actorUserId: ACTOR_USER_ID,
        itemId: item.id,
        patch: { priority: 'high' },
        type: 'shopping.update',
        workspaceId: WORKSPACE_ID,
      })

      const result = await drainShoppingListOfflineQueue({
        actorUserId: ACTOR_USER_ID,
        api,
        workspaceId: WORKSPACE_ID,
      })

      expect(result.failed).toBe(1)
      expect(
        await listRetryableShoppingListOfflineMutations(
          WORKSPACE_ID,
          ACTOR_USER_ID,
        ),
      ).toMatchObject([
        {
          attemptCount: 1,
          lastFailureWasNetworkError: isNetworkError,
          status: 'failed',
        },
      ])
    },
  )

  it('replays queued status updates and caches the updated item', async () => {
    const item = createShoppingListItemRecord('item-1', 'Milk')
    const completedItem = {
      ...item,
      status: 'archived',
      updatedAt: '2026-05-04T10:05:00.000Z',
      version: 2,
    } satisfies ChaosInboxItemRecord
    const api = createShoppingListApiClientMock({
      updateItem: vi.fn().mockResolvedValue(completedItem),
    })

    await replaceCachedShoppingListItems(WORKSPACE_ID, [item])
    await enqueueShoppingListOfflineMutation({
      actorUserId: ACTOR_USER_ID,
      itemId: item.id,
      patch: {
        status: 'archived',
      },
      type: 'shopping.update',
      workspaceId: WORKSPACE_ID,
    })

    const result = await drainShoppingListOfflineQueue({
      actorUserId: ACTOR_USER_ID,
      api,
      workspaceId: WORKSPACE_ID,
    })

    expect(result.synced).toBe(1)
    expect(api.updateItem).toHaveBeenCalledWith(item.id, {
      status: 'archived',
      expectedVersion: 1,
    })
    expect(await loadCachedShoppingListItems(WORKSPACE_ID)).toEqual([
      completedItem,
    ])
  })

  it('does not overwrite a newer optimistic cache projection with an older in-flight response', async () => {
    const optimisticCreatedItem = createShoppingListItemRecord(
      'item-in-flight',
      'Milk',
    )
    const optimisticUpdatedItem = {
      ...optimisticCreatedItem,
      priority: 'high' as const,
      updatedAt: '2026-05-04T10:01:00.000Z',
      version: 2,
    }
    const serverUpdatedItem = {
      ...optimisticUpdatedItem,
      updatedAt: '2026-05-04T10:02:00.000Z',
    }
    const createStarted = createDeferred<void>()
    const createResponse = createDeferred<ChaosInboxItemRecord>()
    const api = createShoppingListApiClientMock({
      createItem: vi.fn(() => {
        createStarted.resolve()
        return createResponse.promise
      }),
      updateItem: vi.fn().mockResolvedValue(serverUpdatedItem),
    })

    await enqueueShoppingListOfflineMutation(
      {
        actorUserId: ACTOR_USER_ID,
        itemId: optimisticCreatedItem.id,
        text: optimisticCreatedItem.text,
        type: 'shopping.create',
        workspaceId: WORKSPACE_ID,
      },
      { optimisticItem: optimisticCreatedItem },
    )

    const firstDrain = drainShoppingListOfflineQueue({
      actorUserId: ACTOR_USER_ID,
      api,
      workspaceId: WORKSPACE_ID,
    })
    await createStarted.promise

    await enqueueShoppingListOfflineMutation(
      {
        actorUserId: ACTOR_USER_ID,
        itemId: optimisticCreatedItem.id,
        patch: { priority: 'high' },
        type: 'shopping.update',
        workspaceId: WORKSPACE_ID,
      },
      { optimisticItem: optimisticUpdatedItem },
    )
    createResponse.resolve(optimisticCreatedItem)
    await firstDrain

    expect(await loadCachedShoppingListItems(WORKSPACE_ID)).toEqual([
      optimisticUpdatedItem,
    ])
    expect(api.updateItem).not.toHaveBeenCalled()

    await drainShoppingListOfflineQueue({
      actorUserId: ACTOR_USER_ID,
      api,
      workspaceId: WORKSPACE_ID,
    })

    expect(api.updateItem).toHaveBeenCalledWith(optimisticCreatedItem.id, {
      priority: 'high',
    })
    expect(await loadCachedShoppingListItems(WORKSPACE_ID)).toEqual([
      serverUpdatedItem,
    ])
  })

  it('replays queued deletes and removes the cached item', async () => {
    const item = createShoppingListItemRecord('item-1', 'Milk')
    const api = createShoppingListApiClientMock({
      removeItem: vi.fn().mockResolvedValue(undefined),
    })

    await replaceCachedShoppingListItems(WORKSPACE_ID, [item])
    await enqueueShoppingListOfflineMutation({
      actorUserId: ACTOR_USER_ID,
      expectedVersion: item.version,
      itemId: item.id,
      type: 'shopping.delete',
      workspaceId: WORKSPACE_ID,
    })

    const result = await drainShoppingListOfflineQueue({
      actorUserId: ACTOR_USER_ID,
      api,
      workspaceId: WORKSPACE_ID,
    })

    expect(result.synced).toBe(1)
    expect(api.removeItem).toHaveBeenCalledWith(item.id, {
      expectedVersion: item.version,
    })
    expect(await loadCachedShoppingListItems(WORKSPACE_ID)).toEqual([])
  })

  it.each(['favorite', 'in-flight', 'priority'] as const)(
    'не отправляет зависимые действия после конфликта (%s)',
    async (mode) => {
      const owner = { actorUserId: ACTOR_USER_ID, workspaceId: WORKSPACE_ID }
      const item = {
        ...createShoppingListItemRecord('milk', 'Молоко'),
        version: 3,
      }
      const revision = '01952465-1c13-7425-a172-abcdaa6926ef'
      const remove = () =>
        enqueueShoppingListOfflineMutation({
          ...owner,
          itemId: item.id,
          type: 'shopping.delete',
          expectedVersion: mode === 'favorite' ? 4 : 3,
        })
      const api = createShoppingListApiClientMock({
        updateItem: vi.fn(async () => {
          if (mode === 'in-flight') await remove()
          throw new ShoppingListApiError('changed', {
            status: 409,
            code: 'chaos_inbox_version_conflict',
            details: item,
          })
        }),
        removeItem: vi.fn().mockResolvedValue(undefined),
      })
      await enqueueShoppingListOfflineMutation({
        ...owner,
        itemId: item.id,
        type: 'shopping.update',
        baseRevision: revision,
        patch:
          mode === 'priority'
            ? { priority: 'high' }
            : {
                status: 'new',
                expectedVersion: 2,
                shoppingRevision: revision,
              },
      })
      if (mode === 'priority') {
        await enqueueShoppingListOfflineMutation({
          ...owner,
          itemId: item.id,
          type: 'shopping.update',
          baseRevision: revision,
          patch: {
            priority: null,
            status: 'archived',
            expectedVersion: 2,
            expectedShoppingRevision: revision,
          },
        })
      }
      if (mode === 'favorite') {
        await enqueueShoppingListOfflineMutation({
          ...owner,
          itemId: item.id,
          type: 'shopping.update',
          patch: { isFavorite: true },
        })
        await remove()
      }
      await drainShoppingListOfflineQueue({ ...owner, api })
      await drainShoppingListOfflineQueue({ ...owner, api })
      expect(api.updateItem).toHaveBeenCalledOnce()
      expect(api.removeItem).not.toHaveBeenCalled()
      expect(await loadCachedShoppingListItems(WORKSPACE_ID)).toEqual([item])
      expect(
        await countRetryableShoppingListOfflineMutations(WORKSPACE_ID),
      ).toBe(0)
    },
  )

  it('после потери ответа удаляет только исходную или свою возвращённую покупку', async () => {
    const owner = { actorUserId: ACTOR_USER_ID, workspaceId: WORKSPACE_ID }
    const shoppingRevision = '01952465-1c13-7425-a172-abcdaa6926ef'
    const api = createShoppingListApiClientMock({
      updateItem: vi.fn().mockRejectedValue(new TypeError('Failed to fetch')),
      removeItem: vi.fn().mockResolvedValue(undefined),
    })
    await enqueueShoppingListOfflineMutation({
      ...owner,
      itemId: 'milk',
      type: 'shopping.update',
      patch: { status: 'new', expectedVersion: 2, shoppingRevision },
    })
    expect(
      (await drainShoppingListOfflineQueue({ ...owner, api })).failed,
    ).toBe(1)
    await enqueueShoppingListOfflineMutation({
      ...owner,
      itemId: 'milk',
      type: 'shopping.delete',
      expectedVersion: 3,
      expectedShoppingRevision: shoppingRevision,
    })
    await drainShoppingListOfflineQueue({ ...owner, api })
    expect(api.updateItem).toHaveBeenCalledOnce()
    expect(api.removeItem).toHaveBeenCalledExactlyOnceWith('milk', {
      expectedVersion: 2,
      restoredRevision: shoppingRevision,
    })
  })

  it.each(['reactivated', 'deleted', 'unchanged'] as const)(
    'удаляет исходную покупку после локального возврата, если на сервере она %s',
    async (remote) => {
      const item = {
        ...createShoppingListItemRecord('milk', 'Молоко'),
        version: 3,
        shoppingCategory: 'household' as const,
      }
      const owner = { actorUserId: ACTOR_USER_ID, workspaceId: WORKSPACE_ID }
      const api = createShoppingListApiClientMock({
        removeItem: vi.fn((_id, { expectedVersion }) => {
          if (remote === 'reactivated' && expectedVersion !== item.version)
            throw new ShoppingListApiError('changed', {
              status: 409,
              code: 'chaos_inbox_version_conflict',
              details: item,
            })
          if (remote === 'deleted')
            throw new ShoppingListApiError('missing', {
              status: 404,
              code: 'chaos_inbox_item_not_found',
            })
          return Promise.resolve()
        }),
        updateItem: vi.fn().mockResolvedValue({ ...item, version: 4 }),
      })
      await enqueueShoppingListOfflineMutation({
        ...owner,
        itemId: item.id,
        type: 'shopping.update',
        patch: {
          status: 'new',
          expectedVersion: 2,
          shoppingCategory: 'groceries',
        },
      })
      await enqueueShoppingListOfflineMutation({
        ...owner,
        itemId: item.id,
        type: 'shopping.delete',
        expectedVersion: 3,
      })
      expect(
        await countRetryableShoppingListOfflineMutations(WORKSPACE_ID),
      ).toBe(2)
      const result = await drainShoppingListOfflineQueue({ ...owner, api })
      expect(api.updateItem).not.toHaveBeenCalled()
      expect(api.removeItem).toHaveBeenCalledExactlyOnceWith(item.id, {
        expectedVersion: 2,
      })
      expect(result.synced).toBe(1)
      expect(await loadCachedShoppingListItems(WORKSPACE_ID)).toEqual(
        remote === 'reactivated' ? [item] : [],
      )
      expect(
        await countRetryableShoppingListOfflineMutations(WORKSPACE_ID),
      ).toBe(0)
    },
  )

  it.each(['ссылка', 'покупка', 'потерянный ответ'] as const)(
    'проверяет конфликт отметки и ссылки, если первой пришла %s',
    async (first) => {
      const owner = { actorUserId: ACTOR_USER_ID, workspaceId: WORKSPACE_ID }
      const productUrl = 'https://shop.example/tea'
      const shoppingRevision = '01952465-1c13-7425-a172-abcdaa6926ef'
      const expectedShoppingRevision = '01952465-1c13-7425-a172-abcdaa6926ed'
      const acknowledged = first === 'потерянный ответ'
      const current = {
        ...createShoppingListItemRecord('tea', 'Чай'),
        shoppingRevision: acknowledged
          ? shoppingRevision
          : '01952465-1c13-7425-a172-abcdaa6926ee',
        status: first === 'ссылка' ? 'new' : 'archived',
        productUrl: first === 'ссылка' ? productUrl : null,
        version: 2,
      }
      const api = createShoppingListApiClientMock({
        updateItem: vi.fn().mockRejectedValue(
          new ShoppingListApiError('changed', {
            code: 'chaos_inbox_version_conflict',
            details: current,
            status: 409,
          }),
        ),
      })
      await enqueueShoppingListOfflineMutation({
        ...owner,
        itemId: current.id,
        type: 'shopping.update',
        patch: {
          shoppingRevision,
          expectedShoppingRevision,
          ...(first === 'покупка'
            ? { productUrl }
            : {
                status: 'archived' as const,
                expectedVersion: 1,
                expectedFavorite: false,
              }),
        },
      })
      const result = await drainShoppingListOfflineQueue({ ...owner, api })
      expect(result.synced).toBe(acknowledged ? 1 : 0)
      expect(result.conflicted).toBe(acknowledged ? 0 : 1)
      expect(
        await countConflictedShoppingListOfflineMutations(WORKSPACE_ID),
      ).toBe(result.conflicted)
      expect(await loadCachedShoppingListItems(WORKSPACE_ID)).toEqual([current])
    },
  )

  it('сохраняет старый возврат и зависимое удаление до явного разрешения', async () => {
    const owner = { actorUserId: ACTOR_USER_ID, workspaceId: WORKSPACE_ID }
    const current = {
      ...createShoppingListItemRecord('milk', 'Молоко'),
      version: 5,
      shoppingCategory: 'other' as const,
    }
    const api = createShoppingListApiClientMock({
      updateItem: vi
        .fn()
        .mockResolvedValue({ ...current, shoppingCategory: 'groceries' }),
      removeItem: vi.fn().mockResolvedValue(undefined),
      listItems: vi.fn().mockResolvedValue([current]),
    })
    await enqueueShoppingListOfflineMutation({
      ...owner,
      itemId: current.id,
      type: 'shopping.update',
      patch: { status: 'new', shoppingCategory: 'groceries' },
    })
    const visible = await replaceCachedShoppingListItems(WORKSPACE_ID, [
      current,
    ])
    await enqueueShoppingListOfflineMutation({
      ...owner,
      itemId: current.id,
      type: 'shopping.delete',
    })
    const result = await drainShoppingListOfflineQueue({ ...owner, api })
    expect(api.updateItem).not.toHaveBeenCalled()
    expect(api.removeItem).not.toHaveBeenCalled()
    expect(result.synced).toBe(0)
    expect(result.conflicted).toBeGreaterThan(0)
    expect(visible).toEqual([current])
    resetShoppingListOfflineRuntimeForTests()
    expect(
      await countConflictedShoppingListOfflineMutations(WORKSPACE_ID),
    ).toBe(2)
    expect(
      (await drainShoppingListOfflineQueue({ ...owner, api })).processed,
    ).toBe(0)
    expect(await loadCachedShoppingListItems(WORKSPACE_ID)).toEqual([current])
  })

  it('отображает возврат со ссылкой поверх новой отметки до ответа API', async () => {
    const shoppingRevision = '01952465-1c13-7425-a172-abcdaa6926ef'
    const current = {
      ...createShoppingListItemRecord('tea', 'Чай'),
      shoppingRevision,
      version: 3,
      isFavorite: true,
      status: 'archived' as const,
    }
    const productUrl = 'https://shop.example/tea'
    await enqueueShoppingListOfflineMutation({
      workspaceId: WORKSPACE_ID,
      actorUserId: ACTOR_USER_ID,
      itemId: current.id,
      type: 'shopping.update',
      patch: {
        status: 'new',
        expectedVersion: 2,
        expectedFavorite: false,
        expectedShoppingRevision: shoppingRevision,
        productUrl,
      },
    })
    expect(
      await replaceCachedShoppingListItems(WORKSPACE_ID, [current]),
    ).toMatchObject([{ status: 'new', isFavorite: true, productUrl }])
  })

  it.each(['shopping.delete', 'shopping.update'] as const)(
    'keeps a reactivated item when replaying %s from an old queue',
    async (type) => {
      const item = {
        ...createShoppingListItemRecord('item-1', 'Milk'),
        version: 3,
      }
      const reject = vi.fn().mockRejectedValue(
        new ShoppingListApiError('Item changed', {
          code: 'chaos_inbox_version_conflict',
          details: item,
          status: 409,
        }),
      )
      const api = createShoppingListApiClientMock({
        removeItem: reject,
        updateItem: reject,
      })
      await enqueueShoppingListOfflineMutation({
        actorUserId: ACTOR_USER_ID,
        itemId: item.id,
        ...(type === 'shopping.delete'
          ? { type }
          : { type, patch: { status: 'archived' as const } }),
        workspaceId: WORKSPACE_ID,
      })
      const result = await drainShoppingListOfflineQueue({
        actorUserId: ACTOR_USER_ID,
        api,
        workspaceId: WORKSPACE_ID,
      })
      expect(reject).toHaveBeenCalledWith(
        item.id,
        type === 'shopping.delete'
          ? { expectedVersion: 1 }
          : { status: 'archived', expectedVersion: 1 },
      )
      expect(result).toEqual({
        conflicted: 1,
        failed: 0,
        processed: 1,
        synced: 0,
      })
      resetShoppingListOfflineRuntimeForTests()
      expect(
        await countConflictedShoppingListOfflineMutations(WORKSPACE_ID),
      ).toBe(1)
      expect(await loadCachedShoppingListItems(WORKSPACE_ID)).toEqual([item])
    },
  )

  it('treats an already missing item as a successful idempotent delete', async () => {
    const item = createShoppingListItemRecord('item-missing', 'Milk')
    const api = createShoppingListApiClientMock({
      removeItem: vi.fn().mockRejectedValue(
        new ShoppingListApiError('Chaos inbox item not found.', {
          code: 'chaos_inbox_item_not_found',
          status: 404,
        }),
      ),
    })

    await replaceCachedShoppingListItems(WORKSPACE_ID, [item])
    await enqueueShoppingListOfflineMutation({
      actorUserId: ACTOR_USER_ID,
      itemId: item.id,
      type: 'shopping.delete',
      workspaceId: WORKSPACE_ID,
    })

    const result = await drainShoppingListOfflineQueue({
      actorUserId: ACTOR_USER_ID,
      api,
      workspaceId: WORKSPACE_ID,
    })

    expect(result).toEqual({
      conflicted: 0,
      failed: 0,
      processed: 1,
      synced: 1,
    })
    expect(await loadCachedShoppingListItems(WORKSPACE_ID)).toEqual([])
    expect(
      await countConflictedShoppingListOfflineMutations(WORKSPACE_ID),
    ).toBe(0)
  })

  it('marks missing server items as terminal conflicts instead of retrying forever', async () => {
    const item = createShoppingListItemRecord('item-1', 'Milk')
    const api = createShoppingListApiClientMock({
      updateItem: vi.fn().mockRejectedValue(
        new ShoppingListApiError('Chaos inbox item not found.', {
          code: 'chaos_inbox_item_not_found',
          status: 404,
        }),
      ),
    })

    await replaceCachedShoppingListItems(WORKSPACE_ID, [item])
    await enqueueShoppingListOfflineMutation({
      actorUserId: ACTOR_USER_ID,
      itemId: item.id,
      patch: {
        status: 'archived',
      },
      type: 'shopping.update',
      workspaceId: WORKSPACE_ID,
    })

    const result = await drainShoppingListOfflineQueue({
      actorUserId: ACTOR_USER_ID,
      api,
      workspaceId: WORKSPACE_ID,
    })

    expect(result).toEqual({
      conflicted: 1,
      failed: 0,
      processed: 1,
      synced: 0,
    })
    expect(await countRetryableShoppingListOfflineMutations(WORKSPACE_ID)).toBe(
      0,
    )
    expect(
      await countConflictedShoppingListOfflineMutations(WORKSPACE_ID),
    ).toBe(1)
  })
})

function createShoppingListApiClientMock(
  overrides: Partial<ShoppingListApiClient>,
): ShoppingListApiClient {
  return {
    createItem: vi.fn(),
    listItems: vi.fn(),
    removeItem: vi.fn(),
    updateItem: vi.fn(),
    ...overrides,
  }
}

function createShoppingListItemRecord(
  itemId: string,
  text: string,
): ChaosInboxItemRecord {
  return {
    activatedAt: '2026-05-04T10:00:00.000Z',
    completedAt: null,
    convertedNoteId: null,
    convertedTaskId: null,
    createdAt: '2026-05-04T10:00:00.000Z',
    deletedAt: null,
    dueDate: null,
    id: itemId,
    isFavorite: false,
    kind: 'shopping',
    linkedTaskDeleted: false,
    priority: null,
    shoppingCategory: null,
    source: 'manual',
    sphereId: null,
    status: 'new',
    text,
    updatedAt: '2026-05-04T10:00:00.000Z',
    userId: ACTOR_USER_ID,
    version: 1,
    workspaceId: WORKSPACE_ID,
  }
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })

  return { promise, resolve }
}
