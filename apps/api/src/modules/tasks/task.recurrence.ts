import {
  addDateDays,
  addDateMonthsClamped,
  generateUuidV7,
  getDateDistance,
  getDateKeyInTimeZone,
  getIsoWeekday as getIsoWeekdayForDateOnly,
  getIsoWeekStartDate,
  mergeChecklistProgress,
} from '@planner/contracts'

import type {
  CompleteRecurringTaskCommand,
  StoredTaskRecord,
  TaskWriteContext,
} from './task.model.js'

// A personal copy points at a shared root. Access stays scoped to the original
// actor and transaction, but the schedule and assignee belong to the target.
export function buildLinkedOccurrence(
  context: TaskWriteContext,
  task: StoredTaskRecord,
  completedAt: string,
) {
  return buildNextRecurringOccurrence(
    {
      ...context,
      workspaceId: task.workspaceId,
      workspaceKind: task.linkedTask ? 'personal' : 'shared',
    },
    task,
    completedAt,
  )
}

export function buildNextRecurringOccurrence(
  context: TaskWriteContext,
  task: StoredTaskRecord,
  completedAt: string,
): CompleteRecurringTaskCommand | null {
  // Completing a fixed-zone series while travelling must not re-anchor its
  // wall-clock time or recurrence day to the device's current timezone.
  const recurrenceTimeZone =
    task.schedule?.kind === 'fixed_zone_datetime'
      ? task.schedule.timeZone
      : context.clientTimeZone
  const recurrence = getTaskRecurrencePattern(
    task,
    recurrenceTimeZone,
    completedAt,
  )

  if (!recurrence) {
    return null
  }

  const plannedDate = getNextRecurringDate(
    getRecurringReferenceDate(task, recurrenceTimeZone, completedAt),
    recurrence,
  )

  if (!plannedDate) {
    return null
  }

  return {
    context,
    completedAt,
    taskId: task.id,
    expectedVersion: task.version,
    nextTaskInput: {
      assigneeUserId: task.assigneeUserId,
      ...(task.checklist
        ? { checklist: mergeChecklistProgress(task.checklist) }
        : {}),
      dueDate:
        task.dueDate !== null && task.dueDate === task.plannedDate
          ? plannedDate
          : null,
      icon: task.icon,
      id: generateUuidV7(),
      importance: task.importance,
      necessity: task.necessity,
      note: task.note,
      plannedDate,
      plannedEndTime: task.plannedEndTime,
      plannedStartTime: task.plannedStartTime,
      project: task.project,
      projectId: task.projectId,
      recurrence: task.recurrence,
      remindBeforeStart: task.remindBeforeStart === true,
      reminderOffsets: task.reminderOffsets,
      reminderTimeZone: recurrenceTimeZone,
      resource: task.resource,
      requiresConfirmation: task.requiresConfirmation,
      routine: task.routine,
      sphereId: task.sphereId,
      title: task.title,
      urgency: task.urgency,
    },
    nextPlannedDate: plannedDate,
    recurrenceSeriesId: recurrence.seriesId,
  }
}

function getTaskRecurrencePattern(
  task: StoredTaskRecord,
  timeZone: string | undefined,
  completedAt: string,
): NonNullable<StoredTaskRecord['recurrence']> | null {
  if (task.recurrence) {
    return task.recurrence.isActive ? task.recurrence : null
  }

  if (!task.routine) {
    return null
  }

  return {
    daysOfWeek: task.routine.daysOfWeek,
    endDate: null,
    frequency: task.routine.frequency,
    interval: 1,
    isActive: true,
    seriesId: task.routine.seriesId,
    startDate:
      task.plannedDate ??
      getRecurringReferenceDate(task, timeZone, completedAt),
  }
}

function getRecurringReferenceDate(
  task: StoredTaskRecord,
  timeZone: string | undefined,
  completedAt: string,
): string {
  const completedDate = getDateKeyInTimeZone(completedAt, timeZone ?? 'UTC')

  if (!task.plannedDate) {
    return completedDate
  }

  return task.plannedDate > completedDate ? task.plannedDate : completedDate
}

function getNextRecurringDate(
  referenceDate: string,
  recurrence: NonNullable<StoredTaskRecord['recurrence']>,
): string | null {
  if (recurrence.frequency === 'daily') {
    const dateKey = addDateDays(referenceDate, recurrence.interval)

    return isWithinRecurringEndDate(dateKey, recurrence.endDate)
      ? dateKey
      : null
  }

  if (recurrence.frequency === 'monthly') {
    return getNextMonthlyRecurringDate(referenceDate, recurrence)
  }

  const scheduledDays = new Set(recurrence.daysOfWeek)
  const startWeek = getIsoWeekStartDate(recurrence.startDate)
  const maxLookaheadDays = Math.max(366, recurrence.interval * 371)

  for (let offset = 1; offset <= maxLookaheadDays; offset += 1) {
    const dateKey = addDateDays(referenceDate, offset)
    const weekDistance =
      getDateDistance(startWeek, getIsoWeekStartDate(dateKey)) / 7

    if (
      dateKey >= recurrence.startDate &&
      scheduledDays.has(getIsoWeekdayForDateOnly(dateKey)) &&
      weekDistance % recurrence.interval === 0
    ) {
      return isWithinRecurringEndDate(dateKey, recurrence.endDate)
        ? dateKey
        : null
    }
  }

  return null
}

function getNextMonthlyRecurringDate(
  referenceDate: string,
  recurrence: NonNullable<StoredTaskRecord['recurrence']>,
): string | null {
  for (let offset = 0; offset <= 600; offset += recurrence.interval) {
    const dateKey = addDateMonthsClamped(recurrence.startDate, offset)

    if (dateKey > referenceDate) {
      return isWithinRecurringEndDate(dateKey, recurrence.endDate)
        ? dateKey
        : null
    }
  }

  return null
}

function isWithinRecurringEndDate(
  dateKey: string,
  endDate: string | null,
): boolean {
  return endDate === null || dateKey <= endDate
}
