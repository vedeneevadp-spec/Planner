import type { TaskRecord } from '@planner/contracts'
import type { Query, QueryClient } from '@tanstack/react-query'
import { useEffect, useEffectEvent, useRef } from 'react'

import {
  applyCachedCleaningChange,
  cleaningQueryKey,
  hydrateCleaningDaysFromCache,
  hydrateCleaningQueriesFromCache,
} from '@/features/cleaning'
import {
  applyCachedSelfCareChange,
  createSelfCareQueryOwnerId,
  hydrateSelfCareQueriesFromCache,
} from '@/features/self-care'
import { applyShoppingChange } from '@/features/shopping-list'

import { listPlannerOfflineMutations } from '../lib/offline-planner-store'
import { type PlannerApiClient, PlannerApiError } from '../lib/planner-api'
import {
  type PlannerTaskQueryKey,
  TASK_EVENT_POLL_INTERVAL_MS,
} from './planner-queries'
import { replaceTaskRecord } from './planner-records'
import {
  getPlannerCachedTaskRecord,
  setPlannerTaskQueryData,
} from './planner-task-cache'

// Preserve optimistic changes. The normal read model reconciles queued
// mutations and deals with responses already on the way.
async function applyLiveTasks(
  client: QueryClient,
  key: PlannerTaskQueryKey,
  actor: string,
  tasks: TaskRecord[],
  signal: AbortSignal,
) {
  const pending = await listPlannerOfflineMutations(key[2], actor)
  if (signal.aborted) return
  if (pending.length || client.isFetching({ queryKey: key, exact: true })) {
    await client.invalidateQueries({ queryKey: key }, { throwOnError: true })
    return
  }
  const updates = new Map<string, TaskRecord>()
  let refreshSeries = false
  for (const task of tasks) {
    const current =
      updates.get(task.id) ?? getPlannerCachedTaskRecord(client, key, task.id)
    if (task.workspaceId !== key[2] || task.version <= (current?.version ?? 0))
      continue
    updates.set(task.id, task)
    // The completion response contains only the predecessor.
    if (
      task.status === 'done' &&
      current?.status !== 'done' &&
      (task.recurrence?.isActive ?? task.routine)
    )
      refreshSeries = true
  }
  if (!updates.size) return
  setPlannerTaskQueryData(client, key, (records) =>
    [...updates.values()].reduce(replaceTaskRecord, records),
  )
  await client.invalidateQueries(
    { queryKey: refreshSeries ? key : [...key, 'cursor'] },
    { throwOnError: true },
  )
}

export function useWorkspaceChanges(
  api: Pick<
    PlannerApiClient,
    'watchWorkspaceChanges' | 'clientTimeZone'
  > | null,
  queryClient: QueryClient,
  taskQueryKey: PlannerTaskQueryKey,
  actorUserId: string | undefined,
  snapshotCursor: number | null,
  syncTaskEventCursor: () => Promise<void>,
) {
  const last = useRef<{ scope: string; revision: string } | null>(null)
  const hasSnapshot = snapshotCursor != null
  const getCursor = useEffectEvent(() => snapshotCursor ?? 0)
  const fallback = useEffectEvent(syncTaskEventCursor)
  useEffect(() => {
    if (!api || !actorUserId) return
    const workspaceId = taskQueryKey[2]
    const scope = createSelfCareQueryOwnerId(workspaceId, actorUserId)
    const keys = {
      tasks: taskQueryKey,
      shopping: ['shopping-list', workspaceId],
      cleaning: cleaningQueryKey(workspaceId, actorUserId),
      'self-care': ['self-care', scope],
      'self-care-created': ['self-care', scope],
      'self-care-drafts': ['self-care', scope, 'ritual-step-drafts'],
    }
    let active: AbortController | undefined
    let timer: number | undefined

    let cursor = getCursor()
    function schedule(
      signal: AbortSignal,
      polls = 0,
      delay = TASK_EVENT_POLL_INTERVAL_MS,
    ) {
      if (signal.aborted) return
      timer = window.setTimeout(() => {
        if (!polls) void listen(signal)
        else void fallback().then(() => schedule(signal, polls - 1))
      }, delay)
    }

    const listen = async (signal: AbortSignal, foreground = false) => {
      if (signal.aborted) return
      try {
        cursor = Math.max(cursor, getCursor())
        await api.watchWorkspaceChanges(
          cursor,
          signal,
          async (frame) => {
            if (signal.aborted) return
            const changed = new Set(frame.changed)
            if (frame.nextEventId <= getCursor()) changed.delete('tasks')
            if (frame.tasks.length)
              await applyLiveTasks(
                queryClient,
                taskQueryKey,
                actorUserId,
                frame.tasks,
                signal,
              )
            if (signal.aborted) return
            if (
              frame.shoppingChange &&
              (await applyShoppingChange(
                queryClient,
                workspaceId,
                frame.shoppingChange,
              ))
            )
              changed.delete('shopping')
            if (signal.aborted) return
            const change = frame.cleaningChange
            const plan = change && queryClient.getQueryState(keys.cleaning)
            if (
              change &&
              (plan?.data ||
                (('activeZoneCount' in change || 'titleOnly' in change) &&
                  queryClient.getQueryCache().find({
                    queryKey: [...keys.cleaning, 'today'],
                    exact: false,
                    type: 'active',
                  })?.state.data)) &&
              !plan?.isInvalidated &&
              !queryClient.isFetching({ queryKey: keys.cleaning }) &&
              (await applyCachedCleaningChange(
                workspaceId,
                actorUserId,
                change,
              ).catch(() => false))
            ) {
              if (signal.aborted) return
              const hydrate = plan?.data
                ? hydrateCleaningQueriesFromCache
                : hydrateCleaningDaysFromCache
              await hydrate(queryClient, {
                workspaceId,
                actorUserId,
              })
              changed.delete('cleaning')
            }
            const care = frame.selfCareChange
            const stale =
              care &&
              !queryClient.isFetching({ queryKey: keys['self-care'] }) &&
              (await applyCachedSelfCareChange(
                workspaceId,
                actorUserId,
                care,
                api.clientTimeZone,
              ).catch(() => null))
            if (care && stale) {
              if (signal.aborted) return
              const draftDate = 'draft' in care ? care.draft.date : undefined
              await hydrateSelfCareQueriesFromCache(
                queryClient,
                {
                  storageWorkspaceId: workspaceId,
                  actorUserId,
                  workspaceId: scope,
                },
                stale,
                draftDate,
              )
              changed.delete(draftDate ? 'self-care-drafts' : 'self-care')
            }
            if (changed.has('self-care')) {
              changed.delete('self-care-created')
              changed.delete('self-care-drafts')
            }
            await Promise.all(
              [...changed].map(async (area) => {
                const queryKey = keys[area]
                const matches = (query: Query) =>
                  area !== 'self-care-created' ||
                  ['items', 'dashboard', 'plan', 'analytics'].includes(
                    String(query.queryKey[2]),
                  )
                // Invalidation alone reuses a first read that predates the event.
                if (area !== 'tasks') {
                  await queryClient.cancelQueries({
                    queryKey,
                    type: 'active',
                    fetchStatus: 'fetching',
                    predicate: (q) => q.state.data === undefined && matches(q),
                  })
                  if (signal.aborted) return
                }
                await queryClient.invalidateQueries(
                  { queryKey, predicate: matches },
                  { throwOnError: true },
                )
              }),
            )
            // Shopping can resolve a failed read from its offline cache. Do not
            // acknowledge that response as the revision we were asked to load.
            if (
              changed.has('shopping') &&
              queryClient.getQueryData([...keys.shopping, 'read-error']) &&
              queryClient
                .getQueryCache()
                .find({ queryKey: keys.shopping })
                ?.isActive()
            ) {
              throw new Error('Shopping refresh deferred')
            }
            if (!signal.aborted) {
              cursor = frame.nextEventId
              last.current = { scope, revision: frame.revision }
            }
          },
          last.current?.scope === scope ? last.current.revision : undefined,
        )
      } catch (error) {
        if (signal.aborted) return
        // Check access immediately after an auth error or a failed foreground
        // connection. This advances the first fallback poll by one interval.
        if (
          error instanceof PlannerApiError
            ? error.status === 401 || error.status === 403
            : foreground
        ) {
          await fallback()
          return schedule(signal, 1, TASK_EVENT_POLL_INTERVAL_MS * 2)
        }
      }
      // EOF, a broken reader and an unavailable endpoint all use one poll slot.
      schedule(signal, 2)
    }

    function stop() {
      active?.abort()
      active = undefined
      window.clearTimeout(timer)
    }
    function start() {
      if (document.visibilityState === 'hidden' || navigator.onLine === false) {
        stop()
      } else if (!active) {
        active = new AbortController()
        if (hasSnapshot) void listen(active.signal, true)
        else {
          timer = window.setInterval(
            () => void fallback(),
            TASK_EVENT_POLL_INTERVAL_MS,
          )
        }
      }
    }
    start()
    document.addEventListener('visibilitychange', start)
    window.addEventListener('online', start)
    window.addEventListener('offline', stop)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', start)
      window.removeEventListener('online', start)
      window.removeEventListener('offline', stop)
    }
  }, [actorUserId, api, hasSnapshot, queryClient, taskQueryKey])
}
