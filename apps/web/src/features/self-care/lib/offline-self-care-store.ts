import {
  getDateKeyInTimeZone,
  type SelfCareAnalyticsResponse,
  type SelfCareDashboardResponse,
  type SelfCareHistoryResponse,
  type SelfCareItem,
  type SelfCareListResponse,
  type SelfCareOfflineCommand,
  type SelfCareOfflineCommandResult,
  type SelfCarePlanResponse,
  type SelfCareRitualStepDraftInput,
  type SelfCareRitualStepDraftListResponse,
  type SelfCareTodayItem,
  sortSelfCareItems,
  sortSelfCarePlanEntries,
  sortSelfCareTodayEntries,
  updateSelfCarePausePeriods,
  type WorkspaceChangesResponse,
} from '@planner/contracts'
import Dexie, { type Table } from 'dexie'

import { readWorkspaceWriteEpoch } from '@/shared/lib/api-client'
import { areJsonValuesEqual } from '@/shared/lib/offline-sync'

import { getSelfCareResultEntityKeys } from './self-care-offline-projection'

export interface SelfCareCachedRead<TData> {
  data: TData
  lastSuccessfulSyncAt: string
  supersededAt?: number
}

export interface SelfCareCachedReadVersion {
  lastSuccessfulSyncAt: string
  writeGeneration: number
}

interface SelfCareCachedReadRow {
  actorUserId: string
  cacheKey?: string | undefined
  data: unknown
  key: string
  lastSuccessfulSyncAt: string
  mutationAppliedAt?: number | undefined
  requestStartedAt?: number | undefined
  scope: string
  valueVersion: number
  workspaceId: string
}

export interface SelfCareConfirmedCachedScope {
  cacheKey: string
  data: unknown
  scope: string
}

export type SelfCareOfflineMutationStatus =
  'awaiting_refresh' | 'conflicted' | 'failed' | 'pending' | 'syncing'

export type SelfCareOfflineStorageHealth = 'failed' | 'ready' | 'unknown'

export interface SelfCareOfflineMutationConflict {
  actualVersion: number | null
  code?: string | undefined
  entityId: string | null
  entityType: string | null
  expectedVersion: number | null
}

export const SELF_CARE_OCCURRENCE_CLOSED_ERROR_CODE =
  'self_care_occurrence_closed'
export const SELF_CARE_ORPHANED_DEPENDENCY_ERROR_CODE =
  'self_care_orphaned_dependency'

const LEGACY_SELF_CARE_OCCURRENCE_CLOSED_ERROR_MESSAGE =
  'The self-care occurrence was already completed or changed.'

export class SelfCareOfflineMutationCollisionError extends Error {
  readonly code = 'self_care_local_operation_id_conflict'

  constructor() {
    super('Не удалось безопасно сохранить изменение. Создайте его повторно.')
    this.name = 'SelfCareOfflineMutationCollisionError'
  }
}

export class SelfCareOfflinePurgeUnavailableError extends Error {
  constructor(options?: ErrorOptions) {
    super(
      'Не удалось безопасно очистить локальные данные self-care. Повторите действие после перезапуска приложения.',
      options,
    )
    this.name = 'SelfCareOfflinePurgeUnavailableError'
  }
}

export interface SelfCareOfflineMutationRecord {
  writeEpoch?: string
  actorUserId: string
  attemptCount: number
  changedStepId?: string
  clientTimeZone?: string | undefined
  command: SelfCareOfflineCommand
  conflict: SelfCareOfflineMutationConflict | null
  createdAt: string
  dependsOn: string[]
  pendingDraft?: {
    id: string
    input: SelfCareRitualStepDraftInput
    version: number | null
  }
  editedFrom?: Record<string, unknown>
  id: string
  lastError: string | null
  occurredAt: string
  operationId: string
  optimisticResult: SelfCareOfflineCommandResult
  sequence: number
  serverResult: SelfCareOfflineCommandResult | null
  status: SelfCareOfflineMutationStatus
  updatedAt: string
  workspaceId: string
}

export function isSelfCareOccurrenceClosedConflict(
  mutation: Pick<
    SelfCareOfflineMutationRecord,
    'conflict' | 'lastError' | 'status'
  >,
): boolean {
  if (mutation.status !== 'conflicted') {
    return false
  }

  if (mutation.conflict?.code === SELF_CARE_OCCURRENCE_CLOSED_ERROR_CODE) {
    return true
  }

  return (
    !mutation.conflict?.code &&
    mutation.conflict?.entityType === 'occurrence' &&
    mutation.lastError === LEGACY_SELF_CARE_OCCURRENCE_CLOSED_ERROR_MESSAGE
  )
}

export interface EnqueueSelfCareOfflineMutationInput {
  actorUserId: string
  changedStepId?: string | undefined
  clientTimeZone?: string | undefined
  command: SelfCareOfflineCommand
  dependsOn?:
    | readonly string[]
    | ((current: readonly SelfCareOfflineMutationRecord[]) => readonly string[])
    | undefined
  editedFrom?: Record<string, unknown> | undefined
  expectedWriteGeneration?: number | undefined
  occurredAt: string
  operationId: string
  optimisticResult: SelfCareOfflineCommandResult
  workspaceId: string
}

export interface RebaseSelfCareOfflineMutationInput {
  command: SelfCareOfflineCommand
  mutationId: string
  operationId?: string | undefined
  optimisticResult: SelfCareOfflineCommandResult
}

export interface SelfCareOfflineOverlay {
  command: SelfCareOfflineCommand
  operationId: string
  result: SelfCareOfflineCommandResult
  sequence: number
  status: Exclude<SelfCareOfflineMutationStatus, 'conflicted'>
}

export type ApplySelfCareOfflineOverlay<TData> = (
  data: TData,
  overlay: SelfCareOfflineOverlay,
) => TData

export type ApplySelfCareOfflineOverlayToCachedScope = (
  scope: string,
  cacheKey: string,
  data: unknown,
  overlay: SelfCareOfflineOverlay,
) => unknown

export const SELF_CARE_OFFLINE_DATABASE_NAME = 'self-care-offline'
export const SELF_CARE_OFFLINE_SCHEMA_VERSION = 3
export const SELF_CARE_CACHE_VALUE_VERSION = 2
export const SELF_CARE_OFFLINE_LIFECYCLE_STORAGE_KEY_PREFIX =
  'planner.selfCareOfflineLifecycle:'

interface SelfCareOfflineLifecycleState {
  pendingPurges: Record<string, number>
  writeGenerations: Record<string, number>
}

interface SelfCareOfflineWorkspaceLifecycleState {
  pendingPurgeGeneration: number | null
  writeGeneration: number
}

const CACHE_ROW_LIMIT_BY_SCOPE: Readonly<Record<string, number>> = {
  analytics: 2,
  dashboard: 7,
  history: 3,
  items: 1,
  plan: 3,
  'ritual-step-drafts': 7,
  settings: 1,
  templates: 1,
}

const RETRYABLE_STATUSES: readonly SelfCareOfflineMutationStatus[] = [
  'failed',
  'pending',
  'syncing',
]

class SelfCareOfflineDatabase extends Dexie {
  cachedReads!: Table<SelfCareCachedReadRow, string>
  mutationQueue!: Table<SelfCareOfflineMutationRecord, string>

  constructor() {
    super(SELF_CARE_OFFLINE_DATABASE_NAME)

    this.version(1).stores({
      cachedReads:
        'key, workspaceId, scope, lastSuccessfulSyncAt, [workspaceId+scope]',
    })
    this.version(2)
      .stores({
        cachedReads:
          'key, workspaceId, actorUserId, scope, lastSuccessfulSyncAt, [workspaceId+actorUserId], [workspaceId+actorUserId+scope]',
      })
      .upgrade((transaction) => transaction.table('cachedReads').clear())
    this.version(SELF_CARE_OFFLINE_SCHEMA_VERSION)
      .stores({
        cachedReads:
          'key, workspaceId, actorUserId, scope, lastSuccessfulSyncAt, [workspaceId+actorUserId], [workspaceId+actorUserId+scope]',
        mutationQueue:
          'id, &operationId, workspaceId, actorUserId, status, sequence, [workspaceId+actorUserId], [workspaceId+actorUserId+sequence]',
      })
      .upgrade((transaction) => transaction.table('cachedReads').clear())
  }
}

let database: SelfCareOfflineDatabase | null = null
let storageHealth: SelfCareOfflineStorageHealth =
  typeof indexedDB === 'undefined' ? 'failed' : 'unknown'
let storageProbe: Promise<SelfCareOfflineStorageHealth> | null = null
let storageFailureEpoch = 0
let lifecycleStorageListenerAttached = false
const latestCachedReadVersions = new Map<string, SelfCareCachedReadVersion>()
const pendingWrites = new Map<string, Promise<unknown>>()
const workspaceWriteGenerations = new Map<string, number>()
const localPendingPurgeWorkspaces = new Map<string, number>()
const queueListeners = new Set<() => void>()

export function isSelfCareOfflineStorageAvailable(): boolean {
  return getSelfCareOfflineStorageHealth() === 'ready'
}

export function getSelfCareOfflineStorageHealth(): SelfCareOfflineStorageHealth {
  if (!hasSelfCareOfflineStorageApi()) {
    return 'failed'
  }

  if (storageHealth === 'ready' && hasPendingSelfCareOfflinePurges()) {
    return 'unknown'
  }

  return storageHealth
}

export async function probeSelfCareOfflineStorage(): Promise<SelfCareOfflineStorageHealth> {
  if (!hasSelfCareOfflineStorageApi()) {
    setSelfCareOfflineStorageHealth('failed')
    return 'failed'
  }

  const currentHealth = getSelfCareOfflineStorageHealth()

  if (currentHealth !== 'unknown') {
    return currentHealth
  }

  storageProbe ??= probeSelfCareOfflineStorageOnce().finally(() => {
    storageProbe = null
  })
  return storageProbe
}

export function reportSelfCareOfflineStorageFailure(error: unknown): boolean {
  if (!isSelfCareOfflineStorageFailure(error)) {
    return false
  }

  database?.close()
  database = null
  storageFailureEpoch += 1
  setSelfCareOfflineStorageHealth('failed')
  return true
}

export function createSelfCareCacheKey(
  scope: string,
  parameters: readonly string[] = [],
): string {
  return [scope, ...parameters.map(encodeURIComponent)].join(':')
}

export async function loadCachedSelfCareRead<TData>(
  workspaceId: string,
  actorUserId: string,
  cacheKey: string,
): Promise<SelfCareCachedRead<TData> | null> {
  const db = getSelfCareOfflineDatabase()
  const generation = getSelfCareOfflineWorkspaceWriteGeneration(workspaceId)

  if (!db) {
    return null
  }

  const storageKey = toStorageKey(workspaceId, actorUserId, cacheKey)
  const row = await db.cachedReads.get(storageKey)

  if (
    !row ||
    row.valueVersion !== SELF_CARE_CACHE_VALUE_VERSION ||
    !isSelfCareOfflineWorkspaceWriteGenerationCurrent(workspaceId, generation)
  ) {
    return null
  }

  observeCachedReadVersion(storageKey, {
    lastSuccessfulSyncAt: row.lastSuccessfulSyncAt,
    writeGeneration: generation,
  })

  return {
    data: row.data as TData,
    lastSuccessfulSyncAt: row.lastSuccessfulSyncAt,
  }
}

export async function loadConfirmedSelfCareCachedScopes(
  workspaceId: string,
  actorUserId: string,
  expectedReadGeneration = getSelfCareOfflineWorkspaceWriteGeneration(
    workspaceId,
  ),
): Promise<SelfCareConfirmedCachedScope[]> {
  const db = getSelfCareOfflineDatabase()

  if (!db) {
    return []
  }

  const rows = await db.cachedReads
    .where('[workspaceId+actorUserId]')
    .equals([workspaceId, actorUserId])
    .toArray()

  if (
    !isSelfCareOfflineWorkspaceWriteGenerationCurrent(
      workspaceId,
      expectedReadGeneration,
    )
  ) {
    return []
  }

  return rows
    .filter((row) => row.valueVersion === SELF_CARE_CACHE_VALUE_VERSION)
    .map((row) => ({
      cacheKey: row.cacheKey ?? row.scope,
      data: row.data,
      scope: row.scope,
    }))
}

export async function loadProjectedCachedSelfCareRead<TData>(
  workspaceId: string,
  actorUserId: string,
  cacheKey: string,
  applyOverlay: ApplySelfCareOfflineOverlay<TData>,
): Promise<SelfCareCachedRead<TData> | null> {
  const db = getSelfCareOfflineDatabase()
  const generation = getSelfCareOfflineWorkspaceWriteGeneration(workspaceId)

  if (
    !db ||
    !isSelfCareOfflineWorkspaceWriteGenerationCurrent(workspaceId, generation)
  ) {
    return null
  }

  const storageKey = toStorageKey(workspaceId, actorUserId, cacheKey)
  const snapshot = await db.transaction(
    'r',
    [db.cachedReads, db.mutationQueue],
    async () => {
      if (
        !isSelfCareOfflineWorkspaceWriteGenerationCurrent(
          workspaceId,
          generation,
        )
      ) {
        return null
      }

      const [row, mutations] = await Promise.all([
        db.cachedReads.get(storageKey),
        listOwnerMutations(db, workspaceId, actorUserId),
      ])

      if (
        !row ||
        row.valueVersion !== SELF_CARE_CACHE_VALUE_VERSION ||
        !isSelfCareOfflineWorkspaceWriteGenerationCurrent(
          workspaceId,
          generation,
        )
      ) {
        return null
      }

      return { mutations, row }
    },
  )

  if (
    !snapshot ||
    !isSelfCareOfflineWorkspaceWriteGenerationCurrent(workspaceId, generation)
  ) {
    return null
  }

  observeCachedReadVersion(storageKey, {
    lastSuccessfulSyncAt: snapshot.row.lastSuccessfulSyncAt,
    writeGeneration: generation,
  })

  return {
    data: applySelfCareOfflineOverlays(
      snapshot.row.data as TData,
      snapshot.mutations,
      applyOverlay,
    ),
    lastSuccessfulSyncAt: snapshot.row.lastSuccessfulSyncAt,
  }
}

export function applySelfCareOfflineOverlays<TData>(
  base: TData,
  mutations: readonly SelfCareOfflineMutationRecord[],
  applyOverlay: ApplySelfCareOfflineOverlay<TData>,
): TData {
  return mutations
    .filter(isOverlayActive)
    .sort(compareMutations)
    .reduce(
      (current, mutation) =>
        applyOverlay(current, {
          command: mutation.command,
          operationId: mutation.operationId,
          result: resolveMutationOverlayResult(mutation),
          sequence: mutation.sequence,
          status: mutation.status as SelfCareOfflineOverlay['status'],
        }),
      base,
    )
}

export async function saveCachedSelfCareRead<TData>(
  workspaceId: string,
  actorUserId: string,
  scope: string,
  cacheKey: string,
  data: TData,
  lastSuccessfulSyncAt = new Date().toISOString(),
  expectedWriteGeneration = getSelfCareOfflineWorkspaceWriteGeneration(
    workspaceId,
  ),
  requestStartedAt = 0,
): Promise<SelfCareCachedRead<TData>> {
  const cachedRead = { data, lastSuccessfulSyncAt }
  const db = getSelfCareOfflineDatabase()

  if (!db) {
    return cachedRead
  }

  const storageKey = toStorageKey(workspaceId, actorUserId, cacheKey)

  const stored = await runSerializedWrite(storageKey, () =>
    db.transaction('rw', db.cachedReads, async () => {
      if (
        !isSelfCareOfflineWorkspaceWriteGenerationCurrent(
          workspaceId,
          expectedWriteGeneration,
        )
      ) {
        return { read: cachedRead }
      }

      const current = await db.cachedReads.get(storageKey)
      const confirmedAt = current?.mutationAppliedAt
      const confirmedDuringRead =
        confirmedAt !== undefined && requestStartedAt <= confirmedAt

      if (
        current?.valueVersion === SELF_CARE_CACHE_VALUE_VERSION &&
        ((current.requestStartedAt ?? 0) > requestStartedAt ||
          confirmedDuringRead)
      ) {
        const read: SelfCareCachedRead<TData> = {
          data: current.data as TData,
          lastSuccessfulSyncAt: current.lastSuccessfulSyncAt,
        }
        if (confirmedDuringRead && !areJsonValuesEqual(current.data, data))
          read.supersededAt = confirmedAt
        return { read }
      }

      await db.cachedReads.put({
        actorUserId,
        cacheKey,
        data,
        key: storageKey,
        lastSuccessfulSyncAt,
        mutationAppliedAt: current?.mutationAppliedAt,
        requestStartedAt,
        scope,
        valueVersion: SELF_CARE_CACHE_VALUE_VERSION,
        workspaceId,
      })
      await pruneCachedScope(db, workspaceId, actorUserId, scope)
      return { read: cachedRead }
    }),
  )

  if (
    isSelfCareOfflineWorkspaceWriteGenerationCurrent(
      workspaceId,
      expectedWriteGeneration,
    )
  ) {
    observeCachedReadVersion(storageKey, {
      lastSuccessfulSyncAt: stored.read.lastSuccessfulSyncAt,
      writeGeneration: expectedWriteGeneration,
    })
  }

  return stored.read
}

// Only touch confirmed copies of the previous version. Never advance the
// version of a stale snapshot past a missing edit or a queued local change.
export async function applyCachedSelfCareChange(
  workspaceId: string,
  actorUserId: string,
  edit: NonNullable<WorkspaceChangesResponse['selfCareChange']>,
  timeZone = 'UTC',
): Promise<ReadonlySet<string> | false> {
  const db = getSelfCareOfflineDatabase()
  if (!db) return false
  const done = 'completion' in edit ? edit.completion : null
  if (
    done &&
    (!done.occurrenceId ||
      done.status !== 'done' ||
      done.userId !== actorUserId)
  )
    return false
  const date = done && getDateKeyInTimeZone(done.completedAt, timeZone)
  const generation = getSelfCareOfflineWorkspaceWriteGeneration(workspaceId)
  return db.transaction('rw', [db.cachedReads, db.mutationQueue], async () => {
    const pending = await listOwnerMutations(db, workspaceId, actorUserId)
    if ('draft' in edit) {
      if (pending.length) return false
      const { draft } = edit
      const key = createSelfCareCacheKey('ritual-step-drafts', [draft.date])
      const row = await db.cachedReads.get(
        toStorageKey(workspaceId, actorUserId, key),
      )
      if (
        row?.valueVersion !== SELF_CARE_CACHE_VALUE_VERSION ||
        !isSelfCareOfflineWorkspaceWriteGenerationCurrent(
          workspaceId,
          generation,
        )
      )
        return false
      const { drafts } = row.data as SelfCareRitualStepDraftListResponse
      const current = drafts.find(
        (entry) =>
          entry.itemId === draft.itemId &&
          entry.occurrenceId === draft.occurrenceId,
      )
      if (current && current.version > draft.version) return false
      if (current) Object.assign(current, draft)
      else drafts.push(draft)
      await db.cachedReads.put({ ...row, mutationAppliedAt: Date.now() })
      return new Set<string>()
    }
    // Unrelated pending edits are projected over the confirmed cache.
    const key = `item:${'id' in edit ? edit.id : edit.completion.itemId}`
    if (
      pending.some(({ optimisticResult }) =>
        getSelfCareResultEntityKeys(optimisticResult).includes(key),
      )
    )
      return false
    const rows = await db.cachedReads
      .where('[workspaceId+actorUserId]')
      .equals([workspaceId, actorUserId])
      .toArray()
    let found = false
    const stale = new Set<string>()
    const updates: SelfCareCachedReadRow[] = []
    for (const row of rows) {
      if (row.valueVersion !== SELF_CARE_CACHE_VALUE_VERSION) continue
      if ('completion' in edit) {
        const { completion, expectedVersion } = edit
        const { occurrenceId, completedAt, status } = completion
        const dashboard =
          row.scope === 'dashboard'
            ? (row.data as SelfCareDashboardResponse)
            : null
        const matches = (entry: SelfCareTodayItem) =>
          entry.occurrence?.id === occurrenceId
        if (
          row.scope === 'analytics' ||
          dashboard?.overdueItems.some(matches)
        ) {
          stale.add(row.cacheKey ?? row.scope)
          continue
        }
        if (row.scope === 'history') {
          const [, from, to] = row.cacheKey?.split(':') ?? []
          if (!date || !from || !to || date < from || date > to) continue
          const { completions } = row.data as SelfCareHistoryResponse
          if (completions.some((entry) => entry.id === completion.id)) continue
          completions.push(completion)
          completions.sort((a, b) => b.completedAt.localeCompare(a.completedAt))
        } else {
          const entries =
            row.scope === 'plan'
              ? (row.data as SelfCarePlanResponse).occurrences
              : dashboard?.todayItems
          const entry = entries?.find(matches)
          if (!entry?.occurrence) continue
          if (
            entry.item.id !== completion.itemId ||
            entry.occurrence.version !== expectedVersion
          )
            return false
          entry.completion = completion
          Object.assign(entry.occurrence, {
            completedAt,
            status,
            version: expectedVersion + 1,
          })
          found = true
        }
        row.mutationAppliedAt = Date.now()
        updates.push(row)
        continue
      }
      const { activity, ...fields } = edit
      // Resuming can generate new occurrence IDs. Only the server knows them.
      if (
        (activity && row.scope === 'analytics') ||
        (activity?.active &&
          (row.scope === 'dashboard' || row.scope === 'plan'))
      ) {
        stale.add(row.cacheKey ?? row.scope)
        continue
      }
      const copies = cachedItems(row).filter((item) => item.id === edit.id)
      if (!copies.length && row.scope !== 'analytics') continue
      // Another date can be missing an earlier edit. Keep its offline copy
      // intact and revalidate just that query when it is active.
      if (copies.some((item) => item.version < edit.version - 1)) {
        stale.add(row.cacheKey ?? row.scope)
        continue
      }
      for (const item of copies) {
        found = true
        if (
          item.version === edit.version &&
          item.title === edit.title &&
          (!activity || item.isActive === activity.active) &&
          (edit.description === undefined ||
            item.description === edit.description)
        )
          continue
        if (item.version !== edit.version - 1) return false
        if (activity) {
          item.pausePeriods = updateSelfCarePausePeriods(
            item,
            activity.active,
            activity.date,
          )
          item.isActive = activity.active
        }
        Object.assign(item, fields)
      }
      updateItemLists(row, edit, activity?.active === false)
      row.mutationAppliedAt = Date.now()
      updates.push(row)
    }
    if (
      !found ||
      !isSelfCareOfflineWorkspaceWriteGenerationCurrent(workspaceId, generation)
    )
      return false
    await db.cachedReads.bulkPut(updates)
    return stale
  })
}

function updateItemLists(
  row: SelfCareCachedReadRow,
  item: Pick<SelfCareItem, 'id' | 'title'>,
  paused = false,
) {
  const keep = (entry: SelfCareTodayItem) => entry.item.id !== item.id
  if (row.scope === 'items') {
    const list = row.data as SelfCareListResponse
    list.items = sortSelfCareItems(list.items)
  } else if (row.scope === 'dashboard') {
    const dashboard = row.data as SelfCareDashboardResponse
    if (paused) {
      dashboard.todayItems = dashboard.todayItems.filter(keep)
      dashboard.overdueItems = dashboard.overdueItems.filter(keep)
      dashboard.flexibleGoals = dashboard.flexibleGoals.filter(keep)
      return
    }
    dashboard.todayItems.sort(sortSelfCareTodayEntries)
    dashboard.overdueItems.sort(sortSelfCareTodayEntries)
    dashboard.upcomingImportant.sort(sortSelfCareTodayEntries)
  } else if (row.scope === 'plan') {
    const plan = row.data as SelfCarePlanResponse
    if (paused) {
      plan.occurrences = plan.occurrences.filter(keep)
      return
    }
    plan.occurrences.sort(sortSelfCarePlanEntries)
    plan.medical.sort(sortSelfCarePlanEntries)
  } else if (row.scope === 'analytics') {
    const stats = row.data as SelfCareAnalyticsResponse
    for (const trend of [...stats.exerciseTrends, ...stats.measurementTrends])
      if (trend.itemId === item.id) trend.title = item.title
  }
}

function cachedItems(row: SelfCareCachedReadRow): SelfCareItem[] {
  if (row.scope === 'items' || row.scope === 'history')
    return (row.data as { items: SelfCareItem[] }).items
  if (
    row.scope !== 'dashboard' &&
    row.scope !== 'plan' &&
    row.scope !== 'analytics'
  )
    return []
  return Object.values(row.data as Record<string, unknown>)
    .flatMap((values) =>
      Array.isArray(values) ? (values as Partial<SelfCareTodayItem>[]) : [],
    )
    .flatMap(({ item }) => item ?? [])
}

export async function updateCachedSelfCareReadDataIfUnchanged<TData>(
  workspaceId: string,
  actorUserId: string,
  cacheKey: string,
  expectedLastSuccessfulSyncAt: string,
  data: TData,
  expectedWriteGeneration = getSelfCareOfflineWorkspaceWriteGeneration(
    workspaceId,
  ),
): Promise<SelfCareCachedRead<TData> | null> {
  const db = getSelfCareOfflineDatabase()

  if (!db) {
    return null
  }

  const storageKey = toStorageKey(workspaceId, actorUserId, cacheKey)

  return runSerializedWrite(storageKey, () =>
    db.transaction('rw', db.cachedReads, async () => {
      if (
        !isSelfCareOfflineWorkspaceWriteGenerationCurrent(
          workspaceId,
          expectedWriteGeneration,
        )
      ) {
        return null
      }

      const current = await db.cachedReads.get(storageKey)

      if (
        !current ||
        current.valueVersion !== SELF_CARE_CACHE_VALUE_VERSION ||
        current.lastSuccessfulSyncAt !== expectedLastSuccessfulSyncAt
      ) {
        return null
      }

      await db.cachedReads.put({ ...current, data })

      return { data, lastSuccessfulSyncAt: current.lastSuccessfulSyncAt }
    }),
  )
}

export async function enqueueSelfCareOfflineMutation(
  input: EnqueueSelfCareOfflineMutationInput,
): Promise<SelfCareOfflineMutationRecord | null> {
  const writeEpoch = readWorkspaceWriteEpoch(input.workspaceId)
  const db = getSelfCareOfflineDatabase()
  const generation =
    input.expectedWriteGeneration ??
    getSelfCareOfflineWorkspaceWriteGeneration(input.workspaceId)

  if (!db) {
    return null
  }

  const mutation = await runSerializedWrite(
    queueWriteKey(input.workspaceId),
    () =>
      db.transaction('rw', db.mutationQueue, async () => {
        if (
          !isSelfCareOfflineWorkspaceWriteGenerationCurrent(
            input.workspaceId,
            generation,
          )
        ) {
          return null
        }

        const duplicate = await db.mutationQueue
          .where('operationId')
          .equals(input.operationId)
          .first()

        if (duplicate) {
          if (
            duplicate.workspaceId === input.workspaceId &&
            duplicate.actorUserId === input.actorUserId &&
            areJsonValuesEqual(duplicate.command, input.command)
          ) {
            return duplicate
          }

          throw new SelfCareOfflineMutationCollisionError()
        }

        const existing = await listOwnerMutations(
          db,
          input.workspaceId,
          input.actorUserId,
        )
        // Подтверждение предыдущей команды может прийти до блокировки очереди.
        // Вычисляем зависимости по тому же снимку, что и номер новой команды.
        const dependencies =
          typeof input.dependsOn === 'function'
            ? input.dependsOn(existing)
            : input.dependsOn
        const now = new Date().toISOString()
        const record: SelfCareOfflineMutationRecord = {
          actorUserId: input.actorUserId,
          writeEpoch,
          attemptCount: 0,
          ...(input.changedStepId
            ? { changedStepId: input.changedStepId }
            : {}),
          ...(input.clientTimeZone
            ? { clientTimeZone: input.clientTimeZone }
            : {}),
          command: input.command,
          conflict: null,
          createdAt: now,
          dependsOn: [...(dependencies ?? [])],
          ...(input.editedFrom ? { editedFrom: input.editedFrom } : {}),
          id: input.operationId,
          lastError: null,
          occurredAt: input.occurredAt,
          operationId: input.operationId,
          optimisticResult: input.optimisticResult,
          sequence:
            existing.reduce(
              (maximum, candidate) => Math.max(maximum, candidate.sequence),
              0,
            ) + 1,
          serverResult: null,
          status: 'pending',
          updatedAt: now,
          workspaceId: input.workspaceId,
        }
        await db.mutationQueue.put(record)

        return record
      }),
  )

  if (mutation) {
    notifyQueueListeners()
  }

  return mutation
}

export async function listSelfCareOfflineMutations(
  workspaceId: string,
  actorUserId: string,
  expectedReadGeneration = getSelfCareOfflineWorkspaceWriteGeneration(
    workspaceId,
  ),
): Promise<SelfCareOfflineMutationRecord[]> {
  const db = getSelfCareOfflineDatabase()

  if (!db) {
    return []
  }

  const rows = await listOwnerMutations(db, workspaceId, actorUserId)

  // Derive the dependency on read so existing offline queues are covered too.
  const drafts = new Map<
    string,
    SelfCareOfflineMutationRecord['pendingDraft']
  >()
  for (const row of rows) {
    const { command, optimisticResult } = row
    if (command.type === 'upsert_ritual_step_draft') {
      const { date, itemId, occurrenceId } = command.input
      drafts.set(`${date}:${itemId}:${occurrenceId}`, {
        id: row.id,
        input: command.input,
        version: row.conflict?.actualVersion ?? null,
      })
    } else if (
      drafts.size &&
      (command.type === 'complete_occurrence' ||
        command.type === 'complete_item_now') &&
      command.input.steps.length &&
      optimisticResult.kind === 'completion'
    ) {
      const { completedAt, itemId, occurrenceId } = optimisticResult.completion
      const date =
        completedAt.length === 10
          ? completedAt
          : getDateKeyInTimeZone(completedAt, row.clientTimeZone ?? 'UTC')
      const draft = drafts.get(`${date}:${itemId}:${occurrenceId}`)
      if (draft) {
        row.pendingDraft = draft
        row.dependsOn.push(draft.id)
      }
    }
  }

  return isSelfCareOfflineWorkspaceWriteGenerationCurrent(
    workspaceId,
    expectedReadGeneration,
  )
    ? rows
    : []
}

export async function listRetryableSelfCareOfflineMutations(
  workspaceId: string,
  actorUserId: string,
  expectedReadGeneration = getSelfCareOfflineWorkspaceWriteGeneration(
    workspaceId,
  ),
): Promise<SelfCareOfflineMutationRecord[]> {
  return (
    await listSelfCareOfflineMutations(
      workspaceId,
      actorUserId,
      expectedReadGeneration,
    )
  ).filter((mutation) => RETRYABLE_STATUSES.includes(mutation.status))
}

export async function countSelfCareOfflineMutations(
  workspaceId: string,
  actorUserId: string,
): Promise<{
  awaitingRefresh: number
  closedOccurrenceConflicts: number
  conflicted: number
  failed: number
  pending: number
  total: number
}> {
  const rows = await listSelfCareOfflineMutations(workspaceId, actorUserId)

  return {
    awaitingRefresh: rows.filter((row) => row.status === 'awaiting_refresh')
      .length,
    closedOccurrenceConflicts: rows.filter(isSelfCareOccurrenceClosedConflict)
      .length,
    conflicted: rows.filter((row) => row.status === 'conflicted').length,
    failed: rows.filter((row) => row.status === 'failed').length,
    pending: rows.filter(
      (row) => row.status === 'pending' || row.status === 'syncing',
    ).length,
    total: rows.length,
  }
}

export async function markSelfCareOfflineMutationSyncing(
  mutationId: string,
  workspaceId: string,
  actorUserId: string,
  expectedWriteGeneration: number,
): Promise<void> {
  await updateMutation(
    mutationId,
    workspaceId,
    actorUserId,
    expectedWriteGeneration,
    (mutation) => ({
      ...mutation,
      attemptCount: mutation.attemptCount + 1,
      conflict: null,
      lastError: null,
      status: 'syncing',
      updatedAt: new Date().toISOString(),
    }),
  )
}

export async function markSelfCareOfflineMutationFailed(
  mutationId: string,
  workspaceId: string,
  actorUserId: string,
  expectedWriteGeneration: number,
  message: string,
): Promise<void> {
  await updateMutation(
    mutationId,
    workspaceId,
    actorUserId,
    expectedWriteGeneration,
    (mutation) => ({
      ...mutation,
      lastError: message,
      status: 'failed',
      updatedAt: new Date().toISOString(),
    }),
  )
}

export async function markSelfCareOfflineMutationConflicted(
  mutationId: string,
  workspaceId: string,
  actorUserId: string,
  expectedWriteGeneration: number,
  conflict: SelfCareOfflineMutationConflict,
  message: string,
): Promise<void> {
  await updateMutation(
    mutationId,
    workspaceId,
    actorUserId,
    expectedWriteGeneration,
    (mutation) => ({
      ...mutation,
      conflict,
      lastError: message,
      serverResult: null,
      status: 'conflicted',
      updatedAt: new Date().toISOString(),
    }),
  )
}

export async function markSelfCareOfflineMutationOrphaned(
  mutationId: string,
  workspaceId: string,
  actorUserId: string,
  expectedWriteGeneration: number,
): Promise<boolean> {
  const db = getSelfCareOfflineDatabase()

  if (!db) {
    return false
  }

  const repaired = await runSerializedWrite(queueWriteKey(workspaceId), () =>
    db.transaction('rw', db.mutationQueue, async () => {
      if (
        !isSelfCareOfflineWorkspaceWriteGenerationCurrent(
          workspaceId,
          expectedWriteGeneration,
        )
      ) {
        return false
      }

      const ownerMutations = await listOwnerMutations(
        db,
        workspaceId,
        actorUserId,
      )
      const current = ownerMutations.find(
        (mutation) => mutation.id === mutationId,
      )

      if (!current || !RETRYABLE_STATUSES.includes(current.status)) {
        return false
      }

      const ownerMutationIds = new Set(
        ownerMutations.map((mutation) => mutation.id),
      )
      const retainedDependencies = current.dependsOn.filter((dependency) =>
        ownerMutationIds.has(dependency),
      )

      if (retainedDependencies.length === current.dependsOn.length) {
        return false
      }

      await db.mutationQueue.put({
        ...current,
        conflict: {
          actualVersion: null,
          code: SELF_CARE_ORPHANED_DEPENDENCY_ERROR_CODE,
          entityId: null,
          entityType: null,
          expectedVersion: null,
        },
        dependsOn: retainedDependencies,
        lastError:
          'Не удалось восстановить связь с предыдущим локальным изменением. Сверьте данные перед повторной отправкой.',
        serverResult: null,
        status: 'conflicted',
        updatedAt: new Date().toISOString(),
      })

      return true
    }),
  )

  if (repaired) {
    notifyQueueListeners()
  }

  return repaired
}

export async function markSelfCareOfflineMutationAwaitingRefresh(
  mutationId: string,
  workspaceId: string,
  actorUserId: string,
  expectedWriteGeneration: number,
  serverResult: SelfCareOfflineCommandResult,
): Promise<void> {
  await updateMutation(
    mutationId,
    workspaceId,
    actorUserId,
    expectedWriteGeneration,
    (mutation) => ({
      ...mutation,
      conflict: null,
      lastError: null,
      serverResult,
      status: 'awaiting_refresh',
      updatedAt: new Date().toISOString(),
    }),
  )
}

export async function completeSelfCareOfflineMutation(
  mutationId: string,
  workspaceId: string,
  actorUserId: string,
  expectedWriteGeneration = getSelfCareOfflineWorkspaceWriteGeneration(
    workspaceId,
  ),
): Promise<void> {
  const db = getSelfCareOfflineDatabase()

  if (!db) {
    return
  }

  await runSerializedWrite(queueWriteKey(workspaceId), () =>
    db.transaction('rw', db.mutationQueue, async () => {
      if (
        !isSelfCareOfflineWorkspaceWriteGenerationCurrent(
          workspaceId,
          expectedWriteGeneration,
        )
      ) {
        return
      }

      const current = await db.mutationQueue.get(mutationId)

      if (
        current?.workspaceId === workspaceId &&
        current.actorUserId === actorUserId
      ) {
        const ownerMutations = await listOwnerMutations(
          db,
          workspaceId,
          actorUserId,
        )
        await db.mutationQueue.bulkPut(
          ownerMutations
            .filter((mutation) => mutation.dependsOn.includes(mutationId))
            .map((mutation) => ({
              ...mutation,
              dependsOn: mutation.dependsOn.filter(
                (dependency) => dependency !== mutationId,
              ),
            })),
        )
        await db.mutationQueue.delete(mutationId)
      }
    }),
  )
  notifyQueueListeners()
}

export async function commitSelfCareOfflineMutationResult(
  mutationId: string,
  workspaceId: string,
  actorUserId: string,
  applyOverlay: ApplySelfCareOfflineOverlayToCachedScope,
  options: { retainMutation?: boolean | undefined } = {},
): Promise<boolean> {
  const db = getSelfCareOfflineDatabase()
  const expectedWriteGeneration =
    getSelfCareOfflineWorkspaceWriteGeneration(workspaceId)

  if (!db) {
    return false
  }

  const committed = await runSerializedWrite(queueWriteKey(workspaceId), () =>
    db.transaction('rw', [db.cachedReads, db.mutationQueue], async () => {
      if (
        !isSelfCareOfflineWorkspaceWriteGenerationCurrent(
          workspaceId,
          expectedWriteGeneration,
        )
      ) {
        return false
      }

      const mutation = await db.mutationQueue.get(mutationId)

      if (
        !mutation ||
        mutation.workspaceId !== workspaceId ||
        mutation.actorUserId !== actorUserId ||
        !mutation.serverResult
      ) {
        return false
      }

      const overlay: SelfCareOfflineOverlay = {
        command: mutation.command,
        operationId: mutation.operationId,
        result: resolveMutationOverlayResult(mutation),
        sequence: mutation.sequence,
        status: 'awaiting_refresh',
      }
      // Drafts have their own dated read. Acknowledging a step must not
      // discard in-flight updates to the list, dashboard or other dates.
      const rows =
        overlay.result.kind === 'ritual_step_drafts'
          ? await db.cachedReads
              .where('key')
              .equals(
                toStorageKey(
                  workspaceId,
                  actorUserId,
                  createSelfCareCacheKey('ritual-step-drafts', [
                    overlay.result.value.date,
                  ]),
                ),
              )
              .toArray()
          : await db.cachedReads
              .where('[workspaceId+actorUserId]')
              .equals([workspaceId, actorUserId])
              .toArray()

      for (const row of rows) {
        // A read started before acknowledgement can still contain the old state.
        row.mutationAppliedAt = Date.now()
        row.data = applyOverlay(
          row.scope,
          row.cacheKey ?? row.scope,
          row.data,
          overlay,
        )
        if (
          overlay.command.type === 'update_item' &&
          (overlay.command.input.title ||
            overlay.command.input.isActive !== undefined) &&
          overlay.result.kind === 'item'
        )
          updateItemLists(row, overlay.result.item)
      }
      await db.cachedReads.bulkPut(rows)
      if (!options.retainMutation) {
        const ownerMutations = await listOwnerMutations(
          db,
          workspaceId,
          actorUserId,
        )
        await db.mutationQueue.bulkPut(
          ownerMutations
            .filter((candidate) => candidate.dependsOn.includes(mutationId))
            .map((candidate) => ({
              ...candidate,
              dependsOn: candidate.dependsOn.filter(
                (dependency) => dependency !== mutationId,
              ),
            })),
        )
        await db.mutationQueue.delete(mutationId)
      }
      return true
    }),
  )

  if (committed) {
    notifyQueueListeners()
  }

  return committed
}

export async function retrySelfCareOfflineMutation(
  mutationId: string,
  workspaceId: string,
  actorUserId: string,
  input: {
    command: SelfCareOfflineCommand
    dependentRebases?: readonly RebaseSelfCareOfflineMutationInput[] | undefined
    operationId: string
    optimisticResult: SelfCareOfflineCommandResult
  },
): Promise<void> {
  const db = getSelfCareOfflineDatabase()
  const generation = getSelfCareOfflineWorkspaceWriteGeneration(workspaceId)

  if (!db) {
    return
  }

  await runSerializedWrite(queueWriteKey(workspaceId), () =>
    db.transaction('rw', db.mutationQueue, async () => {
      if (
        !isSelfCareOfflineWorkspaceWriteGenerationCurrent(
          workspaceId,
          generation,
        )
      ) {
        return
      }

      const ownerMutations = await listOwnerMutations(
        db,
        workspaceId,
        actorUserId,
      )
      const current = ownerMutations.find(
        (mutation) => mutation.id === mutationId,
      )

      if (!current) {
        return
      }

      const dependentIds = collectDependentMutationIds(
        ownerMutations,
        mutationId,
      )
      const rebases = input.dependentRebases ?? []

      if (
        rebases.some(
          (rebase) =>
            rebase.mutationId === mutationId ||
            !dependentIds.has(rebase.mutationId),
        )
      ) {
        throw new Error(
          'Dependent rebase is outside the retried mutation chain.',
        )
      }

      await assertOperationIdAvailable(db, input.operationId, mutationId)

      for (const rebase of rebases) {
        await assertOperationIdAvailable(
          db,
          rebase.operationId ??
            ownerMutations.find(
              (mutation) => mutation.id === rebase.mutationId,
            )!.operationId,
          rebase.mutationId,
        )
      }

      const now = new Date().toISOString()
      await db.mutationQueue.put({
        ...current,
        command: input.command,
        conflict: null,
        lastError: null,
        operationId: input.operationId,
        optimisticResult: input.optimisticResult,
        serverResult: null,
        status: 'pending',
        updatedAt: now,
      })

      for (const rebase of rebases) {
        const dependent = ownerMutations.find(
          (mutation) => mutation.id === rebase.mutationId,
        )!
        await db.mutationQueue.put({
          ...dependent,
          command: rebase.command,
          conflict: null,
          lastError: null,
          operationId: rebase.operationId ?? dependent.operationId,
          optimisticResult: rebase.optimisticResult,
          serverResult: null,
          status: 'pending',
          updatedAt: now,
        })
      }
    }),
  )
  notifyQueueListeners()
}

export async function rebaseSelfCareOfflineMutations(
  workspaceId: string,
  actorUserId: string,
  rebases: readonly (
    | RebaseSelfCareOfflineMutationInput
    | { mutationId: string; conflict: string }
  )[],
): Promise<void> {
  if (!rebases.length) {
    return
  }

  const db = getSelfCareOfflineDatabase()
  const generation = getSelfCareOfflineWorkspaceWriteGeneration(workspaceId)

  if (!db) {
    return
  }

  await runSerializedWrite(queueWriteKey(workspaceId), () =>
    db.transaction('rw', db.mutationQueue, async () => {
      if (
        !isSelfCareOfflineWorkspaceWriteGenerationCurrent(
          workspaceId,
          generation,
        )
      ) {
        return
      }

      const ownerMutations = await listOwnerMutations(
        db,
        workspaceId,
        actorUserId,
      )
      const byId = new Map(
        ownerMutations.map((mutation) => [mutation.id, mutation]),
      )

      for (const rebase of rebases) {
        const current = byId.get(rebase.mutationId)

        if (!current || current.status === 'awaiting_refresh') {
          throw new Error('Self-care mutation is no longer safe to rebase.')
        }

        if ('conflict' in rebase) continue
        await assertOperationIdAvailable(
          db,
          rebase.operationId ?? current.operationId,
          current.id,
        )
      }

      const now = new Date().toISOString()
      await db.mutationQueue.bulkPut(
        rebases.map((rebase) => {
          const current = byId.get(rebase.mutationId)!
          if ('conflict' in rebase) {
            return {
              ...current,
              lastError: rebase.conflict,
              status: 'conflicted' as const,
              updatedAt: now,
            }
          }
          return {
            ...current,
            command: rebase.command,
            conflict: null,
            lastError: null,
            operationId: rebase.operationId ?? current.operationId,
            optimisticResult: rebase.optimisticResult,
            serverResult: null,
            status: 'pending' as const,
            updatedAt: now,
          }
        }),
      )
    }),
  )
  notifyQueueListeners()
}

export async function cancelSelfCareOfflineMutation(
  mutationId: string,
  workspaceId: string,
  actorUserId: string,
): Promise<void> {
  const db = getSelfCareOfflineDatabase()
  const generation = getSelfCareOfflineWorkspaceWriteGeneration(workspaceId)

  if (!db) {
    return
  }

  await runSerializedWrite(queueWriteKey(workspaceId), () =>
    db.transaction('rw', db.mutationQueue, async () => {
      if (
        !isSelfCareOfflineWorkspaceWriteGenerationCurrent(
          workspaceId,
          generation,
        )
      ) {
        return
      }

      const current = await db.mutationQueue.get(mutationId)

      if (
        current?.workspaceId === workspaceId &&
        current.actorUserId === actorUserId
      ) {
        const ownerMutations = await listOwnerMutations(
          db,
          workspaceId,
          actorUserId,
        )
        const removedIds = collectDependentMutationIds(
          ownerMutations,
          mutationId,
        )
        await db.mutationQueue.bulkDelete([...removedIds])
      }
    }),
  )
  notifyQueueListeners()
}

export function subscribeSelfCareOfflineQueue(
  listener: () => void,
): () => void {
  ensureSelfCareOfflineLifecycleStorageListener()
  queueListeners.add(listener)

  return () => {
    queueListeners.delete(listener)
  }
}

export async function clearSelfCareOfflineWorkspaceData(
  workspaceId: string,
): Promise<void> {
  const generation = getSelfCareOfflineWorkspaceWriteGeneration(workspaceId) + 1
  const markerPersisted = beginSelfCareOfflineWorkspacePurge(
    workspaceId,
    generation,
  )
  await waitForWorkspaceWrites(workspaceId)
  clearObservedWorkspaceVersions(workspaceId)
  notifyQueueListeners()

  if (storageHealth === 'failed') {
    if (!markerPersisted) {
      throw new SelfCareOfflinePurgeUnavailableError()
    }

    return
  }

  const db = getSelfCareOfflineLifecycleDatabase()

  if (!db) {
    if (!markerPersisted) {
      throw new SelfCareOfflinePurgeUnavailableError()
    }

    return
  }

  try {
    await purgeSelfCareOfflineWorkspaces(db, [workspaceId])
  } catch (error) {
    reportSelfCareOfflineStorageFailure(error)

    if (!markerPersisted) {
      throw new SelfCareOfflinePurgeUnavailableError({ cause: error })
    }

    return
  }

  if (!markerPersisted) {
    throw new SelfCareOfflinePurgeUnavailableError()
  }

  completeSelfCareOfflineWorkspacePurges({ [workspaceId]: generation })
  clearObservedWorkspaceVersions(workspaceId)
  notifyQueueListeners()
}

export async function resetSelfCareOfflineDatabaseForTests(): Promise<void> {
  resetSelfCareOfflineRuntimeForTests()

  if (hasSelfCareOfflineStorageApi()) {
    await Dexie.delete(SELF_CARE_OFFLINE_DATABASE_NAME)
  }

  removeStoredSelfCareOfflineLifecycleState()
}

export function resetSelfCareOfflineRuntimeForTests(): void {
  database?.close()
  database = null
  storageProbe = null
  storageFailureEpoch = 0
  latestCachedReadVersions.clear()
  pendingWrites.clear()
  workspaceWriteGenerations.clear()
  localPendingPurgeWorkspaces.clear()
  queueListeners.clear()
  storageHealth = hasSelfCareOfflineStorageApi() ? 'unknown' : 'failed'
}

export function getSelfCareOfflineWorkspaceWriteGeneration(
  workspaceId: string,
): number {
  ensureSelfCareOfflineLifecycleStorageListener()
  const runtimeGeneration = workspaceWriteGenerations.get(workspaceId) ?? 0
  const persistedGeneration =
    readStoredSelfCareOfflineWorkspaceLifecycleState(
      workspaceId,
    ).writeGeneration
  const generation = Math.max(runtimeGeneration, persistedGeneration)

  if (generation !== runtimeGeneration) {
    workspaceWriteGenerations.set(workspaceId, generation)
    clearObservedWorkspaceVersions(workspaceId)
  }

  return generation
}

export function isSelfCareOfflineWorkspaceWriteGenerationCurrent(
  workspaceId: string,
  expectedWriteGeneration: number,
): boolean {
  return (
    expectedWriteGeneration ===
    getSelfCareOfflineWorkspaceWriteGeneration(workspaceId)
  )
}

export function getSelfCareCachedReadVersion(
  workspaceId: string,
  actorUserId: string,
  cacheKey: string,
): SelfCareCachedReadVersion | null {
  return (
    latestCachedReadVersions.get(
      toStorageKey(workspaceId, actorUserId, cacheKey),
    ) ?? null
  )
}

function getSelfCareOfflineDatabase(): SelfCareOfflineDatabase | null {
  if (
    !hasSelfCareOfflineStorageApi() ||
    storageHealth === 'failed' ||
    hasPendingSelfCareOfflinePurges()
  ) {
    return null
  }

  return getSelfCareOfflineLifecycleDatabase()
}

function getSelfCareOfflineLifecycleDatabase(): SelfCareOfflineDatabase | null {
  if (!hasSelfCareOfflineStorageApi()) {
    return null
  }

  database ??= new SelfCareOfflineDatabase()
  return database
}

async function probeSelfCareOfflineStorageOnce(): Promise<SelfCareOfflineStorageHealth> {
  const failureEpoch = storageFailureEpoch
  const db = getSelfCareOfflineLifecycleDatabase()

  if (!db) {
    setSelfCareOfflineStorageHealth('failed')
    return 'failed'
  }

  try {
    await flushPendingSelfCareOfflinePurges(db)

    if (storageHealth === 'failed' || storageFailureEpoch !== failureEpoch) {
      return 'failed'
    }

    const probeKey = '__self-care-storage-health__'
    await db.transaction('rw', db.cachedReads, async () => {
      await db.cachedReads.put({
        actorUserId: '__health__',
        cacheKey: '__health__',
        data: null,
        key: probeKey,
        lastSuccessfulSyncAt: new Date(0).toISOString(),
        scope: '__health__',
        valueVersion: SELF_CARE_CACHE_VALUE_VERSION,
        workspaceId: '__health__',
      })
      await db.cachedReads.delete(probeKey)
    })

    if (
      getSelfCareOfflineStorageHealth() !== 'failed' &&
      storageFailureEpoch === failureEpoch &&
      !hasPendingSelfCareOfflinePurges()
    ) {
      setSelfCareOfflineStorageHealth('ready')
    }
  } catch (error) {
    reportSelfCareOfflineStorageFailure(error)
    setSelfCareOfflineStorageHealth('failed')
  }

  return getSelfCareOfflineStorageHealth()
}

function hasSelfCareOfflineStorageApi(): boolean {
  return typeof indexedDB !== 'undefined'
}

function setSelfCareOfflineStorageHealth(
  next: SelfCareOfflineStorageHealth,
): void {
  if (storageHealth === 'failed' && next === 'ready') {
    return
  }

  if (storageHealth === next) {
    return
  }

  storageHealth = next
  notifyQueueListeners()
}

function isSelfCareOfflineStorageFailure(error: unknown): boolean {
  const name =
    error instanceof DOMException || error instanceof Error ? error.name : ''

  if (
    [
      'DatabaseClosedError',
      'InvalidAccessError',
      'InvalidStateError',
      'MissingAPIError',
      'NotReadableError',
      'OpenFailedError',
      'QuotaExceededError',
      'SecurityError',
      'UnknownError',
      'UnsupportedError',
      'VersionChangeError',
      'VersionError',
    ].includes(name)
  ) {
    return true
  }

  return (
    typeof error === 'object' &&
    error !== null &&
    'inner' in error &&
    isSelfCareOfflineStorageFailure(error.inner)
  )
}

function beginSelfCareOfflineWorkspacePurge(
  workspaceId: string,
  generation: number,
): boolean {
  workspaceWriteGenerations.set(workspaceId, generation)
  localPendingPurgeWorkspaces.set(workspaceId, generation)
  const lifecycle =
    readStoredSelfCareOfflineWorkspaceLifecycleState(workspaceId)
  return writeStoredSelfCareOfflineWorkspaceLifecycleState(workspaceId, {
    pendingPurgeGeneration: Math.max(
      lifecycle.pendingPurgeGeneration ?? 0,
      generation,
    ),
    writeGeneration: Math.max(lifecycle.writeGeneration, generation),
  })
}

async function flushPendingSelfCareOfflinePurges(
  db: SelfCareOfflineDatabase,
): Promise<void> {
  for (;;) {
    const persisted = readStoredSelfCareOfflineLifecycleState().pendingPurges
    const pendingPurges = { ...persisted }

    for (const [workspaceId, generation] of localPendingPurgeWorkspaces) {
      pendingPurges[workspaceId] = Math.max(
        pendingPurges[workspaceId] ?? 0,
        generation,
      )
    }

    const workspaceIds = Object.keys(pendingPurges)

    if (!workspaceIds.length) {
      return
    }

    await purgeSelfCareOfflineWorkspaces(db, workspaceIds)

    if (!completeSelfCareOfflineWorkspacePurges(pendingPurges)) {
      throw new SelfCareOfflinePurgeUnavailableError()
    }
  }
}

async function purgeSelfCareOfflineWorkspaces(
  db: SelfCareOfflineDatabase,
  workspaceIds: readonly string[],
): Promise<void> {
  await db.transaction('rw', [db.cachedReads, db.mutationQueue], async () => {
    for (const workspaceId of workspaceIds) {
      await Promise.all([
        db.cachedReads.where('workspaceId').equals(workspaceId).delete(),
        db.mutationQueue.where('workspaceId').equals(workspaceId).delete(),
      ])
    }
  })
}

function completeSelfCareOfflineWorkspacePurges(
  completedPurges: Readonly<Record<string, number>>,
): boolean {
  let completed = true

  for (const [workspaceId, generation] of Object.entries(completedPurges)) {
    const localGeneration = localPendingPurgeWorkspaces.get(workspaceId)

    if (localGeneration !== undefined && localGeneration <= generation) {
      localPendingPurgeWorkspaces.delete(workspaceId)
    }

    const lifecycle =
      readStoredSelfCareOfflineWorkspaceLifecycleState(workspaceId)
    const persistedGeneration = lifecycle.pendingPurgeGeneration

    if (persistedGeneration !== null && persistedGeneration <= generation) {
      completed =
        writeStoredSelfCareOfflineWorkspaceLifecycleState(workspaceId, {
          pendingPurgeGeneration: null,
          writeGeneration: Math.max(lifecycle.writeGeneration, generation),
        }) && completed
    }
  }

  return completed
}

function hasPendingSelfCareOfflinePurges(): boolean {
  return (
    localPendingPurgeWorkspaces.size > 0 ||
    Object.keys(readStoredSelfCareOfflineLifecycleState().pendingPurges)
      .length > 0
  )
}

function readStoredSelfCareOfflineLifecycleState(): SelfCareOfflineLifecycleState {
  const lifecycle: SelfCareOfflineLifecycleState = {
    pendingPurges: {},
    writeGenerations: {},
  }

  for (const key of listStoredSelfCareOfflineLifecycleKeys()) {
    const workspaceId = parseSelfCareOfflineLifecycleStorageKey(key)

    if (!workspaceId) {
      continue
    }

    const workspaceLifecycle =
      readStoredSelfCareOfflineWorkspaceLifecycleState(workspaceId)
    lifecycle.writeGenerations[workspaceId] = workspaceLifecycle.writeGeneration

    if (workspaceLifecycle.pendingPurgeGeneration !== null) {
      lifecycle.pendingPurges[workspaceId] =
        workspaceLifecycle.pendingPurgeGeneration
    }
  }

  return lifecycle
}

function readStoredSelfCareOfflineWorkspaceLifecycleState(
  workspaceId: string,
): SelfCareOfflineWorkspaceLifecycleState {
  if (typeof window === 'undefined') {
    return { pendingPurgeGeneration: null, writeGeneration: 0 }
  }

  try {
    return parseSelfCareOfflineWorkspaceLifecycleState(
      window.localStorage.getItem(
        createSelfCareOfflineLifecycleStorageKey(workspaceId),
      ),
    )
  } catch {
    return { pendingPurgeGeneration: null, writeGeneration: 0 }
  }
}

function parseSelfCareOfflineWorkspaceLifecycleState(
  rawValue: string | null,
): SelfCareOfflineWorkspaceLifecycleState {
  if (!rawValue) {
    return { pendingPurgeGeneration: null, writeGeneration: 0 }
  }

  try {
    const parsed = JSON.parse(rawValue) as unknown

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { pendingPurgeGeneration: null, writeGeneration: 0 }
    }

    const value = parsed as Record<string, unknown>
    const writeGeneration = sanitizeSelfCareOfflineGeneration(
      value.writeGeneration,
    )
    const pendingPurgeGeneration =
      value.pendingPurgeGeneration === null
        ? null
        : sanitizeOptionalSelfCareOfflineGeneration(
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

function sanitizeSelfCareOfflineGeneration(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : 0
}

function sanitizeOptionalSelfCareOfflineGeneration(
  value: unknown,
): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : null
}

function writeStoredSelfCareOfflineWorkspaceLifecycleState(
  workspaceId: string,
  lifecycle: SelfCareOfflineWorkspaceLifecycleState,
): boolean {
  if (typeof window === 'undefined') {
    return false
  }

  try {
    const serialized = JSON.stringify(lifecycle)
    const storageKey = createSelfCareOfflineLifecycleStorageKey(workspaceId)
    window.localStorage.setItem(storageKey, serialized)
    return window.localStorage.getItem(storageKey) === serialized
  } catch {
    return false
  }
}

function removeStoredSelfCareOfflineLifecycleState(): void {
  if (typeof window === 'undefined') {
    return
  }

  try {
    for (const key of listStoredSelfCareOfflineLifecycleKeys()) {
      window.localStorage.removeItem(key)
    }
  } catch {
    // Test cleanup remains best-effort when localStorage is unavailable.
  }
}

function ensureSelfCareOfflineLifecycleStorageListener(): void {
  if (lifecycleStorageListenerAttached || typeof window === 'undefined') {
    return
  }

  window.addEventListener('storage', handleSelfCareOfflineLifecycleStorage)
  lifecycleStorageListenerAttached = true
}

function handleSelfCareOfflineLifecycleStorage(event: StorageEvent): void {
  const workspaceId = parseSelfCareOfflineLifecycleStorageKey(event.key)

  if (!workspaceId) {
    return
  }

  const lifecycle = parseSelfCareOfflineWorkspaceLifecycleState(event.newValue)
  const generation = lifecycle.writeGeneration
  const runtimeGeneration = workspaceWriteGenerations.get(workspaceId) ?? 0

  if (generation > runtimeGeneration) {
    workspaceWriteGenerations.set(workspaceId, generation)
    clearObservedWorkspaceVersions(workspaceId)
  }

  notifyQueueListeners()
}

function createSelfCareOfflineLifecycleStorageKey(workspaceId: string): string {
  return `${SELF_CARE_OFFLINE_LIFECYCLE_STORAGE_KEY_PREFIX}${encodeURIComponent(workspaceId)}`
}

function parseSelfCareOfflineLifecycleStorageKey(
  storageKey: string | null,
): string | null {
  if (!storageKey?.startsWith(SELF_CARE_OFFLINE_LIFECYCLE_STORAGE_KEY_PREFIX)) {
    return null
  }

  const encodedWorkspaceId = storageKey.slice(
    SELF_CARE_OFFLINE_LIFECYCLE_STORAGE_KEY_PREFIX.length,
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

function listStoredSelfCareOfflineLifecycleKeys(): string[] {
  if (typeof window === 'undefined') {
    return []
  }

  try {
    const keys: string[] = []

    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index)

      if (key?.startsWith(SELF_CARE_OFFLINE_LIFECYCLE_STORAGE_KEY_PREFIX)) {
        keys.push(key)
      }
    }

    return keys
  } catch {
    return []
  }
}

function toStorageKey(
  workspaceId: string,
  actorUserId: string,
  cacheKey: string,
): string {
  return `${workspaceId}:${actorUserId}:${cacheKey}`
}

async function pruneCachedScope(
  db: SelfCareOfflineDatabase,
  workspaceId: string,
  actorUserId: string,
  scope: string,
): Promise<void> {
  const limit = CACHE_ROW_LIMIT_BY_SCOPE[scope] ?? 3
  const rows = await db.cachedReads
    .where('[workspaceId+actorUserId+scope]')
    .equals([workspaceId, actorUserId, scope])
    .sortBy('lastSuccessfulSyncAt')
  const obsoleteKeys = rows
    .slice(0, Math.max(0, rows.length - limit))
    .map((row) => row.key)

  if (obsoleteKeys.length) {
    await db.cachedReads.bulkDelete(obsoleteKeys)
  }
}

async function listOwnerMutations(
  db: SelfCareOfflineDatabase,
  workspaceId: string,
  actorUserId: string,
): Promise<SelfCareOfflineMutationRecord[]> {
  return (
    await db.mutationQueue
      .where('[workspaceId+actorUserId]')
      .equals([workspaceId, actorUserId])
      .toArray()
  ).sort(compareMutations)
}

async function assertOperationIdAvailable(
  db: SelfCareOfflineDatabase,
  operationId: string,
  mutationId: string,
): Promise<void> {
  const existing = await db.mutationQueue
    .where('operationId')
    .equals(operationId)
    .first()

  if (existing && existing.id !== mutationId) {
    throw new SelfCareOfflineMutationCollisionError()
  }
}

async function updateMutation(
  mutationId: string,
  workspaceId: string,
  actorUserId: string,
  expectedWriteGeneration: number,
  update: (
    mutation: SelfCareOfflineMutationRecord,
  ) => SelfCareOfflineMutationRecord,
): Promise<void> {
  const db = getSelfCareOfflineDatabase()

  if (!db) {
    return
  }

  await runSerializedWrite(queueWriteKey(workspaceId), () =>
    db.transaction('rw', db.mutationQueue, async () => {
      if (
        !isSelfCareOfflineWorkspaceWriteGenerationCurrent(
          workspaceId,
          expectedWriteGeneration,
        )
      ) {
        return
      }

      const current = await db.mutationQueue.get(mutationId)

      if (
        !current ||
        current.workspaceId !== workspaceId ||
        current.actorUserId !== actorUserId
      ) {
        return
      }

      await db.mutationQueue.put(update(current))
    }),
  )
  notifyQueueListeners()
}

async function runSerializedWrite<T>(
  storageKey: string,
  write: () => Promise<T>,
): Promise<T> {
  const previous = pendingWrites.get(storageKey) ?? Promise.resolve()
  const current = previous.catch(() => undefined).then(write)
  pendingWrites.set(storageKey, current)

  try {
    return await current
  } catch (error) {
    reportSelfCareOfflineStorageFailure(error)
    throw error
  } finally {
    if (pendingWrites.get(storageKey) === current) {
      pendingWrites.delete(storageKey)
    }
  }
}

function observeCachedReadVersion(
  storageKey: string,
  version: SelfCareCachedReadVersion,
): void {
  const current = latestCachedReadVersions.get(storageKey)

  if (
    !current ||
    current.writeGeneration < version.writeGeneration ||
    (current.writeGeneration === version.writeGeneration &&
      current.lastSuccessfulSyncAt <= version.lastSuccessfulSyncAt)
  ) {
    latestCachedReadVersions.set(storageKey, version)
  }
}

function clearObservedWorkspaceVersions(workspaceId: string): void {
  const prefix = `${workspaceId}:`

  for (const key of latestCachedReadVersions.keys()) {
    if (key.startsWith(prefix)) {
      latestCachedReadVersions.delete(key)
    }
  }
}

async function waitForWorkspaceWrites(workspaceId: string): Promise<void> {
  const prefix = `${workspaceId}:`
  const writes = [...pendingWrites.entries()]
    .filter(([key]) => key.startsWith(prefix))
    .map(([, write]) => write)

  await Promise.allSettled(writes)
}

function queueWriteKey(workspaceId: string): string {
  return `${workspaceId}:queue`
}

function compareMutations(
  left: SelfCareOfflineMutationRecord,
  right: SelfCareOfflineMutationRecord,
): number {
  return left.sequence - right.sequence || left.id.localeCompare(right.id)
}

function isOverlayActive(mutation: SelfCareOfflineMutationRecord): boolean {
  return mutation.status !== 'conflicted'
}

function resolveMutationOverlayResult(
  mutation: SelfCareOfflineMutationRecord,
): SelfCareOfflineCommandResult {
  const server = mutation.serverResult
  const optimistic = mutation.optimisticResult

  if (!server) {
    return optimistic
  }

  if (server.kind === 'completion' && optimistic.kind === 'completion') {
    return {
      ...server,
      ...(!Object.prototype.hasOwnProperty.call(server, 'courseDetails') &&
      Object.prototype.hasOwnProperty.call(optimistic, 'courseDetails')
        ? { courseDetails: optimistic.courseDetails }
        : {}),
      ...(!server.item && optimistic.item ? { item: optimistic.item } : {}),
      ...(!Object.prototype.hasOwnProperty.call(server, 'scheduleRule') &&
      Object.prototype.hasOwnProperty.call(optimistic, 'scheduleRule')
        ? { scheduleRule: optimistic.scheduleRule }
        : {}),
    }
  }

  return server
}

function collectDependentMutationIds(
  mutations: readonly SelfCareOfflineMutationRecord[],
  rootMutationId: string,
): Set<string> {
  const removed = new Set([rootMutationId])
  let changed = true

  while (changed) {
    changed = false

    for (const mutation of mutations) {
      if (
        !removed.has(mutation.id) &&
        mutation.dependsOn.some((dependency) => removed.has(dependency))
      ) {
        removed.add(mutation.id)
        changed = true
      }
    }
  }

  return removed
}

function notifyQueueListeners(): void {
  for (const listener of queueListeners) {
    listener()
  }
}
