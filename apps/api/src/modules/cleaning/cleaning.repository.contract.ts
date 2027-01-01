import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import {
  addDateDays,
  cleaningSeedInputSchema,
  cleaningTaskActionInputSchema,
  cleaningTaskUpdateInputSchema,
  cleaningZoneUpdateInputSchema,
  generateUuidV7,
  newCleaningTaskInputSchema,
  newCleaningZoneInputSchema,
} from '@planner/contracts'

import type { CleaningWriteContext } from './cleaning.model.js'
import type { CleaningRepository } from './cleaning.repository.js'

export interface CleaningRepositoryContractHarness {
  cleanup: () => Promise<void>
  context: CleaningWriteContext
  repository: CleaningRepository
}

export function defineCleaningRepositoryContractSuite(input: {
  createHarness: () => Promise<CleaningRepositoryContractHarness>
  name: string
}): void {
  void describe(input.name, () => {
    void test('reconciles changed recurrence and preserves a manual postponement', async () => {
      const harness = await input.createHarness()
      try {
        const task = await harness.repository.createTask({
          context: harness.context,
          input: newCleaningTaskInputSchema.parse({
            title: 'Annual cleaning',
            scope: 'general',
            frequencyType: 'monthly',
            frequencyInterval: 12,
          }),
        })
        const completed = await harness.repository.recordTaskAction({
          context: harness.context,
          taskId: task.id,
          action: 'completed',
          input: cleaningTaskActionInputSchema.parse({
            date: '2026-09-22',
            occurredAt: '2026-09-22T10:00:00Z',
          }),
        })
        await harness.repository.updateTask({
          context: harness.context,
          taskId: task.id,
          input: cleaningTaskUpdateInputSchema.parse({
            frequencyType: 'custom',
            frequencyInterval: 1,
            customIntervalDays: 1,
          }),
        })
        let state = (
          await harness.repository.listByWorkspace(harness.context)
        ).states.find((item) => item.taskId === task.id)!
        assert.equal(state.nextDueAt, '2026-09-23')
        assert.equal(state.version, completed.state.version + 1)
        const tomorrow = await harness.repository.getToday({
          context: harness.context,
          date: '2026-09-23',
        })
        assert.ok(
          tomorrow.generalItems.some((item) => item.task.id === task.id),
        )
        await harness.repository.updateTask({
          context: harness.context,
          taskId: task.id,
          input: cleaningTaskUpdateInputSchema.parse({ title: 'Renamed' }),
        })
        assert.deepEqual(
          (
            await harness.repository.listByWorkspace(harness.context)
          ).states.find((item) => item.taskId === task.id),
          state,
        )
        await harness.repository.recordTaskAction({
          context: harness.context,
          taskId: task.id,
          action: 'postponed',
          input: cleaningTaskActionInputSchema.parse({
            date: '2026-09-23',
            targetDate: '2026-10-12',
            occurredAt: '2026-09-23T10:00:00Z',
          }),
        })
        await harness.repository.updateTask({
          context: harness.context,
          taskId: task.id,
          input: cleaningTaskUpdateInputSchema.parse({
            frequencyType: 'weekly',
            frequencyInterval: 2,
          }),
        })
        state = (
          await harness.repository.listByWorkspace(harness.context)
        ).states.find((item) => item.taskId === task.id)!
        assert.equal(state.nextDueAt, '2026-10-12')
        await harness.repository.recordTaskAction({
          context: harness.context,
          taskId: task.id,
          action: 'skipped',
          input: cleaningTaskActionInputSchema.parse({
            date: '2026-10-12',
            occurredAt: '2026-10-12T10:00:00Z',
          }),
        })
        await harness.repository.updateTask({
          context: harness.context,
          taskId: task.id,
          input: cleaningTaskUpdateInputSchema.parse({ frequencyInterval: 1 }),
        })
        state = (
          await harness.repository.listByWorkspace(harness.context)
        ).states.find((item) => item.taskId === task.id)!
        assert.equal(state.nextDueAt, '2026-10-19')
      } finally {
        await harness.cleanup()
      }
    })

    void test('reconciles zone weekdays while retaining explicit task postponements', async () => {
      const harness = await input.createHarness()
      try {
        const zone = await harness.repository.createZone({
          context: harness.context,
          input: newCleaningZoneInputSchema.parse({
            title: 'Tuesday',
            dayOfWeek: 2,
          }),
        })
        const tasks: Awaited<ReturnType<CleaningRepository['createTask']>>[] =
          []
        for (const title of ['Daily cleaning', 'Postponed cleaning']) {
          tasks.push(
            await harness.repository.createTask({
              context: harness.context,
              input: newCleaningTaskInputSchema.parse({
                title,
                zoneId: zone.id,
                frequencyType: 'custom',
                frequencyInterval: 1,
                customIntervalDays: 1,
              }),
            }),
          )
        }
        await harness.repository.recordTaskAction({
          context: harness.context,
          taskId: tasks[0]!.id,
          action: 'completed',
          input: cleaningTaskActionInputSchema.parse({ date: '2026-09-22' }),
        })
        await harness.repository.recordTaskAction({
          context: harness.context,
          taskId: tasks[1]!.id,
          action: 'postponed',
          input: cleaningTaskActionInputSchema.parse({
            date: '2026-09-22',
            targetDate: '2026-10-12',
          }),
        })
        await harness.repository.updateZone({
          context: harness.context,
          zoneId: zone.id,
          input: cleaningZoneUpdateInputSchema.parse({ dayOfWeek: 3 }),
        })
        const plan = await harness.repository.listByWorkspace(harness.context)
        assert.equal(
          plan.states.find((item) => item.taskId === tasks[0]!.id)?.nextDueAt,
          '2026-09-23',
        )
        assert.equal(
          plan.states.find((item) => item.taskId === tasks[1]!.id)?.nextDueAt,
          '2026-10-12',
        )
      } finally {
        await harness.cleanup()
      }
    })

    void test('includes the latest action of rare tasks beyond the recent history window', async () => {
      const harness = await input.createHarness()
      try {
        const rare = await harness.repository.createTask({
          context: harness.context,
          input: newCleaningTaskInputSchema.parse({
            title: 'Rare task',
            scope: 'general',
            frequencyType: 'monthly',
            frequencyInterval: 12,
          }),
        })
        const frequent = await harness.repository.createTask({
          context: harness.context,
          input: newCleaningTaskInputSchema.parse({
            title: 'Frequent task',
            scope: 'general',
            frequencyType: 'custom',
            frequencyInterval: 1,
          }),
        })
        await harness.repository.recordTaskAction({
          context: harness.context,
          taskId: rare.id,
          action: 'completed',
          input: cleaningTaskActionInputSchema.parse({ date: '2025-01-01' }),
        })
        for (let index = 0; index < 241; index += 1) {
          await harness.repository.recordTaskAction({
            context: harness.context,
            taskId: frequent.id,
            action: 'completed',
            input: cleaningTaskActionInputSchema.parse({
              date: addDateDays('2025-02-01', index),
            }),
          })
        }
        const plan = await harness.repository.listByWorkspace(harness.context)
        assert.ok(
          plan.history.some(
            (item) => item.taskId === rare.id && item.date === '2025-01-01',
          ),
        )
      } finally {
        await harness.cleanup()
      }
    })

    void test('keeps cleaning zone and task lifecycle consistent', async () => {
      const harness = await input.createHarness()

      try {
        const kitchenZone = await harness.repository.createZone({
          context: harness.context,
          input: newCleaningZoneInputSchema.parse({
            dayOfWeek: 1,
            description: '  Main room  ',
            id: generateUuidV7(),
            title: '  Kitchen  ',
          }),
        })
        const duplicateKitchenZone = await harness.repository.createZone({
          context: harness.context,
          input: newCleaningZoneInputSchema.parse({
            dayOfWeek: 1,
            description: 'Main room',
            id: kitchenZone.id,
            title: 'Kitchen',
          }),
        })
        const bathroomZone = await harness.repository.createZone({
          context: harness.context,
          input: newCleaningZoneInputSchema.parse({
            dayOfWeek: 2,
            sortOrder: 0,
            title: 'Bathroom',
          }),
        })

        assert.equal(duplicateKitchenZone.id, kitchenZone.id)
        assert.equal(duplicateKitchenZone.title, 'Kitchen')
        assert.equal(kitchenZone.dayOfWeek, 1)
        assert.equal(kitchenZone.description, 'Main room')
        assert.equal(kitchenZone.isActive, true)
        assert.equal(kitchenZone.sortOrder, 0)
        assert.equal(kitchenZone.version, 1)
        assert.equal(kitchenZone.workspaceId, harness.context.workspaceId)
        const dayTaken = (error: unknown) =>
          hasHttpErrorCode(error, 'cleaning_zone_day_conflict')
        await assert.rejects(
          async () =>
            harness.repository.createZone({
              context: harness.context,
              input: newCleaningZoneInputSchema.parse({
                title: 'Hall',
                dayOfWeek: 2,
              }),
            }),
          dayTaken,
        )
        await assert.rejects(
          async () =>
            harness.repository.updateZone({
              context: harness.context,
              zoneId: kitchenZone.id,
              input: cleaningZoneUpdateInputSchema.parse({
                dayOfWeek: 2,
                expectedVersion: kitchenZone.version,
              }),
            }),
          dayTaken,
        )

        const updatedKitchenZone = await harness.repository.updateZone({
          context: harness.context,
          input: cleaningZoneUpdateInputSchema.parse({
            description: '  Food prep  ',
            expectedVersion: kitchenZone.version,
            title: '  Pantry  ',
          }),
          zoneId: kitchenZone.id,
        })

        assert.equal(updatedKitchenZone.description, 'Food prep')
        assert.equal(updatedKitchenZone.title, 'Pantry')
        assert.equal(updatedKitchenZone.version, kitchenZone.version + 1)

        await assert.rejects(
          async () => {
            await harness.repository.updateZone({
              context: harness.context,
              input: cleaningZoneUpdateInputSchema.parse({
                expectedVersion: kitchenZone.version,
                title: 'Stale pantry',
              }),
              zoneId: kitchenZone.id,
            })
          },
          (error: unknown) =>
            hasHttpErrorCode(error, 'cleaning_zone_version_conflict'),
        )

        const task = await harness.repository.createTask({
          context: harness.context,
          input: newCleaningTaskInputSchema.parse({
            customIntervalDays: null,
            estimatedMinutes: 30,
            frequencyInterval: 3,
            frequencyType: 'custom',
            id: generateUuidV7(),
            isSeasonal: true,
            priority: 'high',
            seasonMonths: [12, 1, 12],
            tags: ['  weekly ', 'weekly', 'deep'],
            title: '  Clean fridge  ',
            zoneId: updatedKitchenZone.id,
          }),
        })
        const duplicateTask = await harness.repository.createTask({
          context: harness.context,
          input: newCleaningTaskInputSchema.parse({
            customIntervalDays: null,
            estimatedMinutes: 30,
            frequencyInterval: 3,
            frequencyType: 'custom',
            id: task.id,
            isSeasonal: true,
            priority: 'high',
            seasonMonths: [12, 1, 12],
            tags: ['weekly', 'deep'],
            title: 'Clean fridge',
            zoneId: updatedKitchenZone.id,
          }),
        })

        assert.equal(duplicateTask.id, task.id)
        assert.equal(duplicateTask.title, 'Clean fridge')
        assert.equal(task.customIntervalDays, 3)
        assert.equal(task.estimatedMinutes, 30)
        assert.equal(task.frequencyInterval, 3)
        assert.equal(task.frequencyType, 'custom')
        assert.equal(task.priority, 'high')
        assert.equal(task.scope, 'zone')
        assert.deepEqual(task.seasonMonths, [1, 12])
        assert.deepEqual(task.tags, ['weekly', 'deep'])
        assert.equal(task.title, 'Clean fridge')
        assert.equal(task.version, 1)

        const updatedTask = await harness.repository.updateTask({
          context: harness.context,
          input: cleaningTaskUpdateInputSchema.parse({
            expectedVersion: task.version,
            frequencyType: 'weekly',
            priority: 'normal',
            title: '  Wipe fridge  ',
            zoneId: bathroomZone.id,
          }),
          taskId: task.id,
        })

        assert.equal(updatedTask.customIntervalDays, null)
        assert.equal(updatedTask.frequencyType, 'weekly')
        assert.equal(updatedTask.priority, 'normal')
        assert.equal(updatedTask.title, 'Wipe fridge')
        assert.equal(updatedTask.version, task.version + 1)
        assert.equal(updatedTask.zoneId, bathroomZone.id)

        await assert.rejects(
          async () => {
            await harness.repository.updateTask({
              context: harness.context,
              input: cleaningTaskUpdateInputSchema.parse({
                expectedVersion: task.version,
                title: 'Stale task',
              }),
              taskId: task.id,
            })
          },
          (error: unknown) =>
            hasHttpErrorCode(error, 'cleaning_task_version_conflict'),
        )

        const list = await harness.repository.listByWorkspace(harness.context)

        assert.deepEqual(
          list.zones.map((zone) => zone.id).sort(),
          [kitchenZone.id, bathroomZone.id].sort(),
        )
        assert.deepEqual(
          list.tasks.map((candidate) => candidate.id),
          [updatedTask.id],
        )

        await harness.repository.removeTask({
          context: harness.context,
          taskId: task.id,
        })
        assert.deepEqual(
          (await harness.repository.listByWorkspace(harness.context)).tasks.map(
            (candidate) => candidate.id,
          ),
          [],
        )

        const taskRemovedWithZone = await harness.repository.createTask({
          context: harness.context,
          input: newCleaningTaskInputSchema.parse({
            title: 'Remove with zone',
            zoneId: bathroomZone.id,
          }),
        })

        await harness.repository.removeZone({
          context: harness.context,
          zoneId: bathroomZone.id,
        })

        const listAfterZoneRemoval = await harness.repository.listByWorkspace(
          harness.context,
        )

        assert.equal(
          listAfterZoneRemoval.zones.some(
            (zone) => zone.id === bathroomZone.id,
          ),
          false,
        )
        assert.equal(
          listAfterZoneRemoval.tasks.some(
            (candidate) => candidate.id === taskRemovedWithZone.id,
          ),
          false,
        )

        await assert.rejects(
          async () => {
            await harness.repository.createTask({
              context: harness.context,
              input: newCleaningTaskInputSchema.parse({
                title: 'Missing zone task',
                zoneId: bathroomZone.id,
              }),
            })
          },
          (error: unknown) =>
            hasHttpErrorCode(error, 'cleaning_zone_not_found'),
        )
      } finally {
        await harness.cleanup()
      }
    })

    void test('supports general cleaning tasks without zones', async () => {
      const harness = await input.createHarness()

      try {
        assert.throws(() => {
          newCleaningTaskInputSchema.parse({
            scope: 'zone',
            title: 'Missing zone',
          })
        })
        assert.throws(() => {
          newCleaningTaskInputSchema.parse({
            scope: 'general',
            title: 'General with zone',
            zoneId: generateUuidV7(),
          })
        })

        const zone = await harness.repository.createZone({
          context: harness.context,
          input: newCleaningZoneInputSchema.parse({
            dayOfWeek: 1,
            title: 'Kitchen',
          }),
        })
        const zoneTask = await harness.repository.createTask({
          context: harness.context,
          input: newCleaningTaskInputSchema.parse({
            title: 'Wipe sink',
            zoneId: zone.id,
          }),
        })
        const generalTask = await harness.repository.createTask({
          context: harness.context,
          input: newCleaningTaskInputSchema.parse({
            estimatedMinutes: 40,
            frequencyInterval: 2,
            priority: 'high',
            scope: 'general',
            title: 'Wash windows',
          }),
        })

        assert.equal(generalTask.scope, 'general')
        assert.equal(generalTask.zoneId, null)

        const list = await harness.repository.listByWorkspace(harness.context)

        assert.equal(
          list.tasks.some((candidate) => candidate.id === generalTask.id),
          true,
        )

        const today = await harness.repository.getToday({
          context: harness.context,
          date: '2026-05-25',
        })

        assert.equal(
          today.items.some((item) => item.task.id === generalTask.id),
          false,
        )
        assert.equal(today.items[0]?.task.id, zoneTask.id)
        assert.equal(today.generalItems[0]?.task.id, generalTask.id)
        assert.equal(today.generalItems[0]?.zone, null)
        assert.equal(today.summary.generalCount, 1)
        assert.equal(today.summary.dueCount, 2)
        assert.equal(
          today.urgentItems.some((item) => item.task.id === generalTask.id),
          true,
        )

        const postponedAction = await harness.repository.recordTaskAction({
          action: 'postponed',
          context: harness.context,
          input: cleaningTaskActionInputSchema.parse({
            date: '2026-05-25',
          }),
          taskId: generalTask.id,
        })

        assert.equal(postponedAction.historyItem.zoneId, null)
        assert.equal(postponedAction.historyItem.targetDate, '2026-05-26')
        assert.equal(postponedAction.state.nextDueAt, '2026-05-26')

        await harness.repository.recordTaskAction({
          action: 'postponed',
          context: harness.context,
          input: cleaningTaskActionInputSchema.parse({
            date: '2026-05-26',
          }),
          taskId: generalTask.id,
        })

        const accumulatedToday = await harness.repository.getToday({
          context: harness.context,
          date: '2026-05-27',
        })

        assert.equal(
          accumulatedToday.accumulatedItems.some(
            (item) => item.task.id === generalTask.id,
          ),
          true,
        )

        const completedAction = await harness.repository.recordTaskAction({
          action: 'completed',
          context: harness.context,
          input: cleaningTaskActionInputSchema.parse({
            date: '2026-05-27',
          }),
          taskId: generalTask.id,
        })

        assert.equal(completedAction.state.nextDueAt, '2026-06-10')
        assert.equal(completedAction.state.postponeCount, 0)

        await harness.repository.removeZone({
          context: harness.context,
          zoneId: zone.id,
        })

        const listAfterZoneRemoval = await harness.repository.listByWorkspace(
          harness.context,
        )

        assert.equal(
          listAfterZoneRemoval.tasks.some(
            (candidate) => candidate.id === generalTask.id,
          ),
          true,
        )
        assert.equal(
          listAfterZoneRemoval.tasks.some(
            (candidate) => candidate.id === zoneTask.id,
          ),
          false,
        )
      } finally {
        await harness.cleanup()
      }
    })

    void test('keeps cleaning task actions, states, history, and today projections consistent', async () => {
      const harness = await input.createHarness()

      try {
        const zone = await harness.repository.createZone({
          context: harness.context,
          input: newCleaningZoneInputSchema.parse({
            dayOfWeek: 1,
            title: 'Kitchen',
          }),
        })
        const task = await harness.repository.createTask({
          context: harness.context,
          input: newCleaningTaskInputSchema.parse({
            energy: 'low',
            estimatedMinutes: 10,
            priority: 'high',
            title: 'Wash floor',
            zoneId: zone.id,
          }),
        })
        const initialToday = await harness.repository.getToday({
          context: harness.context,
          date: '2026-05-25',
        })

        assert.equal(initialToday.summary.dueCount, 1)
        assert.equal(initialToday.quickItems[0]?.task.id, task.id)
        assert.equal(initialToday.urgentItems[0]?.task.id, task.id)

        await harness.repository.recordTaskAction({
          action: 'postponed',
          context: harness.context,
          input: cleaningTaskActionInputSchema.parse({
            date: '2026-05-11',
          }),
          taskId: task.id,
        })
        await harness.repository.recordTaskAction({
          action: 'postponed',
          context: harness.context,
          input: cleaningTaskActionInputSchema.parse({
            date: '2026-05-18',
          }),
          taskId: task.id,
        })

        const postponedToday = await harness.repository.getToday({
          context: harness.context,
          date: '2026-05-25',
        })

        assert.equal(postponedToday.urgentItems[0]?.task.id, task.id)
        assert.equal(postponedToday.urgentItems[0]?.state.postponeCount, 2)

        const completedAction = await harness.repository.recordTaskAction({
          action: 'completed',
          context: harness.context,
          input: cleaningTaskActionInputSchema.parse({
            date: '2026-05-25',
            note: '  done  ',
          }),
          taskId: task.id,
        })

        assert.equal(completedAction.historyItem.action, 'completed')
        assert.equal(completedAction.historyItem.note, 'done')
        assert.equal(completedAction.state.nextDueAt, '2026-06-01')
        assert.equal(completedAction.state.postponeCount, 0)

        const duplicateCompletion = await harness.repository.recordTaskAction({
          action: 'completed',
          context: harness.context,
          input: cleaningTaskActionInputSchema.parse({
            date: '2026-05-25',
          }),
          taskId: task.id,
        })

        assert.equal(
          duplicateCompletion.historyItem.id,
          completedAction.historyItem.id,
        )

        const sameDayAfterCompletion = await harness.repository.getToday({
          context: harness.context,
          date: '2026-05-25',
        })

        assert.equal(
          sameDayAfterCompletion.items.some((item) => item.task.id === task.id),
          false,
        )
        assert.equal(sameDayAfterCompletion.summary.completedTodayCount, 1)

        const listAfterCompletion = await harness.repository.listByWorkspace(
          harness.context,
        )

        assert.equal(
          listAfterCompletion.history.filter(
            (item) =>
              item.taskId === task.id &&
              item.action === 'completed' &&
              item.date === '2026-05-25',
          ).length,
          1,
        )

        const skippedTask = await harness.repository.createTask({
          context: harness.context,
          input: newCleaningTaskInputSchema.parse({
            title: 'Skip me',
            zoneId: zone.id,
          }),
        })
        const skippedAction = await harness.repository.recordTaskAction({
          action: 'skipped',
          context: harness.context,
          input: cleaningTaskActionInputSchema.parse({
            date: '2026-05-25',
          }),
          taskId: skippedTask.id,
        })

        assert.equal(skippedAction.historyItem.action, 'skipped')
        assert.equal(skippedAction.state.nextDueAt, '2026-06-01')
        assert.ok(skippedAction.state.lastSkippedAt)
      } finally {
        await harness.cleanup()
      }
    })

    void test('aligns a completed zone task recurrence with the zone weekday', async () => {
      const harness = await input.createHarness()

      try {
        const zone = await harness.repository.createZone({
          context: harness.context,
          input: newCleaningZoneInputSchema.parse({
            dayOfWeek: 1,
            title: 'Monday zone',
          }),
        })
        const task = await harness.repository.createTask({
          context: harness.context,
          input: newCleaningTaskInputSchema.parse({
            frequencyInterval: 1,
            frequencyType: 'weekly',
            title: 'Weekly zone task',
            zoneId: zone.id,
          }),
        })

        const completedAction = await harness.repository.recordTaskAction({
          action: 'completed',
          context: harness.context,
          input: cleaningTaskActionInputSchema.parse({
            date: '2026-09-02',
          }),
          taskId: task.id,
        })

        assert.equal(completedAction.state.nextDueAt, '2026-09-14')
      } finally {
        await harness.cleanup()
      }
    })

    void test('rejects stale concurrent actions but permits a later fresh action of another type', async () => {
      const harness = await input.createHarness()

      try {
        const zone = await harness.repository.createZone({
          context: harness.context,
          input: newCleaningZoneInputSchema.parse({
            dayOfWeek: 1,
            title: 'Concurrency zone',
          }),
        })
        const task = await harness.repository.createTask({
          context: harness.context,
          input: newCleaningTaskInputSchema.parse({
            title: 'Concurrency task',
            zoneId: zone.id,
          }),
        })
        const actionInput = cleaningTaskActionInputSchema.parse({
          date: '2026-05-25',
          expectedStateVersion: 1,
          expectedTaskVersion: task.version,
          occurredAt: '2026-05-25T08:00:00.000Z',
        })
        const concurrent = await Promise.allSettled([
          harness.repository.recordTaskAction({
            action: 'completed',
            context: harness.context,
            input: actionInput,
            taskId: task.id,
          }),
          harness.repository.recordTaskAction({
            action: 'skipped',
            context: harness.context,
            input: actionInput,
            taskId: task.id,
          }),
        ])

        assert.equal(
          concurrent.filter((result) => result.status === 'fulfilled').length,
          1,
        )
        assert.equal(
          concurrent.filter(
            (result) =>
              result.status === 'rejected' &&
              hasHttpErrorCode(
                result.reason,
                'cleaning_task_state_version_conflict',
              ),
          ).length,
          1,
        )

        const first = concurrent.find((result) => result.status === 'fulfilled')
        assert.ok(first && first.status === 'fulfilled')
        const nextAction =
          first.value.historyItem.action === 'completed'
            ? ('skipped' as const)
            : ('completed' as const)
        const fresh = await harness.repository.recordTaskAction({
          action: nextAction,
          context: harness.context,
          input: cleaningTaskActionInputSchema.parse({
            date: '2026-05-25',
            expectedStateVersion: first.value.state.version,
            expectedTaskVersion: task.version,
            occurredAt: '2026-05-25T09:00:00.000Z',
          }),
          taskId: task.id,
        })

        assert.equal(fresh.historyItem.action, nextAction)
        assert.equal(fresh.state.version, first.value.state.version + 1)
      } finally {
        await harness.cleanup()
      }
    })

    void test('treats stable create ids as idempotent only for the same payload', async () => {
      const harness = await input.createHarness()

      try {
        const id = generateUuidV7()
        const firstInput = newCleaningZoneInputSchema.parse({
          dayOfWeek: 2,
          id,
          sortOrder: -5,
          title: 'Stable zone',
        })
        const first = await harness.repository.createZone({
          context: harness.context,
          input: firstInput,
        })
        const replay = await harness.repository.createZone({
          context: harness.context,
          input: firstInput,
        })

        assert.equal(replay.id, first.id)
        const next = await harness.repository.createZone({
          context: harness.context,
          input: newCleaningZoneInputSchema.parse({
            dayOfWeek: 3,
            title: 'Next',
          }),
          onInserted: (activeZoneCount) => assert.equal(activeZoneCount, 2),
        })
        assert.equal(next.sortOrder, -4)
        let inserted = 0
        const command = {
          context: harness.context,
          input: newCleaningTaskInputSchema.parse({
            id: generateUuidV7(),
            zoneId: first.id,
            title: 'Стол',
          }),
          onInserted: () => {
            inserted++
          },
          operation: {
            fingerprint: 'a'.repeat(64),
            id: generateUuidV7(),
            type: 'task.create',
          },
        }
        await harness.repository.createTask(command)
        await harness.repository.createTask(command)
        await harness.repository.createTask({
          ...command,
          operation: undefined,
        })
        assert.equal(inserted, 1)
        await assert.rejects(
          harness.repository.createZone({
            context: harness.context,
            input: newCleaningZoneInputSchema.parse({
              dayOfWeek: 3,
              id,
              title: 'Different zone',
            }),
          }),
          (error: unknown) =>
            hasHttpErrorCode(error, 'cleaning_zone_create_conflict'),
        )
      } finally {
        await harness.cleanup()
      }
    })

    void test('replays an operation receipt and rejects operation id reuse', async () => {
      const harness = await input.createHarness()

      try {
        const operationId = generateUuidV7()
        const zoneId = generateUuidV7()
        const zoneInput = newCleaningZoneInputSchema.parse({
          dayOfWeek: 3,
          id: zoneId,
          title: 'Operation zone',
        })
        const operation = {
          fingerprint: 'a'.repeat(64),
          id: operationId,
          type: 'zone.create',
        }
        let inserted = 0
        const command = {
          context: harness.context,
          input: zoneInput,
          operation,
          onInserted: () => {
            inserted++
          },
        }
        const first = await harness.repository.createZone(command)
        const replay = await harness.repository.createZone(command)
        await harness.repository.createZone({
          ...command,
          operation: undefined,
        })

        assert.deepEqual(replay, first)
        assert.equal(inserted, 1)
        await assert.rejects(
          harness.repository.createZone({
            context: harness.context,
            input: zoneInput,
            operation: {
              ...operation,
              fingerprint: 'b'.repeat(64),
            },
          }),
          (error: unknown) =>
            hasHttpErrorCode(error, 'cleaning_operation_conflict'),
        )
      } finally {
        await harness.cleanup()
      }
    })

    void test('seeds starter data atomically with stable client ids', async () => {
      const harness = await input.createHarness()

      try {
        await harness.repository.createZone({
          context: harness.context,
          input: newCleaningZoneInputSchema.parse({
            dayOfWeek: 1,
            title: 'Existing Monday',
          }),
        })
        const transientZoneId = generateUuidV7()
        const conflictingSeed = cleaningSeedInputSchema.parse({
          zones: [
            {
              tasks: [],
              zone: {
                dayOfWeek: 2,
                id: transientZoneId,
                title: 'Tuesday',
              },
            },
            {
              tasks: [],
              zone: {
                dayOfWeek: 1,
                id: generateUuidV7(),
                title: 'Conflicting Monday',
              },
            },
          ],
        })

        await assert.rejects(
          harness.repository.seed({
            context: harness.context,
            input: conflictingSeed,
          }),
          (error: unknown) =>
            hasHttpErrorCode(error, 'cleaning_seed_day_conflict'),
        )
        assert.equal(
          (
            await harness.repository.listByWorkspace(harness.context)
          ).zones.some((zone) => zone.id === transientZoneId),
          false,
        )

        const zoneId = generateUuidV7()
        const taskId = generateUuidV7()
        const seeded = await harness.repository.seed({
          context: harness.context,
          input: cleaningSeedInputSchema.parse({
            zones: [
              {
                tasks: [
                  {
                    id: taskId,
                    title: 'Seed task',
                    zoneId,
                  },
                ],
                zone: {
                  dayOfWeek: 2,
                  id: zoneId,
                  title: 'Seed zone',
                },
              },
            ],
          }),
        })

        assert.equal(
          seeded.zones.some((zone) => zone.id === zoneId),
          true,
        )
        assert.equal(
          seeded.tasks.some((task) => task.id === taskId),
          true,
        )
      } finally {
        await harness.cleanup()
      }
    })

    void test('две зоны нельзя одновременно перенести на один свободный день', async () => {
      const { repository, context, cleanup } = await input.createHarness()
      try {
        const zones = await Promise.all(
          [1, 2].map((dayOfWeek) =>
            repository.createZone({
              context,
              input: newCleaningZoneInputSchema.parse({
                title: 'Зона ' + dayOfWeek,
                dayOfWeek,
              }),
            }),
          ),
        )
        const moves = await Promise.allSettled(
          zones.map(async (zone) =>
            repository.updateZone({
              context,
              zoneId: zone.id,
              input: { dayOfWeek: 3, expectedVersion: zone.version },
            }),
          ),
        )
        const failed = moves.filter((move) => move.status === 'rejected')
        assert.equal(failed.length, 1)
        assert.ok(
          hasHttpErrorCode(failed[0]?.reason, 'cleaning_zone_day_conflict'),
        )
        const saved = await repository.listByWorkspace(context)
        assert.equal(
          saved.zones.filter((zone) => zone.dayOfWeek === 3).length,
          1,
        )
      } finally {
        await cleanup()
      }
    })

    void test('serializes concurrent seeds for the same workspace', async () => {
      const harness = await input.createHarness()

      try {
        const results = await Promise.allSettled(
          ['First seed', 'Second seed'].map((title) =>
            harness.repository.seed({
              context: harness.context,
              input: cleaningSeedInputSchema.parse({
                zones: [
                  {
                    tasks: [],
                    zone: {
                      dayOfWeek: 3,
                      id: generateUuidV7(),
                      title,
                    },
                  },
                ],
              }),
            }),
          ),
        )
        const fulfilled = results.filter(
          (result) => result.status === 'fulfilled',
        )
        const rejected = results.filter(
          (result): result is PromiseRejectedResult =>
            result.status === 'rejected',
        )

        assert.equal(fulfilled.length, 1)
        assert.equal(rejected.length, 1)
        assert.equal(
          hasHttpErrorCode(rejected[0]?.reason, 'cleaning_seed_day_conflict'),
          true,
        )
        assert.equal(
          (await harness.repository.listByWorkspace(harness.context)).zones
            .length,
          1,
        )
      } finally {
        await harness.cleanup()
      }
    })

    void test('guards offline zone deletion with the exact child version snapshot', async () => {
      const harness = await input.createHarness()

      try {
        const zone = await harness.repository.createZone({
          context: harness.context,
          input: newCleaningZoneInputSchema.parse({
            dayOfWeek: 4,
            title: 'Delete snapshot zone',
          }),
        })
        const task = await harness.repository.createTask({
          context: harness.context,
          input: newCleaningTaskInputSchema.parse({
            title: 'Child task',
            zoneId: zone.id,
          }),
        })
        await harness.repository.updateTask({
          context: harness.context,
          input: cleaningTaskUpdateInputSchema.parse({
            expectedVersion: task.version,
            title: 'Changed child task',
          }),
          taskId: task.id,
        })

        await assert.rejects(
          harness.repository.removeZone({
            context: harness.context,
            expectedTaskVersions: [{ taskId: task.id, version: task.version }],
            expectedVersion: zone.version,
            zoneId: zone.id,
          }),
          (error: unknown) =>
            hasHttpErrorCode(error, 'cleaning_zone_children_conflict'),
        )
        assert.equal(
          (
            await harness.repository.listByWorkspace(harness.context)
          ).zones.some((candidate) => candidate.id === zone.id),
          true,
        )
      } finally {
        await harness.cleanup()
      }
    })
  })
}

function hasHttpErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  )
}
