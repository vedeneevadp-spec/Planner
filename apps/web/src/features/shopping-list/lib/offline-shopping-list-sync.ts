import {
  type ChaosInboxItemRecord,
  chaosInboxItemRecordSchema,
} from '@planner/contracts'

import { assertOfflineWorkspaceEpoch } from '@/shared/lib/api-client'
import {
  createOfflineDrainErrorHandler,
  createOfflineDrainResult,
  drainOfflineQueue,
  getOfflineErrorMessage,
  isBrowserRetryableOfflineError,
  trackOfflineMutation,
  withWorkspaceMutationLock,
} from '@/shared/lib/offline-sync'

import {
  claimShoppingListOfflineMutation,
  completeShoppingListOfflineMutation,
  getShoppingListOfflineWorkspaceWriteGeneration,
  isShoppingListOfflineWorkspaceWriteGenerationCurrent,
  listRetryableShoppingListOfflineMutations,
  markShoppingListOfflineMutationConflicted,
  markShoppingListOfflineMutationFailed,
  queuedShoppingUpdate,
  removeCachedShoppingListItem,
  saveCachedShoppingListChange,
  type ShoppingListOfflineMutationRecord,
} from './offline-shopping-list-store'
import {
  type ShoppingListApiClient,
  ShoppingListApiError,
} from './shopping-list-api'

export interface ShoppingListOfflineDrainResult {
  conflicted: number
  failed: number
  processed: number
  synced: number
}

export interface DrainShoppingListOfflineQueueOptions extends OfflineMutationCallbacks {
  actorUserId: string
  api: ShoppingListApiClient
  workspaceId: string
}

interface OfflineMutationCallbacks {
  onItemDeleted?: (
    itemId: string,
    mutation: ShoppingListOfflineMutationRecord,
  ) => void
  onItemSynced?: (
    item: ChaosInboxItemRecord,
    mutation: ShoppingListOfflineMutationRecord,
  ) => void
}

export function drainShoppingListOfflineQueue(
  options: DrainShoppingListOfflineQueueOptions,
): Promise<ShoppingListOfflineDrainResult> {
  return withWorkspaceMutationLock(
    `offline:shopping:${options.workspaceId}`,
    () => drainShoppingListOfflineQueueUnlocked(options),
  )
}

async function drainShoppingListOfflineQueueUnlocked({
  actorUserId,
  api,
  workspaceId,
  ...callbacks
}: DrainShoppingListOfflineQueueOptions): Promise<ShoppingListOfflineDrainResult> {
  const generation = getShoppingListOfflineWorkspaceWriteGeneration(workspaceId)
  const isCurrent = () =>
    isShoppingListOfflineWorkspaceWriteGenerationCurrent(
      workspaceId,
      generation,
    )
  const result = createOfflineDrainResult<ShoppingListOfflineDrainResult>({
    conflicted: 0,
  })

  return drainOfflineQueue({
    isCurrent,
    adapter: {
      claimMutation: claimShoppingListOfflineMutation,
      completeMutation: completeShoppingListOfflineMutation,
      getMutationId: (mutation) => mutation.id,
      listRetryableMutations: () =>
        listRetryableShoppingListOfflineMutations(workspaceId, actorUserId),
    },
    apply: (mutation) =>
      applyOfflineMutation(api, mutation, callbacks, isCurrent),
    result,
    onError: (input) =>
      createOfflineDrainErrorHandler<ShoppingListOfflineDrainResult>({
        getErrorMessage,
        isTerminalError: isTerminalShoppingListSyncError,
        markConflicted: (mutationId, conflict) =>
          markShoppingListOfflineMutationConflicted(
            mutationId,
            conflict.message,
            input.error instanceof ShoppingConflictForReview
              ? input.error
              : undefined,
          ),
        markFailed: (mutationId, message) =>
          markShoppingListOfflineMutationFailed(
            mutationId,
            message,
            isShoppingListNetworkError(input.error),
          ),
      })(input),
  })
}

export function isShoppingListNetworkError(error: unknown): boolean {
  return (
    error instanceof TypeError ||
    (error instanceof DOMException && error.name === 'NetworkError')
  )
}

export function isQueueableShoppingListMutationError(error: unknown): boolean {
  if (error instanceof ShoppingListApiError) {
    return false
  }

  return isBrowserRetryableOfflineError(error)
}

class ShoppingConflictForReview extends Error {
  readonly current: ChaosInboxItemRecord | undefined

  constructor(current?: ChaosInboxItemRecord) {
    super('Не удалось подтвердить изменение покупки.')
    this.current = current
  }
}

function needsShoppingReview(
  mutation: Exclude<
    ShoppingListOfflineMutationRecord,
    { type: 'shopping.create' }
  >,
  current: ChaosInboxItemRecord,
) {
  if (mutation.type === 'shopping.delete')
    return !mutation.expectedVersion && !mutation.expectedShoppingRevision
  const { patch } = mutation
  // A retry can observe its own write after losing the response.
  if (
    patch.shoppingRevision &&
    patch.shoppingRevision === current.shoppingRevision
  )
    return false
  if (
    patch.status === 'archived' &&
    !patch.expectedVersion &&
    !patch.expectedShoppingRevision &&
    !mutation.baseRevision
  )
    return true
  // Attaching a URL changes the revision, just like buying the item again.
  return (
    (patch.productUrl && patch.productUrl !== current.productUrl) ||
    ((patch.productUrl || current.productUrl) &&
      patch.status &&
      patch.status !== current.status)
  )
}

async function applyOfflineMutation(
  api: ShoppingListApiClient,
  mutation: ShoppingListOfflineMutationRecord,
  callbacks: OfflineMutationCallbacks,
  isCurrent: () => boolean,
): Promise<void> {
  assertOfflineWorkspaceEpoch(
    mutation,
    api.writeEpoch,
    (message, options) => new ShoppingListApiError(message, options),
  )

  if (mutation.type === 'shopping.create') {
    const item = await trackOfflineMutation(
      mutation.workspaceId,
      mutation.id,
      () => createShoppingListItemIdempotently(api, mutation),
    )

    if (!isCurrent()) return
    await commitSyncedShoppingListItem(mutation, item, callbacks, isCurrent)

    return
  }

  try {
    if (mutation.type === 'shopping.update') {
      const patch = queuedShoppingUpdate(mutation)
      if (!patch) throw new ShoppingConflictForReview()
      const item = await trackOfflineMutation(
        mutation.workspaceId,
        mutation.id,
        () => api.updateItem(mutation.itemId, patch),
      )
      if (isCurrent())
        await commitSyncedShoppingListItem(mutation, item, callbacks, isCurrent)
      return
    }
    await trackOfflineMutation(mutation.workspaceId, mutation.id, () =>
      // Old queue entries can safely delete only the initial revision.
      api.removeItem(mutation.itemId, {
        expectedVersion: mutation.expectedVersion ?? 1,
        expectedShoppingRevision: mutation.expectedShoppingRevision,
        restoredRevision: mutation.restoredRevision,
      }),
    )
  } catch (error) {
    // Keep a reactivated purchase, even if the device goes offline again.
    if (
      error instanceof ShoppingListApiError &&
      error.code === 'chaos_inbox_version_conflict'
    ) {
      const current = chaosInboxItemRecordSchema.safeParse(error.details).data
      if (
        current?.kind !== 'shopping' ||
        current.id !== mutation.itemId ||
        current.workspaceId !== mutation.workspaceId
      )
        throw error
      if (!isCurrent()) return
      if (needsShoppingReview(mutation, current))
        throw new ShoppingConflictForReview(current)
      if (
        mutation.type === 'shopping.update' &&
        (mutation.patch.status === 'new' || !mutation.patch.status) &&
        (!mutation.patch.shoppingRevision ||
          mutation.patch.shoppingRevision !== current.shoppingRevision)
      ) {
        const saved = await saveCachedShoppingListChange(
          mutation.workspaceId,
          current,
          undefined,
          mutation,
        )
        if (saved && isCurrent()) callbacks.onItemSynced?.(current, mutation)
      } else
        await commitSyncedShoppingListItem(
          mutation,
          current,
          callbacks,
          isCurrent,
        )
      return
    }
    if (
      mutation.type !== 'shopping.delete' ||
      !isMissingShoppingListItemError(error)
    ) {
      throw error
    }
  }

  if (!isCurrent()) return
  if (!(await hasLaterShoppingListMutation(mutation))) {
    await removeCachedShoppingListItem(mutation.workspaceId, mutation.itemId)
    if (isCurrent()) callbacks.onItemDeleted?.(mutation.itemId, mutation)
  }
}

async function createShoppingListItemIdempotently(
  api: ShoppingListApiClient,
  mutation: Extract<
    ShoppingListOfflineMutationRecord,
    { type: 'shopping.create' }
  >,
): Promise<ChaosInboxItemRecord> {
  try {
    return await api.createItem({
      id: mutation.itemId,
      isFavorite: mutation.isFavorite ?? false,
      priority: mutation.priority ?? null,
      ...(mutation.productUrl ? { productUrl: mutation.productUrl } : {}),
      shoppingCategory: mutation.shoppingCategory ?? null,
      text: mutation.text,
    })
  } catch (error) {
    if (!(error instanceof ShoppingListApiError)) {
      throw error
    }

    // A previous POST may have reached the server even when its response was
    // lost. The stable client-generated id lets us reconcile that ambiguous
    // retry instead of creating a duplicate or leaving the queue stuck.
    const existingItem = (await api.listItems()).find(
      (item) => item.id === mutation.itemId,
    )

    if (
      !existingItem ||
      existingItem.kind !== 'shopping' ||
      existingItem.userId !== mutation.actorUserId ||
      existingItem.workspaceId !== mutation.workspaceId ||
      (existingItem.productUrl ?? null) !== (mutation.productUrl ?? null) ||
      existingItem.text !== mutation.text
    ) {
      throw error
    }

    return existingItem
  }
}

async function commitSyncedShoppingListItem(
  mutation: ShoppingListOfflineMutationRecord,
  item: ChaosInboxItemRecord,
  callbacks: OfflineMutationCallbacks,
  isCurrent: () => boolean,
): Promise<void> {
  if (await hasLaterShoppingListMutation(mutation)) {
    // A newer local command already projected its state into the cache. Do not
    // overwrite it with an older server response while that command waits for
    // the next drain pass.
    return
  }

  await saveCachedShoppingListChange(mutation.workspaceId, item)
  if (isCurrent()) callbacks.onItemSynced?.(item, mutation)
}

async function hasLaterShoppingListMutation(
  mutation: ShoppingListOfflineMutationRecord,
): Promise<boolean> {
  const queuedMutations = await listRetryableShoppingListOfflineMutations(
    mutation.workspaceId,
    mutation.actorUserId,
  )
  const currentIndex = queuedMutations.findIndex(
    (queuedMutation) => queuedMutation.id === mutation.id,
  )

  if (currentIndex === -1) {
    return false
  }

  return queuedMutations
    .slice(currentIndex + 1)
    .some((queuedMutation) => queuedMutation.itemId === mutation.itemId)
}

function isTerminalShoppingListSyncError(error: unknown): boolean {
  return (
    error instanceof ShoppingConflictForReview ||
    isMissingShoppingListItemError(error)
  )
}

function isMissingShoppingListItemError(
  error: unknown,
): error is ShoppingListApiError {
  return (
    error instanceof ShoppingListApiError &&
    error.code === 'chaos_inbox_item_not_found'
  )
}

function getErrorMessage(error: unknown): string {
  return getOfflineErrorMessage(
    error,
    'Не удалось синхронизировать offline-покупку.',
  )
}
