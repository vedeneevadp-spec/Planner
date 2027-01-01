import { z } from 'zod'

import {
  chaosInboxItemRecordSchema,
  chaosInboxItemSchema,
  chaosInboxKindSchema,
  chaosInboxPrioritySchema,
  chaosInboxShoppingCategorySchema,
  chaosInboxSourceSchema,
  chaosInboxStatusSchema,
  shoppingProductUrlSchema,
} from './chaos-inbox-item.js'
import { generateUuidV7, uuidV7Schema } from './uuid.js'

export * from './chaos-inbox-item.js'

export const newChaosInboxItemInputSchema = z.object({
  id: uuidV7Schema.optional(),
  kind: chaosInboxKindSchema.optional().default('unknown'),
  text: z.string().trim().min(1).max(5000),
  source: chaosInboxSourceSchema.optional().default('manual'),
  priority: chaosInboxPrioritySchema.nullable().optional().default(null),
  isFavorite: z.boolean().optional().default(false),
  productUrl: shoppingProductUrlSchema.nullable().optional(),
  shoppingCategory: chaosInboxShoppingCategorySchema
    .nullable()
    .optional()
    .default(null),
})

export const createChaosInboxItemsInputSchema = z.object({
  items: z.array(newChaosInboxItemInputSchema).min(1).max(100),
})

const chaosInboxPatchSchema = z
  .object({
    text: z.string().trim().min(1).max(5000).optional(),
    kind: chaosInboxKindSchema.optional(),
    sphereId: z.string().nullable().optional(),
    priority: chaosInboxPrioritySchema.nullable().optional(),
    isFavorite: z.boolean().optional(),
    productUrl: shoppingProductUrlSchema.nullable().optional(),
    shoppingCategory: chaosInboxShoppingCategorySchema.nullable().optional(),
    dueDate: z.string().nullable().optional(),
    status: chaosInboxStatusSchema.optional(),
  })
  .refine(
    (value) =>
      value.text !== undefined ||
      value.kind !== undefined ||
      value.sphereId !== undefined ||
      value.priority !== undefined ||
      value.isFavorite !== undefined ||
      value.productUrl !== undefined ||
      value.shoppingCategory !== undefined ||
      value.dueDate !== undefined ||
      value.status !== undefined,
    'At least one chaos inbox field must be provided.',
  )

export const chaosInboxItemUpdateInputSchema = chaosInboxPatchSchema.safeExtend(
  {
    expectedVersion: z.number().int().positive().optional(),
    expectedFavorite: z.boolean().optional(),
    expectedShoppingRevision: z.uuid().optional(),
    shoppingRevision: uuidV7Schema.optional(),
  },
)

// Urgency and favorite marks belong to the same purchase until it is bought or re-added.
export function nextShoppingRevision(patch: ChaosInboxItemUpdateInput) {
  const {
    expectedVersion: _version,
    expectedFavorite: _favorite,
    expectedShoppingRevision: _previous,
    shoppingRevision,
    isFavorite: _mark,
    priority: _priority,
    ...fields
  } = patch
  // Keep the token of an edit already persisted by an earlier client.
  return (
    shoppingRevision ??
    (Object.keys(fields).length ? generateUuidV7() : undefined)
  )
}

export function shoppingMarkMerge(patch: ChaosInboxItemUpdateInput) {
  const {
    status,
    expectedVersion,
    expectedFavorite,
    expectedShoppingRevision,
    shoppingRevision: _revision,
    priority: _priority,
    productUrl: _url,
    shoppingCategory: _category,
    ...other
  } = patch
  if (
    expectedFavorite === undefined ||
    expectedVersion === undefined ||
    (status !== 'archived' && status !== 'new') ||
    Object.keys(other).length
  )
    return
  return {
    status: status === 'archived' ? 'new' : 'archived',
    // Older queues can only prove a single adjacent favorite change.
    ...(expectedShoppingRevision
      ? {}
      : { favorite: !expectedFavorite, version: expectedVersion + 1 }),
  } as const
}

export function matchesInboxUpdate(
  item: ChaosInboxItemRecord,
  patch: ChaosInboxItemUpdateInput,
) {
  const { expectedVersion, expectedShoppingRevision } = patch
  if (
    expectedShoppingRevision &&
    (item.kind !== 'shopping' ||
      item.shoppingRevision !== expectedShoppingRevision)
  )
    return false
  // The repository handles restoration of deleted rows separately.
  if (
    item.deletedAt ||
    expectedVersion === undefined ||
    item.version === expectedVersion
  )
    return true
  const merge = shoppingMarkMerge(patch)
  return Boolean(
    merge &&
    item.kind === 'shopping' &&
    item.status === merge.status &&
    (merge.version === undefined ||
      (item.version === merge.version && item.isFavorite === merge.favorite)),
  )
}

export const chaosInboxDeleteQuerySchema = z.object({
  expectedVersion: z.coerce.number().int().positive().optional(),
  expectedShoppingRevision: z.uuid().optional(),
  restoredRevision: uuidV7Schema.optional(),
})
export type ChaosInboxDeleteQuery = z.infer<typeof chaosInboxDeleteQuerySchema>

export function matchesInboxDeletion(
  item: ChaosInboxItemRecord,
  {
    expectedVersion,
    expectedShoppingRevision,
    restoredRevision,
  }: ChaosInboxDeleteQuery,
) {
  if (item.kind === 'shopping') {
    if (
      restoredRevision &&
      item.shoppingRevision === restoredRevision &&
      item.status === 'new' &&
      expectedVersion !== undefined &&
      item.version > expectedVersion
    )
      return true
    if (expectedShoppingRevision)
      return (
        item.shoppingRevision === expectedShoppingRevision &&
        (expectedVersion === undefined || item.version >= expectedVersion)
      )
  }
  return (
    !expectedShoppingRevision &&
    (expectedVersion === undefined || item.version === expectedVersion)
  )
}

export const chaosInboxBulkUpdateInputSchema = z.object({
  ids: z.array(z.string().min(1)).min(1).max(200),
  patch: chaosInboxPatchSchema,
})

export const chaosInboxListFiltersSchema = z.object({
  status: chaosInboxStatusSchema.optional(),
  kind: chaosInboxKindSchema.optional(),
  sphereId: z.string().optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
})

export const chaosInboxListResponseSchema = z.object({
  items: z.array(chaosInboxItemSchema),
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  limit: z.number().int().positive(),
})

export const chaosInboxCreatedResponseSchema = z.object({
  items: z.array(chaosInboxItemSchema),
})

export const chaosInboxConvertToTaskResponseSchema = z.object({
  inboxItem: chaosInboxItemSchema,
  taskId: z.string(),
})

export const chaosInboxListRecordResponseSchema =
  chaosInboxListResponseSchema.extend({
    items: z.array(chaosInboxItemRecordSchema),
  })
export const chaosInboxCreatedRecordResponseSchema =
  chaosInboxCreatedResponseSchema.extend({
    items: z.array(chaosInboxItemRecordSchema),
  })
export const chaosInboxConvertToTaskRecordResponseSchema =
  chaosInboxConvertToTaskResponseSchema.extend({
    inboxItem: chaosInboxItemRecordSchema,
  })

export type ChaosInboxItemRecord = z.infer<typeof chaosInboxItemRecordSchema>
export type ChaosInboxListRecordResponse = z.infer<
  typeof chaosInboxListRecordResponseSchema
>
export type ChaosInboxCreatedRecordResponse = z.infer<
  typeof chaosInboxCreatedRecordResponseSchema
>
export type ChaosInboxConvertToTaskRecordResponse = z.infer<
  typeof chaosInboxConvertToTaskRecordResponseSchema
>

export type ChaosInboxSource = z.infer<typeof chaosInboxSourceSchema>
export type ChaosInboxStatus = z.infer<typeof chaosInboxStatusSchema>
export type ChaosInboxKind = z.infer<typeof chaosInboxKindSchema>
export type ChaosInboxPriority = z.infer<typeof chaosInboxPrioritySchema>
export type ChaosInboxShoppingCategory = z.infer<
  typeof chaosInboxShoppingCategorySchema
>
export type ChaosInboxItem = z.infer<typeof chaosInboxItemSchema>
export type NewChaosInboxItemInput = z.infer<
  typeof newChaosInboxItemInputSchema
>
export type CreateChaosInboxItemsInput = z.infer<
  typeof createChaosInboxItemsInputSchema
>
export type ChaosInboxItemUpdateInput = z.infer<
  typeof chaosInboxItemUpdateInputSchema
>
export type ChaosInboxBulkUpdateInput = z.infer<
  typeof chaosInboxBulkUpdateInputSchema
>
export type ChaosInboxListFilters = z.infer<typeof chaosInboxListFiltersSchema>
export type ChaosInboxListResponse = z.infer<
  typeof chaosInboxListResponseSchema
>
export type ChaosInboxCreatedResponse = z.infer<
  typeof chaosInboxCreatedResponseSchema
>
export type ChaosInboxConvertToTaskResponse = z.infer<
  typeof chaosInboxConvertToTaskResponseSchema
>
