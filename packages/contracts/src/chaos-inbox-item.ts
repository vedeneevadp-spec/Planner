import { z } from 'zod'

const nullableStringWithDefault = z
  .string()
  .nullable()
  .optional()
  .transform((value) => value ?? null)

export const chaosInboxSourceSchema = z.enum([
  'manual',
  'quick_add',
  'widget',
  'voice',
])
export const chaosInboxStatusSchema = z.enum([
  'new',
  'in_review',
  'converted',
  'archived',
])
export const chaosInboxKindSchema = z.enum([
  'unknown',
  'task',
  'note',
  'shopping',
  'event',
  'idea',
])
export const chaosInboxPrioritySchema = z.enum(['low', 'medium', 'high'])
export const chaosInboxShoppingCategorySchema = z.enum([
  'groceries',
  'household',
  'other',
])

// Share targets may supply arbitrary text. Only navigable HTTP(S) links belong on a purchase.
export const shoppingProductUrlSchema = z
  .url({ protocol: /^https?$/ })
  .max(8192)
  .regex(/^https?:\/\/[^\s\\]+$/iu)

export const chaosInboxItemSchema = z.object({
  id: z.string(),
  userId: z.string(),
  text: z.string().min(1).max(5000),
  source: chaosInboxSourceSchema,
  status: chaosInboxStatusSchema,
  kind: chaosInboxKindSchema,
  sphereId: nullableStringWithDefault,
  priority: chaosInboxPrioritySchema.nullable().optional().default(null),
  isFavorite: z.boolean().optional().default(false),
  productUrl: shoppingProductUrlSchema.nullable().optional(),
  shoppingCategory: chaosInboxShoppingCategorySchema
    .nullable()
    .optional()
    .default(null),
  dueDate: nullableStringWithDefault,
  convertedTaskId: nullableStringWithDefault,
  convertedNoteId: nullableStringWithDefault,
  linkedTaskDeleted: z.boolean().default(false),
  activatedAt: z.string().nullable().optional().default(null),
  completedAt: z.string().nullable().optional().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
})

export const chaosInboxItemRecordSchema = chaosInboxItemSchema.extend({
  shoppingRevision: z.uuid().optional(),
  workspaceId: z.string(),
  deletedAt: z.string().nullable(),
  version: z.number().int().positive(),
})
