import type { SelfCareSettings, SelfCareTodayItem } from '@planner/contracts'
import { describe, expect, it } from 'vitest'

import type { Task } from '@/entities/task'

import {
  buildCalendarMonthLoad,
  buildRecurringGhostTasks,
  buildSelfCareCalendarTasks,
  getCalendarDaySummary,
  shiftCalendarMonth,
} from './calendar-load'

const baseTask: Task = {
  assigneeDisplayName: null,
  assigneeUserId: null,
  authorDisplayName: null,
  authorUserId: null,
  completedAt: null,
  createdAt: '2026-05-01T08:00:00.000Z',
  dueDate: null,
  icon: '',
  id: 'task-1',
  importance: 'not_important',
  necessity: 'desired',
  note: '',
  plannedDate: '2026-05-14',
  plannedEndTime: null,
  plannedStartTime: null,
  project: '',
  projectId: null,
  recurrence: null,
  requiresConfirmation: false,
  resource: null,
  routine: null,
  sphereId: null,
  status: 'todo',
  title: 'Task',
  urgency: 'not_urgent',
}

describe('calendar load', () => {
  it('builds a six-week monday-first month grid', () => {
    const month = buildCalendarMonthLoad([], '2026-05-14')

    expect(month.days).toHaveLength(42)
    expect(month.days[0]).toMatchObject({
      dateKey: '2026-04-27',
      isCurrentMonth: false,
    })
    expect(month.days[4]).toMatchObject({
      dateKey: '2026-05-01',
      isCurrentMonth: true,
    })
  })

  it('keeps the month grid stable when the device timezone changes', () => {
    const originalTimeZone = process.env.TZ

    try {
      process.env.TZ = 'Europe/Astrakhan'
      const astrakhanGrid = buildCalendarMonthLoad([], '2026-03-29').days.map(
        (day) => ({
          dateKey: day.dateKey,
          dayOfMonth: day.dayOfMonth,
          isCurrentMonth: day.isCurrentMonth,
        }),
      )

      process.env.TZ = 'Europe/Amsterdam'
      const amsterdamGrid = buildCalendarMonthLoad([], '2026-03-29').days.map(
        (day) => ({
          dateKey: day.dateKey,
          dayOfMonth: day.dayOfMonth,
          isCurrentMonth: day.isCurrentMonth,
        }),
      )

      expect(amsterdamGrid).toEqual(astrakhanGrid)
      expect(astrakhanGrid[0]).toEqual({
        dateKey: '2026-02-23',
        dayOfMonth: 23,
        isCurrentMonth: false,
      })
      expect(astrakhanGrid[6]).toEqual({
        dateKey: '2026-03-01',
        dayOfMonth: 1,
        isCurrentMonth: true,
      })
    } finally {
      process.env.TZ = originalTimeZone
    }
  })

  it('counts active planned load, timed tasks and routines', () => {
    const summary = getCalendarDaySummary(
      [
        {
          ...baseTask,
          id: 'focus',
          importance: 'important',
          plannedEndTime: '12:00',
          plannedStartTime: '09:00',
          resource: -4,
        },
        {
          ...baseTask,
          id: 'routine',
          resource: 2,
          routine: {
            daysOfWeek: [1, 2, 3, 4, 5],
            frequency: 'weekly',
            seriesId: 'routine-series',
            targetType: 'check',
            targetValue: 1,
            unit: '',
          },
        },
        {
          ...baseTask,
          id: 'done',
          status: 'done',
        },
      ],
      '2026-05-14',
    )

    expect(summary.plannedTasks.map((task) => task.id)).toEqual([
      'focus',
      'routine',
    ])
    expect(summary.loadUnits).toBe(5)
    expect(summary.restoreUnits).toBe(2)
    expect(summary.timedMinutes).toBe(180)
    expect(summary.timedTaskCount).toBe(1)
    expect(summary.importantTaskCount).toBe(1)
    expect(summary.routineTaskCount).toBe(1)
  })

  it('summarizes the visible month and keeps the busiest day', () => {
    const month = buildCalendarMonthLoad(
      [
        {
          ...baseTask,
          id: 'normal-day',
          plannedDate: '2026-05-02',
          resource: -2,
        },
        {
          ...baseTask,
          id: 'overloaded-day-a',
          plannedDate: '2026-05-03',
          resource: -4,
        },
        {
          ...baseTask,
          id: 'overloaded-day-b',
          plannedDate: '2026-05-03',
          resource: -4,
        },
        {
          ...baseTask,
          id: 'overloaded-day-c',
          plannedDate: '2026-05-03',
          resource: -4,
        },
      ],
      '2026-05-14',
    )

    expect(month.activeTaskCount).toBe(4)
    expect(month.loadUnits).toBe(14)
    expect(month.overloadedDayCount).toBe(1)
    expect(month.busiestDay?.dateKey).toBe('2026-05-03')
  })

  it('shifts month anchors without carrying an end-of-month overflow', () => {
    expect(shiftCalendarMonth('2026-05-31', 1)).toBe('2026-06-01')
    expect(shiftCalendarMonth('2026-05-31', -1)).toBe('2026-04-01')
  })

  it('builds ghost cards for future recurring tasks', () => {
    const ghosts = buildRecurringGhostTasks(
      [
        {
          ...baseTask,
          id: 'recurring',
          plannedDate: '2026-05-14',
          recurrence: {
            daysOfWeek: [1, 2, 3, 4, 5, 6, 7],
            endDate: null,
            frequency: 'daily',
            interval: 2,
            isActive: true,
            seriesId: 'series-1',
            startDate: '2026-05-14',
          },
        },
      ],
      '2026-05-14',
      '2026-05-21',
      '2026-05-14',
    )

    expect(ghosts.map((task) => task.plannedDate)).toEqual([
      '2026-05-16',
      '2026-05-18',
      '2026-05-20',
    ])
    expect(ghosts[0]).toMatchObject({
      isRecurringGhost: true,
      sourceTaskId: 'recurring',
    })
  })

  it('does not duplicate real occurrences in the same recurrence series', () => {
    const recurrence = {
      daysOfWeek: [2, 4],
      endDate: null,
      frequency: 'weekly',
      interval: 1,
      isActive: true,
      seriesId: 'series-2',
      startDate: '2026-05-14',
    } satisfies NonNullable<Task['recurrence']>
    const ghosts = buildRecurringGhostTasks(
      [
        {
          ...baseTask,
          id: 'recurring-source',
          plannedDate: '2026-05-14',
          recurrence,
        },
        {
          ...baseTask,
          id: 'real-next',
          plannedDate: '2026-05-21',
          recurrence,
        },
      ],
      '2026-05-14',
      '2026-05-28',
      '2026-05-14',
    )

    expect(ghosts.map((task) => task.plannedDate)).toEqual([
      '2026-05-26',
      '2026-05-28',
    ])
  })

  it('projects an edited daily interval from the current occurrence, then from its real successor', () => {
    const task = {
      ...baseTask,
      plannedDate: '2026-12-10',
      recurrence: {
        daysOfWeek: [],
        endDate: '2026-12-25',
        frequency: 'daily',
        interval: 5,
        isActive: true,
        seriesId: 'edited-series',
        startDate: '2026-08-14',
      },
    } satisfies Task
    const today = '2026-12-10'
    const forecast = (tasks: Task[], from = today) =>
      buildRecurringGhostTasks(tasks, from, '2026-12-31', today).map(
        (ghost) => ghost.plannedDate,
      )

    expect(forecast([task])).toEqual(['2026-12-15', '2026-12-20', '2026-12-25'])

    const completed: Task = { ...task, status: 'done' }
    const next: Task = {
      ...task,
      id: 'real-successor',
      plannedDate: '2026-12-15',
    }
    expect(forecast([completed, next])).toEqual(['2026-12-20', '2026-12-25'])
    expect(forecast([next], '2026-12-23')).toEqual(['2026-12-25'])
  })

  it.each(['2026-12-08', null])(
    'projects an overdue or undated daily task (%s) from today',
    (plannedDate) => {
      const ghosts = buildRecurringGhostTasks(
        [
          {
            ...baseTask,
            plannedDate,
            recurrence: {
              daysOfWeek: [],
              endDate: null,
              frequency: 'daily',
              interval: 5,
              isActive: true,
              seriesId: 'overdue-series',
              startDate: '2026-12-03',
            },
          },
        ],
        '2026-12-08',
        '2026-12-19',
        '2026-12-10',
      )

      expect(ghosts.map((ghost) => ghost.plannedDate)).toEqual(['2026-12-15'])
    },
  )

  it('keeps the original month-end anchor after a real occurrence is moved', () => {
    const ghosts = buildRecurringGhostTasks(
      [
        {
          ...baseTask,
          plannedDate: '2027-03-03',
          recurrence: {
            daysOfWeek: [],
            endDate: '2027-04-30',
            frequency: 'monthly',
            interval: 1,
            isActive: true,
            seriesId: 'month-end',
            startDate: '2027-01-31',
          },
        },
      ],
      '2027-02-01',
      '2027-05-01',
      '2027-02-01',
    )

    expect(ghosts.map((ghost) => ghost.plannedDate)).toEqual([
      '2027-03-31',
      '2027-04-30',
    ])
  })

  it('does not build future ghosts from completed recurring tasks', () => {
    const recurrence = {
      daysOfWeek: [1, 2, 3, 4, 5, 6, 7],
      endDate: null,
      frequency: 'daily',
      interval: 1,
      isActive: true,
      seriesId: 'series-3',
      startDate: '2026-05-14',
    } satisfies NonNullable<Task['recurrence']>

    const ghosts = buildRecurringGhostTasks(
      [
        {
          ...baseTask,
          completedAt: '2026-05-14T10:00:00.000Z',
          id: 'completed-source',
          recurrence,
          status: 'done',
        },
      ],
      '2026-05-14',
      '2026-05-18',
      '2026-05-14',
    )

    expect(ghosts).toEqual([])
  })

  it('keeps self-care appointment local time in the occurrence timezone', () => {
    const tasks = buildSelfCareCalendarTasks(
      [
        createSelfCareCalendarEntry({
          appointment: {
            endsAt: '2026-06-25T15:00:00.000Z',
            startsAt: '2026-06-25T14:00:00.000Z',
          },
          occurrence: {
            dueAt: '2026-06-25T14:00:00.000Z',
            reminderTimeZone: 'Europe/Astrakhan',
            scheduledFor: '2026-06-25',
          },
        }),
      ],
      createSelfCareSettings(),
      'Europe/Amsterdam',
    )

    expect(tasks).toHaveLength(1)
    expect(tasks[0]).toMatchObject({
      plannedDate: '2026-06-25',
      plannedEndTime: '19:00',
      plannedStartTime: '18:00',
      title: 'Массаж',
    })
  })
})

function createSelfCareSettings(
  overrides: Partial<SelfCareSettings> = {},
): SelfCareSettings {
  return {
    createdAt: '2026-06-01T00:00:00.000Z',
    currency: 'RUB',
    defaultReminderTone: 'soft',
    gentleModeDate: null,
    gentleModeEnabledToday: false,
    id: 'settings-1',
    quietHoursEnd: '08:00',
    quietHoursStart: '22:00',
    showAppointmentsInCalendar: true,
    showSelfCareInMainTasks: true,
    updatedAt: '2026-06-01T00:00:00.000Z',
    userId: 'user-1',
    version: 1,
    ...overrides,
  }
}

function createSelfCareCalendarEntry(
  overrides: {
    appointment?: Partial<NonNullable<SelfCareTodayItem['appointment']>>
    occurrence?: Partial<NonNullable<SelfCareTodayItem['occurrence']>>
  } = {},
): SelfCareTodayItem {
  const occurrenceId = 'occurrence-1'

  return {
    appointment: {
      createdAt: '2026-06-01T00:00:00.000Z',
      currency: 'RUB',
      endsAt: null,
      id: 'appointment-1',
      itemId: 'item-1',
      occurrenceId,
      place: null,
      preparationNote: null,
      price: null,
      resultNote: null,
      specialistContact: null,
      specialistName: null,
      startsAt: '2026-06-25T14:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
      ...overrides.appointment,
    },
    completion: null,
    courseDetails: null,
    flexibleProgress: null,
    item: {
      category: 'relax',
      color: null,
      createdAt: '2026-06-01T00:00:00.000Z',
      createdFromTemplateId: null,
      customCategoryId: null,
      defaultDurationMinutes: 45,
      deletedAt: null,
      description: '',
      icon: null,
      id: 'item-1',
      importance: 'recommended',
      isActive: true,
      isArchived: false,
      isPrivate: true,
      migratedFromHabitId: null,
      minimumVersionDescription: null,
      minimumVersionDurationMinutes: null,
      minimumVersionTitle: null,
      preferredTimeOfDay: 'anytime',
      title: 'Массаж',
      type: 'procedure',
      updatedAt: '2026-06-01T00:00:00.000Z',
      userId: 'user-1',
      version: 1,
      workspaceId: 'workspace-1',
    },
    exercise: null,
    lastExercise: null,
    lastMeasurement: null,
    measurement: null,
    occurrence: {
      completedAt: null,
      createdAt: '2026-06-01T00:00:00.000Z',
      dueAt: null,
      generatedAt: null,
      id: occurrenceId,
      itemId: 'item-1',
      movedTo: null,
      reminderOffsetsMinutes: [],
      reminderTimeZone: null,
      scheduledFor: '2026-06-25',
      scheduleRuleId: 'rule-1',
      status: 'scheduled',
      updatedAt: '2026-06-01T00:00:00.000Z',
      userId: 'user-1',
      version: 1,
      ...overrides.occurrence,
    },
    procedure: null,
    scheduleRule: null,
    steps: [],
    timeGroup: 'anytime',
  }
}
