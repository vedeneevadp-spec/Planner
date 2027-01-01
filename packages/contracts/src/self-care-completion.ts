import { z } from 'zod'

export const optionalRatingSchema = z.number().int().min(1).max(5).optional()
export const selfCareCompletionStatusSchema = z.enum([
  'done',
  'partial',
  'skipped',
  'moved',
  'cancelled',
  'alternative_done',
])
export const selfCareCompletedVariantSchema = z.enum([
  'full',
  'minimum',
  'alternative',
])

export const selfCareRitualStepDraftInputSchema = z.object({
  date: z.string().min(1),
  itemId: z.string().min(1),
  occurrenceId: z.string().min(1).nullable(),
  stepIds: z
    .array(z.string().min(1))
    .transform((values) => [...new Set(values)]),
})

export const selfCareRitualStepDraftSchema =
  selfCareRitualStepDraftInputSchema.extend({
    version: z.number().int().positive(),
  })

export const selfCareCompletionSchema = z.object({
  alternativeTitle: z.string().nullable(),
  completedAt: z.string(),
  completedVariant: selfCareCompletedVariantSchema.nullable(),
  createdAt: z.string(),
  currency: z.string().nullable().optional().default(null),
  durationMinutes: z.number().int().positive().nullable(),
  energyAfter: optionalRatingSchema.nullable().optional().default(null),
  energyBefore: optionalRatingSchema.nullable().optional().default(null),
  exerciseSets: z
    .array(
      z.object({
        index: z.number().int().positive(),
        value: z.number().finite(),
      }),
    )
    .optional()
    .default([]),
  id: z.string(),
  itemId: z.string(),
  measurementUnit: z.string().nullable(),
  measurementValue: z.number().nullable(),
  moodAfter: optionalRatingSchema.nullable().optional().default(null),
  moodBefore: optionalRatingSchema.nullable().optional().default(null),
  note: z.string(),
  occurrenceId: z.string().nullable(),
  price: z.number().nonnegative().nullable().optional().default(null),
  scheduledFor: z.string().nullable(),
  status: selfCareCompletionStatusSchema,
  updatedAt: z.string(),
  userId: z.string(),
  version: z.number().int().positive(),
})
