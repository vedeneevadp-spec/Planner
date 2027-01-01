import { type Kysely } from 'kysely'

import {
  type DatabaseExecutor,
  withOptionalRls as withRootOptionalRls,
} from '../../infrastructure/db/rls.js'
import type { DatabaseSchema } from '../../infrastructure/db/schema.js'
import type { SelfCareReadContext } from './self-care.model.js'
import {
  mapAlternativeRow,
  mapAppointmentRow,
  mapCompletionRow,
  mapCourseRow,
  mapDailyStateRow,
  mapExerciseRow,
  mapItemRow,
  mapMeasurementRow,
  mapMedicalRow,
  mapMinimumRow,
  mapOccurrenceRow,
  mapProcedureRow,
  mapRuleRow,
  mapSettingsRow,
  mapStepCompletionRow,
  mapStepRow,
  selectChildren,
  selectCompletions,
  selectDailyStates,
  selectOccurrences,
  selectStepCompletions,
} from './self-care.repository.postgres.helpers.js'
import {
  addDays,
  createDefaultMinimumItems,
  createDefaultSelfCareSettings,
  getFlexibleGoalPeriod,
  type SelfCareAnalyticsReadModel,
  type SelfCareHistoryReadModel,
  type SelfCareOccurrencesReadModel,
} from './self-care.shared.js'
import type { SelfCareReadBatch } from './self-care-read-generation-coordinator.js'

const EMPTY_SELF_CARE_USER_ID = '00000000-0000-0000-0000-000000000000'

function withOptionalRls<T>(
  db: Kysely<DatabaseSchema>,
  auth: SelfCareReadContext['auth'],
  callback: (executor: DatabaseExecutor) => Promise<T>,
  actorUserId?: string,
): Promise<T> {
  if (db.isTransaction) {
    return callback(db)
  }

  return withRootOptionalRls(db, auth, callback, actorUserId)
}

export class PostgresSelfCareReadModelLoader {
  constructor(private readonly db: Kysely<DatabaseSchema>) {}

  async findUserIdForWorkspace(
    workspaceId: string,
    auth: SelfCareReadContext['auth'],
  ): Promise<string | null> {
    return withOptionalRls(this.db, auth, async (executor) => {
      const row = await executor
        .selectFrom('app.self_care_items')
        .select('user_id')
        .where('workspace_id', '=', workspaceId)
        .where('deleted_at', 'is', null)
        .orderBy('created_at asc')
        .executeTakeFirst()

      return row?.user_id ?? null
    })
  }

  async loadSettingsState(context: SelfCareReadContext) {
    const actorUserId =
      context.actorUserId ??
      (await this.findUserIdForWorkspace(context.workspaceId, context.auth))
    const userId = actorUserId ?? EMPTY_SELF_CARE_USER_ID

    if (!actorUserId) {
      return {
        minimumItems: createDefaultMinimumItems(userId),
        settings: createDefaultSelfCareSettings({ userId }),
      }
    }

    const [settingsRows, minimumRows] = await withOptionalRls(
      this.db,
      context.auth,
      async (executor) =>
        [
          await executor
            .selectFrom('app.self_care_settings')
            .selectAll()
            .where('user_id', '=', actorUserId)
            .execute(),
          await executor
            .selectFrom('app.self_care_minimum_items')
            .selectAll()
            .where('user_id', '=', actorUserId)
            .execute(),
        ] as const,
      actorUserId,
    )

    return {
      minimumItems:
        minimumRows.length > 0
          ? minimumRows.map((row) => mapMinimumRow(row))
          : createDefaultMinimumItems(userId),
      settings: settingsRows[0]
        ? mapSettingsRow(settingsRows[0])
        : createDefaultSelfCareSettings({ userId }),
    }
  }

  // A page can request the list, plan and dashboard at once. Fetch each
  // relation once, skipping data that none of the requested views needs.
  async loadPageReadModel(
    context: SelfCareReadContext,
    { items, plan, range, dashboard }: SelfCareReadBatch,
  ) {
    return withOptionalRls(
      this.db,
      context.auth,
      async (executor) => {
        const { itemIds, itemRows, userId } =
          await this.selectReadModelRootRows(executor, context)
        const details = items || plan || dashboard ? itemIds : []
        const list = items ? itemIds : []
        const horizon = dashboard && addDays(dashboard.to, 45)
        const actorUserId = context.actorUserId ?? null
        const [
          rules,
          courses,
          steps,
          procedures,
          appointments,
          measurements,
          exercises,
          alternatives,
          medical,
          occurrences,
          completions,
          dailyStates,
          settings,
          minimum,
        ] = await Promise.all([
          selectChildren(executor, 'app.self_care_schedule_rules', itemIds),
          selectChildren(executor, 'app.self_care_course_details', itemIds),
          selectChildren(executor, 'app.self_care_ritual_steps', details),
          selectChildren(executor, 'app.self_care_procedure_details', details),
          selectChildren(
            executor,
            'app.self_care_appointment_details',
            details,
          ),
          selectChildren(
            executor,
            'app.self_care_measurement_details',
            details,
          ),
          selectChildren(executor, 'app.self_care_exercise_details', details),
          selectChildren(executor, 'app.self_care_item_alternatives', list),
          selectChildren(executor, 'app.self_care_medical_details', list),
          range
            ? selectOccurrences(executor, {
                actorUserId,
                itemIds,
                occurrenceRange: {
                  from: range.from,
                  to: horizon && horizon > range.to ? horizon : range.to,
                },
                scheduledOccurrencesBefore: dashboard?.from,
              })
            : [],
          range ? selectCompletions(executor, { actorUserId, itemIds }) : [],
          dashboard
            ? selectDailyStates(executor, {
                dailyStateRange: dashboard,
                userId,
              })
            : [],
          dashboard
            ? executor
                .selectFrom('app.self_care_settings')
                .selectAll()
                .where('user_id', '=', userId)
                .executeTakeFirst()
            : undefined,
          dashboard
            ? executor
                .selectFrom('app.self_care_minimum_items')
                .selectAll()
                .where('user_id', '=', userId)
                .execute()
            : [],
        ])
        return {
          alternatives: alternatives.map(mapAlternativeRow),
          appointmentDetails: appointments.map(mapAppointmentRow),
          completions: completions.map(mapCompletionRow),
          courseDetails: courses.map(mapCourseRow),
          dailyStates: dailyStates.map(mapDailyStateRow),
          exerciseDetails: exercises.map(mapExerciseRow),
          items: itemRows.map(mapItemRow),
          measurementDetails: measurements.map(mapMeasurementRow),
          medicalDetails: medical.map(mapMedicalRow),
          minimumItems: minimum.map(mapMinimumRow),
          occurrences: occurrences.map(mapOccurrenceRow),
          procedureDetails: procedures.map(mapProcedureRow),
          scheduleRules: rules.map(mapRuleRow),
          settings: settings && mapSettingsRow(settings),
          steps: steps.map(mapStepRow),
          userId,
        }
      },
      context.actorUserId,
    )
  }

  async loadOccurrencesReadModel(
    context: SelfCareReadContext,
    from: string,
    to: string,
  ): Promise<SelfCareOccurrencesReadModel> {
    const rows = await withOptionalRls(
      this.db,
      context.auth,
      async (executor) => {
        const root = await this.selectReadModelRootRows(executor, context)
        const occurrenceRows = await selectOccurrences(executor, {
          actorUserId: context.actorUserId ?? null,
          itemIds: root.itemIds,
          occurrenceRange: { from, to },
        })

        return { occurrenceRows }
      },
      context.actorUserId,
    )

    return {
      occurrences: rows.occurrenceRows.map((row) => mapOccurrenceRow(row)),
    }
  }

  async loadHistoryReadModel(
    context: SelfCareReadContext,
    from: string,
    to: string,
  ): Promise<SelfCareHistoryReadModel> {
    const rows = await withOptionalRls(
      this.db,
      context.auth,
      async (executor) => {
        const root = await this.selectReadModelRootRows(executor, context)
        const [completionRows, procedureRows, appointmentRows] =
          await Promise.all([
            selectCompletions(executor, {
              actorUserId: context.actorUserId ?? null,
              completionRange: { from, to },
              plannerTimeZone: context.clientTimeZone,
              itemIds: root.itemIds,
            }),
            selectChildren(
              executor,
              'app.self_care_procedure_details',
              root.itemIds,
            ),
            selectChildren(
              executor,
              'app.self_care_appointment_details',
              root.itemIds,
            ),
          ])
        const stepCompletionRows = await selectStepCompletions(
          executor,
          completionRows.map((row) => row.id),
        )

        return {
          ...root,
          appointmentRows,
          completionRows,
          procedureRows,
          stepCompletionRows,
        }
      },
      context.actorUserId,
    )

    return {
      appointmentDetails: rows.appointmentRows.map((row) =>
        mapAppointmentRow(row),
      ),
      completions: rows.completionRows.map((row) => mapCompletionRow(row)),
      items: rows.itemRows.map((row) => mapItemRow(row)),
      procedureDetails: rows.procedureRows.map((row) => mapProcedureRow(row)),
      stepCompletions: rows.stepCompletionRows.map((row) =>
        mapStepCompletionRow(row),
      ),
    }
  }

  async loadAnalyticsReadModel(
    context: SelfCareReadContext,
    from: string,
    to: string,
  ): Promise<SelfCareAnalyticsReadModel> {
    // Goal progress describes its whole day/week/month, even when the requested
    // analytics interval is shorter. Shared analytics still filters ordinary
    // completion metrics to from/to after loading this bounded superset.
    const goalPeriods = [
      getFlexibleGoalPeriod(to, 'week'),
      getFlexibleGoalPeriod(to, 'month'),
    ]
    const completionRange = {
      from: [
        from,
        ...goalPeriods.map((period) => period.periodStart),
      ].sort()[0]!,
      to: [to, ...goalPeriods.map((period) => period.periodEnd)].sort().at(-1)!,
    }
    const rows = await withOptionalRls(
      this.db,
      context.auth,
      async (executor) => {
        const root = await this.selectReadModelRootRows(executor, context)
        const [
          ruleRows,
          occurrenceRows,
          completionRows,
          stepRows,
          procedureRows,
          appointmentRows,
          measurementRows,
          exerciseRows,
          courseRows,
          dailyStateRows,
        ] = await Promise.all([
          selectChildren(
            executor,
            'app.self_care_schedule_rules',
            root.itemIds,
          ),
          selectOccurrences(executor, {
            actorUserId: context.actorUserId ?? null,
            itemIds: root.itemIds,
            occurrenceRange: { from, to: addDays(to, 45) },
          }),
          selectCompletions(executor, {
            actorUserId: context.actorUserId ?? null,
            completionRange,
            plannerTimeZone: context.clientTimeZone,
            itemIds: root.itemIds,
          }),
          selectChildren(executor, 'app.self_care_ritual_steps', root.itemIds),
          selectChildren(
            executor,
            'app.self_care_procedure_details',
            root.itemIds,
          ),
          selectChildren(
            executor,
            'app.self_care_appointment_details',
            root.itemIds,
          ),
          selectChildren(
            executor,
            'app.self_care_measurement_details',
            root.itemIds,
          ),
          selectChildren(
            executor,
            'app.self_care_exercise_details',
            root.itemIds,
          ),
          selectChildren(
            executor,
            'app.self_care_course_details',
            root.itemIds,
          ),
          selectDailyStates(executor, {
            dailyStateRange: { from, to },
            userId: root.userId,
          }),
        ])

        return {
          ...root,
          appointmentRows,
          completionRows,
          courseRows,
          dailyStateRows,
          exerciseRows,
          measurementRows,
          occurrenceRows,
          procedureRows,
          ruleRows,
          stepRows,
        }
      },
      context.actorUserId,
    )

    return {
      appointmentDetails: rows.appointmentRows.map((row) =>
        mapAppointmentRow(row),
      ),
      completions: rows.completionRows.map((row) => mapCompletionRow(row)),
      courseDetails: rows.courseRows.map((row) => mapCourseRow(row)),
      dailyStates: rows.dailyStateRows.map((row) => mapDailyStateRow(row)),
      exerciseDetails: rows.exerciseRows.map((row) => mapExerciseRow(row)),
      items: rows.itemRows.map((row) => mapItemRow(row)),
      measurementDetails: rows.measurementRows.map((row) =>
        mapMeasurementRow(row),
      ),
      occurrences: rows.occurrenceRows.map((row) => mapOccurrenceRow(row)),
      procedureDetails: rows.procedureRows.map((row) => mapProcedureRow(row)),
      scheduleRules: rows.ruleRows.map((row) => mapRuleRow(row)),
      steps: rows.stepRows.map((row) => mapStepRow(row)),
    }
  }

  private async selectReadModelRootRows(
    executor: DatabaseExecutor,
    context: SelfCareReadContext,
  ) {
    const itemQuery = executor
      .selectFrom('app.self_care_items')
      .selectAll()
      .where('workspace_id', '=', context.workspaceId)
      .where('deleted_at', 'is', null)
    const itemRows = context.actorUserId
      ? await itemQuery.where('user_id', '=', context.actorUserId).execute()
      : await itemQuery.execute()

    return {
      itemIds: itemRows.map((item) => item.id),
      itemRows,
      userId:
        context.actorUserId ?? itemRows[0]?.user_id ?? EMPTY_SELF_CARE_USER_ID,
    }
  }
}
