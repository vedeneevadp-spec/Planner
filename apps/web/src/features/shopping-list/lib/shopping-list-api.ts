import {
  chaosInboxCreatedRecordResponseSchema,
  type ChaosInboxDeleteQuery,
  type ChaosInboxItemRecord,
  chaosInboxItemRecordSchema,
  type ChaosInboxItemUpdateInput,
  chaosInboxItemUpdateInputSchema,
  chaosInboxListRecordResponseSchema,
  type ChaosInboxPriority,
  type ChaosInboxShoppingCategory,
  createChaosInboxItemsInputSchema,
  generateUuidV7,
} from '@planner/contracts'

import {
  type ApiClientFetch,
  type ApiRequestSignal,
  createApiRequester,
} from '@/shared/lib/api-client'

import { formatShoppingListText } from './shopping-list-text'

type FetchFn = ApiClientFetch
type RequestSignal = ApiRequestSignal

export class ShoppingListApiError extends Error {
  readonly code: string
  readonly details?: unknown
  readonly status: number

  constructor(
    message: string,
    options: {
      code: string
      details?: unknown
      status: number
    },
  ) {
    super(message)
    this.name = 'ShoppingListApiError'
    this.code = options.code
    this.status = options.status

    if ('details' in options) {
      this.details = options.details
    }
  }
}

export interface ShoppingListApiClientConfig {
  accessToken?: string
  actorUserId: string
  apiBaseUrl: string
  workspaceId: string
}

export interface ShoppingListItemCreateInput {
  id?: string
  isFavorite?: boolean
  priority?: ChaosInboxPriority | null
  productUrl?: string | null
  shoppingCategory?: ChaosInboxShoppingCategory | null
  text: string
}

export interface ShoppingListApiClient {
  readonly writeEpoch?: string
  createItem: (
    input: string | ShoppingListItemCreateInput,
  ) => Promise<ChaosInboxItemRecord>
  listItems: (signal?: RequestSignal) => Promise<ChaosInboxItemRecord[]>
  removeItem: (itemId: string, query: ChaosInboxDeleteQuery) => Promise<void>
  updateItem: (
    itemId: string,
    input: ChaosInboxItemUpdateInput,
  ) => Promise<ChaosInboxItemRecord>
}

export function createShoppingListApiClient(
  config: ShoppingListApiClientConfig,
  fetchFn: FetchFn = fetch,
): ShoppingListApiClient {
  const { request, writeEpoch } = createApiRequester(
    config,
    (message, options) => new ShoppingListApiError(message, options),
    fetchFn,
  )

  return {
    writeEpoch,
    async createItem(input) {
      const itemInput = normalizeCreateItemInput(input)
      const validatedInput = createChaosInboxItemsInputSchema.parse({
        items: [
          {
            id: itemInput.id ?? generateUuidV7(),
            isFavorite: itemInput.isFavorite ?? false,
            kind: 'shopping',
            priority: itemInput.priority ?? null,
            ...(itemInput.productUrl
              ? { productUrl: itemInput.productUrl }
              : {}),
            shoppingCategory: itemInput.shoppingCategory ?? null,
            source: 'manual',
            text: itemInput.text,
          },
        ],
      })
      const response = await request({
        body: validatedInput,
        method: 'POST',
        path: '/api/v1/chaos-inbox',
        responseSchema: chaosInboxCreatedRecordResponseSchema,
        writeAccess: true,
      })

      return response.items[0]!
    },
    async listItems(signal) {
      const items = new Map<string, ChaosInboxItemRecord>()
      const limit = 200
      for (let page = 1; page <= 1000; page += 1) {
        const response = await request({
          path: '/api/v1/chaos-inbox',
          query: { kind: 'shopping', limit, ...(page > 1 ? { page } : {}) },
          responseSchema: chaosInboxListRecordResponseSchema,
          signal,
        })
        for (const item of response.items) items.set(item.id, item)
        if (page * response.limit >= response.total) return [...items.values()]
        if (response.items.length === 0) break
      }
      // Never replace a complete offline snapshot with a silently partial list.
      throw new ShoppingListApiError(
        'Не удалось загрузить полный список покупок. Повторите загрузку.',
        {
          code: 'shopping_snapshot_incomplete',
          status: 502,
        },
      )
    },
    removeItem(itemId, query) {
      return request<void>({
        method: 'DELETE',
        query,
        path: `/api/v1/chaos-inbox/${encodeURIComponent(itemId)}`,
        writeAccess: true,
      })
    },
    updateItem(itemId, input) {
      const validatedInput = chaosInboxItemUpdateInputSchema.parse(input)

      return request({
        body: validatedInput,
        method: 'PATCH',
        path: `/api/v1/chaos-inbox/${encodeURIComponent(itemId)}`,
        responseSchema: chaosInboxItemRecordSchema,
        writeAccess: true,
      })
    },
  }
}

function normalizeCreateItemInput(
  input: string | ShoppingListItemCreateInput,
): ShoppingListItemCreateInput {
  if (typeof input === 'string') {
    return {
      text: formatShoppingListText(input),
    }
  }

  return {
    ...input,
    text: formatShoppingListText(input.text),
  }
}
