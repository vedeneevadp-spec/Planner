import { z } from 'zod'

import {
  habitFrequencySchema,
  habitTargetTypeSchema,
  isoWeekdaySchema,
} from './habit.js'
import { taskChecklistSchema } from './task-checklist.js'
import {
  EMERGENCY_FALLBACK_TIME_ZONE,
  getTodayDate,
  isValidTimeZone,
} from './time/time.service.js'
import { generateUuidV7, uuidV7Schema } from './uuid.js'

const nullableStringWithDefault = z
  .string()
  .nullable()
  .optional()
  .transform((value) => value ?? null)

const booleanWithDefault = z
  .boolean()
  .optional()
  .transform((value) => value ?? false)

const optionalBoolean = z.boolean().optional()

const optionalTimeZone = z.string().trim().min(1).max(100).optional()

export const taskReminderOffsetMinutesSchema = z.union([
  z.literal(15),
  z.literal(30),
  z.literal(60),
])

export const taskReminderOffsetsSchema = z
  .array(taskReminderOffsetMinutesSchema)
  .max(3)
  .transform((value) => [...new Set(value)].sort((left, right) => left - right))
  .optional()

export const taskStatusSchema = z.enum([
  'todo',
  'in_progress',
  'ready_for_review',
  'done',
  'archived',
])
export const taskImportanceSchema = z.enum(['important', 'not_important'])
export const taskNecessitySchema = z.enum(['required', 'desired', 'optional'])
export const taskUrgencySchema = z.enum(['urgent', 'not_urgent'])
export const taskStageTypeSchema = z.enum([
  'task',
  'waiting',
  'parallel',
  'template',
])
export const taskCompletionTypeSchema = z.enum(['completed', 'advanced'])
export const taskRecurrenceFrequencySchema = z.enum([
  'daily',
  'weekly',
  'monthly',
  'custom',
])
export const plannerTimeKindSchema = z.enum([
  'instant',
  'date_only',
  'fixed_zone_datetime',
  'floating_local_time',
])
export const dateOnlyScheduleSchema = z.object({
  kind: z.literal('date_only'),
  localDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
})
export const fixedZoneDateTimeScheduleSchema = z.object({
  instantUtc: z.string(),
  kind: z.literal('fixed_zone_datetime'),
  localDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
  localTime: z.string().regex(/^\d{2}:\d{2}$/u),
  timeZone: z.string().trim().min(1),
  timeZoneInferred: z.boolean().optional(),
})
export const floatingLocalTimeScheduleSchema = z.object({
  kind: z.literal('floating_local_time'),
  localTime: z.string().regex(/^\d{2}:\d{2}$/u),
  recurrenceRule: z.string().trim().min(1).optional(),
})
export const taskScheduleSchema = z.discriminatedUnion('kind', [
  dateOnlyScheduleSchema,
  fixedZoneDateTimeScheduleSchema,
  floatingLocalTimeScheduleSchema,
])
export const taskResourceSchema = z
  .number()
  .int()
  .min(-5)
  .max(5)
  .nullable()
  .optional()
  .transform((value) => value ?? null)

export const taskIconSchema = z
  .string()
  .optional()
  .transform((value) => value?.trim() ?? '')

export const taskLinkedTaskSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
})

export const taskSourceWorkspaceSchema = z.object({
  id: z.string(),
  name: z.string(),
})

export const taskChainSchema = z.object({
  createdAt: z.string(),
  deletedAt: z.string().nullable(),
  id: z.string(),
  rootTaskId: z.string().nullable(),
  status: z.enum(['active', 'completed', 'archived']),
  title: z.string(),
  updatedAt: z.string(),
  version: z.number().int().positive(),
  workspaceId: z.string(),
})

const routineDaysOfWeekSchema = z
  .array(isoWeekdaySchema)
  .min(1)
  .max(7)
  .transform((days) => [...new Set(days)].sort((left, right) => left - right))

const recurrenceDaysOfWeekSchema = z
  .array(isoWeekdaySchema)
  .min(1)
  .max(7)
  .transform((days) => [...new Set(days)].sort((left, right) => left - right))

export const routineTaskSchema = z.object({
  daysOfWeek: routineDaysOfWeekSchema,
  frequency: habitFrequencySchema,
  seriesId: z.string().min(1),
  targetType: habitTargetTypeSchema,
  targetValue: z.number().int().positive(),
  unit: z.string(),
})

export const routineTaskInputSchema = z
  .object({
    daysOfWeek: routineDaysOfWeekSchema.optional(),
    frequency: habitFrequencySchema.optional().default('daily'),
    seriesId: uuidV7Schema.optional(),
    targetType: habitTargetTypeSchema.optional().default('check'),
    targetValue: z.coerce.number().int().positive().optional().default(1),
    unit: z.string().trim().max(24).optional().default(''),
  })
  .transform((value) => ({
    ...value,
    daysOfWeek:
      value.daysOfWeek ??
      (value.frequency === 'daily' ? [1, 2, 3, 4, 5, 6, 7] : [1, 2, 3, 4, 5]),
    seriesId: value.seriesId ?? generateUuidV7(),
  }))

export const taskRecurrenceSchema = z.object({
  daysOfWeek: recurrenceDaysOfWeekSchema,
  endDate: z.string().nullable(),
  frequency: taskRecurrenceFrequencySchema,
  interval: z.number().int().positive().optional().default(1),
  isActive: z.boolean(),
  seriesId: z.string().min(1),
  startDate: z.string(),
})

export const taskRecurrenceInputSchema = z
  .object({
    daysOfWeek: recurrenceDaysOfWeekSchema.optional(),
    endDate: z.string().nullable().optional().default(null),
    frequency: taskRecurrenceFrequencySchema.optional().default('daily'),
    interval: z.coerce.number().int().positive().optional().default(1),
    isActive: z.boolean().optional().default(true),
    seriesId: uuidV7Schema.optional(),
    startDate: z.string().optional(),
  })
  .transform((value) => ({
    ...value,
    daysOfWeek:
      value.daysOfWeek ??
      (value.frequency === 'daily' ? [1, 2, 3, 4, 5, 6, 7] : [1, 2, 3, 4, 5]),
    seriesId: value.seriesId ?? generateUuidV7(),
    startDate: value.startDate ?? getTodayDate(EMERGENCY_FALLBACK_TIME_ZONE),
  }))
  .refine(
    (value) => value.endDate === null || value.endDate >= value.startDate,
    {
      message:
        'Task recurrence endDate must be greater than or equal to startDate.',
      path: ['endDate'],
    },
  )

export const taskSchema = z.object({
  checklist: taskChecklistSchema.optional(),
  version: z.number().int().positive().optional(),
  assigneeDisplayName: nullableStringWithDefault,
  assigneeUserId: nullableStringWithDefault,
  authorDisplayName: nullableStringWithDefault,
  authorUserId: nullableStringWithDefault,
  id: z.string(),
  title: z.string().min(1),
  note: z.string(),
  icon: taskIconSchema,
  importance: taskImportanceSchema.optional().default('not_important'),
  necessity: taskNecessitySchema.optional().default('desired'),
  urgency: taskUrgencySchema.optional().default('not_urgent'),
  remindBeforeStart: optionalBoolean,
  reminderOffsets: taskReminderOffsetsSchema,
  projectId: nullableStringWithDefault,
  sphereId: nullableStringWithDefault,
  project: z.string(),
  recurrence: taskRecurrenceSchema.nullable().optional(),
  routine: routineTaskSchema.nullable().optional(),
  status: taskStatusSchema,
  resource: taskResourceSchema,
  requiresConfirmation: booleanWithDefault,
  schedule: taskScheduleSchema.nullable().optional(),
  plannedDate: nullableStringWithDefault,
  plannedStartTime: nullableStringWithDefault,
  plannedEndTime: nullableStringWithDefault,
  dueDate: nullableStringWithDefault,
  createdAt: z.string(),
  completedAt: z.string().nullable(),
  chainId: z.string().nullable().optional(),
  previousTaskId: z.string().nullable().optional(),
  stageIndex: z.number().int().positive().nullable().optional(),
  stageType: taskStageTypeSchema.nullable().optional(),
  completionType: taskCompletionTypeSchema.nullable().optional(),
  linkedTask: taskLinkedTaskSchema.nullable().optional(),
  sourceWorkspace: taskSourceWorkspaceSchema.nullable().optional(),
})

export const tasksSchema = z.array(taskSchema)

export const taskScheduleInputSchema = z.object({
  plannedDate: nullableStringWithDefault,
  plannedStartTime: nullableStringWithDefault,
  plannedEndTime: nullableStringWithDefault,
})

export const newTaskInputSchema = z.object({
  checklist: taskChecklistSchema.optional(),
  assigneeUserId: nullableStringWithDefault,
  id: uuidV7Schema.optional(),
  title: z.string().min(1),
  note: z.string(),
  icon: z.string().optional(),
  importance: taskImportanceSchema.optional(),
  necessity: taskNecessitySchema.optional(),
  urgency: taskUrgencySchema.optional(),
  remindBeforeStart: optionalBoolean,
  reminderOffsets: taskReminderOffsetsSchema,
  reminderTimeZone: optionalTimeZone,
  projectId: nullableStringWithDefault,
  sphereId: nullableStringWithDefault,
  project: z.string(),
  recurrence: taskRecurrenceInputSchema.nullable().optional(),
  routine: routineTaskInputSchema.nullable().optional(),
  resource: taskResourceSchema,
  requiresConfirmation: booleanWithDefault,
  plannedDate: nullableStringWithDefault,
  plannedStartTime: nullableStringWithDefault,
  plannedEndTime: nullableStringWithDefault,
  dueDate: nullableStringWithDefault,
})

export const taskUpdateInputSchema = newTaskInputSchema
  .omit({ id: true })
  .extend({
    mutationId: uuidV7Schema.optional(),
    expectedVersion: z.number().int().positive().optional(),
  })

export const taskStatusChangeSchema = z.object({
  confirmedUncheckedIds: z.array(uuidV7Schema).max(200).optional(),
  taskId: z.string(),
  status: taskStatusSchema,
  expectedVersion: z.number().int().positive().optional(),
})

export const taskScheduleChangeSchema = z.object({
  taskId: z.string(),
  schedule: taskScheduleInputSchema,
  expectedVersion: z.number().int().positive().optional(),
})

export const taskDeleteSchema = z.object({
  taskId: z.string(),
  expectedVersion: z.number().int().positive().optional(),
})

// Capture the wall-clock day at the time of the action, even if replay
// happens after midnight or after the user changes their time zone.
export const taskCompletionMomentSchema = z.object({
  instantUtc: z.iso.datetime({ precision: 3 }),
  timeZone: z.string().trim().min(1).max(100).refine(isValidTimeZone),
})

export const taskNextStageInputSchema = z.object({
  completion: taskCompletionMomentSchema.optional(),
  confirmedUncheckedIds: z.array(uuidV7Schema).max(200).optional(),
  chainId: uuidV7Schema.optional(),
  completeCurrent: z.boolean().optional().default(false),
  expectedVersion: z.number().int().positive().optional(),
  nextTaskId: uuidV7Schema.optional(),
  note: z.string().max(2000).optional(),
  plannedDate: nullableStringWithDefault,
  stageType: taskStageTypeSchema.optional(),
  title: z.string().trim().min(1).max(240).optional(),
})

export const taskNextStageUndoInputSchema = z.object({
  createdTaskExpectedVersion: z.number().int().positive().optional(),
  createdTaskId: z.string().min(1),
  previousChainId: z.string().nullable(),
  previousCompletionType: taskCompletionTypeSchema.nullable().optional(),
  previousCompletedAt: z.string().nullable(),
  previousPreviousTaskId: z.string().nullable(),
  previousStageIndex: z.number().int().positive().nullable(),
  previousStageType: taskStageTypeSchema.nullable(),
  previousStatus: taskStatusSchema,
  previousTaskExpectedVersion: z.number().int().positive().optional(),
})

export type TaskStatus = z.infer<typeof taskStatusSchema>
export type TaskImportance = z.infer<typeof taskImportanceSchema>
export type TaskNecessity = z.infer<typeof taskNecessitySchema>
export type TaskStageType = z.infer<typeof taskStageTypeSchema>
export type TaskCompletionType = z.infer<typeof taskCompletionTypeSchema>
export type TaskChain = z.infer<typeof taskChainSchema>
export type RoutineTask = z.infer<typeof routineTaskSchema>
export type RoutineTaskInput = z.input<typeof routineTaskInputSchema>
export type TaskRecurrence = z.infer<typeof taskRecurrenceSchema>
export type TaskRecurrenceFrequency = z.infer<
  typeof taskRecurrenceFrequencySchema
>
export type PlannerTimeKind = z.infer<typeof plannerTimeKindSchema>
export type DateOnlySchedule = z.infer<typeof dateOnlyScheduleSchema>
export type FixedZoneDateTimeSchedule = z.infer<
  typeof fixedZoneDateTimeScheduleSchema
>
export type FloatingLocalTimeSchedule = z.infer<
  typeof floatingLocalTimeScheduleSchema
>
export type TaskSchedule = z.infer<typeof taskScheduleSchema>
export type TaskRecurrenceInput = z.input<typeof taskRecurrenceInputSchema>
export type TaskUrgency = z.infer<typeof taskUrgencySchema>
export type TaskResource = z.infer<typeof taskResourceSchema>
export type TaskReminderOffsetMinutes = z.infer<
  typeof taskReminderOffsetMinutesSchema
>
export type TaskLinkedTask = z.infer<typeof taskLinkedTaskSchema>
export type TaskSourceWorkspace = z.infer<typeof taskSourceWorkspaceSchema>
export type Task = z.infer<typeof taskSchema>
export type TaskScheduleInput = z.infer<typeof taskScheduleInputSchema>
export type NewTaskInput = z.infer<typeof newTaskInputSchema>
export type TaskUpdateInput = z.infer<typeof taskUpdateInputSchema>
export type TaskStatusChange = z.infer<typeof taskStatusChangeSchema>
export type TaskScheduleChange = z.infer<typeof taskScheduleChangeSchema>
export type TaskDelete = z.infer<typeof taskDeleteSchema>
export type TaskNextStageInput = z.infer<typeof taskNextStageInputSchema>
export type TaskNextStageUndoInput = z.infer<
  typeof taskNextStageUndoInputSchema
>
