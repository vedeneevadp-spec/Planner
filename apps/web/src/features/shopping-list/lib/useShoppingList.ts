import {
  chaosInboxItemRecordSchema,
  type ChaosInboxItemUpdateInput,
  generateUuidV7,
  nextShoppingRevision,
  shoppingProductUrlSchema,
} from '@planner/contracts'
import {
  type QueryClient,
  skipToken,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { useCallback, useEffect, useMemo, useState } from 'react'

import { useSessionFeatureReadiness } from '@/features/session'
import {
  createOfflineDrainCoordinator,
  useOfflineQueueDrain,
} from '@/shared/lib/offline-sync'

import {
  acceptShoppingListServerItem,
  applyShoppingListItemPatch,
  countRetryableShoppingListOfflineMutations,
  createOptimisticShoppingListItem,
  enqueueShoppingListOfflineMutation,
  isShoppingListOfflineStorageAvailable,
  listConflictedShoppingListOfflineMutations,
  listRetryableShoppingListOfflineMutations,
  loadCachedShoppingListItems,
  loadCachedShoppingListSnapshot,
  removeCachedShoppingListItem,
  replaceCachedShoppingListItems,
  saveCachedShoppingListChange,
  type ShoppingListChange,
  type ShoppingListOfflineMutationInput,
  type ShoppingListOfflineMutationRecord,
} from './offline-shopping-list-store'
import {
  drainShoppingListOfflineQueue,
  isShoppingListNetworkError,
  type ShoppingListOfflineDrainResult,
} from './offline-shopping-list-sync'
import {
  createShoppingListApiClient,
  type ShoppingListApiClient,
  ShoppingListApiError,
  type ShoppingListItemCreateInput,
} from './shopping-list-api'
import {
  type ShoppingListItem,
  sortActiveShoppingListItems,
  sortCompletedShoppingListItems,
} from './shopping-list-sort'
import {
  findShoppingListItemByText,
  formatShoppingListText,
  isActiveShoppingListTextItem,
} from './shopping-list-text'

const SHOPPING_LIST_READ_RETRY_LIMIT = 2

function shoppingListQueryKey(workspaceId: string) {
  return ['shopping-list', workspaceId] as const
}

export async function applyShoppingChange(
  client: QueryClient,
  workspaceId: string,
  event: ShoppingListChange,
) {
  const restored = 'restored' in event && event.restored
  const item = restored ? chaosInboxItemRecordSchema.parse(event) : event
  const key = shoppingListQueryKey(workspaceId)
  const state = client.getQueryState<ShoppingListItem[]>(key)
  if (
    item.workspaceId !== workspaceId ||
    ('kind' in item && (item.kind !== 'shopping' || item.deletedAt)) ||
    state?.fetchStatus !== 'idle' ||
    state.isInvalidated ||
    !state.data ||
    client.getQueryData([...key, 'read-error']) !== null
  )
    return false

  const removed = 'deletedId' in item
  const id = removed ? item.deletedId : item.id
  const previous = state.data.find((entry) => entry.id === id)
  if (
    !removed &&
    (restored
      ? previous || item.status !== 'new'
      : (previous?.version ?? 0) + 1 !== item.version)
  )
    return false
  const saved = await saveCachedShoppingListChange(
    workspaceId,
    item,
    previous ?? null,
  )
  if (!saved || client.getQueryState(key) !== state) return false
  client.setQueryData(
    key,
    removed
      ? removeShoppingListItemRecord(state.data, id)
      : replaceShoppingListItemRecord(state.data, item),
  )
  return true
}

function shoppingListOfflineStatusQueryKey(
  workspaceId: string,
  actorUserId?: string,
) {
  return [
    'shopping-list-offline-status',
    workspaceId,
    actorUserId ?? 'pending',
  ] as const
}

export interface ShoppingListItemDraft extends ShoppingListItemCreateInput {
  workspaceId?: string
}
export interface ShoppingListOfflineStatus {
  conflictedMutationCount: number
  review: ShoppingListOfflineMutationRecord | undefined
  hasNetworkError: boolean
  hasSyncError: boolean
  queuedMutationCount: number
}

interface ShoppingListCacheState {
  cacheIdentity: string
  lastSuccessfulSyncAt: string | null
}
export {
  isShoppingListItemCompleted,
  type ShoppingListItem,
  sortActiveShoppingListItems,
  sortCompletedShoppingListItems,
} from './shopping-list-sort'
export {
  findShoppingListItemByText,
  formatShoppingListText,
  isActiveShoppingListTextItem,
} from './shopping-list-text'

class ShoppingListApiUnavailableError extends Error {
  constructor() {
    super('Shopping list session is not ready.')
    this.name = 'ShoppingListApiUnavailableError'
  }
}

class ShoppingListOfflinePersistenceError extends Error {
  constructor(options?: ErrorOptions) {
    super(
      'Не удалось сохранить покупку на устройстве. Проверьте доступное место и повторите.',
      options,
    )
    this.name = 'ShoppingListOfflinePersistenceError'
  }
}

const shoppingListDrainCoordinator = createOfflineDrainCoordinator<
  string,
  ShoppingListOfflineDrainResult
>()
const shoppingListMutationTails = new Map<string, Promise<void>>()
const shoppingListQueueRevisions = new Map<string, number>()
const shoppingListCompletedDrainRevisions = new Map<string, number>()

export function useShoppingListItems(options: { enabled?: boolean } = {}) {
  const shoppingListApi = useShoppingListApi(options)
  const { api, apiConfig, session, workspaceId } = shoppingListApi
  const queryClient = useQueryClient()
  const queryKey = useMemo(
    () => shoppingListQueryKey(workspaceId),
    [workspaceId],
  )
  const cacheIdentity = workspaceId
  const [cacheHydration, setCacheHydration] =
    useState<ShoppingListCacheState | null>(null)
  const [syncFreshness, setSyncFreshness] =
    useState<ShoppingListCacheState | null>(null)
  const readErrorQueryKey = [...queryKey, 'read-error'] as const
  // All observers share the fallback outcome, just as they share the item data.
  const { data: readError } = useQuery<unknown>({
    enabled: false,
    initialData: null,
    queryFn: skipToken,
    queryKey: readErrorQueryKey,
  })
  const isCacheHydrating =
    options.enabled !== false &&
    workspaceId !== 'pending' &&
    cacheHydration?.cacheIdentity !== cacheIdentity
  const lastSuccessfulSyncAt =
    syncFreshness?.cacheIdentity === cacheIdentity
      ? syncFreshness.lastSuccessfulSyncAt
      : null

  const drainQueuedMutations = useCallback(async () => {
    if (!api || !session) {
      return
    }

    await drainQueuedShoppingListMutations({
      actorUserId: session.actorUserId,
      api,
      queryClient,
      workspaceId: session.workspaceId,
    })
  }, [api, queryClient, session])

  // A shared purchase may have been queued for a workspace that is not open.
  const drainOtherWorkspaces = useCallback(async () => {
    if (!session || !apiConfig || isBrowserOfflineNow()) return
    for (const workspace of session.workspaces) {
      if (workspace.id === session.workspaceId) continue
      if (
        await countRetryableShoppingListOfflineMutations(
          workspace.id,
          session.actorUserId,
        )
      ) {
        requestQueuedShoppingListMutationDrain({
          actorUserId: session.actorUserId,
          api: createShoppingListApiClient({
            ...apiConfig,
            workspaceId: workspace.id,
          }),
          queryClient,
          workspaceId: workspace.id,
        })
      }
    }
  }, [apiConfig, queryClient, session])
  useOfflineQueueDrain({
    drain: drainOtherWorkspaces,
    enabled: Boolean(apiConfig && session),
  })

  useEffect(() => {
    if (options.enabled === false || !session) {
      return
    }

    let isActive = true

    void loadCachedShoppingListSnapshot(session.workspaceId)
      .then((cachedSnapshot) => {
        if (!isActive || !cachedSnapshot) {
          return
        }

        setSyncFreshness({
          cacheIdentity,
          lastSuccessfulSyncAt: cachedSnapshot.lastSuccessfulSyncAt,
        })
        queryClient.setQueryData<ShoppingListItem[]>(
          queryKey,
          (currentItems) => currentItems ?? cachedSnapshot.items,
        )
      })
      .catch((error) => {
        console.warn('Failed to read cached shopping list.', error)
      })
      .finally(() => {
        if (isActive) {
          setCacheHydration({ cacheIdentity, lastSuccessfulSyncAt: null })
        }
      })

    return () => {
      isActive = false
    }
  }, [cacheIdentity, options.enabled, queryClient, queryKey, session])

  useOfflineQueueDrain({
    drain: drainQueuedMutations,
    enabled: Boolean(api && session),
  })

  const query = useQuery({
    enabled: Boolean(api && session),
    queryFn: async ({ signal }) => {
      if (!session) {
        throw new Error(
          'Planner session is required to load shopping list items.',
        )
      }

      try {
        await drainQueuedMutations()
        signal.throwIfAborted()

        const items = await requireShoppingListApi(api).listItems(signal)
        signal.throwIfAborted()
        const syncedAt = new Date().toISOString()
        queryClient.setQueryData(readErrorQueryKey, null)

        let visible
        try {
          visible = await replaceCachedShoppingListItems(
            session.workspaceId,
            items,
            syncedAt,
            session.actorUserId,
          )
        } catch (error) {
          console.warn('Failed to cache shopping list items.', error)
        }
        setSyncFreshness({
          cacheIdentity,
          lastSuccessfulSyncAt: syncedAt,
        })

        return visible ?? items
      } catch (error) {
        // Cancelled reads must not publish an error to other query observers.
        signal.throwIfAborted()
        const failureCount =
          queryClient.getQueryState(queryKey)?.fetchFailureCount ?? 0

        // Keep cached data visible while React Query retries a transient failure.
        // Returning the cache earlier would turn that failure into a fresh success.
        if (
          isShoppingListNetworkError(error) &&
          failureCount >= SHOPPING_LIST_READ_RETRY_LIMIT
        ) {
          const cachedSnapshot = await loadCachedShoppingListSnapshot(
            session.workspaceId,
          )
          signal.throwIfAborted()

          if (cachedSnapshot) {
            queryClient.setQueryData(readErrorQueryKey, error)
            setSyncFreshness({
              cacheIdentity,
              lastSuccessfulSyncAt: cachedSnapshot.lastSuccessfulSyncAt,
            })
            return cachedSnapshot.items
          }
        }

        throw error
      }
    },
    queryKey,
    retry: (failureCount, error) =>
      !(error instanceof DOMException && error.name === 'AbortError') &&
      failureCount < SHOPPING_LIST_READ_RETRY_LIMIT,
    staleTime: () => (queryClient.getQueryData(readErrorQueryKey) ? 0 : 30_000),
  })

  return {
    ...query,
    hasNetworkReadError: isShoppingListNetworkError(readError ?? query.error),
    isCacheHydrating: query.data === undefined && isCacheHydrating,
    isShowingCachedData: Boolean(readError),
    lastSuccessfulSyncAt,
    readError,
    readiness: shoppingListApi.getReadiness({
      hasCachedData: query.data !== undefined,
    }),
    retrySession: shoppingListApi.sessionQuery.refetch,
  }
}

export function useShoppingListSyncStatus(options: { enabled?: boolean } = {}) {
  const queryClient = useQueryClient()
  const { api, session, workspaceId } = useShoppingListApi(options)
  const isEnabled = options.enabled !== false && Boolean(session)
  const queryKey = useMemo(
    () => shoppingListOfflineStatusQueryKey(workspaceId, session?.actorUserId),
    [session?.actorUserId, workspaceId],
  )
  const statusQuery = useQuery({
    enabled: isEnabled,
    networkMode: 'always',
    queryFn: () =>
      loadShoppingListOfflineStatus(workspaceId, session?.actorUserId),
    queryKey,
    refetchInterval: 10_000,
    staleTime: 5_000,
  })
  const acceptServer = useMutation({
    networkMode: 'always',
    mutationFn: async (id: string) => {
      if (!session) return
      await acceptShoppingListServerItem(workspaceId, session.actorUserId, id)
      await refreshShoppingListOfflineStatus(
        queryClient,
        workspaceId,
        session.actorUserId,
      )
    },
  })
  const retryMutation = useMutation({
    networkMode: 'always',
    mutationFn: async () => {
      if (api && session) {
        await drainQueuedShoppingListMutations({
          actorUserId: session.actorUserId,
          api,
          queryClient,
          workspaceId: session.workspaceId,
        })
      }

      return loadShoppingListOfflineStatus(workspaceId, session?.actorUserId)
    },
    onSuccess: (status) => {
      queryClient.setQueryData(queryKey, status)
    },
  })
  const retry = useCallback(() => retryMutation.mutateAsync(), [retryMutation])

  useOfflineQueueDrain({
    drain: retry,
    drainOnMount: false,
    enabled: isEnabled && Boolean(api),
  })

  return {
    conflictedMutationCount: statusQuery.data?.conflictedMutationCount ?? 0,
    review: statusQuery.data?.review,
    acceptServerItem: acceptServer.mutate,
    error: statusQuery.error ?? retryMutation.error ?? acceptServer.error,
    hasNetworkError: statusQuery.data?.hasNetworkError ?? false,
    hasSyncError: statusQuery.data?.hasSyncError ?? false,
    isPending: statusQuery.isPending,
    isSyncing: retryMutation.isPending || acceptServer.isPending,
    queuedMutationCount: statusQuery.data?.queuedMutationCount ?? 0,
    retry,
  }
}

export function useCreateShoppingListItem() {
  const { apiConfig, session } = useSessionFeatureReadiness()
  const queryClient = useQueryClient()

  return useMutation({
    networkMode: 'always',
    mutationFn: async (input: string | ShoppingListItemDraft) => {
      if (!session) {
        throw new Error(
          'Planner session is required to create shopping list items.',
        )
      }

      const itemInput = normalizeShoppingListItemDraft(input)
      const workspaceId = itemInput.workspaceId ?? session.workspaceId
      if (workspaceId !== session.workspaceId) {
        const membership = session.workspaces.find(
          (item) => item.id === workspaceId,
        )
        if (
          !membership ||
          (membership.kind === 'shared'
            ? membership.role !== 'owner' && !membership.groupRole
            : membership.role === 'guest')
        ) {
          throw new Error(
            'Нет доступа для добавления покупки в это пространство.',
          )
        }
      }
      const queryKey = shoppingListQueryKey(workspaceId)
      const api = apiConfig
        ? createShoppingListApiClient({ ...apiConfig, workspaceId })
        : null
      return runShoppingListMutationSerially(
        `${session.actorUserId}:${workspaceId}`,
        async () => {
          const previousItems =
            queryClient.getQueryData<ShoppingListItem[]>(queryKey) ??
            (await loadCachedShoppingListItems(workspaceId))
          const replay =
            itemInput.id &&
            previousItems.find((item) => item.id === itemInput.id)
          if (replay)
            return { ...replay, creationOutcome: 'duplicate' as const }
          const existingItem = itemInput.productUrl
            ? (previousItems.find(
                (item) => item.productUrl === itemInput.productUrl,
              ) ??
              findShoppingListItemByText(
                previousItems.filter((item) => !item.productUrl),
                itemInput.text,
              ))
            : findShoppingListItemByText(previousItems, itemInput.text)

          if (existingItem) {
            let patch: ChaosInboxItemUpdateInput = {}
            const restored = !isActiveShoppingListTextItem(existingItem)
            if (restored) patch.status = 'new'
            if (itemInput.productUrl && !existingItem.productUrl)
              patch.productUrl = itemInput.productUrl
            if (Object.keys(patch).length === 0)
              return { ...existingItem, creationOutcome: 'duplicate' as const }
            const creationOutcome = restored
              ? ('restored' as const)
              : ('updated' as const)
            if (itemInput.shoppingCategory != null)
              patch.shoppingCategory = itemInput.shoppingCategory
            patch = shoppingPatch(existingItem, patch)
            const optimisticItem = applyShoppingListItemPatch(
              existingItem,
              patch,
            )
            const queued = await persistQueuedShoppingListMutation({
              api,
              baseItems: previousItems,
              mutation: {
                actorUserId: session.actorUserId,
                itemId: existingItem.id,
                baseRevision: existingItem.shoppingRevision,
                patch,
                type: 'shopping.update',
                workspaceId,
              },
              optimisticItem,
              queryClient,
              queryKey,
            })

            if (queued) {
              return { ...optimisticItem, creationOutcome }
            }

            assertShoppingListNetworkFallbackAvailable()
            queryClient.setQueryData<ShoppingListItem[]>(
              queryKey,
              (current = previousItems) =>
                replaceShoppingListItemRecord(current, optimisticItem),
            )
            await saveCachedShoppingListChange(workspaceId, optimisticItem)

            try {
              const updatedItem = await requireShoppingListApi(api).updateItem(
                existingItem.id,
                patch,
              )

              queryClient.setQueryData<ShoppingListItem[]>(
                queryKey,
                (current = []) =>
                  replaceShoppingListItemRecord(current, updatedItem),
              )
              await saveCachedShoppingListChange(workspaceId, updatedItem)

              return { ...updatedItem, creationOutcome }
            } catch (error) {
              await restoreShoppingListItem({
                error,
                index: previousItems.findIndex(
                  (item) => item.id === existingItem.id,
                ),
                item: existingItem,
                queryClient,
                queryKey,
                workspaceId,
              })

              throw error
            }
          }

          const itemId = itemInput.id ?? generateUuidV7()
          const optimisticItem = createOptimisticShoppingListItem(
            {
              ...itemInput,
              id: itemId,
            },
            {
              actorUserId: session.actorUserId,
              workspaceId,
            },
          )
          const queued = await persistQueuedShoppingListMutation({
            api,
            baseItems: previousItems,
            mutation: {
              actorUserId: session.actorUserId,
              isFavorite: optimisticItem.isFavorite,
              itemId,
              priority: optimisticItem.priority,
              ...(optimisticItem.productUrl
                ? { productUrl: optimisticItem.productUrl }
                : {}),
              shoppingCategory: optimisticItem.shoppingCategory,
              text: optimisticItem.text,
              type: 'shopping.create',
              workspaceId,
            },
            optimisticItem,
            queryClient,
            queryKey,
          })

          if (queued) {
            return { ...optimisticItem, creationOutcome: 'created' as const }
          }

          assertShoppingListNetworkFallbackAvailable()
          queryClient.setQueryData<ShoppingListItem[]>(queryKey, (current) =>
            replaceShoppingListItemRecord(
              current ?? previousItems,
              optimisticItem,
            ),
          )
          await saveCachedShoppingListChange(workspaceId, optimisticItem)

          try {
            const createdItem = await requireShoppingListApi(api).createItem({
              ...itemInput,
              id: itemId,
            })

            queryClient.setQueryData<ShoppingListItem[]>(
              queryKey,
              (current = []) =>
                replaceShoppingListItemRecord(current, createdItem),
            )
            await saveCachedShoppingListChange(workspaceId, createdItem)

            return { ...createdItem, creationOutcome: 'created' as const }
          } catch (error) {
            await removeOptimisticShoppingListItem({
              itemId,
              queryClient,
              queryKey,
              workspaceId,
            })

            throw error
          }
        },
      )
    },
  })
}

export function useUpdateShoppingListItem() {
  const { api, session, workspaceId } = useShoppingListApi()
  const queryClient = useQueryClient()
  const queryKey = useMemo(
    () => shoppingListQueryKey(workspaceId),
    [workspaceId],
  )

  return useMutation({
    networkMode: 'always',
    mutationFn: async (input: {
      itemId: string
      patch: ChaosInboxItemUpdateInput
    }) => {
      if (!session) {
        throw new Error(
          'Planner session is required to update shopping list items.',
        )
      }

      return runShoppingListMutationSerially(
        `${session.actorUserId}:${session.workspaceId}`,
        async () => {
          const previousItems =
            queryClient.getQueryData<ShoppingListItem[]>(queryKey) ??
            (await loadCachedShoppingListItems(session.workspaceId))
          const currentItem = previousItems.find(
            (item) => item.id === input.itemId,
          )

          if (!currentItem) {
            throw new Error(
              `Shopping list item "${input.itemId}" was not found.`,
            )
          }

          const patch = shoppingPatch(currentItem, input.patch)
          const optimisticItem = applyShoppingListItemPatch(currentItem, patch)
          const queued = await persistQueuedShoppingListMutation({
            api,
            baseItems: previousItems,
            mutation: {
              actorUserId: session.actorUserId,
              itemId: input.itemId,
              baseRevision: currentItem.shoppingRevision,
              patch,
              type: 'shopping.update',
              workspaceId: session.workspaceId,
            },
            optimisticItem,
            queryClient,
            queryKey,
          })

          if (queued) {
            return optimisticItem
          }

          assertShoppingListNetworkFallbackAvailable()
          queryClient.setQueryData<ShoppingListItem[]>(
            queryKey,
            (current = previousItems) =>
              replaceShoppingListItemRecord(current, optimisticItem),
          )
          await saveCachedShoppingListChange(
            session.workspaceId,
            optimisticItem,
          )

          try {
            const updatedItem = await requireShoppingListApi(api).updateItem(
              input.itemId,
              patch,
            )

            queryClient.setQueryData<ShoppingListItem[]>(
              queryKey,
              (current = []) =>
                replaceShoppingListItemRecord(current, updatedItem),
            )
            await saveCachedShoppingListChange(session.workspaceId, updatedItem)

            return updatedItem
          } catch (error) {
            await restoreShoppingListItem({
              error,
              index: previousItems.findIndex(
                (item) => item.id === currentItem.id,
              ),
              item: currentItem,
              queryClient,
              queryKey,
              workspaceId: session.workspaceId,
            })

            throw error
          }
        },
      )
    },
  })
}

export function useRemoveShoppingListItem() {
  const { api, session, workspaceId } = useShoppingListApi()
  const queryClient = useQueryClient()
  const queryKey = useMemo(
    () => shoppingListQueryKey(workspaceId),
    [workspaceId],
  )

  return useMutation({
    networkMode: 'always',
    mutationFn: async (itemId: string) => {
      if (!session) {
        throw new Error(
          'Planner session is required to remove shopping list items.',
        )
      }

      return runShoppingListMutationSerially(
        `${session.actorUserId}:${session.workspaceId}`,
        async () => {
          const previousItems =
            queryClient.getQueryData<ShoppingListItem[]>(queryKey) ??
            (await loadCachedShoppingListItems(session.workspaceId))
          const previousItemIndex = previousItems.findIndex(
            (item) => item.id === itemId,
          )
          const previousItem =
            previousItemIndex >= 0
              ? previousItems[previousItemIndex]
              : undefined

          if (!previousItem) {
            return
          }

          const queued = await persistQueuedShoppingListMutation({
            api,
            baseItems: previousItems,
            mutation: {
              actorUserId: session.actorUserId,
              itemId,
              expectedVersion: previousItem.version,
              expectedShoppingRevision: previousItem.shoppingRevision,
              type: 'shopping.delete',
              workspaceId: session.workspaceId,
            },
            queryClient,
            queryKey,
            removeCachedItemId: itemId,
          })

          if (queued) {
            return
          }

          assertShoppingListNetworkFallbackAvailable()
          queryClient.setQueryData<ShoppingListItem[]>(queryKey, (current) =>
            removeShoppingListItemRecord(current ?? previousItems, itemId),
          )
          await removeCachedShoppingListItem(session.workspaceId, itemId)

          try {
            await requireShoppingListApi(api).removeItem(itemId, {
              expectedVersion: previousItem.version,
              expectedShoppingRevision: previousItem.shoppingRevision,
            })
          } catch (error) {
            if (
              error instanceof ShoppingListApiError &&
              error.code === 'chaos_inbox_version_conflict'
            ) {
              await queryClient.invalidateQueries({ queryKey })
              return
            }
            await restoreShoppingListItem({
              index: previousItemIndex,
              item: previousItem,
              queryClient,
              queryKey,
              workspaceId: session.workspaceId,
            })

            throw error
          }
        },
      )
    },
  })
}

export function useShoppingListSummary(options: { enabled?: boolean } = {}) {
  const itemsQuery = useShoppingListItems(options)

  const summary = useMemo(() => {
    const items = itemsQuery.data ?? []
    const activeItems = sortActiveShoppingListItems(items)
    const completedItems = sortCompletedShoppingListItems(items)

    return {
      activeItemCount: activeItems.length,
      activeItems,
      completedItemCount: completedItems.length,
      completedItems,
      totalItemCount: items.length,
    }
  }, [itemsQuery.data])

  return {
    ...itemsQuery,
    ...summary,
  }
}

function useShoppingListApi(options: { enabled?: boolean } = {}) {
  const sessionReadiness = useSessionFeatureReadiness({
    enabled: options.enabled,
  })
  const { apiConfig } = sessionReadiness
  const api = useMemo(
    () => (apiConfig ? createShoppingListApiClient(apiConfig) : null),
    [apiConfig],
  )

  return {
    api,
    ...sessionReadiness,
  }
}

function normalizeShoppingListItemDraft(
  input: string | ShoppingListItemDraft,
): ShoppingListItemDraft {
  if (typeof input === 'string') {
    return {
      text: formatShoppingListText(input),
    }
  }

  return {
    ...input,
    ...(input.productUrl != null
      ? { productUrl: shoppingProductUrlSchema.parse(input.productUrl) }
      : {}),
    text: formatShoppingListText(input.text),
  }
}

function replaceShoppingListItemRecord(
  items: ShoppingListItem[],
  nextItem: ShoppingListItem,
): ShoppingListItem[] {
  const existingIndex = items.findIndex((item) => item.id === nextItem.id)

  if (existingIndex === -1) {
    return [nextItem, ...items]
  }

  return items.map((item) => (item.id === nextItem.id ? nextItem : item))
}

function removeShoppingListItemRecord(
  items: ShoppingListItem[],
  itemId: string,
): ShoppingListItem[] {
  return items.filter((item) => item.id !== itemId)
}

export function restoreShoppingListItemRecordAtIndex(
  items: ShoppingListItem[],
  item: ShoppingListItem,
  index: number,
): ShoppingListItem[] {
  const withoutItem = removeShoppingListItemRecord(items, item.id)
  const insertionIndex = Math.min(Math.max(index, 0), withoutItem.length)

  return [
    ...withoutItem.slice(0, insertionIndex),
    item,
    ...withoutItem.slice(insertionIndex),
  ]
}

async function restoreShoppingListItem(input: {
  error?: unknown
  index: number
  item: ShoppingListItem
  queryClient: QueryClient
  queryKey: ReturnType<typeof shoppingListQueryKey>
  workspaceId: string
}): Promise<void> {
  if (
    input.error instanceof ShoppingListApiError &&
    input.error.code === 'chaos_inbox_version_conflict'
  ) {
    await input.queryClient.invalidateQueries({ queryKey: input.queryKey })
    return
  }
  input.queryClient.setQueryData<ShoppingListItem[]>(
    input.queryKey,
    (current = []) =>
      restoreShoppingListItemRecordAtIndex(current, input.item, input.index),
  )
  await saveCachedShoppingListChange(input.workspaceId, input.item)
}

async function removeOptimisticShoppingListItem(input: {
  itemId: string
  queryClient: QueryClient
  queryKey: ReturnType<typeof shoppingListQueryKey>
  workspaceId: string
}): Promise<void> {
  input.queryClient.setQueryData<ShoppingListItem[]>(
    input.queryKey,
    (current = []) => removeShoppingListItemRecord(current, input.itemId),
  )
  await removeCachedShoppingListItem(input.workspaceId, input.itemId)
}

function requireShoppingListApi(
  api: ShoppingListApiClient | null,
): ShoppingListApiClient {
  if (!api) {
    throw new ShoppingListApiUnavailableError()
  }

  return api
}

interface PersistQueuedShoppingListMutationInput {
  api: ShoppingListApiClient | null
  baseItems: ShoppingListItem[]
  mutation: ShoppingListOfflineMutationInput
  optimisticItem?: ShoppingListItem | undefined
  queryClient: QueryClient
  queryKey: ReturnType<typeof shoppingListQueryKey>
  removeCachedItemId?: string | undefined
}

async function persistQueuedShoppingListMutation({
  api,
  baseItems,
  mutation,
  optimisticItem,
  queryClient,
  queryKey,
  removeCachedItemId,
}: PersistQueuedShoppingListMutationInput): Promise<boolean> {
  if (!isShoppingListOfflineStorageAvailable()) {
    return false
  }

  try {
    const queuedMutation = await enqueueShoppingListOfflineMutation(mutation, {
      optimisticItem,
      removeCachedItemId,
    })

    if (!queuedMutation) {
      return false
    }

    incrementShoppingListQueueRevision(
      mutation.actorUserId,
      mutation.workspaceId,
    )

    if (optimisticItem) {
      queryClient.setQueryData<ShoppingListItem[]>(
        queryKey,
        (current = baseItems) =>
          replaceShoppingListItemRecord(current, optimisticItem),
      )
    } else if (removeCachedItemId) {
      queryClient.setQueryData<ShoppingListItem[]>(
        queryKey,
        (current = baseItems) =>
          removeShoppingListItemRecord(current, removeCachedItemId),
      )
    }

    scheduleShoppingListOfflineSync({
      actorUserId: mutation.actorUserId,
      api,
      queryClient,
      workspaceId: mutation.workspaceId,
    })

    return true
  } catch (error) {
    if (isBrowserOfflineNow()) {
      throw new ShoppingListOfflinePersistenceError({ cause: error })
    }

    return false
  }
}

function scheduleShoppingListOfflineSync(input: {
  actorUserId: string
  api: ShoppingListApiClient | null
  queryClient: QueryClient
  workspaceId: string
}): void {
  void refreshShoppingListOfflineStatus(
    input.queryClient,
    input.workspaceId,
    input.actorUserId,
  )
    .catch((error) => {
      console.warn('Failed to refresh shopping offline status.', error)
    })
    .finally(() => {
      if (!input.api) {
        return
      }

      requestQueuedShoppingListMutationDrain({
        actorUserId: input.actorUserId,
        api: input.api,
        queryClient: input.queryClient,
        workspaceId: input.workspaceId,
      })
    })
}

function requestQueuedShoppingListMutationDrain(input: {
  actorUserId: string
  api: ShoppingListApiClient
  queryClient: QueryClient
  workspaceId: string
}): void {
  const scopeKey = getShoppingListMutationScopeKey(
    input.actorUserId,
    input.workspaceId,
  )
  const requestedRevision = shoppingListQueueRevisions.get(scopeKey) ?? 0

  void drainQueuedShoppingListMutations(input)
    .then((result) => {
      if (
        result.failed > 0 ||
        (shoppingListCompletedDrainRevisions.get(scopeKey) ?? 0) >=
          requestedRevision
      ) {
        return result
      }

      // This request joined a drain that started before its mutation was
      // queued. A second pass picks up that newer command.
      return drainQueuedShoppingListMutations(input)
    })
    .catch((error) => {
      console.warn('Failed to drain shopping offline mutations.', error)
    })
}

async function runShoppingListMutationSerially<T>(
  scopeKey: string,
  action: () => Promise<T>,
): Promise<T> {
  const previousTail = shoppingListMutationTails.get(scopeKey)
  const result = (previousTail ?? Promise.resolve())
    .catch(() => undefined)
    .then(action)
  const nextTail = result.then(
    () => undefined,
    () => undefined,
  )

  shoppingListMutationTails.set(scopeKey, nextTail)

  try {
    return await result
  } finally {
    if (shoppingListMutationTails.get(scopeKey) === nextTail) {
      shoppingListMutationTails.delete(scopeKey)
    }
  }
}

function assertShoppingListNetworkFallbackAvailable(): void {
  if (isBrowserOfflineNow()) {
    throw new ShoppingListOfflinePersistenceError()
  }
}

function isBrowserOfflineNow(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false
}

function incrementShoppingListQueueRevision(
  actorUserId: string,
  workspaceId: string,
): void {
  const scopeKey = getShoppingListMutationScopeKey(actorUserId, workspaceId)
  shoppingListQueueRevisions.set(
    scopeKey,
    (shoppingListQueueRevisions.get(scopeKey) ?? 0) + 1,
  )
}

function getShoppingListMutationScopeKey(
  actorUserId: string,
  workspaceId: string,
): string {
  return `${actorUserId}:${workspaceId}`
}

function shoppingPatch(
  item: ShoppingListItem,
  patch: ChaosInboxItemUpdateInput,
): ChaosInboxItemUpdateInput {
  const shoppingRevision = nextShoppingRevision(patch)
  if (!shoppingRevision && patch.priority === undefined) return patch
  return {
    ...patch,
    shoppingRevision,
    expectedShoppingRevision: item.shoppingRevision,
    ...(patch.status === 'archived' || patch.status === 'new'
      ? {
          expectedVersion: item.version,
          expectedFavorite: item.isFavorite,
        }
      : item.shoppingRevision
        ? {}
        : { expectedVersion: item.version }),
  }
}

async function drainQueuedShoppingListMutations(input: {
  actorUserId: string
  api: ShoppingListApiClient
  queryClient: QueryClient
  workspaceId: string
}): Promise<ShoppingListOfflineDrainResult> {
  const scopeKey = getShoppingListMutationScopeKey(
    input.actorUserId,
    input.workspaceId,
  )

  return shoppingListDrainCoordinator.drain(scopeKey, async () => {
    const drainRevision = shoppingListQueueRevisions.get(scopeKey) ?? 0
    const queryKey = shoppingListQueryKey(input.workspaceId)
    let confirmedItems = 0
    const result = await drainShoppingListOfflineQueue({
      actorUserId: input.actorUserId,
      api: input.api,
      onItemDeleted: (itemId, mutation) => {
        if (mutation.attemptCount === 1) confirmedItems++
        input.queryClient.setQueryData<ShoppingListItem[]>(
          queryKey,
          (current = []) => removeShoppingListItemRecord(current, itemId),
        )
      },
      onItemSynced: (item, mutation) => {
        const updateConfirmed =
          mutation.type === 'shopping.update' &&
          ((mutation.patch.expectedVersion !== undefined &&
            (item.status === 'new' ||
              (mutation.patch.shoppingRevision !== undefined &&
                item.shoppingRevision === mutation.patch.shoppingRevision) ||
              (mutation.patch.expectedFavorite !== undefined &&
                item.isFavorite !== mutation.patch.expectedFavorite &&
                item.version === mutation.patch.expectedVersion + 2))) ||
            input.queryClient
              .getQueryData<ShoppingListItem[]>(queryKey)
              ?.some(
                (entry) =>
                  entry.id === item.id && entry.version === item.version,
              ))
        if (
          mutation.attemptCount === 1 &&
          ((mutation.type === 'shopping.create' && item.version === 1) ||
            mutation.type === 'shopping.delete' ||
            updateConfirmed)
        )
          confirmedItems++
        input.queryClient.setQueryData<ShoppingListItem[]>(
          queryKey,
          (current = []) => replaceShoppingListItemRecord(current, item),
        )
      },
      workspaceId: input.workspaceId,
    })

    // The write response already updated both caches. Keep reconciliation
    // for concurrent or failed reads, retries and later versions.
    const confirmed =
      result.synced === confirmedItems &&
      result.failed === 0 &&
      input.queryClient.getQueryData([...queryKey, 'read-error']) === null &&
      !input.queryClient.isFetching({ queryKey, exact: true })
    if ((result.synced > 0 && !confirmed) || result.conflicted > 0) {
      void input.queryClient.invalidateQueries({ queryKey }).catch((error) => {
        console.warn('Failed to refresh the synced shopping list.', error)
      })
    }

    await refreshShoppingListOfflineStatus(
      input.queryClient,
      input.workspaceId,
      input.actorUserId,
    )
    shoppingListCompletedDrainRevisions.set(
      scopeKey,
      Math.max(
        shoppingListCompletedDrainRevisions.get(scopeKey) ?? 0,
        drainRevision,
      ),
    )

    return result
  })
}

async function refreshShoppingListOfflineStatus(
  queryClient: QueryClient,
  workspaceId: string,
  actorUserId?: string,
): Promise<void> {
  queryClient.setQueryData(
    shoppingListOfflineStatusQueryKey(workspaceId, actorUserId),
    await loadShoppingListOfflineStatus(workspaceId, actorUserId),
  )
}

async function loadShoppingListOfflineStatus(
  workspaceId: string,
  actorUserId?: string,
): Promise<ShoppingListOfflineStatus> {
  const mutations = await listRetryableShoppingListOfflineMutations(
    workspaceId,
    actorUserId,
  )

  const conflicts = await listConflictedShoppingListOfflineMutations(
    workspaceId,
    actorUserId,
  )

  return {
    conflictedMutationCount: conflicts.length,
    review: conflicts.find((row) => row.reviewTitle !== undefined),
    hasNetworkError: mutations.some(
      (mutation) => mutation.lastFailureWasNetworkError === true,
    ),
    hasSyncError: mutations.some(
      (mutation) =>
        mutation.lastFailureWasNetworkError !== undefined ||
        mutation.status === 'failed',
    ),
    queuedMutationCount: mutations.length,
  }
}
