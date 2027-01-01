import { setTimeout as delay } from 'node:timers/promises'

import type { SelfCareReadContext } from './self-care.model.js'

type Range = { from: string; to: string }
export type SelfCareReadRequest =
  { view: 'items' } | ({ view?: 'plan' | 'dashboard' } & Range)

export interface SelfCareReadBatch {
  range?: Range
  dashboard?: Range
  plan?: boolean
  items?: boolean
}

function extend(range: Range | undefined, request: Range) {
  return {
    from: range && range.from < request.from ? range.from : request.from,
    to: range && range.to > request.to ? range.to : request.to,
  }
}

export function collectRead(
  request: SelfCareReadRequest,
  batch: SelfCareReadBatch = {},
) {
  if (request.view === 'items') {
    batch.items = true
    return batch
  }
  batch.range = extend(batch.range, request)
  if (request.view === 'dashboard')
    batch.dashboard = extend(batch.dashboard, request)
  if (request.view === 'plan') batch.plan = true
  return batch
}

export function createSelfCareReadGenerationKey(input: {
  actorUserId: string
  auth?: SelfCareReadContext['auth']
  clientTimeZone?: string | undefined
  workspaceId: string
}): string {
  return JSON.stringify([
    input.workspaceId,
    input.actorUserId,
    input.clientTimeZone ?? 'UTC',
    input.auth?.claims,
    input.auth?.writeEpochs,
    input.auth?.integrationIssuedAt,
  ])
}

export class SelfCareReadGenerationCoordinator<TContext, TResult = void> {
  private readonly batches = new Map<
    string,
    {
      reads: SelfCareReadBatch
      promise: Promise<TResult>
      started: boolean
    }
  >()

  constructor(private readonly batchWindowMs = 5) {}

  schedule(
    key: string,
    context: TContext,
    request: SelfCareReadRequest,
    generate: (context: TContext, batch: SelfCareReadBatch) => Promise<TResult>,
  ): Promise<TResult> {
    const existing = this.batches.get(key)
    if (existing) {
      if (!existing.started) {
        collectRead(request, existing.reads)
        return existing.promise
      }
      // Only generation can join an in-flight transaction. Later reads
      // need a new snapshot, even when their dates are already covered.
      const range = existing.reads.range
      if (
        !request.view &&
        range &&
        range.from <= request.from &&
        range.to >= request.to
      ) {
        return existing.promise
      }
      return existing.promise
        .catch(() => undefined)
        .then(() => this.schedule(key, context, request, generate))
    }

    const reads = collectRead(request)
    const batch = {
      reads,
      started: false,
      promise: delay(this.batchWindowMs).then(async () => {
        batch.started = true
        try {
          return await generate(context, reads)
        } finally {
          this.batches.delete(key)
        }
      }),
    }
    this.batches.set(key, batch)
    return batch.promise
  }
}
