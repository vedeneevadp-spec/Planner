import { z } from 'zod'

import { uuidV7Schema } from './uuid.js'

const diagnosticsSchema = z.strictObject({
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  platform: z.enum(['Android', 'iOS', 'Веб']),
  screen: z.enum([
    'Сегодня',
    'Календарь',
    'Покупки',
    'Забота',
    'Уборка',
    'Сферы',
    'Профиль',
    'Контакты',
    'Оформление',
    'Уведомления',
    'Ещё',
  ]),
})
const content = z.strictObject({
  category: z.enum(['error', 'idea', 'question']),
  message: z.string().trim().min(1).max(2000),
  diagnostics: diagnosticsSchema.optional(),
})
export const feedbackInputSchema = content
  .extend({ mutationId: uuidV7Schema })
  .refine((value) => !value.diagnostics || value.category === 'error')
export const feedbackReceiptSchema = z.object({
  number: z.number().int().positive(),
})
export const feedbackReplySchema = z.strictObject({
  reply: z.string().trim().min(1).max(4000),
  confirmedAttempt: uuidV7Schema.optional(),
})
export const feedbackRecordSchema = content.extend({
  number: z.number().int().positive(),
  author: z.string(),
  createdAt: z.iso.datetime(),
  reply: z.string().nullable(),
  repliedAt: z.iso.datetime().nullable(),
  delivery: z
    .object({
      attemptId: uuidV7Schema,
      text: z.string(),
      status: z.enum(['sending', 'uncertain']),
      retryOutcome: z.enum(['rejected', 'uncertain']).optional(),
    })
    .optional(),
})
export const feedbackListSchema = z.object({
  items: z.array(feedbackRecordSchema),
  nextCursor: z.number().int().positive().nullable(),
  canReply: z.boolean(),
})
export type FeedbackInput = z.infer<typeof feedbackInputSchema>
export type FeedbackRecord = z.infer<typeof feedbackRecordSchema>
export type FeedbackList = z.infer<typeof feedbackListSchema>
