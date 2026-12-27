import assert from 'node:assert/strict'
import test from 'node:test'

import type {
  HabitEntryRecord,
  HabitRecord,
  SelfCareAppointmentDetails,
  SelfCareCompletion,
  SelfCareCourseDetails,
  SelfCareExerciseDetails,
  SelfCareItem,
  SelfCareMeasurementDetails,
  SelfCareOccurrence,
  SelfCareProcedureDetails,
  SelfCareScheduleRule,
  SelfCareTemplate,
} from '@planner/contracts'
import { selfCareItemInputSchema } from '@planner/contracts'

import { withScheduleStart } from './self-care.records.js'
import {
  buildAnalyticsResponse,
  buildDashboardResponse,
  buildDueAt,
  buildHistoryResponse,
  buildItemInputFromTemplate,
  buildPlanResponse,
  buildSelfCareListResponse,
  buildSystemSelfCareTemplates,
  buildTodayItem,
  createDefaultSelfCareSettings,
  generateSelfCareOccurrenceDates,
  generateSelfCareOccurrencesForRange,
  getFlexibleGoalProgress,
  mapHabitEntryToSelfCareCompletion,
  mapHabitToSelfCareInput,
  type SelfCareStateSnapshot,
  shouldDeactivateCompletedFlexibleGoal,
  shouldDeduplicateSelfCareItemCompletion,
} from './self-care.shared.js'

const NOW = '2026-06-01T00:00:00.000Z'

void test('buildDueAt supports form and database time formats', () => {
  assert.equal(buildDueAt('2026-06-15', '08:30'), '2026-06-15T08:30:00.000Z')
  assert.equal(buildDueAt('2026-06-15', '08:30:00'), '2026-06-15T08:30:00.000Z')
})

void test('generateSelfCareOccurrenceDates supports daily recurrences', () => {
  assert.deepEqual(
    dates(rule({ repeatKind: 'daily', startDate: '2026-06-01' }), {
      from: '2026-06-01',
      to: '2026-06-04',
    }),
    ['2026-06-01', '2026-06-02', '2026-06-03', '2026-06-04'],
  )
})

for (const repeatKind of ['daily', 'interval'] as const) {
  void test(
    'старое расписание через день сохраняет отсчёт UTC при чтении ' +
      repeatKind,
    () => {
      const item = selfCareItem({
        type: 'habit',
        createdAt: '2026-12-18T17:20:00.000Z',
      })
      const scheduleRule = rule({
        itemId: item.id,
        repeatKind,
        intervalValue: 2,
        intervalUnit: 'day',
        startDate: null,
        timezone: 'Asia/Novosibirsk',
      })
      const request = {
        item,
        scheduleRule,
        completions: [],
        courseDetails: null,
        from: '2027-01-04',
        to: '2027-01-11',
        plannerTimeZone: 'Asia/Novosibirsk',
      }
      const generated = generateSelfCareOccurrencesForRange({
        ...request,
        existingOccurrences: [],
      })
      assert.deepEqual(
        generated.map((row) => row.scheduledFor),
        ['2027-01-05', '2027-01-07', '2027-01-09', '2027-01-11'],
      )
      assert.deepEqual(
        generateSelfCareOccurrencesForRange({
          ...request,
          existingOccurrences: generated,
        }),
        [],
      )
    },
  )
}

void test('начало нового интервала фиксируется при создании и сохраняется при правке без даты', () => {
  const draft = rule({
    createdAt: '2026-12-18T17:20:00.000Z',
    startDate: null,
    intervalValue: 2,
  })
  const first = withScheduleStart(draft, undefined, 'Asia/Novosibirsk')
  assert.equal(first.startDate, '2026-12-19')
  assert.equal(
    withScheduleStart(draft, first.startDate, 'America/Los_Angeles').startDate,
    first.startDate,
  )
  assert.equal(
    withScheduleStart(draft, null, 'Asia/Novosibirsk').startDate,
    null,
  )
  assert.equal(
    withScheduleStart({ ...draft, startDate: '2026-12-22' }, first.startDate)
      .startDate,
    '2026-12-22',
  )
})

void test('повтор без явного старта начинается в местный день создания заботы', () => {
  const datesFor = (
    createdAt: string,
    timezone: string | null,
    startDate: string | null = null,
  ) =>
    generateSelfCareOccurrenceDates({
      from: '2026-12-26',
      to: '2026-12-27',
      completions: [],
      item: { type: 'habit', createdAt },
      rule: rule({ startDate, timezone }),
      plannerTimeZone: 'Asia/Novosibirsk',
    })
  const night = '2026-12-26T17:15:00.000Z'
  assert.deepEqual(datesFor(night, 'Asia/Novosibirsk'), ['2026-12-27'])
  assert.deepEqual(datesFor(night, null), ['2026-12-27'])
  assert.deepEqual(
    datesFor('2026-12-27T02:00:00.000Z', 'America/Los_Angeles'),
    ['2026-12-26', '2026-12-27'],
  )
  assert.deepEqual(datesFor(night, null, '2026-12-26'), [
    '2026-12-26',
    '2026-12-27',
  ])
})

void test('разовая гибкая цель, созданная в ночь на понедельник, относится к новой неделе', () => {
  const item = selfCareItem({
    type: 'flexible_goal',
    createdAt: '2026-12-27T17:15:00.000Z',
  })
  const scheduleRule = rule({
    itemId: item.id,
    startDate: null,
    flexiblePeriod: 'week',
    flexibleTargetCount: 1,
    repeatKind: 'none',
  })
  const plannerTimeZone = 'Asia/Novosibirsk'
  const state = selfCareState({ items: [item], scheduleRules: [scheduleRule] })
  const goals = (date: string) =>
    buildDashboardResponse({ date, plannerTimeZone, state }).flexibleGoals
  assert.equal(goals('2026-12-27').length, 0)
  assert.equal(goals('2026-12-28').length, 1)
  const completion = selfCareCompletion({
    itemId: item.id,
    status: 'done',
    completedAt: '2026-12-27T17:25:00.000Z',
  })
  assert.equal(
    shouldDeactivateCompletedFlexibleGoal({
      item,
      scheduleRule,
      completion,
      completions: [completion],
      plannerTimeZone,
    }),
    true,
  )
})

void test('generateSelfCareOccurrenceDates supports weekly weekdays', () => {
  assert.deepEqual(
    dates(
      rule({
        daysOfWeek: [1, 3, 5],
        repeatKind: 'weekly',
        startDate: '2026-06-01',
      }),
      { from: '2026-06-01', to: '2026-06-07' },
    ),
    ['2026-06-01', '2026-06-03', '2026-06-05'],
  )
})

void test('generateSelfCareOccurrenceDates clamps monthly day 31 to shorter months', () => {
  assert.deepEqual(
    dates(
      rule({
        dayOfMonth: 31,
        repeatKind: 'monthly',
        startDate: '2026-01-31',
      }),
      { from: '2026-01-01', to: '2026-04-30' },
    ),
    ['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30'],
  )
})

void test('generateSelfCareOccurrenceDates supports the last weekday of a month', () => {
  assert.deepEqual(
    dates(
      rule({
        daysOfWeek: [6],
        repeatKind: 'monthly',
        startDate: '2026-06-01',
        weekOfMonth: -1,
      }),
      { from: '2026-06-01', to: '2026-08-31' },
    ),
    ['2026-06-27', '2026-07-25', '2026-08-29'],
  )
})

void test('generateSelfCareOccurrenceDates supports yearly recurrences and leap years', () => {
  assert.deepEqual(
    dates(
      rule({
        dayOfMonth: 29,
        monthOfYear: 2,
        repeatKind: 'yearly',
        startDate: '2024-02-29',
      }),
      { from: '2024-01-01', to: '2026-12-31' },
    ),
    ['2024-02-29', '2025-02-28', '2026-02-28'],
  )
})

void test('generateSelfCareOccurrenceDates supports interval recurrences', () => {
  assert.deepEqual(
    dates(
      rule({
        intervalUnit: 'day',
        intervalValue: 10,
        repeatKind: 'interval',
        startDate: '2026-06-01',
      }),
      { from: '2026-06-01', to: '2026-07-05' },
    ),
    ['2026-06-01', '2026-06-11', '2026-06-21', '2026-07-01'],
  )
})

void test('generateSelfCareOccurrenceDates schedules after_completion from actual completion date', () => {
  const completion = selfCareCompletion({
    completedAt: '2026-06-07T12:00:00.000Z',
    itemId: 'self-care-1',
  })

  assert.deepEqual(
    dates(
      rule({
        intervalUnit: 'week',
        intervalValue: 4,
        repeatKind: 'after_completion',
        startDate: '2026-06-01',
      }),
      { completions: [completion], from: '2026-07-01', to: '2026-07-31' },
    ),
    ['2026-07-05'],
  )
})

void test('getFlexibleGoalProgress counts supportive completion statuses in period', () => {
  const progress = getFlexibleGoalProgress({
    completions: [
      selfCareCompletion({
        completedAt: '2026-06-02T10:00:00.000Z',
        status: 'done',
      }),
      selfCareCompletion({
        completedAt: '2026-06-03T10:00:00.000Z',
        status: 'alternative_done',
      }),
      selfCareCompletion({
        completedAt: '2026-06-04T10:00:00.000Z',
        status: 'skipped',
      }),
      selfCareCompletion({
        completedAt: '2026-06-09T10:00:00.000Z',
        status: 'done',
      }),
    ],
    itemId: 'self-care-1',
    periodEnd: '2026-06-07',
    periodStart: '2026-06-01',
    targetCount: 3,
  })

  assert.deepEqual(progress, {
    completedCount: 2,
    periodEnd: '2026-06-07',
    periodStart: '2026-06-01',
    remainingCount: 1,
    targetCount: 3,
  })
})

void test('buildDashboardResponse keeps only base flexible goals in gentle mode', () => {
  const date = '2026-06-06'
  const baseGoal = selfCareItem({
    category: 'daily_base',
    id: 'base-goal',
    title: 'Врач',
    type: 'flexible_goal',
  })
  const gentleGoal = selfCareItem({
    category: 'relax',
    id: 'gentle-goal',
    importance: 'gentle',
    title: 'Релакс',
    type: 'flexible_goal',
  })

  const response = buildDashboardResponse({
    date,
    state: selfCareState({
      alternatives: [],
      appointmentDetails: [],
      completions: [],
      courseDetails: [],
      dailyStates: [],
      items: [baseGoal, gentleGoal],
      medicalDetails: [],
      minimumItems: [],
      occurrences: [],
      procedureDetails: [],
      scheduleRules: [
        rule({
          flexiblePeriod: 'week',
          flexibleTargetCount: 1,
          id: 'base-rule',
          itemId: baseGoal.id,
          repeatKind: 'flexible_goal',
        }),
        rule({
          flexiblePeriod: 'week',
          flexibleTargetCount: 1,
          id: 'gentle-rule',
          itemId: gentleGoal.id,
          repeatKind: 'flexible_goal',
        }),
      ],
      settings: {
        ...createDefaultSelfCareSettings({ userId: 'user-1' }),
        gentleModeDate: date,
        gentleModeEnabledToday: true,
      },
      stepCompletions: [],
      steps: [],
      templates: [],
    }),
  })

  assert.deepEqual(
    response.flexibleGoals.map((entry) => entry.item.id),
    ['base-goal'],
  )
})

void test('buildDashboardResponse does not duplicate scheduled flexible goals', () => {
  const date = '2026-06-06'
  const scheduledGoal = selfCareItem({
    id: 'scheduled-goal',
    title: 'Вода',
    type: 'habit',
  })
  const openGoal = selfCareItem({
    id: 'open-goal',
    title: 'Отжимания',
    type: 'habit',
  })

  const response = buildDashboardResponse({
    date,
    state: selfCareState({
      items: [scheduledGoal, openGoal],
      occurrences: [
        selfCareOccurrence({
          id: 'scheduled-goal-occurrence',
          itemId: scheduledGoal.id,
          scheduledFor: date,
          scheduleRuleId: 'scheduled-goal-rule',
        }),
      ],
      scheduleRules: [
        rule({
          flexiblePeriod: 'day',
          flexibleTargetCount: 3,
          id: 'scheduled-goal-rule',
          itemId: scheduledGoal.id,
          repeatKind: 'flexible_goal',
        }),
        rule({
          flexiblePeriod: 'day',
          flexibleTargetCount: 3,
          id: 'open-goal-rule',
          itemId: openGoal.id,
          repeatKind: 'flexible_goal',
        }),
      ],
    }),
  })

  assert.deepEqual(
    response.todayItems.map((entry) => entry.item.id),
    ['scheduled-goal'],
  )
  assert.deepEqual(
    response.flexibleGoals.map((entry) => entry.item.id),
    ['open-goal'],
  )
})

void test('buildDashboardResponse returns cancelled scheduled flexible goals to flexible list', () => {
  const date = '2026-06-06'
  const cancelledGoal = selfCareItem({
    id: 'cancelled-goal',
    title: 'Вода',
    type: 'habit',
  })

  const response = buildDashboardResponse({
    date,
    state: selfCareState({
      items: [cancelledGoal],
      occurrences: [
        selfCareOccurrence({
          id: 'cancelled-goal-occurrence',
          itemId: cancelledGoal.id,
          scheduledFor: date,
          scheduleRuleId: 'cancelled-goal-rule',
          status: 'cancelled',
        }),
      ],
      scheduleRules: [
        rule({
          flexiblePeriod: 'day',
          flexibleTargetCount: 3,
          id: 'cancelled-goal-rule',
          itemId: cancelledGoal.id,
          repeatKind: 'flexible_goal',
        }),
      ],
    }),
  })

  assert.equal(response.todayItems[0]?.occurrence?.status, 'cancelled')
  assert.deepEqual(
    response.flexibleGoals.map((entry) => entry.item.id),
    ['cancelled-goal'],
  )
})

void test('buildAnalyticsResponse keeps only visible unique flexible goals', () => {
  const activeGoal = selfCareItem({
    id: 'active-goal',
    title: 'Прогулка',
    type: 'flexible_goal',
  })
  const archivedGoal = selfCareItem({
    id: 'archived-goal',
    isActive: false,
    isArchived: true,
    title: 'Йога',
    type: 'flexible_goal',
  })
  const deletedGoal = selfCareItem({
    deletedAt: NOW,
    id: 'deleted-goal',
    isActive: false,
    isArchived: true,
    title: 'Релакс',
    type: 'flexible_goal',
  })

  const response = buildAnalyticsResponse({
    from: '2026-06-01',
    to: '2026-06-07',
    state: selfCareState({
      alternatives: [],
      appointmentDetails: [],
      completions: [],
      courseDetails: [],
      dailyStates: [],
      items: [activeGoal, archivedGoal, deletedGoal],
      medicalDetails: [],
      minimumItems: [],
      occurrences: [],
      procedureDetails: [],
      scheduleRules: [
        rule({
          flexiblePeriod: 'week',
          flexibleTargetCount: 5,
          id: 'active-rule-1',
          itemId: activeGoal.id,
          repeatKind: 'flexible_goal',
        }),
        rule({
          flexiblePeriod: 'week',
          flexibleTargetCount: 5,
          id: 'active-rule-2',
          itemId: activeGoal.id,
          repeatKind: 'flexible_goal',
        }),
        rule({
          flexiblePeriod: 'week',
          flexibleTargetCount: 3,
          id: 'archived-rule',
          itemId: archivedGoal.id,
          repeatKind: 'flexible_goal',
        }),
        rule({
          flexiblePeriod: 'week',
          flexibleTargetCount: 2,
          id: 'deleted-rule',
          itemId: deletedGoal.id,
          repeatKind: 'flexible_goal',
        }),
      ],
      settings: createDefaultSelfCareSettings({ userId: 'user-1' }),
      stepCompletions: [],
      steps: [],
      templates: [],
    }),
  })

  assert.deepEqual(
    response.flexibleGoals.map((entry) => entry.item.id),
    ['active-goal'],
  )
})

void test('buildAnalyticsResponse omits invisible item completion leftovers', () => {
  const activeExercise = selfCareItem({
    category: 'movement',
    id: 'active-exercise',
    title: 'Приседания',
    type: 'exercise',
  })
  const archivedExercise = selfCareItem({
    category: 'movement',
    id: 'archived-exercise',
    isActive: false,
    isArchived: true,
    title: 'Калории',
    type: 'exercise',
  })
  const deletedMeasurement = selfCareItem({
    deletedAt: NOW,
    id: 'deleted-measurement',
    isActive: false,
    isArchived: true,
    title: 'Вес',
    type: 'measurement',
  })
  const inactiveProcedure = selfCareItem({
    category: 'beauty',
    id: 'inactive-procedure',
    isActive: false,
    title: 'Массаж',
    type: 'procedure',
  })

  const response = buildAnalyticsResponse({
    from: '2026-06-01',
    to: '2026-06-30',
    state: selfCareState({
      completions: [
        selfCareCompletion({
          completedAt: '2026-06-10T08:00:00.000Z',
          id: 'active-completion',
          itemId: activeExercise.id,
          measurementUnit: 'reps',
          measurementValue: 28,
          note: 'минимум сделан',
        }),
        selfCareCompletion({
          completedAt: '2026-06-10T09:00:00.000Z',
          id: 'archived-completion',
          itemId: archivedExercise.id,
          measurementUnit: 'раз',
          measurementValue: 470,
        }),
        selfCareCompletion({
          completedAt: '2026-06-11T08:00:00.000Z',
          id: 'deleted-completion',
          itemId: deletedMeasurement.id,
          measurementUnit: 'кг',
          measurementValue: 79,
        }),
        selfCareCompletion({
          completedAt: '2026-06-12T08:00:00.000Z',
          id: 'inactive-completion',
          itemId: inactiveProcedure.id,
        }),
      ],
      exerciseDetails: [
        exerciseDetails({
          itemId: activeExercise.id,
          unit: 'reps',
        }),
        exerciseDetails({
          itemId: archivedExercise.id,
          unit: 'reps',
        }),
      ],
      items: [
        activeExercise,
        archivedExercise,
        deletedMeasurement,
        inactiveProcedure,
      ],
      measurementDetails: [
        measurementDetails({
          itemId: deletedMeasurement.id,
          unit: 'кг',
        }),
      ],
      procedureDetails: [
        procedureDetails({
          defaultPrice: 2500,
          itemId: inactiveProcedure.id,
        }),
      ],
    }),
  })

  assert.equal(response.selectedSelfCareCount, 1)
  assert.equal(response.minimumCompletionCount, 1)
  assert.deepEqual(response.completionsByDay, { '2026-06-10': 1 })
  assert.deepEqual(
    response.exerciseTrends.map((trend) => trend.itemId),
    [activeExercise.id],
  )
  assert.deepEqual(response.measurementTrends, [])
  assert.equal(response.procedureCosts, 0)
})

void test('buildAnalyticsResponse groups procedure costs by completion month', () => {
  const procedure = selfCareItem({
    category: 'beauty',
    id: 'procedure-1',
    title: 'Массаж',
    type: 'procedure',
  })
  const medical = selfCareItem({
    category: 'medical',
    id: 'medical-1',
    title: 'Стоматолог',
    type: 'medical',
  })

  const response = buildAnalyticsResponse({
    from: '2026-05-01',
    to: '2026-06-30',
    state: selfCareState({
      completions: [
        selfCareCompletion({
          completedAt: '2026-05-20T12:00:00.000Z',
          id: 'procedure-completion-1',
          itemId: procedure.id,
        }),
        selfCareCompletion({
          completedAt: '2026-06-10T12:00:00.000Z',
          id: 'procedure-completion-2',
          itemId: procedure.id,
          price: 3200,
        }),
        selfCareCompletion({
          completedAt: '2026-06-12T12:00:00.000Z',
          id: 'procedure-skipped',
          itemId: procedure.id,
          status: 'skipped',
        }),
        selfCareCompletion({
          completedAt: '2026-06-18T12:00:00.000Z',
          id: 'medical-completion-1',
          itemId: medical.id,
          price: 1200,
        }),
      ],
      items: [procedure, medical],
      procedureDetails: [
        procedureDetails({
          defaultPrice: 2500,
          itemId: procedure.id,
        }),
      ],
    }),
  })

  assert.equal(response.procedureCosts, 6900)
  assert.deepEqual(response.procedureCostsByMonth, {
    '2026-05': 2500,
    '2026-06': 4400,
  })
})

void test('buildAnalyticsResponse returns measurement trends by item', () => {
  const measurement = selfCareItem({
    category: 'health',
    id: 'weight-1',
    title: 'Вес',
    type: 'measurement',
  })

  const response = buildAnalyticsResponse({
    from: '2026-06-01',
    to: '2026-06-30',
    state: selfCareState({
      completions: [
        selfCareCompletion({
          completedAt: '2026-06-10T08:00:00.000Z',
          durationMinutes: 6,
          id: 'weight-completion-2',
          itemId: measurement.id,
          measurementUnit: 'кг',
          measurementValue: 79.4,
          note: 'После тренировки',
        }),
        selfCareCompletion({
          completedAt: '2026-06-02T08:00:00.000Z',
          completedVariant: 'minimum',
          id: 'weight-completion-1',
          itemId: measurement.id,
          measurementUnit: 'кг',
          measurementValue: 80.1,
          moodAfter: 4,
          moodBefore: 3,
          note: 'Утреннее измерение',
          scheduledFor: '2026-06-02',
        }),
        selfCareCompletion({
          completedAt: '2026-06-12T08:00:00.000Z',
          id: 'weight-skipped',
          itemId: measurement.id,
          measurementUnit: 'кг',
          measurementValue: 79.2,
          status: 'skipped',
        }),
      ],
      items: [measurement],
      measurementDetails: [
        measurementDetails({
          itemId: measurement.id,
          unit: 'кг',
          valueLabel: 'Вес',
        }),
      ],
    }),
  })

  assert.deepEqual(response.measurementTrends, [
    {
      itemId: measurement.id,
      points: [
        {
          ...analyticsTrendPointBase({
            completedAt: '2026-06-02T08:00:00.000Z',
            completedVariant: 'minimum',
            completionId: 'weight-completion-1',
            date: '2026-06-02',
            moodAfter: 4,
            moodBefore: 3,
            note: 'Утреннее измерение',
            scheduledFor: '2026-06-02',
          }),
          value: 80.1,
        },
        {
          ...analyticsTrendPointBase({
            completedAt: '2026-06-10T08:00:00.000Z',
            completionId: 'weight-completion-2',
            date: '2026-06-10',
            durationMinutes: 6,
            note: 'После тренировки',
          }),
          value: 79.4,
        },
      ],
      title: 'Вес',
      unit: 'кг',
      valueLabel: 'Вес',
    },
  ])
})

void test('buildAnalyticsResponse returns exercise trends with sets', () => {
  const exercise = selfCareItem({
    category: 'movement',
    id: 'exercise-1',
    title: 'Приседания',
    type: 'exercise',
  })

  const response = buildAnalyticsResponse({
    from: '2026-06-01',
    to: '2026-06-30',
    state: selfCareState({
      completions: [
        selfCareCompletion({
          completedAt: '2026-06-29T08:00:00.000Z',
          durationMinutes: 12,
          energyAfter: 4,
          energyBefore: 2,
          exerciseSets: [
            { index: 1, value: 10 },
            { index: 2, value: 10 },
            { index: 3, value: 8 },
          ],
          id: 'squat-completion-2',
          itemId: exercise.id,
          measurementUnit: 'reps',
          measurementValue: 28,
          note: 'Третий подход был тяжелым',
        }),
        selfCareCompletion({
          completedAt: '2026-06-27T08:00:00.000Z',
          exerciseSets: [
            { index: 1, value: 8 },
            { index: 2, value: 8 },
            { index: 3, value: 8 },
          ],
          id: 'squat-completion-1',
          itemId: exercise.id,
          measurementUnit: 'reps',
          measurementValue: 24,
          note: 'Разминка',
        }),
      ],
      exerciseDetails: [
        exerciseDetails({
          itemId: exercise.id,
          metricType: 'count',
          unit: 'reps',
        }),
      ],
      items: [exercise],
    }),
  })

  assert.deepEqual(response.exerciseTrends, [
    {
      itemId: exercise.id,
      metricType: 'count',
      points: [
        {
          ...analyticsTrendPointBase({
            completedAt: '2026-06-27T08:00:00.000Z',
            completionId: 'squat-completion-1',
            date: '2026-06-27',
            note: 'Разминка',
          }),
          sets: [
            { index: 1, value: 8 },
            { index: 2, value: 8 },
            { index: 3, value: 8 },
          ],
          value: 24,
        },
        {
          ...analyticsTrendPointBase({
            completedAt: '2026-06-29T08:00:00.000Z',
            completionId: 'squat-completion-2',
            date: '2026-06-29',
            durationMinutes: 12,
            energyAfter: 4,
            energyBefore: 2,
            note: 'Третий подход был тяжелым',
          }),
          sets: [
            { index: 1, value: 10 },
            { index: 2, value: 10 },
            { index: 3, value: 8 },
          ],
          value: 28,
        },
      ],
      title: 'Приседания',
      unit: 'reps',
    },
  ])
})

void test('buildHistoryResponse and buildAnalyticsResponse ignore missed occurrences', () => {
  const item = selfCareItem({
    id: 'self-care-1',
    title: 'Утренний уход',
    type: 'ritual',
  })
  const missed = selfCareOccurrence({
    id: 'missed-1',
    itemId: item.id,
    scheduledFor: '2026-06-04',
    status: 'missed',
  })
  const outsideRange = selfCareOccurrence({
    id: 'missed-outside',
    itemId: item.id,
    scheduledFor: '2026-05-30',
    status: 'missed',
  })
  const state = selfCareState({
    items: [item],
    occurrences: [outsideRange, missed],
  })
  const history = buildHistoryResponse({
    from: '2026-06-01',
    state,
    to: '2026-06-07',
  })
  const analytics = buildAnalyticsResponse({
    from: '2026-06-01',
    state,
    to: '2026-06-07',
  })

  assert.deepEqual(history.completions, [])
  assert.deepEqual(history.stepCompletions, [])
  assert.equal(analytics.selectedSelfCareCount, 0)
  assert.deepEqual(analytics.completionsByDay, {})
})

void test('buildHistoryResponse includes visit cost details for completed records', () => {
  const procedure = selfCareItem({
    id: 'procedure-1',
    title: 'Маникюр',
    type: 'procedure',
  })
  const appointment = selfCareItem({
    id: 'appointment-1',
    title: 'Стоматолог',
    type: 'appointment',
  })
  const appointmentOccurrence = selfCareOccurrence({
    id: 'appointment-occurrence-1',
    itemId: appointment.id,
    scheduledFor: '2026-06-05',
  })
  const history = buildHistoryResponse({
    from: '2026-06-01',
    state: selfCareState({
      appointmentDetails: [
        appointmentDetails({
          itemId: appointment.id,
          occurrenceId: appointmentOccurrence.id,
          price: 4200,
        }),
      ],
      completions: [
        selfCareCompletion({
          completedAt: '2026-06-04T12:00:00.000Z',
          id: 'procedure-completion-1',
          itemId: procedure.id,
        }),
        selfCareCompletion({
          completedAt: '2026-06-05T12:00:00.000Z',
          id: 'appointment-completion-1',
          itemId: appointment.id,
          occurrenceId: appointmentOccurrence.id,
        }),
      ],
      items: [procedure, appointment],
      occurrences: [appointmentOccurrence],
      procedureDetails: [
        procedureDetails({
          defaultPrice: 2300,
          itemId: procedure.id,
        }),
      ],
    }),
    to: '2026-06-07',
  })

  assert.deepEqual(
    history.procedureDetails.map((details) => ({
      defaultPrice: details.defaultPrice,
      itemId: details.itemId,
    })),
    [{ defaultPrice: 2300, itemId: procedure.id }],
  )
  assert.deepEqual(
    history.appointmentDetails.map((details) => ({
      itemId: details.itemId,
      occurrenceId: details.occurrenceId,
      price: details.price,
    })),
    [
      {
        itemId: appointment.id,
        occurrenceId: appointmentOccurrence.id,
        price: 4200,
      },
    ],
  )
})

void test('buildDashboardResponse removes planning hints after item is scheduled', () => {
  const date = '2026-06-06'
  const item = selfCareItem({
    category: 'beauty',
    id: 'procedure-1',
    title: 'Стрижка',
    type: 'procedure',
  })
  const scheduleRule = rule({
    id: 'procedure-rule',
    intervalUnit: 'week',
    intervalValue: 4,
    itemId: item.id,
    repeatKind: 'after_completion',
  })

  const response = buildDashboardResponse({
    date,
    state: selfCareState({
      appointmentDetails: [
        appointmentDetails({
          itemId: item.id,
          occurrenceId: 'scheduled-visit',
          startsAt: '2026-06-12T10:00:00.000Z',
        }),
      ],
      items: [item],
      occurrences: [
        selfCareOccurrence({
          id: 'scheduled-visit',
          itemId: item.id,
          scheduledFor: '2026-06-12',
          scheduleRuleId: scheduleRule.id,
        }),
      ],
      scheduleRules: [scheduleRule],
    }),
  })

  assert.deepEqual(response.planningHints, [])
})

void test('buildDashboardResponse keeps after-completion visit repeat as a planning hint', () => {
  const date = '2026-06-06'
  const item = selfCareItem({
    category: 'relax',
    id: 'procedure-1',
    title: 'Массаж',
    type: 'procedure',
  })
  const scheduleRule = rule({
    id: 'procedure-rule',
    intervalUnit: 'day',
    intervalValue: 5,
    itemId: item.id,
    repeatKind: 'after_completion',
  })

  const response = buildDashboardResponse({
    date,
    state: selfCareState({
      completions: [
        selfCareCompletion({
          completedAt: '2026-06-01T18:00:00.000Z',
          itemId: item.id,
        }),
      ],
      items: [item],
      occurrences: [
        selfCareOccurrence({
          itemId: item.id,
          scheduledFor: date,
          scheduleRuleId: scheduleRule.id,
        }),
      ],
      scheduleRules: [scheduleRule],
    }),
  })

  assert.deepEqual(
    response.planningHints.map((entry) => [
      entry.item.id,
      entry.occurrence?.id ?? null,
    ]),
    [[item.id, null]],
  )
})

void test('buildPlanResponse omits planning-only after-completion visit occurrences', () => {
  const date = '2026-06-06'
  const item = selfCareItem({
    category: 'relax',
    id: 'appointment-1',
    title: 'Массаж',
    type: 'appointment',
  })
  const scheduleRule = rule({
    id: 'appointment-rule',
    intervalUnit: 'day',
    intervalValue: 5,
    itemId: item.id,
    repeatKind: 'after_completion',
  })

  const response = buildPlanResponse({
    from: date,
    state: selfCareState({
      completions: [
        selfCareCompletion({
          completedAt: '2026-06-01T18:00:00.000Z',
          itemId: item.id,
        }),
      ],
      items: [item],
      occurrences: [
        selfCareOccurrence({
          itemId: item.id,
          scheduledFor: date,
          scheduleRuleId: scheduleRule.id,
        }),
      ],
      scheduleRules: [scheduleRule],
    }),
    to: '2026-06-20',
  })

  assert.deepEqual(response.occurrences, [])
  assert.deepEqual(
    response.planningHints.map((entry) => [
      entry.item.id,
      entry.occurrence?.id ?? null,
    ]),
    [[item.id, null]],
  )
})

void test('generateSelfCareOccurrencesForRange defers after-completion visits to planning hints', () => {
  const item = selfCareItem({
    category: 'relax',
    id: 'appointment-1',
    title: 'Массаж',
    type: 'appointment',
  })
  const scheduleRule = rule({
    intervalUnit: 'day',
    intervalValue: 5,
    itemId: item.id,
    repeatKind: 'after_completion',
  })

  const occurrences = generateSelfCareOccurrencesForRange({
    completions: [
      selfCareCompletion({
        completedAt: '2026-06-01T18:00:00.000Z',
        itemId: item.id,
      }),
    ],
    existingOccurrences: [],
    from: '2026-06-06',
    item,
    scheduleRule,
    to: '2026-06-20',
  })

  assert.deepEqual(occurrences, [])
})

void test('buildDashboardResponse carries overdue planned care without planning duplicate', () => {
  const date = '2026-06-09'
  const item = selfCareItem({
    category: 'beauty',
    id: 'procedure-1',
    title: 'Стрижка',
    type: 'procedure',
  })
  const scheduleRule = rule({
    id: 'procedure-rule',
    intervalUnit: 'week',
    intervalValue: 4,
    itemId: item.id,
    repeatKind: 'after_completion',
  })

  const response = buildDashboardResponse({
    date,
    state: selfCareState({
      alternatives: [],
      appointmentDetails: [],
      completions: [],
      courseDetails: [],
      dailyStates: [],
      items: [item],
      medicalDetails: [],
      minimumItems: [],
      occurrences: [
        selfCareOccurrence({
          id: 'overdue-visit',
          itemId: item.id,
          scheduledFor: '2026-06-08',
          scheduleRuleId: scheduleRule.id,
        }),
      ],
      procedureDetails: [],
      scheduleRules: [scheduleRule],
      settings: createDefaultSelfCareSettings({ userId: 'user-1' }),
      stepCompletions: [],
      steps: [],
      templates: [],
    }),
  })

  assert.deepEqual(
    response.overdueItems.map((entry) => entry.occurrence?.id),
    ['overdue-visit'],
  )
  assert.deepEqual(response.planningHints, [])
})

void test('buildDashboardResponse omits invisible scheduled item leftovers', () => {
  const date = '2026-06-22'
  const activeItem = selfCareItem({
    id: 'active-care',
    title: 'Утренний уход',
  })
  const archivedItem = selfCareItem({
    id: 'archived-care',
    isActive: false,
    isArchived: true,
    title: 'Медиана',
  })
  const inactiveMedical = selfCareItem({
    category: 'medical',
    id: 'inactive-medical',
    isActive: false,
    title: 'Скрытая медицина',
    type: 'medical',
  })
  const deletedItem = selfCareItem({
    deletedAt: NOW,
    id: 'deleted-care',
    isActive: false,
    title: 'Удаленный хвост',
  })
  const response = buildDashboardResponse({
    date,
    state: selfCareState({
      items: [activeItem, archivedItem, inactiveMedical, deletedItem],
      occurrences: [
        selfCareOccurrence({
          id: 'active-occurrence',
          itemId: activeItem.id,
          scheduledFor: date,
        }),
        selfCareOccurrence({
          id: 'archived-occurrence',
          itemId: archivedItem.id,
          scheduledFor: date,
        }),
        selfCareOccurrence({
          id: 'inactive-medical-occurrence',
          itemId: inactiveMedical.id,
          scheduledFor: date,
        }),
        selfCareOccurrence({
          id: 'deleted-occurrence',
          itemId: deletedItem.id,
          scheduledFor: date,
        }),
      ],
    }),
  })

  assert.deepEqual(
    response.todayItems.map((entry) => entry.item.title),
    ['Утренний уход'],
  )
  assert.deepEqual(response.upcomingImportant, [])
})

void test('buildDashboardResponse carries daily routine leftovers as overdue plan', () => {
  const date = '2026-06-09'
  const item = selfCareItem({
    id: 'daily-care',
    title: 'Вода',
    type: 'habit',
  })
  const scheduleRule = rule({
    id: 'daily-rule',
    itemId: item.id,
    repeatKind: 'daily',
  })

  const response = buildDashboardResponse({
    date,
    state: selfCareState({
      alternatives: [],
      appointmentDetails: [],
      completions: [],
      courseDetails: [],
      dailyStates: [],
      items: [item],
      medicalDetails: [],
      minimumItems: [],
      occurrences: [
        selfCareOccurrence({
          id: 'yesterday-water',
          itemId: item.id,
          scheduledFor: '2026-06-08',
          scheduleRuleId: scheduleRule.id,
        }),
      ],
      procedureDetails: [],
      scheduleRules: [scheduleRule],
      settings: createDefaultSelfCareSettings({ userId: 'user-1' }),
      stepCompletions: [],
      steps: [],
      templates: [],
    }),
  })

  assert.deepEqual(
    response.overdueItems.map((entry) => entry.occurrence?.id),
    ['yesterday-water'],
  )
})

void test('buildTodayItem prefers details of the scheduled occurrence', () => {
  const item = selfCareItem({
    category: 'beauty',
    id: 'procedure-1',
    title: 'Стрижка',
    type: 'procedure',
  })
  const occurrence = selfCareOccurrence({
    dueAt: '2026-06-12T11:30:00.000Z',
    id: 'occurrence-visit',
    itemId: item.id,
    scheduledFor: '2026-06-12',
  })

  const entry = buildTodayItem({
    date: '2026-06-12',
    item,
    occurrence,
    state: selfCareState({
      alternatives: [],
      appointmentDetails: [
        appointmentDetails({
          id: 'base-details',
          itemId: item.id,
          occurrenceId: null,
          place: 'Старое место',
          price: 1000,
          specialistName: 'Старый мастер',
          startsAt: '2026-05-01T10:00:00.000Z',
        }),
        appointmentDetails({
          id: 'scheduled-details',
          itemId: item.id,
          occurrenceId: occurrence.id,
          place: 'Салон Лето',
          price: 2500,
          specialistName: 'Анна',
          startsAt: '2026-06-12T11:30:00.000Z',
        }),
      ],
      completions: [],
      courseDetails: [],
      dailyStates: [],
      items: [item],
      medicalDetails: [],
      minimumItems: [],
      occurrences: [occurrence],
      procedureDetails: [],
      scheduleRules: [],
      settings: createDefaultSelfCareSettings({ userId: 'user-1' }),
      stepCompletions: [],
      steps: [],
      templates: [],
    }),
  })

  assert.equal(entry.appointment?.occurrenceId, occurrence.id)
  assert.equal(entry.appointment?.place, 'Салон Лето')
  assert.equal(entry.appointment?.specialistName, 'Анна')
  assert.equal(entry.appointment?.price, 2500)
})

void test('buildTodayItem ignores stale completion after occurrence is scheduled again', () => {
  const occurrence = selfCareOccurrence({
    id: 'rescheduled-occurrence',
    status: 'scheduled',
  })

  const entry = buildTodayItem({
    date: occurrence.scheduledFor,
    item: selfCareItem(),
    occurrence,
    state: selfCareState({
      alternatives: [],
      appointmentDetails: [],
      completions: [
        selfCareCompletion({
          occurrenceId: occurrence.id,
          status: 'skipped',
        }),
      ],
      courseDetails: [],
      dailyStates: [],
      items: [selfCareItem()],
      medicalDetails: [],
      minimumItems: [],
      occurrences: [occurrence],
      procedureDetails: [],
      scheduleRules: [],
      settings: createDefaultSelfCareSettings({ userId: 'user-1' }),
      stepCompletions: [],
      steps: [],
      templates: [],
    }),
  })

  assert.equal(entry.occurrence?.status, 'scheduled')
  assert.equal(entry.completion, null)
})

void test('buildTodayItem includes course details for course progress', () => {
  const item = selfCareItem({
    id: 'course-1',
    title: 'Витамины',
    type: 'course',
  })
  const details = courseDetails({
    completedCount: 7,
    itemId: item.id,
    totalCount: 30,
  })

  const entry = buildTodayItem({
    date: '2026-06-10',
    item,
    occurrence: null,
    state: selfCareState({
      alternatives: [],
      appointmentDetails: [],
      completions: [],
      courseDetails: [details],
      dailyStates: [],
      items: [item],
      medicalDetails: [],
      minimumItems: [],
      occurrences: [],
      procedureDetails: [],
      scheduleRules: [],
      settings: createDefaultSelfCareSettings({ userId: 'user-1' }),
      stepCompletions: [],
      steps: [],
      templates: [],
    }),
  })

  assert.equal(entry.courseDetails?.completedCount, 7)
  assert.equal(entry.courseDetails?.totalCount, 30)
})

void test('buildDashboardResponse omits completed course occurrences', () => {
  const item = selfCareItem({
    id: 'course-1',
    title: 'Витамины',
    type: 'course',
  })

  const response = buildDashboardResponse({
    date: '2026-06-10',
    state: selfCareState({
      courseDetails: [
        courseDetails({
          completedCount: 30,
          id: 'course-details-1',
          isCompleted: true,
          itemId: item.id,
          totalCount: 30,
        }),
      ],
      items: [item],
      occurrences: [
        selfCareOccurrence({
          itemId: item.id,
          scheduledFor: '2026-06-10',
        }),
      ],
      scheduleRules: [
        rule({
          itemId: item.id,
          repeatKind: 'course',
          startDate: '2026-06-01',
        }),
      ],
    }),
  })

  assert.deepEqual(response.todayItems, [])
})

void test('buildPlanResponse omits archived courses', () => {
  const activeCourse = selfCareItem({
    category: 'health',
    id: 'active-course',
    title: 'Витамины',
    type: 'course',
  })
  const archivedCourse = selfCareItem({
    category: 'health',
    id: 'archived-course',
    isActive: false,
    isArchived: true,
    title: 'Старые витамины',
    type: 'course',
  })

  const response = buildPlanResponse({
    from: '2026-06-01',
    state: selfCareState({
      alternatives: [],
      appointmentDetails: [],
      completions: [],
      courseDetails: [
        courseDetails({
          id: 'active-course-details',
          itemId: activeCourse.id,
        }),
        courseDetails({
          id: 'archived-course-details',
          itemId: archivedCourse.id,
        }),
      ],
      dailyStates: [],
      items: [activeCourse, archivedCourse],
      medicalDetails: [],
      minimumItems: [],
      occurrences: [],
      procedureDetails: [],
      scheduleRules: [],
      settings: createDefaultSelfCareSettings({ userId: 'user-1' }),
      stepCompletions: [],
      steps: [],
      templates: [],
    }),
    to: '2026-06-30',
  })

  assert.deepEqual(
    response.courses.map((entry) => entry.item.id),
    ['active-course'],
  )
})

void test('buildSystemSelfCareTemplates creates visit templates as appointments', () => {
  const templates = buildSystemSelfCareTemplates()
  const visitTemplates = templates.filter((template) =>
    ['Медицинский чекап', 'Стоматолог', 'Стрижка', 'Массаж'].includes(
      template.title,
    ),
  )

  assert.equal(visitTemplates.length, 4)
  assert.deepEqual(
    visitTemplates.map((template) => template.type),
    ['appointment', 'appointment', 'appointment', 'appointment'],
  )
  assert.equal(
    templates.some((template) => template.type === 'mood_check'),
    false,
  )
})

void test('all system templates produce complete valid inputs for offline creation', () => {
  const templates = buildSystemSelfCareTemplates()
  assert.equal(templates.length, 11)
  for (const template of templates) {
    const input = buildItemInputFromTemplate(
      template,
      {},
      {
        plannerTimeZone: 'Asia/Novosibirsk',
      },
    )
    const parsed = selfCareItemInputSchema.safeParse(input)
    assert.equal(
      parsed.success,
      true,
      `${template.title}: ${parsed.error?.message ?? ''}`,
    )
    if (input.type === 'flexible_goal') {
      assert.equal(input.scheduleRule?.flexiblePeriod, 'week')
      assert.equal(
        input.scheduleRule?.flexibleTargetCount,
        template.title === 'Прогулка' ? 5 : 3,
      )
    }
    if (input.type === 'course')
      assert.equal(input.courseDetails?.totalCount, 30)
    if (input.type === 'appointment')
      assert.ok(input.appointmentDetails?.startsAt)
  }
})

void test('buildSelfCareListResponse hides legacy mood check items', () => {
  const response = buildSelfCareListResponse(
    selfCareState({
      items: [
        selfCareItem({ id: 'task-1', title: 'Пауза' }),
        selfCareItem({
          category: 'emotional',
          id: 'mood-1',
          title: 'Дневник состояния',
          type: 'mood_check',
        }),
      ],
    }),
  )

  assert.deepEqual(
    response.items.map((item) => item.id),
    ['task-1'],
  )
})

void test('buildItemInputFromTemplate normalizes legacy visit templates to appointments', () => {
  const input = buildItemInputFromTemplate(
    selfCareTemplate({
      defaultSchedule: {
        intervalUnit: 'week',
        intervalValue: 4,
        preferredTime: '10:30',
        repeatKind: 'after_completion',
      },
      type: 'procedure',
    }),
  )

  assert.equal(input.type, 'appointment')
  assert.equal(input.scheduleRule?.repeatKind, 'after_completion')
  assert.equal(input.scheduleRule?.intervalValue, 4)
  assert.equal(
    input.appointmentDetails?.startsAt.endsWith('T10:30:00.000Z'),
    true,
  )
  assert.equal(input.procedureDetails, undefined)
  assert.equal(input.medicalDetails, undefined)
})

void test('generateSelfCareOccurrenceDates supports course schedules', () => {
  assert.deepEqual(
    dates(
      rule({
        daysOfWeek: [1, 3],
        repeatKind: 'course',
        startDate: '2026-06-01',
      }),
      { from: '2026-06-01', to: '2026-06-10' },
    ),
    ['2026-06-01', '2026-06-03', '2026-06-08', '2026-06-10'],
  )
})

void test('generateSelfCareOccurrenceDates keeps date-only recurrence stable across DST', () => {
  assert.deepEqual(
    dates(
      rule({
        daysOfWeek: [7],
        repeatKind: 'weekly',
        startDate: '2026-03-01',
        timezone: 'America/New_York',
      }),
      { from: '2026-03-01', to: '2026-03-22' },
    ),
    ['2026-03-01', '2026-03-08', '2026-03-15', '2026-03-22'],
  )
})

void test('mapHabitToSelfCareInput keeps old habits as regular self-care', () => {
  const input = mapHabitToSelfCareInput({
    ...BASE_HABIT,
    daysOfWeek: [1, 3, 5],
    frequency: 'weekly',
    reminderTime: '08:30',
    targetType: 'duration',
    targetValue: 20,
  })

  assert.equal(input.type, 'habit')
  assert.equal(input.category, 'daily_base')
  assert.equal(input.importance, 'recommended')
  assert.equal(input.isPrivate, true)
  assert.equal(input.migratedFromHabitId, BASE_HABIT.id)
  assert.equal(input.defaultDurationMinutes, 20)
  assert.equal(input.preferredTimeOfDay, 'morning')
  assert.deepEqual(input.scheduleRule, {
    allowMultiplePerDay: false,
    dayOfMonth: null,
    daysOfWeek: [1, 3, 5],
    endDate: null,
    flexiblePeriod: null,
    flexibleTargetCount: null,
    generateInCalendar: false,
    generateInTaskList: true,
    intervalUnit: null,
    intervalValue: null,
    monthOfYear: null,
    preferredTime: '08:30',
    reminderOffsetsMinutes: [],
    repeatKind: 'weekly',
    startDate: BASE_HABIT.startDate,
    timezone: null,
    weekOfMonth: null,
  })
})

void test('mapHabitToSelfCareInput preserves old habit daily target as flexible progress', () => {
  const input = mapHabitToSelfCareInput({
    ...BASE_HABIT,
    daysOfWeek: [1, 3, 5],
    frequency: 'weekly',
    reminderTime: '08:30',
    targetType: 'count',
    targetValue: 3,
    unit: 'раза',
  })

  assert.equal(input.type, 'habit')
  assert.equal(input.migratedFromHabitId, BASE_HABIT.id)
  assert.equal(input.preferredTimeOfDay, 'morning')
  assert.deepEqual(input.scheduleRule, {
    allowMultiplePerDay: false,
    dayOfMonth: null,
    daysOfWeek: [1, 3, 5],
    endDate: null,
    flexiblePeriod: 'day',
    flexibleTargetCount: 3,
    generateInCalendar: false,
    generateInTaskList: true,
    intervalUnit: null,
    intervalValue: null,
    monthOfYear: null,
    preferredTime: '08:30',
    reminderOffsetsMinutes: [],
    repeatKind: 'flexible_goal',
    startDate: BASE_HABIT.startDate,
    timezone: null,
    weekOfMonth: null,
  })
})

void test('mapHabitEntryToSelfCareCompletion preserves old habit history', () => {
  const completion = mapHabitEntryToSelfCareCompletion({
    entry: habitEntry({ status: 'skipped' }),
    item: {
      id: 'self-care-1',
      userId: BASE_HABIT.userId,
    } as never,
  })

  assert.equal(completion.itemId, 'self-care-1')
  assert.equal(completion.userId, BASE_HABIT.userId)
  assert.equal(completion.status, 'skipped')
  assert.equal(completion.completedAt, '2026-06-03T12:00:00.000Z')
  assert.equal(completion.scheduledFor, '2026-06-03')
  assert.equal(completion.note, 'без сил')
})

void test('shouldDeduplicateSelfCareItemCompletion allows repeated flexible-goal clicks for migrated habits', () => {
  assert.equal(
    shouldDeduplicateSelfCareItemCompletion({
      item: selfCareItem({ type: 'habit' }),
      scheduleRule: rule({
        flexiblePeriod: 'day',
        flexibleTargetCount: 3,
        repeatKind: 'flexible_goal',
      }),
    }),
    false,
  )
  assert.equal(
    shouldDeduplicateSelfCareItemCompletion({
      item: selfCareItem({ type: 'habit' }),
      scheduleRule: rule({ repeatKind: 'daily' }),
    }),
    true,
  )
  assert.equal(
    shouldDeduplicateSelfCareItemCompletion({
      item: selfCareItem({ type: 'exercise' }),
      scheduleRule: rule({ repeatKind: 'daily' }),
    }),
    false,
  )
})

function dates(
  recurrenceRule: SelfCareScheduleRule,
  input: {
    completions?: SelfCareCompletion[]
    from: string
    to: string
  },
): string[] {
  return generateSelfCareOccurrenceDates({
    completions: input.completions ?? [],
    from: input.from,
    item: {
      createdAt: `${recurrenceRule.startDate ?? '2026-06-01'}T00:00:00.000Z`,
      type: 'ritual',
    },
    rule: recurrenceRule,
    to: input.to,
  })
}

function selfCareState(
  overrides: Partial<SelfCareStateSnapshot> = {},
): SelfCareStateSnapshot {
  return {
    alternatives: [],
    appointmentDetails: [],
    completions: [],
    courseDetails: [],
    dailyStates: [],
    exerciseDetails: [],
    items: [],
    medicalDetails: [],
    measurementDetails: [],
    minimumItems: [],
    occurrences: [],
    procedureDetails: [],
    scheduleRules: [],
    settings: createDefaultSelfCareSettings({ userId: 'user-1' }),
    stepCompletions: [],
    steps: [],
    templates: [],
    ...overrides,
  }
}

function rule(overrides: Partial<SelfCareScheduleRule>): SelfCareScheduleRule {
  return {
    allowMultiplePerDay: false,
    createdAt: NOW,
    dayOfMonth: null,
    daysOfWeek: [],
    endDate: null,
    flexiblePeriod: null,
    flexibleTargetCount: null,
    generateInCalendar: false,
    generateInTaskList: true,
    id: 'rule-1',
    intervalUnit: null,
    intervalValue: null,
    itemId: 'self-care-1',
    monthOfYear: null,
    preferredTime: null,
    reminderOffsetsMinutes: [],
    repeatKind: 'daily',
    startDate: '2026-06-01',
    timezone: null,
    updatedAt: NOW,
    weekOfMonth: null,
    ...overrides,
  }
}

function analyticsTrendPointBase(overrides: {
  alternativeTitle?: string | null
  completedAt: string
  completedVariant?: SelfCareCompletion['completedVariant']
  completionId: string
  date: string
  durationMinutes?: number | null
  energyAfter?: number | null
  energyBefore?: number | null
  moodAfter?: number | null
  moodBefore?: number | null
  note?: string
  scheduledFor?: string | null
  status?: SelfCareCompletion['status']
}) {
  return {
    alternativeTitle: null,
    completedAt: overrides.completedAt,
    completedVariant: overrides.completedVariant ?? 'full',
    completionId: overrides.completionId,
    date: overrides.date,
    durationMinutes: overrides.durationMinutes ?? null,
    energyAfter: overrides.energyAfter ?? null,
    energyBefore: overrides.energyBefore ?? null,
    moodAfter: overrides.moodAfter ?? null,
    moodBefore: overrides.moodBefore ?? null,
    note: overrides.note ?? '',
    scheduledFor: overrides.scheduledFor ?? null,
    status: overrides.status ?? 'done',
  }
}

function selfCareCompletion(
  overrides: Partial<SelfCareCompletion> = {},
): SelfCareCompletion {
  return {
    alternativeTitle: null,
    completedAt: '2026-06-02T12:00:00.000Z',
    completedVariant: 'full',
    createdAt: NOW,
    currency: null,
    durationMinutes: null,
    energyAfter: null,
    energyBefore: null,
    exerciseSets: [],
    id: 'completion-1',
    itemId: 'self-care-1',
    measurementUnit: null,
    measurementValue: null,
    moodAfter: null,
    moodBefore: null,
    note: '',
    occurrenceId: null,
    price: null,
    scheduledFor: null,
    status: 'done',
    userId: 'user-1',
    ...overrides,
    updatedAt: overrides.updatedAt ?? NOW,
    version: overrides.version ?? 1,
  }
}

function selfCareOccurrence(
  overrides: Partial<SelfCareOccurrence> = {},
): SelfCareOccurrence {
  return {
    completedAt: null,
    createdAt: NOW,
    dueAt: null,
    generatedAt: NOW,
    id: 'occurrence-1',
    itemId: 'self-care-1',
    movedTo: null,
    reminderOffsetsMinutes: [],
    reminderTimeZone: null,
    scheduledFor: '2026-06-02',
    scheduleRuleId: 'rule-1',
    status: 'scheduled',
    updatedAt: NOW,
    userId: 'user-1',
    ...overrides,
    version: overrides.version ?? 1,
  }
}

function appointmentDetails(
  overrides: Partial<SelfCareAppointmentDetails> = {},
): SelfCareAppointmentDetails {
  return {
    createdAt: NOW,
    currency: 'RUB',
    endsAt: null,
    id: 'appointment-details-1',
    itemId: 'self-care-1',
    occurrenceId: null,
    place: null,
    preparationNote: null,
    price: null,
    resultNote: null,
    specialistContact: null,
    specialistName: null,
    startsAt: '2026-06-02T10:00:00.000Z',
    updatedAt: NOW,
    ...overrides,
  }
}

function courseDetails(
  overrides: Partial<SelfCareCourseDetails> = {},
): SelfCareCourseDetails {
  return {
    breakDays: 0,
    completedCount: 0,
    courseType: 'days',
    createdAt: NOW,
    endDate: null,
    id: 'course-details-1',
    isCompleted: false,
    isPaused: false,
    itemId: 'self-care-1',
    repeatAfterCompletion: false,
    startDate: '2026-06-01',
    totalCount: 30,
    updatedAt: NOW,
    ...overrides,
  }
}

function procedureDetails(
  overrides: Partial<SelfCareProcedureDetails> = {},
): SelfCareProcedureDetails {
  return {
    contact: null,
    createdAt: NOW,
    currency: 'RUB',
    defaultPrice: null,
    id: 'procedure-details-1',
    itemId: 'self-care-1',
    place: null,
    specialistName: null,
    updatedAt: NOW,
    ...overrides,
  }
}

function measurementDetails(
  overrides: Partial<SelfCareMeasurementDetails> = {},
): SelfCareMeasurementDetails {
  return {
    createdAt: NOW,
    id: 'measurement-details-1',
    itemId: 'self-care-1',
    targetMax: null,
    targetMin: null,
    unit: '',
    updatedAt: NOW,
    valueLabel: 'Значение',
    ...overrides,
  }
}

function exerciseDetails(
  overrides: Partial<SelfCareExerciseDetails> = {},
): SelfCareExerciseDetails {
  return {
    createdAt: NOW,
    id: 'exercise-details-1',
    itemId: 'self-care-1',
    metricType: 'count',
    plannedSets: null,
    plannedValue: null,
    unit: 'reps',
    updatedAt: NOW,
    useSets: false,
    ...overrides,
  }
}

function selfCareTemplate(
  overrides: Partial<SelfCareTemplate> = {},
): SelfCareTemplate {
  return {
    category: 'beauty',
    color: null,
    createdAt: NOW,
    defaultSchedule: null,
    defaultSteps: [],
    description: '',
    icon: null,
    id: 'template-1',
    importance: 'recommended',
    isSystem: true,
    title: 'Шаблон',
    type: 'appointment',
    updatedAt: NOW,
    ...overrides,
  }
}

function selfCareItem(overrides: Partial<SelfCareItem> = {}): SelfCareItem {
  return {
    category: 'daily_base',
    color: null,
    createdAt: NOW,
    createdFromTemplateId: null,
    customCategoryId: null,
    defaultDurationMinutes: null,
    deletedAt: null,
    description: '',
    icon: null,
    id: 'self-care-1',
    importance: 'recommended',
    isActive: true,
    isArchived: false,
    isPrivate: true,
    migratedFromHabitId: null,
    minimumVersionDescription: null,
    minimumVersionDurationMinutes: null,
    minimumVersionTitle: null,
    preferredTimeOfDay: 'anytime',
    title: 'Забота',
    type: 'task',
    updatedAt: NOW,
    userId: 'user-1',
    version: 1,
    workspaceId: 'workspace-1',
    ...overrides,
  }
}

const BASE_HABIT: HabitRecord = {
  color: '#214e42',
  createdAt: '2026-05-01T00:00:00.000Z',
  daysOfWeek: [1, 2, 3, 4, 5, 6, 7],
  deletedAt: null,
  description: 'мягкое движение',
  endDate: null,
  frequency: 'daily',
  icon: 'sparkle',
  id: 'habit-1',
  isActive: true,
  reminderTime: null,
  sortOrder: 0,
  sphereId: null,
  startDate: '2026-05-05',
  targetType: 'check',
  targetValue: 1,
  title: 'Йога',
  unit: '',
  updatedAt: '2026-05-01T00:00:00.000Z',
  userId: 'user-1',
  version: 1,
  workspaceId: 'workspace-1',
}

function habitEntry(
  overrides: Partial<HabitEntryRecord> = {},
): HabitEntryRecord {
  return {
    createdAt: '2026-06-03T11:00:00.000Z',
    date: '2026-06-03',
    deletedAt: null,
    habitId: BASE_HABIT.id,
    id: 'entry-1',
    note: 'без сил',
    status: 'done',
    updatedAt: '2026-06-03T11:00:00.000Z',
    userId: BASE_HABIT.userId,
    value: 1,
    version: 1,
    workspaceId: BASE_HABIT.workspaceId,
    ...overrides,
  }
}
