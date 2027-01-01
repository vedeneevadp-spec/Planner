import {
  type ChaosInboxDeleteQuery,
  type ChaosInboxItemRecord,
  type ChaosInboxItemUpdateInput,
  type ChaosInboxPriority,
  type ChaosInboxShoppingCategory,
  generateUuidV7,
  matchesInboxDeletion,
  matchesInboxUpdate,
  type WorkspaceChangesResponse,
} from '@planner/contracts'
import Dexie, { type Table } from 'dexie'

import { readWorkspaceWriteEpoch } from '@/shared/lib/api-client'
import {
  assertOfflineMutationsSettled,
  waitForWorkspaceMutations,
} from '@/shared/lib/offline-sync'

import type { ShoppingListItemCreateInput } from './shopping-list-api'

export type ShoppingListOfflineMutationStatus =
  'conflicted' | 'failed' | 'pending' | 'syncing'

interface ShoppingListCachedItemRow {
  item: ChaosInboxItemRecord
  itemId: string
  key: string
  updatedAt: string
  workspaceId: string
}

interface ShoppingListCachedSnapshotRow {
  lastSuccessfulSyncAt: string
  workspaceId: string
}

export interface CachedShoppingListSnapshot {
  items: ChaosInboxItemRecord[]
  lastSuccessfulSyncAt: string | null
}

interface ShoppingListOfflineMutationBase {
  order?: number
  writeEpoch?: string
  actorUserId: string
  attemptCount: number
  createdAt: string
  id: string
  itemId: string
  reviewTitle?: string
  lastError: string | null
  lastFailureWasNetworkError?: boolean
  status: ShoppingListOfflineMutationStatus
  updatedAt: string
  workspaceId: string
}

export type ShoppingListOfflineMutationRecord =
  | (ShoppingListOfflineMutationBase & {
      isFavorite?: boolean
      priority?: ChaosInboxPriority | null
      productUrl?: string | null
      shoppingCategory?: ChaosInboxShoppingCategory | null
      text: string
      type: 'shopping.create'
    })
  | (ShoppingListOfflineMutationBase & {
      baseRevision?: string | undefined
      patch: ChaosInboxItemUpdateInput
      type: 'shopping.update'
    })
  | (ShoppingListOfflineMutationBase &
      ChaosInboxDeleteQuery & {
        type: 'shopping.delete'
      })

export type ShoppingListOfflineMutationInput =
  | {
      actorUserId: string
      isFavorite?: boolean
      itemId: string
      priority?: ChaosInboxPriority | null
      productUrl?: string | null
      shoppingCategory?: ChaosInboxShoppingCategory | null
      text: string
      type: 'shopping.create'
      workspaceId: string
    }
  | {
      actorUserId: string
      itemId: string
      baseRevision?: string | undefined
      patch: ChaosInboxItemUpdateInput
      type: 'shopping.update'
      workspaceId: string
    }
  | (ChaosInboxDeleteQuery & {
      actorUserId: string
      itemId: string
      type: 'shopping.delete'
      workspaceId: string
    })

export interface EnqueueShoppingListOfflineMutationOptions {
  optimisticItem?: ChaosInboxItemRecord | undefined
  removeCachedItemId?: string | undefined
}

const RETRYABLE_QUEUE_STATUSES: ShoppingListOfflineMutationStatus[] = [
  'failed',
  'pending',
  'syncing',
]
export const SHOPPING_LIST_OFFLINE_DATABASE_NAME = 'shopping-list-offline'
export const SHOPPING_LIST_OFFLINE_SCHEMA_VERSION = 2
export const SHOPPING_LIST_OFFLINE_LIFECYCLE_STORAGE_KEY_PREFIX =
  'planner.shoppingListOfflineLifecycle:'

interface ShoppingListOfflineLifecycleState {
  pendingPurges: Record<string, number>
  writeGenerations: Record<string, number>
}

interface ShoppingListOfflineWorkspaceLifecycleState {
  pendingPurgeGeneration: number | null
  writeGeneration: number
}

export class ShoppingListOfflinePurgeUnavailableError extends Error {
  constructor(options?: ErrorOptions) {
    super(
      'Не удалось безопасно очистить локальные данные списка покупок. Повторите действие после перезапуска приложения.',
      options,
    )
    this.name = 'ShoppingListOfflinePurgeUnavailableError'
  }
}

class ShoppingListOfflineDatabase extends Dexie {
  cachedItems!: Table<ShoppingListCachedItemRow, string>
  cachedSnapshots!: Table<ShoppingListCachedSnapshotRow, string>
  mutationQueue!: Table<ShoppingListOfflineMutationRecord, string>

  constructor() {
    super(SHOPPING_LIST_OFFLINE_DATABASE_NAME)

    this.version(SHOPPING_LIST_OFFLINE_SCHEMA_VERSION).stores({
      cachedItems: 'key, workspaceId, itemId, updatedAt',
      cachedSnapshots: 'workspaceId, lastSuccessfulSyncAt',
      mutationQueue: 'id, workspaceId, status, createdAt, updatedAt',
    })
  }
}

let database: ShoppingListOfflineDatabase | null = null
let lifecycleFlush: Promise<void> | null = null
let lifecycleStorageListenerAttached = false
const pendingWorkspaceWrites = new Map<string, Set<Promise<unknown>>>()
const workspaceWriteGenerations = new Map<string, number>()
const localPendingPurgeWorkspaces = new Map<string, number>()
const runtimeInvalidatedWorkspaces = new Map<string, number>()
let runtimeLifecycleBaseline = readStoredShoppingListOfflineLifecycleState()

export function isShoppingListOfflineStorageAvailable(): boolean {
  ensureShoppingListOfflineLifecycleStorageListener()
  return typeof indexedDB !== 'undefined'
}

export async function resetShoppingListOfflineDatabaseForTests(): Promise<void> {
  database?.close()
  database = null
  lifecycleFlush = null
  pendingWorkspaceWrites.clear()
  workspaceWriteGenerations.clear()
  localPendingPurgeWorkspaces.clear()
  runtimeInvalidatedWorkspaces.clear()

  if (isShoppingListOfflineStorageAvailable()) {
    await Dexie.delete(SHOPPING_LIST_OFFLINE_DATABASE_NAME)
  }

  removeStoredShoppingListOfflineLifecycleState()
  runtimeLifecycleBaseline = readStoredShoppingListOfflineLifecycleState()
}

export function resetShoppingListOfflineRuntimeForTests(): void {
  database?.close()
  database = null
  lifecycleFlush = null
  pendingWorkspaceWrites.clear()
  workspaceWriteGenerations.clear()
  localPendingPurgeWorkspaces.clear()
  runtimeInvalidatedWorkspaces.clear()
  runtimeLifecycleBaseline = readStoredShoppingListOfflineLifecycleState()
}

export async function clearShoppingListOfflineWorkspaceData(
  workspaceId: string,
): Promise<void> {
  const generation =
    getShoppingListOfflineWorkspaceWriteGeneration(workspaceId) + 1
  // Invalidate senders first without scheduling deletion. If an in-flight
  // response is lost, preserve the durable commands so they can be replayed.
  beginShoppingListOfflineWorkspacePurge(workspaceId, generation, false)
  await waitForWorkspaceMutations(`offline:shopping:${workspaceId}`)
  assertOfflineMutationsSettled(workspaceId)
  const markerPersisted = beginShoppingListOfflineWorkspacePurge(
    workspaceId,
    generation,
  )
  await waitForShoppingListWorkspaceWrites(workspaceId)
  const db = getShoppingListOfflineDatabaseForMaintenance()

  if (!db) {
    if (markerPersisted) {
      return
    }

    throw new ShoppingListOfflinePurgeUnavailableError()
  }

  try {
    await purgeShoppingListOfflineWorkspaces(db, [workspaceId])
  } catch (error) {
    if (markerPersisted) {
      return
    }

    throw new ShoppingListOfflinePurgeUnavailableError({ cause: error })
  }

  if (
    !markerPersisted ||
    !completeShoppingListOfflineWorkspacePurges({ [workspaceId]: generation })
  ) {
    throw new ShoppingListOfflinePurgeUnavailableError()
  }
}

export async function loadCachedShoppingListItems(
  workspaceId: string,
): Promise<ChaosInboxItemRecord[]> {
  return (await loadCachedShoppingListSnapshot(workspaceId))?.items ?? []
}

export async function loadCachedShoppingListSnapshot(
  workspaceId: string,
): Promise<CachedShoppingListSnapshot | null> {
  const readGeneration =
    getShoppingListOfflineWorkspaceWriteGeneration(workspaceId)
  const db = await getShoppingListOfflineDatabaseForAccess(workspaceId)

  if (!db) {
    return null
  }

  const [rows, snapshot, queuedMutationCount] = await db.transaction(
    'r',
    [db.cachedItems, db.cachedSnapshots, db.mutationQueue],
    () =>
      Promise.all([
        db.cachedItems.where('workspaceId').equals(workspaceId).toArray(),
        db.cachedSnapshots.get(workspaceId),
        db.mutationQueue.where('workspaceId').equals(workspaceId).count(),
      ]),
  )

  if (
    !isShoppingListOfflineWorkspaceWriteGenerationCurrent(
      workspaceId,
      readGeneration,
    )
  ) {
    return null
  }

  if (!snapshot && rows.length === 0 && queuedMutationCount === 0) {
    return null
  }

  return {
    items: rows.map((row) => row.item),
    lastSuccessfulSyncAt:
      snapshot?.lastSuccessfulSyncAt ?? getLatestCachedItemTimestamp(rows),
  }
}

export function createOptimisticShoppingListItem(
  input: ShoppingListItemCreateInput & { id: string },
  options: {
    actorUserId: string
    workspaceId: string
  },
  now = new Date().toISOString(),
): ChaosInboxItemRecord {
  return {
    activatedAt: now,
    completedAt: null,
    convertedNoteId: null,
    convertedTaskId: null,
    createdAt: now,
    deletedAt: null,
    dueDate: null,
    id: input.id,
    shoppingRevision: input.id,
    isFavorite: input.isFavorite ?? false,
    kind: 'shopping',
    linkedTaskDeleted: false,
    priority: input.priority ?? null,
    productUrl: input.productUrl ?? null,
    shoppingCategory: input.shoppingCategory ?? null,
    source: 'manual',
    sphereId: null,
    status: 'new',
    text: input.text.trim(),
    updatedAt: now,
    userId: options.actorUserId,
    version: 1,
    workspaceId: options.workspaceId,
  }
}

export function applyShoppingListItemPatch(
  item: ChaosInboxItemRecord,
  patch: ChaosInboxItemUpdateInput,
  updatedAt = new Date().toISOString(),
): ChaosInboxItemRecord {
  return {
    ...item,
    ...(patch.shoppingRevision
      ? { shoppingRevision: patch.shoppingRevision }
      : {}),
    ...(patch.text !== undefined ? { text: patch.text } : {}),
    ...(patch.dueDate !== undefined ? { dueDate: patch.dueDate } : {}),
    ...(patch.isFavorite !== undefined ? { isFavorite: patch.isFavorite } : {}),
    ...(patch.kind !== undefined ? { kind: patch.kind } : {}),
    ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
    ...(patch.productUrl !== undefined ? { productUrl: patch.productUrl } : {}),
    ...(patch.shoppingCategory !== undefined
      ? { shoppingCategory: patch.shoppingCategory }
      : {}),
    ...(patch.sphereId !== undefined ? { sphereId: patch.sphereId } : {}),
    ...(patch.status !== undefined ? { status: patch.status } : {}),
    updatedAt,
    version: item.version + 1,
  }
}

function baseRevision(row: ShoppingListOfflineMutationRecord) {
  if (row.type === 'shopping.update')
    return row.baseRevision ?? row.patch.expectedShoppingRevision
  if (row.type === 'shopping.delete') return row.expectedShoppingRevision
}

// Queues from before version checks can safely target only the initial row.
// A return necessarily follows an earlier purchase, so its base is unknown.
export function queuedShoppingUpdate(
  mutation: Extract<
    ShoppingListOfflineMutationRecord,
    { type: 'shopping.update' }
  >,
): ChaosInboxItemUpdateInput | null {
  const { patch, baseRevision } = mutation
  if (
    patch.status === 'new' &&
    !patch.expectedVersion &&
    !patch.expectedShoppingRevision &&
    !baseRevision
  )
    return null
  return {
    ...patch,
    expectedVersion:
      patch.expectedVersion ?? (patch.status === 'archived' ? 1 : undefined),
    expectedShoppingRevision:
      patch.expectedShoppingRevision ??
      (patch.priority !== undefined || patch.shoppingRevision || patch.status
        ? baseRevision
        : undefined),
  }
}

export async function replaceCachedShoppingListItems(
  workspaceId: string,
  items: ChaosInboxItemRecord[],
  lastSuccessfulSyncAt = new Date().toISOString(),
  actorUserId?: string,
) {
  const writeGeneration =
    getShoppingListOfflineWorkspaceWriteGeneration(workspaceId)

  return runShoppingListWorkspaceWrite(
    workspaceId,
    writeGeneration,
    async (db) => {
      // Read the queue and replace the snapshot in the same transaction.
      const pending = await retryableMutations(db, workspaceId, actorUserId)
      if (pending.length) {
        const byId = new Map(items.map((item) => [item.id, item]))
        for (const change of pending) {
          const { itemId, createdAt } = change
          const current = byId.get(itemId)
          const revision = baseRevision(change)
          if (change.type === 'shopping.delete') {
            if (
              current &&
              matchesInboxDeletion(current, {
                ...change,
                expectedVersion: change.expectedVersion ?? 1,
              })
            )
              byId.delete(itemId)
          } else if (change.type === 'shopping.update' && current) {
            if (revision && current.shoppingRevision !== revision) continue
            const patch = queuedShoppingUpdate(change)
            if (!patch || !matchesInboxUpdate(current, patch)) continue
            byId.set(
              itemId,
              applyShoppingListItemPatch(current, change.patch, createdAt),
            )
          } else if (change.type === 'shopping.create' && !current)
            byId.set(
              itemId,
              createOptimisticShoppingListItem(
                { ...change, id: itemId },
                change,
                createdAt,
              ),
            )
        }
        items = [...byId.values()]
      }
      const rows = items.map((item): ShoppingListCachedItemRow => ({
        item,
        itemId: item.id,
        key: createCachedShoppingListItemKey(workspaceId, item.id),
        updatedAt: lastSuccessfulSyncAt,
        workspaceId,
      }))
      await db.cachedItems.where('workspaceId').equals(workspaceId).delete()
      if (rows.length) await db.cachedItems.bulkPut(rows)
      await db.cachedSnapshots.put({ lastSuccessfulSyncAt, workspaceId })
      return items
    },
  )
}

export type ShoppingListChange = NonNullable<
  WorkspaceChangesResponse['shoppingChange']
>

// Only settle the chain based on this edit. A new server revision or a new
// write epoch starts an independent chain even if the version number matches.
async function settleDependentShoppingChanges(
  db: ShoppingListOfflineDatabase,
  rejected: ShoppingListOfflineMutationRecord,
  review?: Pick<
    ShoppingListOfflineMutationRecord,
    'status' | 'updatedAt' | 'lastError' | 'reviewTitle'
  >,
) {
  const rows = await retryableMutations(
    db,
    rejected.workspaceId,
    rejected.actorUserId,
  )
  let revision =
    rejected.type === 'shopping.update'
      ? (rejected.patch.shoppingRevision ?? baseRevision(rejected))
      : baseRevision(rejected)
  for (const row of rows) {
    if (
      row.itemId !== rejected.itemId ||
      compareOfflineMutations(row, rejected) <= 0
    )
      continue
    const base = baseRevision(row)
    if (
      row.type === 'shopping.create' ||
      row.writeEpoch !== rejected.writeEpoch ||
      (base && base !== revision)
    )
      return false
    if (review) await db.mutationQueue.update(row.id, review)
    else await db.mutationQueue.delete(row.id)
    if (row.type === 'shopping.update')
      revision = row.patch.shoppingRevision ?? revision
  }
  return true
}

export async function saveCachedShoppingListChange(
  workspaceId: string,
  item: ShoppingListChange,
  previous?: ChaosInboxItemRecord | null,
  rejected?: Extract<
    ShoppingListOfflineMutationRecord,
    { type: 'shopping.update' }
  >,
) {
  const writeGeneration =
    getShoppingListOfflineWorkspaceWriteGeneration(workspaceId)

  return runShoppingListWorkspaceWrite(
    workspaceId,
    writeGeneration,
    async (db) => {
      const itemId = 'deletedId' in item ? item.deletedId : item.id
      const key = createCachedShoppingListItemKey(workspaceId, itemId)
      if (rejected && !(await settleDependentShoppingChanges(db, rejected)))
        return false
      if (previous !== undefined) {
        const current = await db.cachedItems.get(key)
        if (
          current?.item.version !== previous?.version ||
          (await db.mutationQueue
            .where('workspaceId')
            .equals(workspaceId)
            .filter((mutation) => mutation.itemId === itemId)
            .first())
        )
          return false
      }
      if ('deletedId' in item) {
        await db.cachedItems.delete(key)
        return true
      }
      await db.cachedItems.put({
        item,
        itemId: item.id,
        key,
        updatedAt: new Date().toISOString(),
        workspaceId,
      })
      return true
    },
  )
}

export async function removeCachedShoppingListItem(
  workspaceId: string,
  itemId: string,
): Promise<void> {
  await saveCachedShoppingListChange(workspaceId, {
    workspaceId,
    deletedId: itemId,
  })
}

let enqueueOrder = 0

export async function enqueueShoppingListOfflineMutation(
  input: ShoppingListOfflineMutationInput,
  options: EnqueueShoppingListOfflineMutationOptions = {},
): Promise<ShoppingListOfflineMutationRecord | null> {
  const writeGeneration = getShoppingListOfflineWorkspaceWriteGeneration(
    input.workspaceId,
  )

  const now = new Date().toISOString()
  const mutation = {
    ...input,
    order: ++enqueueOrder,
    writeEpoch: readWorkspaceWriteEpoch(input.workspaceId),
    attemptCount: 0,
    createdAt: now,
    id: generateUuidV7(),
    lastError: null,
    status: 'pending',
    updatedAt: now,
  } satisfies ShoppingListOfflineMutationRecord

  if (
    options.optimisticItem &&
    (options.optimisticItem.id !== input.itemId ||
      options.optimisticItem.workspaceId !== input.workspaceId)
  ) {
    throw new Error('Optimistic shopping item does not match the mutation.')
  }

  if (
    options.removeCachedItemId &&
    options.removeCachedItemId !== input.itemId
  ) {
    throw new Error('Removed shopping item does not match the mutation.')
  }

  if (options.optimisticItem && options.removeCachedItemId) {
    throw new Error(
      'A shopping mutation cannot upsert and remove the cached item together.',
    )
  }

  const stored = await runShoppingListWorkspaceWrite(
    input.workspaceId,
    writeGeneration,
    async (db) => {
      await db.mutationQueue.put(mutation)

      if (options.optimisticItem) {
        await db.cachedItems.put({
          item: options.optimisticItem,
          itemId: options.optimisticItem.id,
          key: createCachedShoppingListItemKey(
            input.workspaceId,
            options.optimisticItem.id,
          ),
          updatedAt: now,
          workspaceId: input.workspaceId,
        })
      } else if (options.removeCachedItemId) {
        await db.cachedItems.delete(
          createCachedShoppingListItemKey(
            input.workspaceId,
            options.removeCachedItemId,
          ),
        )
      }

      return mutation
    },
  )

  return stored ?? null
}

export async function listRetryableShoppingListOfflineMutations(
  workspaceId: string,
  actorUserId?: string,
): Promise<ShoppingListOfflineMutationRecord[]> {
  const readGeneration =
    getShoppingListOfflineWorkspaceWriteGeneration(workspaceId)
  const db = await getShoppingListOfflineDatabaseForAccess(workspaceId)

  if (!db) {
    return []
  }

  const rows = await retryableMutations(db, workspaceId, actorUserId)

  if (
    !isShoppingListOfflineWorkspaceWriteGenerationCurrent(
      workspaceId,
      readGeneration,
    )
  ) {
    return []
  }

  return rows
}

async function retryableMutations(
  db: ShoppingListOfflineDatabase,
  workspaceId: string,
  actorUserId?: string,
) {
  const rows = await db.mutationQueue
    .where('workspaceId')
    .equals(workspaceId)
    .filter(
      (mutation) =>
        (!actorUserId || mutation.actorUserId === actorUserId) &&
        RETRYABLE_QUEUE_STATUSES.includes(mutation.status),
    )
    .toArray()
  return rows.sort(compareOfflineMutations)
}

export async function countRetryableShoppingListOfflineMutations(
  workspaceId: string,
  actorUserId?: string,
): Promise<number> {
  const mutations = await listRetryableShoppingListOfflineMutations(
    workspaceId,
    actorUserId,
  )

  return mutations.length
}

export async function countConflictedShoppingListOfflineMutations(
  workspaceId: string,
  actorUserId?: string,
): Promise<number> {
  return (
    await listConflictedShoppingListOfflineMutations(workspaceId, actorUserId)
  ).length
}

export async function listConflictedShoppingListOfflineMutations(
  workspaceId: string,
  actorUserId?: string,
) {
  const readGeneration =
    getShoppingListOfflineWorkspaceWriteGeneration(workspaceId)
  const db = await getShoppingListOfflineDatabaseForAccess(workspaceId)

  if (!db) {
    return []
  }

  const conflicts = await db.mutationQueue
    .where('workspaceId')
    .equals(workspaceId)
    .filter(
      (mutation) =>
        (!actorUserId || mutation.actorUserId === actorUserId) &&
        mutation.status === 'conflicted',
    )
    .toArray()

  return isShoppingListOfflineWorkspaceWriteGenerationCurrent(
    workspaceId,
    readGeneration,
  )
    ? conflicts.sort(compareOfflineMutations)
    : []
}

export async function claimShoppingListOfflineMutation(
  mutationId: string,
): Promise<ShoppingListOfflineMutationRecord | null> {
  return (
    (await runShoppingListMutationWrite(mutationId, async (db, mutation) => {
      if (!RETRYABLE_QUEUE_STATUSES.includes(mutation.status)) return null
      // Collapse a local return and deletion, including an unacknowledged return.
      if (
        mutation.type === 'shopping.update' &&
        mutation.patch.status === 'new' &&
        mutation.patch.expectedVersion !== undefined
      ) {
        const rows = await retryableMutations(
          db,
          mutation.workspaceId,
          mutation.actorUserId,
        )
        const next = rows.find(
          (row) =>
            row.itemId === mutation.itemId &&
            compareOfflineMutations(row, mutation) > 0,
        )
        if (
          next?.type === 'shopping.delete' &&
          (!next.expectedShoppingRevision ||
            next.expectedShoppingRevision ===
              mutation.patch.shoppingRevision) &&
          next.expectedVersion === mutation.patch.expectedVersion + 1 &&
          next.writeEpoch === mutation.writeEpoch
        ) {
          await db.mutationQueue.put({
            ...next,
            expectedVersion: mutation.patch.expectedVersion,
            expectedShoppingRevision: mutation.patch.expectedShoppingRevision,
            restoredRevision: mutation.attemptCount
              ? mutation.patch.shoppingRevision
              : undefined,
          })
          await db.mutationQueue.delete(mutationId)
          return null
        }
      }
      const claimed: ShoppingListOfflineMutationRecord = {
        ...mutation,
        attemptCount: mutation.attemptCount + 1,
        lastError: null,
        status: 'syncing',
        updatedAt: new Date().toISOString(),
      }
      await db.mutationQueue.put(claimed)
      return claimed
    })) ?? null
  )
}

export async function completeShoppingListOfflineMutation(
  mutationId: string,
): Promise<void> {
  await runShoppingListMutationWrite(mutationId, (db) =>
    db.mutationQueue.delete(mutationId),
  )
}

export async function markShoppingListOfflineMutationFailed(
  mutationId: string,
  errorMessage: string,
  isNetworkError = false,
): Promise<void> {
  await runShoppingListMutationWrite(mutationId, (db) =>
    db.mutationQueue.update(mutationId, {
      lastError: errorMessage,
      lastFailureWasNetworkError: isNetworkError,
      status: 'failed',
      updatedAt: new Date().toISOString(),
    }),
  )
}

export async function markShoppingListOfflineMutationConflicted(
  mutationId: string,
  errorMessage: string,
  review?: { current?: ChaosInboxItemRecord | undefined },
): Promise<void> {
  await runShoppingListMutationWrite(mutationId, async (db, mutation) => {
    const conflict = {
      lastError: errorMessage,
      status: 'conflicted' as const,
      updatedAt: new Date().toISOString(),
    }
    if (!review) return db.mutationQueue.update(mutationId, conflict)

    const { workspaceId, itemId } = mutation
    const key = createCachedShoppingListItemKey(workspaceId, itemId)
    const item = review.current
    const reviewTitle =
      item?.text ?? (await db.cachedItems.get(key))?.item.text ?? ''
    const saved = { ...conflict, reviewTitle }
    await db.mutationQueue.update(mutationId, saved)
    if (!(await settleDependentShoppingChanges(db, mutation, saved))) return
    if (item)
      await db.cachedItems.put({
        key,
        itemId,
        workspaceId,
        item,
        updatedAt: conflict.updatedAt,
      })
  })
}

export async function acceptShoppingListServerItem(
  workspaceId: string,
  actorUserId: string,
  mutationId: string,
) {
  await runShoppingListMutationWrite(mutationId, async (db, mutation) => {
    if (
      mutation.workspaceId === workspaceId &&
      mutation.actorUserId === actorUserId &&
      mutation.status === 'conflicted' &&
      mutation.reviewTitle !== undefined
    )
      await db.mutationQueue.delete(mutationId)
  })
}

function getShoppingListOfflineDatabaseForMaintenance(): ShoppingListOfflineDatabase | null {
  if (!isShoppingListOfflineStorageAvailable()) {
    return null
  }

  database ??= new ShoppingListOfflineDatabase()

  return database
}

async function getShoppingListOfflineDatabaseForAccess(
  workspaceId?: string,
): Promise<ShoppingListOfflineDatabase | null> {
  const db = getShoppingListOfflineDatabaseForMaintenance()

  if (!db) {
    return null
  }

  await flushPendingShoppingListOfflinePurges(db)

  if (workspaceId && runtimeInvalidatedWorkspaces.has(workspaceId)) {
    return null
  }

  return db
}

export function getShoppingListOfflineWorkspaceWriteGeneration(
  workspaceId: string,
): number {
  ensureShoppingListOfflineLifecycleStorageListener()
  const runtimeGeneration = workspaceWriteGenerations.get(workspaceId) ?? 0
  const persistedGeneration =
    readStoredShoppingListOfflineWorkspaceLifecycleState(
      workspaceId,
    ).writeGeneration
  const generation = Math.max(runtimeGeneration, persistedGeneration)
  const baselineGeneration =
    runtimeLifecycleBaseline.writeGenerations[workspaceId] ?? 0

  if (generation !== runtimeGeneration) {
    workspaceWriteGenerations.set(workspaceId, generation)
  }

  if (persistedGeneration > baselineGeneration) {
    runtimeInvalidatedWorkspaces.set(workspaceId, persistedGeneration)
  }

  return generation
}

export function isShoppingListOfflineWorkspaceWriteGenerationCurrent(
  workspaceId: string,
  expectedWriteGeneration: number,
): boolean {
  return (
    expectedWriteGeneration ===
      getShoppingListOfflineWorkspaceWriteGeneration(workspaceId) &&
    !runtimeInvalidatedWorkspaces.has(workspaceId)
  )
}

function getLatestCachedItemTimestamp(
  rows: readonly ShoppingListCachedItemRow[],
): string | null {
  return (
    rows.reduce<string | null>(
      (latest, row) =>
        !latest || row.updatedAt > latest ? row.updatedAt : latest,
      null,
    ) ?? null
  )
}

async function runShoppingListWorkspaceWrite<T>(
  workspaceId: string,
  expectedWriteGeneration: number,
  write: (db: ShoppingListOfflineDatabase) => Promise<T>,
): Promise<T | undefined> {
  const current = (async () => {
    const db = await getShoppingListOfflineDatabaseForAccess(workspaceId)

    if (!db) {
      return undefined
    }

    return db.transaction(
      'rw',
      [db.cachedItems, db.cachedSnapshots, db.mutationQueue],
      async () => {
        if (
          !isShoppingListOfflineWorkspaceWriteGenerationCurrent(
            workspaceId,
            expectedWriteGeneration,
          )
        ) {
          return undefined
        }

        return write(db)
      },
    )
  })()
  const workspaceWrites =
    pendingWorkspaceWrites.get(workspaceId) ?? new Set<Promise<unknown>>()
  workspaceWrites.add(current)
  pendingWorkspaceWrites.set(workspaceId, workspaceWrites)

  try {
    return await current
  } finally {
    workspaceWrites.delete(current)

    if (workspaceWrites.size === 0) {
      pendingWorkspaceWrites.delete(workspaceId)
    }
  }
}

async function runShoppingListMutationWrite<T>(
  mutationId: string,
  write: (
    db: ShoppingListOfflineDatabase,
    mutation: ShoppingListOfflineMutationRecord,
  ) => Promise<T>,
): Promise<T | undefined> {
  const db = await getShoppingListOfflineDatabaseForAccess()

  if (!db) {
    return
  }

  const mutation = await db.mutationQueue.get(mutationId)

  if (!mutation) {
    return
  }

  const writeGeneration = getShoppingListOfflineWorkspaceWriteGeneration(
    mutation.workspaceId,
  )

  return runShoppingListWorkspaceWrite(
    mutation.workspaceId,
    writeGeneration,
    async (currentDb) => {
      const currentMutation = await currentDb.mutationQueue.get(mutationId)

      if (!currentMutation) {
        return
      }

      return write(currentDb, currentMutation)
    },
  )
}

async function waitForShoppingListWorkspaceWrites(
  workspaceId: string,
): Promise<void> {
  const writes = [...(pendingWorkspaceWrites.get(workspaceId) ?? [])]
  await Promise.allSettled(writes)
}

function beginShoppingListOfflineWorkspacePurge(
  workspaceId: string,
  generation: number,
  pending = true,
): boolean {
  workspaceWriteGenerations.set(workspaceId, generation)
  runtimeInvalidatedWorkspaces.set(workspaceId, generation)
  if (pending) localPendingPurgeWorkspaces.set(workspaceId, generation)
  const lifecycle =
    readStoredShoppingListOfflineWorkspaceLifecycleState(workspaceId)
  return writeStoredShoppingListOfflineWorkspaceLifecycleState(workspaceId, {
    pendingPurgeGeneration: pending
      ? Math.max(lifecycle.pendingPurgeGeneration ?? 0, generation)
      : lifecycle.pendingPurgeGeneration,
    writeGeneration: Math.max(lifecycle.writeGeneration, generation),
  })
}

async function flushPendingShoppingListOfflinePurges(
  db: ShoppingListOfflineDatabase,
): Promise<void> {
  lifecycleFlush ??= flushPendingShoppingListOfflinePurgesOnce(db).finally(
    () => {
      lifecycleFlush = null
    },
  )
  await lifecycleFlush
}

async function flushPendingShoppingListOfflinePurgesOnce(
  db: ShoppingListOfflineDatabase,
): Promise<void> {
  for (;;) {
    const pendingPurges = {
      ...readStoredShoppingListOfflineLifecycleState().pendingPurges,
    }

    for (const [workspaceId, generation] of localPendingPurgeWorkspaces) {
      pendingPurges[workspaceId] = Math.max(
        pendingPurges[workspaceId] ?? 0,
        generation,
      )
    }

    const workspaceIds = Object.keys(pendingPurges)

    if (workspaceIds.length === 0) {
      return
    }

    await purgeShoppingListOfflineWorkspaces(db, workspaceIds)

    if (!completeShoppingListOfflineWorkspacePurges(pendingPurges)) {
      throw new ShoppingListOfflinePurgeUnavailableError()
    }
  }
}

async function purgeShoppingListOfflineWorkspaces(
  db: ShoppingListOfflineDatabase,
  workspaceIds: readonly string[],
): Promise<void> {
  await db.transaction(
    'rw',
    [db.cachedItems, db.cachedSnapshots, db.mutationQueue],
    async () => {
      for (const workspaceId of workspaceIds) {
        await Promise.all([
          db.cachedItems.where('workspaceId').equals(workspaceId).delete(),
          db.cachedSnapshots.delete(workspaceId),
          db.mutationQueue.where('workspaceId').equals(workspaceId).delete(),
        ])
      }
    },
  )
}

function completeShoppingListOfflineWorkspacePurges(
  completedPurges: Readonly<Record<string, number>>,
): boolean {
  let completed = true

  for (const [workspaceId, generation] of Object.entries(completedPurges)) {
    const localGeneration = localPendingPurgeWorkspaces.get(workspaceId)

    if (localGeneration !== undefined && localGeneration <= generation) {
      localPendingPurgeWorkspaces.delete(workspaceId)
    }

    const lifecycle =
      readStoredShoppingListOfflineWorkspaceLifecycleState(workspaceId)
    const persistedGeneration = lifecycle.pendingPurgeGeneration

    if (persistedGeneration !== null && persistedGeneration <= generation) {
      completed =
        writeStoredShoppingListOfflineWorkspaceLifecycleState(workspaceId, {
          pendingPurgeGeneration: null,
          writeGeneration: Math.max(lifecycle.writeGeneration, generation),
        }) && completed
    }
  }

  return completed
}

function readStoredShoppingListOfflineLifecycleState(): ShoppingListOfflineLifecycleState {
  const lifecycle: ShoppingListOfflineLifecycleState = {
    pendingPurges: {},
    writeGenerations: {},
  }

  for (const key of listStoredShoppingListOfflineLifecycleKeys()) {
    const workspaceId = parseShoppingListOfflineLifecycleStorageKey(key)

    if (!workspaceId) {
      continue
    }

    const workspaceLifecycle =
      readStoredShoppingListOfflineWorkspaceLifecycleState(workspaceId)
    lifecycle.writeGenerations[workspaceId] = workspaceLifecycle.writeGeneration

    if (workspaceLifecycle.pendingPurgeGeneration !== null) {
      lifecycle.pendingPurges[workspaceId] =
        workspaceLifecycle.pendingPurgeGeneration
    }
  }

  return lifecycle
}

function readStoredShoppingListOfflineWorkspaceLifecycleState(
  workspaceId: string,
): ShoppingListOfflineWorkspaceLifecycleState {
  if (typeof window === 'undefined') {
    return { pendingPurgeGeneration: null, writeGeneration: 0 }
  }

  try {
    return parseShoppingListOfflineWorkspaceLifecycleState(
      window.localStorage.getItem(
        createShoppingListOfflineLifecycleStorageKey(workspaceId),
      ),
    )
  } catch {
    return { pendingPurgeGeneration: null, writeGeneration: 0 }
  }
}

function parseShoppingListOfflineWorkspaceLifecycleState(
  rawValue: string | null,
): ShoppingListOfflineWorkspaceLifecycleState {
  if (!rawValue) {
    return { pendingPurgeGeneration: null, writeGeneration: 0 }
  }

  try {
    const parsed = JSON.parse(rawValue) as unknown

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { pendingPurgeGeneration: null, writeGeneration: 0 }
    }

    const value = parsed as Record<string, unknown>
    const writeGeneration = sanitizeShoppingListOfflineGeneration(
      value.writeGeneration,
    )
    const pendingPurgeGeneration =
      value.pendingPurgeGeneration === null
        ? null
        : sanitizeOptionalShoppingListOfflineGeneration(
            value.pendingPurgeGeneration,
          )

    return {
      pendingPurgeGeneration,
      writeGeneration,
    }
  } catch {
    return { pendingPurgeGeneration: null, writeGeneration: 0 }
  }
}

function sanitizeShoppingListOfflineGeneration(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : 0
}

function sanitizeOptionalShoppingListOfflineGeneration(
  value: unknown,
): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : null
}

function writeStoredShoppingListOfflineWorkspaceLifecycleState(
  workspaceId: string,
  lifecycle: ShoppingListOfflineWorkspaceLifecycleState,
): boolean {
  if (typeof window === 'undefined') {
    return false
  }

  try {
    const serialized = JSON.stringify(lifecycle)
    const storageKey = createShoppingListOfflineLifecycleStorageKey(workspaceId)
    window.localStorage.setItem(storageKey, serialized)
    return window.localStorage.getItem(storageKey) === serialized
  } catch {
    return false
  }
}

function removeStoredShoppingListOfflineLifecycleState(): void {
  if (typeof window === 'undefined') {
    return
  }

  try {
    for (const key of listStoredShoppingListOfflineLifecycleKeys()) {
      window.localStorage.removeItem(key)
    }
  } catch {
    // Test cleanup remains best-effort when localStorage is unavailable.
  }
}

function ensureShoppingListOfflineLifecycleStorageListener(): void {
  if (lifecycleStorageListenerAttached || typeof window === 'undefined') {
    return
  }

  window.addEventListener('storage', handleShoppingListOfflineLifecycleStorage)
  lifecycleStorageListenerAttached = true
}

function handleShoppingListOfflineLifecycleStorage(event: StorageEvent): void {
  const workspaceId = parseShoppingListOfflineLifecycleStorageKey(event.key)

  if (!workspaceId) {
    return
  }

  const lifecycle = parseShoppingListOfflineWorkspaceLifecycleState(
    event.newValue,
  )
  const generation = lifecycle.writeGeneration
  const runtimeGeneration = workspaceWriteGenerations.get(workspaceId) ?? 0
  const baselineGeneration =
    runtimeLifecycleBaseline.writeGenerations[workspaceId] ?? 0

  if (generation > runtimeGeneration) {
    workspaceWriteGenerations.set(workspaceId, generation)
  }

  if (generation > baselineGeneration) {
    runtimeInvalidatedWorkspaces.set(workspaceId, generation)
  }
}

function createShoppingListOfflineLifecycleStorageKey(
  workspaceId: string,
): string {
  return `${SHOPPING_LIST_OFFLINE_LIFECYCLE_STORAGE_KEY_PREFIX}${encodeURIComponent(workspaceId)}`
}

function parseShoppingListOfflineLifecycleStorageKey(
  storageKey: string | null,
): string | null {
  if (
    !storageKey?.startsWith(SHOPPING_LIST_OFFLINE_LIFECYCLE_STORAGE_KEY_PREFIX)
  ) {
    return null
  }

  const encodedWorkspaceId = storageKey.slice(
    SHOPPING_LIST_OFFLINE_LIFECYCLE_STORAGE_KEY_PREFIX.length,
  )

  if (!encodedWorkspaceId) {
    return null
  }

  try {
    return decodeURIComponent(encodedWorkspaceId)
  } catch {
    return null
  }
}

function listStoredShoppingListOfflineLifecycleKeys(): string[] {
  if (typeof window === 'undefined') {
    return []
  }

  try {
    const keys: string[] = []

    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index)

      if (key?.startsWith(SHOPPING_LIST_OFFLINE_LIFECYCLE_STORAGE_KEY_PREFIX)) {
        keys.push(key)
      }
    }

    return keys
  } catch {
    return []
  }
}

function createCachedShoppingListItemKey(
  workspaceId: string,
  itemId: string,
): string {
  return `${workspaceId}:${itemId}`
}

function compareOfflineMutations(
  left: ShoppingListOfflineMutationRecord,
  right: ShoppingListOfflineMutationRecord,
): number {
  if (left.createdAt !== right.createdAt) {
    return left.createdAt < right.createdAt ? -1 : 1
  }

  // UUIDv7 has a random tail for writes in the same millisecond.
  if (left.order && right.order && left.order !== right.order)
    return left.order - right.order
  const deletionOrder =
    Number(left.type === 'shopping.delete') -
    Number(right.type === 'shopping.delete')
  if (deletionOrder) return deletionOrder

  if (left.id === right.id) {
    return 0
  }

  return left.id < right.id ? -1 : 1
}
