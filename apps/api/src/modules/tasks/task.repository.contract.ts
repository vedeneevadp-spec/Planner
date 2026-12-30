import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { describe, test } from 'node:test'

import {
  addDateDays,
  generateUuidV7,
  getDateKeyInTimeZone,
  getDayRangeUtc,
  type NewTaskInput,
  type TaskUpdateInput,
} from '@planner/contracts'

import type { StoredTaskRecord, TaskWriteContext } from './task.model.js'
import type { TaskRepository } from './task.repository.js'
import { TaskService } from './task.service.js'

export interface TaskRepositoryContractHarness {
  cleanup: () => Promise<void>
  secondMember: (
    groupRole?: 'group_admin' | 'member',
  ) => Promise<TaskWriteContext>
  removeMember: (userId: string) => Promise<void>
  // Persistent stores may contain occurrences created before taskOccurrence.
  removeOccurrenceLink?: (taskId: string) => Promise<void>
  personalContext: TaskWriteContext
  personalWorkspace: {
    id: string
    name: string
  }
  projectId: string
  repository: TaskRepository
  sharedContext: TaskWriteContext
  transferPersonalContext: TaskWriteContext
}

export function defineTaskRepositoryContractSuite(input: {
  createHarness: () => Promise<TaskRepositoryContractHarness>
  name: string
}): void {
  void describe(input.name, () => {
    void test('участник видит имя автора задачи владельца в списках, карточке и после смены статуса', async () => {
      const harness = await input.createHarness()
      try {
        const member = await harness.secondMember('member')
        const owner = harness.sharedContext
        const service = new TaskService(harness.repository)
        const task = await service.createTask(
          owner,
          createTaskInput({ assigneeUserId: member.actorUserId }),
        )
        const today = await service.getTaskReadModel(member, {
          activeLimit: 10,
          dateFrom: '2026-12-29',
          dateTo: '2026-12-30',
          historyLimit: 10,
          rangeLimit: 10,
        })
        const records = [
          today.items[0],
          (await service.listTasks(member))[0],
          (await service.listTaskPage(member)).items[0],
          await service.getTask(member, task.id),
          await service.setTaskStatus(
            member,
            task.id,
            'in_progress',
            task.version,
          ),
        ]
        for (const record of records) {
          assert.equal(record?.authorUserId, owner.actorUserId)
          assert.equal(record.authorDisplayName, owner.actorDisplayName)
          assert.equal(record.assigneeDisplayName, member.actorDisplayName)
        }
      } finally {
        await harness.cleanup()
      }
    })

    void test('после удаления исполнителя его имя скрыто при чтении без JWT и создании этапа', async () => {
      const harness = await input.createHarness()
      try {
        const member = await harness.secondMember('member')
        const owner = harness.sharedContext
        const service = new TaskService(harness.repository)
        const task = await service.createTask(
          owner,
          createTaskInput({ assigneeUserId: member.actorUserId }),
        )
        const reader = { auth: null, workspaceId: owner.workspaceId }
        assert.equal(
          (await service.getTask(reader, task.id)).assigneeDisplayName,
          member.actorDisplayName,
        )
        await harness.removeMember(member.actorUserId)
        assert.equal(
          (await service.getTask(reader, task.id)).assigneeDisplayName,
          null,
        )
        assert.equal(
          (await service.listTasks(reader))[0]?.assigneeDisplayName,
          null,
        )
        const stage = await service.createNextTaskStage(owner, task.id, {
          completeCurrent: false,
          expectedVersion: task.version,
          plannedDate: null,
        })
        assert.equal(stage.currentTask.assigneeDisplayName, null)
        assert.equal(stage.nextTask.assigneeDisplayName, null)
      } finally {
        await harness.cleanup()
      }
    })

    void test('после удаления исполнителя можно сохранить задачу, но нельзя назначить его заново', async () => {
      const harness = await input.createHarness()
      try {
        const { actorUserId: assigneeUserId } =
          await harness.secondMember('member')
        const owner = harness.sharedContext
        const service = new TaskService(harness.repository)
        const item = { id: generateUuidV7(), title: 'Чай', checked: false }
        const task = await service.createTask(
          owner,
          createTaskInput({
            assigneeUserId,
            checklist: [
              { id: generateUuidV7(), title: 'Список', items: [item] },
            ],
          }),
        )
        await harness.removeMember(assigneeUserId)

        assert.equal(
          (await service.getTask(owner, task.id)).assigneeDisplayName,
          null,
        )
        assert.equal(
          (await service.listTasks(owner))[0]?.assigneeDisplayName,
          null,
        )
        const moved = await service.setTaskSchedule(
          owner,
          task.id,
          {
            plannedDate: '2099-02-12',
            plannedStartTime: null,
            plannedEndTime: null,
          },
          task.version,
        )
        assert.equal(moved.assigneeDisplayName, null)
        const started = await service.setTaskStatus(
          owner,
          task.id,
          'in_progress',
          moved.version,
        )
        assert.equal(started.assigneeDisplayName, null)
        assert.equal(started.authorDisplayName, owner.actorDisplayName)
        const marked = await service.updateChecklist(owner, task.id, {
          expectedVersion: started.version,
          itemId: item.id,
          checked: true,
        })
        assert.equal(marked.assigneeDisplayName, null)
        assert.equal(marked.authorDisplayName, owner.actorDisplayName)
        assert.equal(marked.checklist?.[0]?.items[0]?.checked, true)
        const saved = await service.getTask(owner, task.id)
        assert.equal(saved.assigneeDisplayName, null)
        assert.deepEqual(saved.checklist, marked.checklist)
        const input = createTaskUpdateInput({
          assigneeUserId,
          expectedVersion: marked.version,
          title: 'Новое название',
        })
        const updated = await service.updateTask(owner, task.id, input)
        assert.equal(updated.title, input.title)
        assert.equal(updated.assigneeUserId, null)
        assert.equal(
          (await service.getTask(owner, task.id)).assigneeUserId,
          null,
        )
        await assert.rejects(
          service.updateTask(owner, task.id, {
            ...input,
            expectedVersion: updated.version,
          }),
          (error: unknown) =>
            hasHttpErrorCode(error, 'task_assignee_not_found'),
        )
      } finally {
        await harness.cleanup()
      }
    })

    void test('участник назначает задачу другому участнику только своей группы', async () => {
      const harness = await input.createHarness()
      try {
        const member = await harness.secondMember('member')
        const owner = harness.sharedContext
        const service = new TaskService(harness.repository)
        const assigneeUserId = owner.actorUserId
        const task = await service.createTask(
          member,
          createTaskInput({ assigneeUserId }),
        )
        assert.equal(task.assigneeDisplayName, owner.actorDisplayName)
        const updated = await service.updateTask(
          member,
          task.id,
          createTaskUpdateInput({
            assigneeUserId,
            expectedVersion: task.version,
            title: 'Проверить исполнителя',
          }),
        )
        assert.equal(updated.assigneeUserId, assigneeUserId)
        assert.equal(updated.assigneeDisplayName, owner.actorDisplayName)
        assert.equal(
          (await service.getTask(member, task.id)).assigneeDisplayName,
          owner.actorDisplayName,
        )
        assert.equal(
          (await service.listTasks(member))[0]?.assigneeDisplayName,
          owner.actorDisplayName,
        )
        assert.equal(
          (await service.getTask(owner, task.id)).assigneeUserId,
          assigneeUserId,
        )
        await assert.rejects(
          async () =>
            service.createTask(
              member,
              createTaskInput({ assigneeUserId: randomUUID() }),
            ),
          (error: unknown) =>
            hasHttpErrorCode(error, 'task_assignee_not_found'),
        )
      } finally {
        await harness.cleanup()
      }
    })

    void test('принимает только собственный повтор отметки или смены статуса в точной версии', async () => {
      const harness = await input.createHarness()
      const { repository, personalContext: context } = harness
      const service = new TaskService(repository)
      const conflict = (error: unknown) =>
        hasHttpErrorCode(error, 'task_version_conflict')
      const item = { id: generateUuidV7(), title: 'Газ', checked: false }
      try {
        const task = await service.createTask(
          context,
          createTaskInput({
            checklist: [{ id: generateUuidV7(), title: 'Дом', items: [item] }],
          }),
        )
        const mark = {
          itemId: item.id,
          checked: true,
          expectedVersion: task.version,
          mutationId: generateUuidV7(),
        }
        const marked = await service.updateChecklist(context, task.id, mark)
        await assert.rejects(
          service.updateChecklist(context, task.id, {
            ...mark,
            mutationId: generateUuidV7(),
          }),
          conflict,
        )
        await assert.rejects(
          service.updateChecklist(context, task.id, {
            ...mark,
            checked: false,
          }),
          conflict,
        )
        assert.equal(
          (await service.updateChecklist(context, task.id, mark)).version,
          marked.version,
        )
        const doneId = generateUuidV7()
        const finish = (id: string, ids?: string[]) =>
          service.setTaskStatus(
            context,
            task.id,
            'done',
            marked.version,
            ids,
            id,
          )
        const done = await finish(doneId)
        await assert.rejects(finish(generateUuidV7()), conflict)
        await assert.rejects(finish(doneId, [item.id]), conflict)
        assert.equal((await finish(doneId)).version, done.version)
        await assert.rejects(
          service.updateChecklist(context, task.id, mark),
          conflict,
        )
        const undoId = generateUuidV7()
        const reopen = (id: string) =>
          service.setTaskStatus(
            context,
            task.id,
            'todo',
            done.version,
            undefined,
            id,
          )
        const reopened = await reopen(undoId)
        assert.equal((await reopen(undoId)).version, reopened.version)
        await assert.rejects(reopen(generateUuidV7()), conflict)
        await assert.rejects(finish(doneId), conflict)
        assert.equal(reopened.version, task.version + 3)
      } finally {
        await harness.cleanup()
      }
    })

    void test('сохраняет отметки при правках и требует подтверждения для конкретной версии списка', async () => {
      const harness = await input.createHarness()
      const { repository, personalContext: context } = harness
      const service = new TaskService(repository)
      const gas = { id: generateUuidV7(), title: 'Газ', checked: true }
      const light = { id: generateUuidV7(), title: 'Свет', checked: false }
      const group = {
        id: generateUuidV7(),
        title: 'Дом 1',
        items: [gas, light],
      }
      const base = {
        plannedDate: '2099-01-10',
        plannedStartTime: '10:00',
        plannedEndTime: '10:30',
      }
      try {
        const task = await service.createTask(
          context,
          createTaskInput({ ...base, checklist: [group] }),
        )
        assert.equal(task.checklist?.[0]?.items[0]?.checked, false)
        const change = {
          mutationId: generateUuidV7(),
          expectedVersion: task.version,
          itemId: gas.id,
          checked: true,
        }
        const marked = await service.updateChecklist(context, task.id, change)
        assert.equal(marked.version, task.version + 1)
        assert.equal(marked.status, 'todo')
        assert.deepEqual(marked.checklist, [group])
        assert.equal(
          (await service.updateChecklist(context, task.id, change)).version,
          marked.version,
        )
        await assert.rejects(
          service.updateChecklist(context, task.id, {
            ...change,
            itemId: light.id,
          }),
          (error) => hasHttpErrorCode(error, 'task_version_conflict'),
        )
        const edited = await service.updateTask(
          context,
          task.id,
          createTaskUpdateInput({ ...base, title: 'Изменено старым клиентом' }),
        )
        assert.deepEqual(edited.checklist, [group])
        const fromList = (await service.listTasks(context)).find(
          (row) => row.id === task.id,
        )
        assert.deepEqual(fromList?.checklist, [group])
        assert.equal(fromList?.plannedStartTime, task.plannedStartTime)
        const reordered = {
          ...group,
          title: 'Новый дом',
          items: [light, { ...gas, title: 'Газовый счётчик', checked: false }],
        }
        const current = await service.updateTask(
          context,
          task.id,
          createTaskUpdateInput({
            ...base,
            checklist: [reordered],
            expectedVersion: edited.version,
          }),
        )
        assert.deepEqual(
          current.checklist?.[0]?.items.map((item) => item.checked),
          [false, true],
        )
        await assert.rejects(
          service.setTaskStatus(context, task.id, 'done', current.version),
          (error) => hasHttpErrorCode(error, 'checklist_incomplete'),
        )
        await assert.rejects(
          service.setTaskStatus(context, task.id, 'done', current.version, [
            gas.id,
          ]),
          (error) => hasHttpErrorCode(error, 'checklist_incomplete'),
        )
        await assert.rejects(
          service.setTaskStatus(context, task.id, 'done', edited.version, [
            light.id,
          ]),
          (error) => hasHttpErrorCode(error, 'task_version_conflict'),
        )
        await assert.rejects(
          service.createNextTaskStage(context, task.id, {
            completeCurrent: true,
            plannedDate: null,
            expectedVersion: current.version,
          }),
          (error) => hasHttpErrorCode(error, 'checklist_incomplete'),
        )
        const done = await service.setTaskStatus(
          context,
          task.id,
          'done',
          current.version,
          [light.id],
        )
        assert.deepEqual(done.checklist, current.checklist)
        await assert.rejects(
          service.updateChecklist(context, task.id, {
            ...change,
            expectedVersion: done.version,
            itemId: light.id,
          }),
          (error) => hasHttpErrorCode(error, 'checklist_closed'),
        )
        const reopened = await service.setTaskStatus(
          context,
          task.id,
          'todo',
          done.version,
        )
        assert.deepEqual(reopened.checklist, current.checklist)
        const cleared = await service.updateTask(
          context,
          task.id,
          createTaskUpdateInput({
            checklist: [],
            expectedVersion: reopened.version,
          }),
        )
        assert.equal(cleared.checklist, undefined)
      } finally {
        await harness.cleanup()
      }
    })

    void test('создаёт один повтор с теми же группами без отметок', async () => {
      const harness = await input.createHarness()
      const { repository, personalContext: context } = harness
      const service = new TaskService(repository)
      const checklist = ['Дом 1', 'Дом 2'].map((title) => ({
        title,
        id: generateUuidV7(),
        items: ['Газ', 'Свет'].map((title) => ({
          id: generateUuidV7(),
          title,
          checked: false,
        })),
      }))
      const seriesId = generateUuidV7()
      try {
        const task = await service.createTask(
          context,
          createTaskInput({
            plannedDate: '2099-01-10',
            checklist,
            recurrence: {
              seriesId,
              frequency: 'monthly',
              startDate: '2099-01-10',
              interval: 1,
              endDate: null,
              isActive: true,
              daysOfWeek: [1, 2, 3, 4, 5, 6, 7],
            },
          }),
        )
        let current = task
        for (const item of checklist.flatMap((group) => group.items)) {
          current = await service.updateChecklist(context, task.id, {
            expectedVersion: current.version,
            itemId: item.id,
            checked: true,
          })
        }
        assert.equal(current.status, 'todo')
        const finishId = generateUuidV7()
        const finish = (id: string) =>
          service.setTaskStatus(
            context,
            task.id,
            'done',
            current.version,
            undefined,
            id,
          )
        const done = await finish(finishId)
        assert.equal((await finish(finishId)).version, done.version)
        await assert.rejects(finish(generateUuidV7()), (error) =>
          hasHttpErrorCode(error, 'task_version_conflict'),
        )
        const series = (await service.listTasks(context)).filter(
          (row) => row.recurrence?.seriesId === seriesId,
        )
        const next = series.find((row) => row.id !== task.id)
        assert.equal(series.length, 2)
        assert.equal(next?.plannedDate, '2099-02-10')
        assert.deepEqual(next?.checklist, checklist)
        assert.deepEqual(done.checklist, current.checklist)
        assert.ok(next)
        const moved = await service.setTaskSchedule(
          context,
          next.id,
          {
            plannedDate: '2099-02-12',
            plannedStartTime: null,
            plannedEndTime: null,
          },
          next.version,
        )
        const marked = await service.updateChecklist(context, next.id, {
          expectedVersion: moved.version,
          itemId: checklist[0]!.items[0]!.id,
          checked: true,
        })
        const edited = await service.updateTask(
          context,
          next.id,
          createTaskUpdateInput({
            expectedVersion: marked.version,
            plannedDate: moved.plannedDate,
            recurrence: task.recurrence,
            title: 'После переноса',
            checklist,
          }),
        )
        const assertSingleSuccessor = async () => {
          const rows = (await service.listTasks(context)).filter(
            (row) =>
              row.recurrence?.seriesId === seriesId && row.id !== task.id,
          )
          assert.deepEqual(
            rows.map((row) => row.id),
            [next.id],
          )
          assert.equal(rows[0]?.plannedDate, '2099-02-12')
          assert.equal(rows[0]?.version, edited.version)
          assert.equal(rows[0]?.checklist?.[0]?.items[0]?.checked, true)
        }
        assert.equal((await finish(finishId)).version, done.version)
        await assertSingleSuccessor()
        const reopened = await service.setTaskStatus(
          context,
          task.id,
          'todo',
          done.version,
        )
        const closedAgain = await service.setTaskStatus(
          context,
          task.id,
          'done',
          reopened.version,
        )
        await assertSingleSuccessor()
        if (harness.removeOccurrenceLink) {
          await harness.removeOccurrenceLink(next.id)
          const previous = await service.setTaskStatus(
            context,
            task.id,
            'todo',
            closedAgain.version,
          )
          await service.setTaskStatus(
            context,
            task.id,
            'done',
            previous.version,
          )
          const remaining = (await service.listTasks(context)).filter(
            (row) =>
              row.id !== task.id && row.recurrence?.seriesId === seriesId,
          )
          assert.deepEqual(
            remaining.map((row) => row.id),
            [next.id],
          )
          assert.equal(remaining[0]?.plannedDate, '2099-02-12')
          assert.equal(remaining[0]?.checklist?.[0]?.items[0]?.checked, true)
        }
      } finally {
        await harness.cleanup()
      }
    })

    void test('занятый ID этапа не меняет родителя, удаление видно только в своём пространстве', async () => {
      const harness = await input.createHarness()
      const { repository, personalContext: context } = harness
      const service = new TaskService(repository)
      try {
        const task = await service.createTask(
          context,
          createTaskInput({ title: 'Счётчики' }),
        )
        const nextTaskId = generateUuidV7()
        const advance = (expectedVersion: number, completeCurrent: boolean) =>
          service.createNextTaskStage(context, task.id, {
            completeCurrent,
            expectedVersion,
            nextTaskId,
            plannedDate: null,
          })
        const { currentTask, nextTask } = await advance(task.version, false)
        const checkConflict = async () => {
          await assert.rejects(
            advance(currentTask.version, true),
            (error: unknown) => hasHttpErrorCode(error, 'task_id_conflict'),
          )
          const current = await service.getTask(context, task.id)
          assert.equal(current.version, currentTask.version)
          assert.equal(current.status, 'todo')
        }
        await checkConflict()
        await service.removeTask(context, nextTask.id, nextTask.version)
        await checkConflict()
        await assert.rejects(service.getTask(context, nextTaskId), {
          statusCode: 404,
          code: 'task_not_found',
          details: { deletedStage: true },
        })
        await assert.rejects(
          service.getTask(harness.sharedContext, nextTaskId),
          {
            statusCode: 404,
            code: 'task_not_found',
            details: undefined,
          },
        )
      } finally {
        await harness.cleanup()
      }
    })

    void test('после отвязки и удаления этапа его ID занят только в ответах своего пространства', async () => {
      const harness = await input.createHarness()
      const { personalContext: context, sharedContext, repository } = harness
      const service = new TaskService(repository)
      try {
        const task = await service.createTask(
          context,
          createTaskInput({ title: 'Счётчики' }),
        )
        const nextTaskId = generateUuidV7()
        const { currentTask, nextTask } = await service.createNextTaskStage(
          context,
          task.id,
          {
            completeCurrent: true,
            expectedVersion: task.version,
            nextTaskId,
            plannedDate: null,
          },
        )
        const detached = await service.detachTaskFromChain(
          context,
          nextTaskId,
          nextTask.version,
        )
        const filter = { taskId: nextTaskId, limit: 1 }
        const { events } = await service.listTaskEvents(context, filter)
        assert.equal(events[0]?.taskId, nextTaskId)
        assert.equal(events[0]?.payload.origin, 'next_stage')
        assert.deepEqual(
          (await service.listTaskEvents(sharedContext, filter)).events,
          [],
        )
        await service.removeTask(context, nextTaskId, detached.version)
        await assert.rejects(service.getTask(context, nextTaskId), {
          statusCode: 404,
          code: 'task_not_found',
          details: { deletedTask: true },
        })
        for (const [scope, id] of [
          [sharedContext, nextTaskId],
          [context, generateUuidV7()],
        ] as const) {
          await assert.rejects(service.getTask(scope, id), {
            statusCode: 404,
            code: 'task_not_found',
            details: undefined,
          })
        }
        assert.equal(
          (await service.getTask(context, task.id)).version,
          currentTask.version,
        )
      } finally {
        await harness.cleanup()
      }
    })

    void test('завершение с этапом сохраняет месячный повтор, отмена убирает только нетронутый новый повтор', async () => {
      const harness = await input.createHarness()
      const { repository, personalContext: context } = harness
      const service = new TaskService(repository)
      try {
        const seriesId = generateUuidV7()
        const item = { id: generateUuidV7(), title: 'Газ', checked: false }
        const checklist = [
          { id: generateUuidV7(), title: 'Дом', items: [item] },
        ]
        const task = await service.createTask(
          context,
          createTaskInput({
            title: 'Показания',
            plannedDate: '2099-01-31',
            checklist,
            recurrence: {
              seriesId,
              startDate: '2099-01-31',
              frequency: 'monthly',
              interval: 1,
              endDate: null,
              isActive: true,
              daysOfWeek: [1, 2, 3, 4, 5, 6, 7],
            },
          }),
        )
        const marked = await service.updateChecklist(context, task.id, {
          itemId: item.id,
          checked: true,
          expectedVersion: task.version,
        })
        const successors = async () =>
          (await service.listTasks(context)).filter(
            (row) =>
              row.id !== task.id && row.recurrence?.seriesId === seriesId,
          )
        const advance = (version: number, completeCurrent = true) =>
          service.createNextTaskStage(context, task.id, {
            completeCurrent,
            expectedVersion: version,
            plannedDate: '2099-02-01',
            title: 'Оплатить',
          })
        const draft = await advance(marked.version, false)
        assert.equal((await successors()).length, 0)
        const first = await advance(draft.currentTask.version)
        assert.equal(draft.nextTask.stageIndex, 2)
        assert.equal(first.nextTask.stageIndex, 3)
        assert.equal(first.nextTask.previousTaskId, task.id)
        assert.equal(first.nextTask.recurrence, null)
        assert.equal(first.currentTask.status, 'done')
        const [february] = await successors()
        assert.equal(february?.plannedDate, '2099-02-28')
        assert.deepEqual(february?.checklist, checklist)
        assert.equal(february?.chainId ?? null, null)
        await assert.rejects(
          service.setTaskStatus(
            context,
            task.id,
            'done',
            draft.currentTask.version,
          ),
          (error: unknown) => hasHttpErrorCode(error, 'task_version_conflict'),
        )
        await service.setTaskStatus(
          context,
          task.id,
          'done',
          first.currentTask.version,
        )
        assert.equal((await successors()).length, 1)
        const undo = await service.undoCreateNextTaskStage(
          context,
          task.id,
          first.undo,
        )
        assert.equal((await successors()).length, 0)
        const second = await advance(undo.currentTask.version)
        const [active] = await successors()
        assert.ok(active)
        await service.updateChecklist(context, active.id, {
          itemId: item.id,
          checked: true,
          expectedVersion: active.version,
        })
        await service.undoCreateNextTaskStage(context, task.id, second.undo)
        assert.equal(
          (await successors())[0]?.checklist?.[0]?.items[0]?.checked,
          true,
        )
      } finally {
        await harness.cleanup()
      }
    })

    void test('повтор переноса даты после обрыва не меняет версию и не маскирует конфликт', async () => {
      const harness = await input.createHarness()
      const { repository, personalContext: context } = harness
      const service = new TaskService(repository)
      try {
        const task = await service.createTask(context, createTaskInput())
        const id = generateUuidV7()
        const move = (date: string, mutationId = id) =>
          service.setTaskSchedule(
            context,
            task.id,
            { plannedDate: date, plannedStartTime: null, plannedEndTime: null },
            task.version,
            mutationId,
          )
        const applied = await move('2099-02-02')
        assert.equal((await move('2099-02-02')).version, applied.version)
        const conflict = (error: unknown) =>
          hasHttpErrorCode(error, 'task_version_conflict')
        await assert.rejects(move('2099-02-03'), conflict)
        await assert.rejects(move('2099-02-02', generateUuidV7()), conflict)
        await service.setTaskStatus(
          context,
          task.id,
          'in_progress',
          applied.version,
        )
        await assert.rejects(move('2099-02-02'), conflict)
      } finally {
        await harness.cleanup()
      }
    })

    void test('после потери ответа распознаёт только свою сохранённую правку той же версии', async () => {
      const harness = await input.createHarness()
      const { repository, personalContext: context } = harness
      const service = new TaskService(repository)
      try {
        const task = await service.createTask(context, createTaskInput())
        const item = { id: generateUuidV7(), title: 'Газ', checked: false }
        const edit = createTaskUpdateInput({
          mutationId: generateUuidV7(),
          expectedVersion: task.version,
          checklist: [{ id: generateUuidV7(), title: 'Дом', items: [item] }],
        })
        const applied = await service.updateTask(context, task.id, edit)
        const replay = await service.updateTask(context, task.id, edit)
        assert.equal(replay.version, applied.version)
        assert.deepEqual(replay.checklist, applied.checklist)
        const conflict = (change: TaskUpdateInput) =>
          assert.rejects(
            service.updateTask(context, task.id, change),
            (error) => hasHttpErrorCode(error, 'task_version_conflict'),
          )
        await conflict({ ...edit, mutationId: generateUuidV7() })
        await conflict({ ...edit, title: 'Другая правка' })
        const checked = await service.updateChecklist(context, task.id, {
          itemId: item.id,
          checked: true,
          expectedVersion: replay.version,
        })
        await conflict(edit)
        assert.equal(checked.version, replay.version + 1)
      } finally {
        await harness.cleanup()
      }
    })

    void test('filters AI task search, ownership and local completion dates before cursor pagination', async () => {
      const harness = await input.createHarness()
      const { repository, personalContext: context } = harness
      const now = new Date()
      const utcDate = getDateKeyInTimeZone(now, 'UTC')
      const timezone =
        getDateKeyInTimeZone(now, 'Pacific/Kiritimati') !== utcDate
          ? 'Pacific/Kiritimati'
          : 'Etc/GMT+12'
      const date = getDateKeyInTimeZone(now, timezone)
      const base = {
        dateMode: 'relevant' as const,
        direction: 'desc' as const,
        limit: 1,
        scope: 'all' as const,
        contextFilter: {
          asOfDate: date,
          from: date,
          to: date,
          timezone,
          userId: context.actorUserId,
          status: 'any' as const,
          search: 'needle',
        },
      }
      try {
        const active = await repository.create({
          context,
          input: createTaskInput({
            title: 'Needle 100%_literal',
            plannedDate: addDateDays(date, 3),
            dueDate: date,
            plannedStartTime: '10:00',
            reminderTimeZone: timezone,
          }),
        })
        const done = await repository.create({
          context,
          input: createTaskInput({
            title: 'Older plan',
            importance: 'important',
            note: 'Needle completion',
            plannedDate: '2020-01-01',
          }),
        })
        await repository.updateStatus({
          context,
          taskId: done.id,
          status: 'done',
        })
        const archived = await repository.create({
          context,
          input: createTaskInput({
            title: 'Needle archived',
            plannedDate: date,
          }),
        })
        await repository.updateStatus({
          context,
          taskId: archived.id,
          status: 'archived',
        })
        const removed = await repository.create({
          context,
          input: createTaskInput({
            title: 'Needle removed',
            plannedDate: date,
          }),
        })
        await repository.remove({ context, taskId: removed.id })
        await repository.create({
          context: harness.sharedContext,
          input: createTaskInput({
            title: 'Needle foreign',
            plannedDate: date,
          }),
        })
        for (let index = 0; index < 12; index++)
          await repository.create({
            context,
            input: createTaskInput({
              title: `Unrelated ${index}`,
              plannedDate: date,
            }),
          })
        const first = await repository.listCursorPageByWorkspace(context, base)
        assert.equal(first.totalCount, 3)
        assert.equal(first.items.length, 1)
        const ids = first.items.map((item) => item.id)
        let page = first
        while (page.hasMore) {
          const last = page.items.at(-1)!
          page = await repository.listCursorPageByWorkspace(context, {
            ...base,
            anchor: {
              closedPriority: null,
              createdAt: last.createdAt,
              id: last.id,
            },
          })
          ids.push(...page.items.map((item) => item.id))
        }
        assert.deepEqual(
          new Set(ids),
          new Set([active.id, done.id, archived.id]),
        )
        const completions = await repository.listCursorPageByWorkspace(
          context,
          { ...base, contextFilter: { ...base.contextFilter, status: 'done' } },
        )
        assert.deepEqual(
          completions.items.map((item) => item.id),
          [done.id],
        )
        const otherLocalDay = await repository.listCursorPageByWorkspace(
          context,
          {
            ...base,
            contextFilter: {
              ...base.contextFilter,
              from: utcDate,
              to: utcDate,
              status: 'done',
            },
          },
        )
        assert.equal(otherLocalDay.totalCount, 0)
        const importantDone = await repository.listCursorPageByWorkspace(
          context,
          {
            ...base,
            contextFilter: {
              ...base.contextFilter,
              status: 'done',
              highPriorityOnly: true,
            },
          },
        )
        assert.deepEqual(
          importantDone.items.map((item) => item.id),
          [done.id],
        )
        const importantActive = await repository.listCursorPageByWorkspace(
          context,
          {
            ...base,
            contextFilter: {
              ...base.contextFilter,
              status: 'active',
              highPriorityOnly: true,
            },
          },
        )
        assert.equal(importantActive.totalCount, 0)
        const unfinished = await repository.listCursorPageByWorkspace(context, {
          ...base,
          contextFilter: { ...base.contextFilter, status: 'active' },
        })
        assert.deepEqual(
          unfinished.items.map((item) => item.id),
          [active.id],
        )
        const calendar = await repository.listCursorPageByWorkspace(context, {
          ...base,
          contextFilter: {
            ...base.contextFilter,
            status: 'active',
            calendarOnly: true,
          },
        })
        assert.equal(calendar.totalCount, 0)
        const plannedCalendar = await repository.listCursorPageByWorkspace(
          context,
          {
            ...base,
            contextFilter: {
              ...base.contextFilter,
              from: addDateDays(date, 3),
              to: addDateDays(date, 3),
              status: 'active',
              calendarOnly: true,
            },
          },
        )
        assert.deepEqual(
          plannedCalendar.items.map((item) => item.id),
          [active.id],
        )
        const literal = await repository.listCursorPageByWorkspace(context, {
          ...base,
          contextFilter: { ...base.contextFilter, search: '%_literal' },
        })
        assert.deepEqual(
          literal.items.map((item) => item.id),
          [active.id],
        )
      } finally {
        await harness.cleanup()
      }
    })

    void test('selects a fixed-zone task by its displayed calendar day before counting and limiting', async () => {
      const harness = await input.createHarness()
      const { repository, personalContext: context } = harness
      try {
        const task = await repository.create({
          context,
          input: createTaskInput({
            title: 'Late lesson',
            plannedDate: '2026-11-20',
            plannedStartTime: '23:30',
            reminderTimeZone: 'Asia/Almaty',
          }),
        })
        for (const calendarOnly of [true, false]) {
          for (const [timezone, date, count] of [
            ['Asia/Novosibirsk', '2026-11-20', 0],
            ['Asia/Novosibirsk', '2026-11-21', 1],
            ['Asia/Almaty', '2026-11-20', 1],
          ] as const) {
            const page = await repository.listCursorPageByWorkspace(context, {
              dateMode: 'relevant',
              direction: 'desc',
              limit: 1,
              scope: 'all',
              contextFilter: {
                calendarOnly,
                timezone,
                from: date,
                to: date,
                asOfDate: date,
                search: 'Late lesson',
                status: 'todo',
                userId: context.actorUserId,
              },
            })
            assert.equal(page.totalCount, count)
            assert.deepEqual(
              page.items.map((item) => item.id),
              count ? [task.id] : [],
            )
          }
        }
      } finally {
        await harness.cleanup()
      }
    })

    void test('searches titles and notes before pagination and keeps closed, deleted and foreign tasks isolated', async () => {
      const harness = await input.createHarness()
      const { repository, personalContext: context } = harness
      try {
        const active = await repository.create({
          context,
          input: createTaskInput({ title: 'ДОГОВОР 100%_готов' }),
        })
        const done = await repository.create({
          context,
          input: createTaskInput({
            title: 'Старая запись',
            note: 'Договор: условия',
            plannedDate: '2020-01-01',
          }),
        })
        await repository.updateStatus({
          context,
          taskId: done.id,
          status: 'done',
        })
        const removed = await repository.create({
          context,
          input: createTaskInput({ title: 'Договор удалён' }),
        })
        await repository.remove({ context, taskId: removed.id })
        await repository.create({
          context: harness.sharedContext,
          input: createTaskInput({ title: 'Договор чужого пространства' }),
        })
        for (let i = 0; i < 12; i++)
          await repository.create({
            context,
            input: createTaskInput({ title: 'Другая задача ' + i }),
          })
        const first = await repository.listPageByWorkspace(context, {
          search: 'договор',
          includeClosed: true,
          limit: 1,
          offset: 0,
        })
        const second = await repository.listPageByWorkspace(context, {
          search: 'договор',
          includeClosed: true,
          limit: 1,
          offset: 1,
        })
        assert.equal(first.hasMore, true)
        assert.equal(second.hasMore, false)
        assert.deepEqual(
          [...first.items, ...second.items].map((task) => task.id).sort(),
          [active.id, done.id].sort(),
        )
        assert.deepEqual(
          (
            await repository.listPageByWorkspace(context, {
              search: 'договор',
              includeClosed: false,
              limit: 1,
            })
          ).items.map((task) => task.id),
          [active.id],
        )
        assert.deepEqual(
          (
            await repository.listPageByWorkspace(context, { search: '%_' })
          ).items.map((task) => task.id),
          [active.id],
        )
        assert.deepEqual(
          (
            await repository.listPageByWorkspace(context, { search: 'условия' })
          ).items.map((task) => task.id),
          [done.id],
        )
      } finally {
        await harness.cleanup()
      }
    })
    void test('keeps task create, list, filters, pagination, and event cursor consistent', async () => {
      const harness = await input.createHarness()

      try {
        const legacyTask = await harness.repository.create({
          context: harness.personalContext,
          input: createTaskInput({
            icon: '  spark  ',
            id: randomUUID(),
            importance: 'important',
            necessity: 'required',
            note: '  contract note  ',
            plannedDate: '2026-05-23',
            plannedEndTime: '10:00',
            plannedStartTime: '09:00',
            project: '  Legacy Filter  ',
            requiresConfirmation: true,
            title: '  Legacy task  ',
            urgency: 'urgent',
          }),
        })
        const secondLegacyTask = await harness.repository.create({
          context: harness.personalContext,
          input: createTaskInput({
            id: randomUUID(),
            plannedDate: '2026-05-24',
            project: 'Legacy Filter',
            title: 'Second legacy task',
          }),
        })
        const projectTask = await harness.repository.create({
          context: harness.personalContext,
          input: createTaskInput({
            id: randomUUID(),
            plannedDate: '2026-05-25',
            projectId: harness.projectId,
            title: 'Project task',
          }),
        })
        const duplicateLegacyTask = await harness.repository.create({
          context: harness.personalContext,
          input: createTaskInput({
            id: legacyTask.id,
            title: 'Duplicate should not overwrite',
          }),
        })

        assert.equal(duplicateLegacyTask.id, legacyTask.id)
        assert.equal(duplicateLegacyTask.title, 'Legacy task')
        assert.equal(legacyTask.icon, 'spark')
        assert.equal(legacyTask.importance, 'important')
        assert.equal(legacyTask.necessity, 'required')
        assert.equal(legacyTask.note, 'contract note')
        assert.equal(legacyTask.plannedEndTime, '10:00')
        assert.equal(legacyTask.plannedStartTime, '09:00')
        assert.equal(legacyTask.project, 'Legacy Filter')
        assert.equal(legacyTask.requiresConfirmation, true)
        assert.equal(legacyTask.status, 'todo')
        assert.equal(legacyTask.title, 'Legacy task')
        assert.equal(legacyTask.urgency, 'urgent')
        assert.equal(legacyTask.version, 1)
        assert.equal(
          legacyTask.workspaceId,
          harness.personalContext.workspaceId,
        )

        const doneTask = await harness.repository.updateStatus({
          context: harness.personalContext,
          expectedVersion: projectTask.version,
          status: 'done',
          taskId: projectTask.id,
        })

        assert.equal(doneTask.status, 'done')

        await assertTaskIds(
          harness.repository.listByWorkspace(harness.personalContext),
          [legacyTask.id, secondLegacyTask.id, projectTask.id],
        )
        await assertTaskIds(
          harness.repository.listByWorkspace(harness.personalContext, {
            plannedDate: '2026-05-23',
          }),
          [legacyTask.id],
        )
        await assertTaskIds(
          harness.repository.listByWorkspace(harness.personalContext, {
            project: 'Legacy Filter',
          }),
          [legacyTask.id, secondLegacyTask.id],
        )
        await assertTaskIds(
          harness.repository.listByWorkspace(harness.personalContext, {
            projectId: harness.projectId,
          }),
          [projectTask.id],
        )
        await assertTaskIds(
          harness.repository.listByWorkspace(harness.personalContext, {
            status: 'done',
          }),
          [projectTask.id],
        )

        const firstPage = await harness.repository.listPageByWorkspace(
          harness.personalContext,
          {
            limit: 1,
            offset: 0,
            project: 'Legacy Filter',
          },
        )
        const secondPage = await harness.repository.listPageByWorkspace(
          harness.personalContext,
          {
            limit: 1,
            offset: 1,
            project: 'Legacy Filter',
          },
        )

        assert.equal(firstPage.hasMore, true)
        assert.equal(firstPage.nextOffset, 1)
        assert.equal(secondPage.hasMore, false)
        assert.equal(secondPage.nextOffset, null)
        assert.deepEqual(
          [...firstPage.items, ...secondPage.items]
            .map((task) => task.id)
            .sort(),
          [legacyTask.id, secondLegacyTask.id].sort(),
        )

        const foundTask = await harness.repository.findById(
          harness.personalContext,
          legacyTask.id,
        )
        const missingFromSharedWorkspace = await harness.repository.findById(
          harness.sharedContext,
          legacyTask.id,
        )

        assert.equal(foundTask?.id, legacyTask.id)
        assert.equal(missingFromSharedWorkspace, null)

        const events = await harness.repository.listEventsByWorkspace(
          harness.personalContext,
          {
            limit: 10,
          },
        )

        assert.deepEqual(
          events.events.map((event) => event.eventType),
          [
            'task.created',
            'task.created',
            'task.created',
            'task.status_changed',
          ],
        )
        assert.equal(events.nextEventId, events.events.at(-1)?.id)

        const laterEvents = await harness.repository.listEventsByWorkspace(
          harness.personalContext,
          {
            afterEventId: events.events[1]?.id ?? 0,
            limit: 10,
          },
        )

        assert.deepEqual(
          laterEvents.events.map((event) => event.eventType),
          ['task.created', 'task.status_changed'],
        )
      } finally {
        await harness.cleanup()
      }
    })

    void test('keeps keyset pages stable across concurrent inserts', async () => {
      const harness = await input.createHarness()

      try {
        const baselineTasks = []

        for (const title of ['Cursor first', 'Cursor second', 'Cursor third']) {
          baselineTasks.push(
            await harness.repository.create({
              context: harness.personalContext,
              input: createTaskInput({
                plannedDate: '2026-05-23',
                title,
              }),
            }),
          )
        }

        await new Promise((resolve) => setTimeout(resolve, 2))

        const cursorQuery = {
          dateMode: 'relevant' as const,
          direction: 'desc' as const,
          limit: 1,
          scope: 'all' as const,
        }
        const firstPage = await harness.repository.listCursorPageByWorkspace(
          harness.personalContext,
          cursorQuery,
        )
        const insertedTask = await harness.repository.create({
          context: harness.personalContext,
          input: createTaskInput({
            plannedDate: '2026-05-23',
            title: 'Concurrent insert',
          }),
        })
        const collectedIds = firstPage.items.map((task) => task.id)
        let lastTask = firstPage.items.at(-1)
        let hasMore = firstPage.hasMore

        while (hasMore && lastTask) {
          const page = await harness.repository.listCursorPageByWorkspace(
            harness.personalContext,
            {
              ...cursorQuery,
              anchor: {
                closedPriority: null,
                createdAt: lastTask.createdAt,
                id: lastTask.id,
              },
            },
          )

          collectedIds.push(...page.items.map((task) => task.id))
          lastTask = page.items.at(-1)
          hasMore = page.hasMore
        }

        assert.deepEqual(
          [...collectedIds].sort(),
          baselineTasks.map((task) => task.id).sort(),
        )
        assert.equal(new Set(collectedIds).size, collectedIds.length)
        assert.equal(collectedIds.includes(insertedTask.id), false)

        const rangePage = await harness.repository.listCursorPageByWorkspace(
          harness.personalContext,
          {
            dateFrom: '2026-05-23',
            dateMode: 'relevant',
            dateTo: '2026-05-23',
            direction: 'asc',
            limit: 2,
            scope: 'all',
          },
        )
        const limitedLegacyList = await harness.repository.listByWorkspace(
          harness.personalContext,
          { limit: 1, offset: 1 },
        )

        assert.equal(rangePage.totalCount, 4)
        assert.equal(rangePage.items.length, 2)
        assert.equal(rangePage.hasMore, true)
        assert.equal(limitedLegacyList.length, 1)
        assert.ok(
          (await harness.repository.getLatestEventIdByWorkspace(
            harness.personalContext,
          )) > 0,
        )
      } finally {
        await harness.cleanup()
      }
    })

    void test('prioritizes archived tasks before completed history in closed cursor pages', async () => {
      const harness = await input.createHarness()

      try {
        const archiveCandidate = await harness.repository.create({
          context: harness.personalContext,
          input: createTaskInput({ title: 'Archive priority' }),
        })
        const archivedTask = await harness.repository.updateStatus({
          context: harness.personalContext,
          expectedVersion: archiveCandidate.version,
          status: 'archived',
          taskId: archiveCandidate.id,
        })

        await new Promise((resolve) => setTimeout(resolve, 2))

        const historyCandidate = await harness.repository.create({
          context: harness.personalContext,
          input: createTaskInput({ title: 'Newer completed history' }),
        })
        const completedTask = await harness.repository.updateStatus({
          context: harness.personalContext,
          expectedVersion: historyCandidate.version,
          status: 'done',
          taskId: historyCandidate.id,
        })
        const cursorQuery = {
          dateMode: 'relevant' as const,
          direction: 'desc' as const,
          limit: 1,
          scope: 'closed' as const,
        }
        const firstPage = await harness.repository.listCursorPageByWorkspace(
          harness.personalContext,
          cursorQuery,
        )
        const secondPage = await harness.repository.listCursorPageByWorkspace(
          harness.personalContext,
          {
            ...cursorQuery,
            anchor: {
              closedPriority: 0,
              createdAt: archivedTask.createdAt,
              id: archivedTask.id,
            },
          },
        )

        assert.equal(firstPage.totalCount, 2)
        assert.equal(firstPage.hasMore, true)
        assert.deepEqual(
          firstPage.items.map((task) => task.id),
          [archivedTask.id],
        )
        assert.deepEqual(
          secondPage.items.map((task) => task.id),
          [completedTask.id],
        )
        assert.equal(secondPage.hasMore, false)
      } finally {
        await harness.cleanup()
      }
    })

    void test('bounds daily load by local planned and completed dates without including archive, deletion, or other workspaces', async () => {
      const harness = await input.createHarness()

      try {
        const { repository, personalContext } = harness
        const oldTask = await repository.create({
          context: personalContext,
          input: createTaskInput({ plannedDate: '2020-01-01' }),
        })
        const completedTask = await repository.updateStatus({
          context: personalContext,
          taskId: oldTask.id,
          status: 'done',
          expectedVersion: oldTask.version,
        })
        assert.ok(completedTask.completedAt)
        const timeZone = 'Asia/Novosibirsk'
        const date = getDateKeyInTimeZone(completedTask.completedAt, timeZone)
        const plannedTask = await repository.create({
          context: personalContext,
          input: createTaskInput({ plannedDate: date }),
        })
        const fixedZoneTask = await repository.create({
          context: { ...personalContext, clientTimeZone: 'UTC' },
          input: createTaskInput({
            plannedDate: addDateDays(date, -1),
            plannedStartTime: '19:00',
          }),
        })
        await repository.create({
          context: { ...personalContext, clientTimeZone: 'UTC' },
          input: createTaskInput({
            plannedDate: date,
            plannedStartTime: '18:00',
          }),
        })
        const archivedTask = await repository.create({
          context: personalContext,
          input: createTaskInput({ plannedDate: date }),
        })
        await repository.updateStatus({
          context: personalContext,
          taskId: archivedTask.id,
          status: 'archived',
          expectedVersion: archivedTask.version,
        })
        const deletedTask = await repository.create({
          context: personalContext,
          input: createTaskInput({ plannedDate: date }),
        })
        const deletedCompletedTask = await repository.updateStatus({
          context: personalContext,
          taskId: deletedTask.id,
          status: 'done',
          expectedVersion: deletedTask.version,
        })
        await repository.remove({
          context: personalContext,
          taskId: deletedCompletedTask.id,
          expectedVersion: deletedCompletedTask.version,
        })
        const otherWorkspaceTask = await repository.create({
          context: harness.sharedContext,
          input: createTaskInput({ plannedDate: date }),
        })
        await repository.updateStatus({
          context: harness.sharedContext,
          taskId: otherWorkspaceTask.id,
          status: 'done',
          expectedVersion: otherWorkspaceTask.version,
        })
        const query = {
          dailyLoad: { date, ...getDayRangeUtc({ localDate: date, timeZone }) },
          dateMode: 'planned' as const,
          direction: 'asc' as const,
          scope: 'all' as const,
        }
        const page = await repository.listCursorPageByWorkspace(
          personalContext,
          { ...query, limit: 10 },
        )
        assert.equal(page.totalCount, 3)
        assert.equal(page.hasMore, false)
        assert.deepEqual(
          page.items.map(({ id }) => id).sort(),
          [plannedTask, fixedZoneTask, completedTask]
            .map(({ id }) => id)
            .sort(),
        )
        const boundedPage = await repository.listCursorPageByWorkspace(
          personalContext,
          { ...query, limit: 1 },
        )
        assert.equal(boundedPage.items.length, 1)
        assert.equal(boundedPage.totalCount, 3)
        assert.equal(boundedPage.hasMore, true)
      } finally {
        await harness.cleanup()
      }
    })

    void test('keeps task update, schedule, delete, and conflict behavior consistent', async () => {
      const harness = await input.createHarness()

      try {
        const task = await harness.repository.create({
          context: harness.personalContext,
          input: createTaskInput({
            plannedDate: '2026-05-23',
            plannedStartTime: '09:00',
            remindBeforeStart: true,
            reminderTimeZone: 'Asia/Novosibirsk',
            title: 'Task to update',
          }),
        })
        const updatedTask = await harness.repository.update({
          context: harness.personalContext,
          expectedVersion: task.version,
          input: createTaskUpdateInput({
            dueDate: '2026-05-30',
            note: '  updated note  ',
            plannedDate: '2026-05-24',
            plannedEndTime: '11:00',
            plannedStartTime: '10:00',
            resource: 3,
            title: '  Updated task  ',
          }),
          taskId: task.id,
        })

        assert.equal(updatedTask.dueDate, '2026-05-30')
        assert.equal(updatedTask.note, 'updated note')
        assert.equal(updatedTask.plannedDate, '2026-05-24')
        assert.equal(updatedTask.plannedEndTime, '11:00')
        assert.equal(updatedTask.plannedStartTime, '10:00')
        assert.equal(updatedTask.resource, 3)
        assert.equal(updatedTask.title, 'Updated task')
        assert.equal(updatedTask.version, task.version + 1)

        await assert.rejects(
          async () => {
            await harness.repository.update({
              context: harness.personalContext,
              expectedVersion: task.version,
              input: createTaskUpdateInput({ title: 'Stale update' }),
              taskId: task.id,
            })
          },
          (error: unknown) => hasHttpErrorCode(error, 'task_version_conflict'),
        )

        const rescheduledTask = await harness.repository.updateSchedule({
          context: harness.personalContext,
          expectedVersion: updatedTask.version,
          schedule: {
            plannedDate: null,
            plannedEndTime: null,
            plannedStartTime: null,
          },
          taskId: task.id,
        })

        assert.equal(rescheduledTask.plannedDate, null)
        assert.equal(rescheduledTask.plannedEndTime, null)
        assert.equal(rescheduledTask.plannedStartTime, null)
        assert.equal(rescheduledTask.remindBeforeStart, undefined)

        await harness.repository.remove({
          context: harness.personalContext,
          expectedVersion: rescheduledTask.version,
          taskId: task.id,
        })

        assert.equal(
          await harness.repository.findById(harness.personalContext, task.id),
          null,
        )
        await assert.rejects(
          async () => {
            await harness.repository.remove({
              context: harness.personalContext,
              taskId: task.id,
            })
          },
          (error: unknown) => hasHttpErrorCode(error, 'task_not_found'),
        )

        const events = await harness.repository.listEventsByWorkspace(
          harness.personalContext,
        )

        assert.deepEqual(
          events.events.map((event) => event.eventType),
          ['task.created', 'task.updated', 'task.updated', 'task.deleted'],
        )
      } finally {
        await harness.cleanup()
      }
    })

    void test('completes a recurring task and creates one next occurrence atomically', async () => {
      const harness = await input.createHarness()

      try {
        const seriesId = randomUUID()
        const task = await harness.repository.create({
          context: harness.personalContext,
          input: createTaskInput({
            id: randomUUID(),
            plannedDate: '2099-01-01',
            recurrence: {
              daysOfWeek: [1, 2, 3, 4, 5, 6, 7],
              endDate: null,
              frequency: 'daily',
              interval: 1,
              isActive: true,
              seriesId,
              startDate: '2099-01-01',
            },
            title: 'Atomic recurring contract',
          }),
        })
        const nextTaskInput = createTaskInput({
          id: randomUUID(),
          plannedDate: '2099-01-02',
          recurrence: task.recurrence,
          title: task.title,
        })
        const command = {
          context: harness.personalContext,
          expectedVersion: task.version,
          nextPlannedDate: '2099-01-02',
          nextTaskInput,
          recurrenceSeriesId: seriesId,
          taskId: task.id,
        }
        const results = await Promise.allSettled([
          Promise.resolve().then(() =>
            harness.repository.completeRecurring(command),
          ),
          Promise.resolve().then(() =>
            harness.repository.completeRecurring({
              ...command,
              nextTaskInput: {
                ...nextTaskInput,
                id: randomUUID(),
              },
            }),
          ),
        ])
        const tasks = await harness.repository.listByWorkspace(
          harness.personalContext,
        )
        const nextOccurrences = tasks.filter(
          (candidate) =>
            candidate.status !== 'done' &&
            candidate.plannedDate === '2099-01-02' &&
            candidate.recurrence?.seriesId === seriesId,
        )

        const success = results.filter(
          (result) => result.status === 'fulfilled',
        )
        const refused = results.filter((result) => result.status === 'rejected')
        assert.equal(success.length, 1)
        assert.equal(success[0]?.value.status, 'done')
        assert.equal(refused.length, 1)
        assert.ok(hasHttpErrorCode(refused[0]?.reason, 'task_version_conflict'))
        assert.equal(nextOccurrences.length, 1)
      } finally {
        await harness.cleanup()
      }
    })

    void test('keeps fixed-zone task end times stable after reload', async () => {
      const harness = await input.createHarness()
      const context: TaskWriteContext = {
        ...harness.personalContext,
        clientTimeZone: 'Europe/Astrakhan',
      }

      try {
        const task = await harness.repository.create({
          context,
          input: createTaskInput({
            plannedDate: '2099-06-25',
            plannedEndTime: '19:15',
            plannedStartTime: '18:00',
            title: 'Fixed zone time task',
          }),
        })

        assert.equal(task.plannedStartTime, '18:00')
        assert.equal(task.plannedEndTime, '19:15')

        const foundTask = await harness.repository.findById(context, task.id)
        const listedTasks = await harness.repository.listByWorkspace(context, {
          plannedDate: '2099-06-25',
        })

        assert.equal(foundTask?.plannedStartTime, '18:00')
        assert.equal(foundTask?.plannedEndTime, '19:15')
        assert.equal(listedTasks[0]?.id, task.id)
        assert.equal(listedTasks[0]?.plannedStartTime, '18:00')
        assert.equal(listedTasks[0]?.plannedEndTime, '19:15')
      } finally {
        await harness.cleanup()
      }
    })

    void test('saves a start at the last minute of the day without a zero-length block', async (t) => {
      const harness = await input.createHarness()
      t.after(harness.cleanup)
      const context = {
        ...harness.personalContext,
        clientTimeZone: 'Asia/Novosibirsk',
      }
      const fields = { plannedDate: '2026-11-27', plannedStartTime: '23:59' }
      const task = await harness.repository.create({
        context,
        input: createTaskInput(fields),
      })
      const updated = await harness.repository.update({
        context,
        taskId: task.id,
        expectedVersion: task.version,
        input: createTaskUpdateInput({ ...fields, note: 'Keep the start' }),
      })
      const saved = await harness.repository.findById(context, task.id)
      for (const record of [task, updated, saved]) {
        assert.equal(record?.plannedStartTime, '23:59')
        assert.equal(record?.plannedEndTime, null)
        assert.equal(record?.schedule?.kind, 'fixed_zone_datetime')
        assert.equal(record.schedule.instantUtc, '2026-11-27T16:59:00.000Z')
      }
    })

    void test('keeps task chain stage creation, undo, and detach consistent', async () => {
      const harness = await input.createHarness()

      try {
        const task = await harness.repository.create({
          context: harness.personalContext,
          input: createTaskInput({
            dueDate: '2026-05-30',
            icon: 'car',
            importance: 'important',
            necessity: 'optional',
            note: 'Bring documents',
            plannedDate: '2026-05-23',
            plannedEndTime: '11:00',
            plannedStartTime: '10:00',
            project: 'Contract Project',
            projectId: harness.projectId,
            remindBeforeStart: true,
            reminderOffsets: [15],
            resource: 2,
            title: 'Book car service',
            urgency: 'urgent',
          }),
        })

        const clientNextTaskId = randomUUID()
        const clientChainId = randomUUID()
        const firstStage = await harness.repository.createNextStage({
          context: harness.personalContext,
          input: {
            chainId: clientChainId,
            completeCurrent: true,
            expectedVersion: task.version,
            nextTaskId: clientNextTaskId,
            note: 'Take the car to the service',
            plannedDate: '2026-05-31',
            title: 'Arrive at service',
          },
          taskId: task.id,
        })

        assert.equal(firstStage.nextTask.id, clientNextTaskId)
        assert.notEqual(firstStage.nextTask.id, task.id)
        assert.equal(firstStage.currentTask.id, task.id)
        assert.equal(firstStage.currentTask.status, 'done')
        assert.ok(firstStage.currentTask.completedAt)
        assert.equal(firstStage.currentTask.completionType, 'advanced')
        assert.equal(
          firstStage.currentTask.chainId,
          firstStage.nextTask.chainId,
        )
        assert.equal(firstStage.currentTask.chainId, clientChainId)
        assert.equal(firstStage.currentTask.previousTaskId, null)
        assert.equal(firstStage.currentTask.stageIndex, 1)
        assert.equal(firstStage.currentTask.stageType, 'task')

        assert.equal(firstStage.nextTask.previousTaskId, task.id)
        assert.equal(firstStage.nextTask.stageIndex, 2)
        assert.equal(firstStage.nextTask.stageType, 'task')
        assert.equal(firstStage.nextTask.status, 'todo')
        assert.equal(firstStage.nextTask.completedAt, null)
        assert.equal(firstStage.nextTask.completionType, null)
        assert.equal(firstStage.nextTask.plannedDate, '2026-05-31')
        assert.equal(firstStage.nextTask.plannedStartTime, null)
        assert.equal(firstStage.nextTask.plannedEndTime, null)
        assert.equal(firstStage.nextTask.dueDate, null)
        assert.equal(firstStage.nextTask.remindBeforeStart, undefined)
        assert.equal(firstStage.nextTask.title, 'Arrive at service')
        assert.equal(firstStage.nextTask.note, 'Take the car to the service')
        assert.equal(firstStage.nextTask.icon, 'car')
        assert.equal(firstStage.nextTask.importance, 'important')
        assert.equal(firstStage.nextTask.necessity, 'optional')
        assert.equal(firstStage.nextTask.urgency, 'urgent')
        assert.equal(firstStage.nextTask.project, 'Contract Project')
        assert.equal(firstStage.nextTask.projectId, harness.projectId)
        assert.equal(firstStage.nextTask.resource, 2)

        await assertTaskIds(
          harness.repository.listByWorkspace(harness.personalContext, {
            status: 'done',
          }),
          [task.id],
        )

        const undoResult = await harness.repository.undoCreateNextStage({
          context: harness.personalContext,
          input: firstStage.undo,
          taskId: task.id,
        })

        assert.equal(undoResult.removedTaskId, firstStage.nextTask.id)
        assert.equal(undoResult.currentTask.status, 'todo')
        assert.equal(undoResult.currentTask.completedAt, null)
        assert.equal(undoResult.currentTask.completionType, null)
        assert.equal(undoResult.currentTask.chainId, null)
        assert.equal(undoResult.currentTask.previousTaskId, null)
        assert.equal(undoResult.currentTask.stageIndex, null)
        assert.equal(undoResult.currentTask.stageType, null)
        assert.equal(
          await harness.repository.findById(
            harness.personalContext,
            firstStage.nextTask.id,
          ),
          null,
        )

        const secondStage = await harness.repository.createNextStage({
          context: harness.personalContext,
          input: {
            completeCurrent: false,
            expectedVersion: undoResult.currentTask.version,
            plannedDate: null,
            stageType: 'waiting',
            title: 'Bring parts',
          },
          taskId: task.id,
        })

        assert.equal(secondStage.nextTask.stageType, 'waiting')

        const detachedTask = await harness.repository.detachFromChain({
          context: harness.personalContext,
          expectedVersion: secondStage.nextTask.version,
          taskId: secondStage.nextTask.id,
        })

        assert.equal(detachedTask.status, 'todo')
        assert.equal(detachedTask.completionType, null)
        assert.equal(detachedTask.chainId, null)
        assert.equal(detachedTask.previousTaskId, null)
        assert.equal(detachedTask.stageIndex, null)
        assert.equal(detachedTask.stageType, null)
      } finally {
        await harness.cleanup()
      }
    })

    void test('removes task chain stages consistently', async () => {
      const harness = await input.createHarness()

      try {
        const task = await harness.repository.create({
          context: harness.personalContext,
          input: createTaskInput({
            plannedDate: '2026-05-23',
            project: 'Chain cleanup',
            title: 'Start cleanup chain',
          }),
        })
        const stage = await harness.repository.createNextStage({
          context: harness.personalContext,
          input: {
            completeCurrent: false,
            expectedVersion: task.version,
            plannedDate: null,
            title: 'Cleanup next stage',
          },
          taskId: task.id,
        })

        await harness.repository.remove({
          context: harness.personalContext,
          expectedVersion: stage.nextTask.version,
          taskId: stage.nextTask.id,
        })
        assert.equal(
          await harness.repository.findById(
            harness.personalContext,
            stage.nextTask.id,
          ),
          null,
        )

        await harness.repository.remove({
          context: harness.personalContext,
          expectedVersion: stage.currentTask.version,
          taskId: stage.currentTask.id,
        })
        assert.equal(
          await harness.repository.findById(
            harness.personalContext,
            stage.currentTask.id,
          ),
          null,
        )
      } finally {
        await harness.cleanup()
      }
    })

    void test('одновременное продолжение разных задач в цепочке даёт уникальные номера этапов', async () => {
      const harness = await input.createHarness()
      const { repository, personalContext: context } = harness
      const service = new TaskService(repository)
      try {
        const root = await service.createTask(
          context,
          createTaskInput({ title: 'Показания' }),
        )
        const advance = (
          task: { id: string; version: number },
          title: string,
        ) =>
          service.createNextTaskStage(context, task.id, {
            completeCurrent: false,
            expectedVersion: task.version,
            plannedDate: null,
            title,
          })
        const { currentTask, nextTask } = await advance(root, 'Первый дом')
        const [second, payment] = await Promise.all([
          advance(currentTask, 'Второй дом'),
          advance(nextTask, 'Оплата за первый дом'),
        ])
        assert.equal(second.nextTask.previousTaskId, root.id)
        assert.equal(payment.nextTask.previousTaskId, nextTask.id)
        const chain = (await service.listTasks(context)).filter(
          (task) => task.chainId === nextTask.chainId,
        )
        assert.deepEqual(
          chain.map((task) => task.stageIndex).sort(),
          [1, 2, 3, 4],
        )
      } finally {
        await harness.cleanup()
      }
    })

    void test('accepts only one concurrent next-stage command', async () => {
      const harness = await input.createHarness()

      try {
        const task = await harness.repository.create({
          context: harness.personalContext,
          input: createTaskInput({
            plannedDate: '2026-05-23',
            project: 'Concurrent chain',
            title: 'Start concurrent chain',
          }),
        })
        const results = await Promise.allSettled([
          Promise.resolve().then(() =>
            harness.repository.createNextStage({
              context: harness.personalContext,
              input: {
                chainId: randomUUID(),
                completeCurrent: true,
                expectedVersion: task.version,
                nextTaskId: randomUUID(),
                plannedDate: null,
                title: 'First next stage',
              },
              taskId: task.id,
            }),
          ),
          Promise.resolve().then(() =>
            harness.repository.createNextStage({
              context: harness.personalContext,
              input: {
                chainId: randomUUID(),
                completeCurrent: true,
                expectedVersion: task.version,
                nextTaskId: randomUUID(),
                plannedDate: null,
                title: 'Second next stage',
              },
              taskId: task.id,
            }),
          ),
        ])
        const fulfilled = results.filter(
          (result) => result.status === 'fulfilled',
        )
        const rejected = results.filter(
          (result) => result.status === 'rejected',
        )

        assert.equal(fulfilled.length, 1)
        assert.equal(rejected.length, 1)
        assert.ok(
          rejected[0]?.status === 'rejected' &&
            hasHttpErrorCode(rejected[0].reason, 'task_version_conflict'),
        )

        const tasks = await harness.repository.listByWorkspace(
          harness.personalContext,
        )
        assert.equal(
          tasks.filter((candidate) => candidate.previousTaskId === task.id)
            .length,
          1,
        )
      } finally {
        await harness.cleanup()
      }
    })

    void test('завершение связанной серии в любом пространстве создаёт по одному повтору с чистыми отметками', async () => {
      const harness = await input.createHarness()
      const {
        sharedContext: shared,
        transferPersonalContext: personal,
        repository,
      } = harness
      const service = new TaskService(repository)
      try {
        for (const direction of ['personal', 'shared', 'unchecked']) {
          const seriesId = generateUuidV7()
          const item = { id: generateUuidV7(), title: 'Газ', checked: false }
          const checklist = [
            { id: generateUuidV7(), title: 'Дом', items: [item] },
          ]
          const source = await service.createTask(
            shared,
            createTaskInput({
              title: 'Показания ' + direction,
              checklist,
              plannedDate: '2099-01-31',
              recurrence: {
                seriesId,
                frequency: 'monthly',
                interval: 1,
                daysOfWeek: [],
                startDate: '2099-01-31',
                endDate: null,
                isActive: true,
              },
            }),
          )
          const root =
            direction === 'unchecked'
              ? source
              : await service.updateChecklist(shared, source.id, {
                  itemId: item.id,
                  checked: true,
                  expectedVersion: source.version,
                })
          const copy = await repository.copyToPersonal({
            context: shared,
            expectedVersion: root.version,
            targetWorkspace: harness.personalWorkspace,
            task: root,
          })
          const [context, task] =
            direction === 'shared'
              ? ([shared, root] as const)
              : ([personal, copy] as const)
          const mutationId = generateUuidV7()
          const finish = () =>
            service.setTaskStatus(
              context,
              task.id,
              'done',
              task.version,
              direction === 'unchecked' ? [item.id] : [],
              mutationId,
            )
          const completed = await finish()
          assert.equal((await finish()).version, completed.version)
          await assert.rejects(
            service.setTaskStatus(context, task.id, 'done', task.version),
            (error: unknown) =>
              hasHttpErrorCode(error, 'task_version_conflict'),
          )
          for (const space of [shared, personal]) {
            const rows = (await service.listTasks(space)).filter(
              (row) => row.title === source.title,
            )
            const blocked = space === shared && direction === 'unchecked'
            assert.equal(rows.length, blocked ? 1 : 2)
            assert.equal(
              rows.find((row) => row.plannedDate === '2099-01-31')?.status,
              blocked ? 'todo' : 'done',
            )
            if (blocked) continue
            const next = rows.find((row) => row.status === 'todo')
            assert.equal(next?.plannedDate, '2099-02-28')
            assert.deepEqual(next?.checklist, checklist)
          }
        }
      } finally {
        await harness.cleanup()
      }
    })

    for (const action of ['note', 'date', 'checklist'] as const) {
      void test(
        'не теряет историю общей серии между чтением и записью копии — ' +
          action,
        async () => {
          const h = await input.createHarness()
          const { repository, personalContext: owner, sharedContext: team } = h
          const service = new TaskService(repository)
          try {
            const other = await h.secondMember()
            const item = { id: generateUuidV7(), title: 'Газ', checked: false }
            const input = createTaskInput({
              plannedDate: '2099-01-31',
              recurrence: {
                seriesId: generateUuidV7(),
                frequency: 'monthly',
                interval: 1,
                startDate: '2099-01-31',
                endDate: null,
                daysOfWeek: [],
                isActive: true,
              },
              ...(action === 'checklist'
                ? {
                    checklist: [
                      { id: generateUuidV7(), title: 'Дом', items: [item] },
                    ],
                  }
                : {}),
            })
            const created = await service.createTask(team, input)
            const source =
              action === 'checklist'
                ? await service.updateChecklist(team, created.id, {
                    itemId: item.id,
                    checked: true,
                    expectedVersion: created.version,
                  })
                : created
            const copy = await service.copyTaskToPersonal(
              team,
              source.id,
              source.version,
            )
            // После чтения версии сервисом другой участник успевает завершить
            // месяц. Запись должна проверить историю и внутри транзакции.
            const command = {
              context: owner,
              taskId: copy.id,
              expectedVersion: copy.version,
            }
            await service.setTaskStatus(
              other,
              source.id,
              'done',
              source.version,
            )
            if (action !== 'checklist') {
              const february = (await service.listTasks(other)).find(
                (t) => t.plannedDate === '2099-02-28',
              )!
              await service.setTaskStatus(
                other,
                february.id,
                'done',
                february.version,
              )
            }
            await assert.rejects(
              async () => {
                if (action === 'checklist')
                  return repository.updateChecklist({
                    context: owner,
                    task: copy,
                    checklist: copy.checklist!.map((group) => ({
                      ...group,
                      items: [item],
                    })),
                  })
                if (action === 'date')
                  return repository.updateSchedule({
                    ...command,
                    schedule: {
                      plannedDate: '2099-01-30',
                      plannedStartTime: null,
                      plannedEndTime: null,
                    },
                  })
                return repository.update({
                  ...command,
                  input: { ...input, note: 'Оплачено' },
                })
              },
              { code: 'task_version_conflict' },
            )
            for (let read = 0; read < 2; read++) {
              const personal = await service.listTasks(owner)
              const shared = await service.listTasks(team)
              assert.equal(personal.length, action === 'checklist' ? 2 : 3)
              for (const task of shared) {
                const linked = personal.find(
                  (t) => t.linkedTask?.id === task.id,
                )
                assert.equal(linked?.plannedDate, task.plannedDate)
                assert.equal(linked?.status, task.status)
                assert.deepEqual(linked?.checklist, task.checklist)
              }
            }
          } finally {
            await h.cleanup()
          }
        },
      )
    }

    for (const action of [
      'owner-return',
      'late-completion',
      'late-stage',
      'late-schedule',
      'archive-return',
      'progress-return',
      'undo-stage-archive',
      'undo-stage-progress',
      'replace-middle',
      'replace-after-read',
      'undo-stage',
      'delete-first',
      'delete-next',
      'delete-after-sync',
      'delete-middle',
      'return-with-list',
    ] as const) {
      void test(
        'согласует периоды после действий двух участников — ' + action,
        async () => {
          const h = await input.createHarness()
          const service = new TaskService(h.repository)
          const { sharedContext: team, personalContext: owner } = h
          try {
            const other = await h.secondMember()
            const created = await service.createTask(
              team,
              createTaskInput({
                plannedDate: '2099-01-31',
                recurrence: {
                  frequency: 'monthly',
                  interval: 1,
                  seriesId: generateUuidV7(),
                  startDate: '2099-01-31',
                  endDate: null,
                  daysOfWeek: [],
                  isActive: true,
                },
                ...(action === 'return-with-list'
                  ? {
                      checklist: [
                        {
                          id: generateUuidV7(),
                          title: 'Дом',
                          items: [
                            {
                              id: generateUuidV7(),
                              title: 'Газ',
                              checked: false,
                            },
                          ],
                        },
                      ],
                    }
                  : {}),
              }),
            )
            const root =
              action === 'return-with-list'
                ? await service.updateChecklist(team, created.id, {
                    itemId: created.checklist![0]!.items[0]!.id,
                    checked: true,
                    expectedVersion: created.version,
                  })
                : created
            const copy = await service.copyTaskToPersonal(
              team,
              root.id,
              root.version,
            )
            const stage = action.startsWith('undo-stage')
              ? await service.createNextTaskStage(other, root.id, {
                  completeCurrent: true,
                  expectedVersion: root.version,
                  title: 'Оплата',
                  plannedDate: null,
                })
              : null
            if (!stage)
              await service.setTaskStatus(other, root.id, 'done', root.version)
            const feb = (await service.listTasks(team)).find(
              (t) => t.plannedDate === '2099-02-28',
            )!
            const finishFebruary =
              action !== 'return-with-list' && action !== 'delete-next'
            if (finishFebruary)
              await service.setTaskStatus(other, feb.id, 'done', feb.version)
            const jan = await service.getTask(team, root.id)
            if (action === 'delete-after-sync') await service.listTasks(owner)
            const replacement = action.startsWith('replace-')
            const late = action.startsWith('late-')
            const changedStatus = action.includes('archive')
              ? 'archived'
              : action.includes('progress')
                ? 'in_progress'
                : null
            if (stage)
              await service.undoCreateNextTaskStage(other, root.id, stage.undo)
            else if (replacement) {
              if (action === 'replace-after-read')
                await service.listTasks(owner)
              const middle = await service.getTask(other, feb.id)
              await service.removeTask(other, feb.id, middle.version)
              const reopened = await service.setTaskStatus(
                other,
                jan.id,
                'todo',
                jan.version,
              )
              await service.setTaskStatus(
                other,
                jan.id,
                'done',
                reopened.version,
              )
            } else if (late || changedStatus) {
              await service.setTaskStatus(other, jan.id, 'todo', jan.version)
              if (late) {
                await assert.rejects(
                  async () => {
                    if (action === 'late-stage') {
                      await service.createNextTaskStage(owner, copy.id, {
                        completeCurrent: true,
                        expectedVersion: copy.version,
                        title: 'Оплата',
                        plannedDate: null,
                      })
                    } else if (action === 'late-schedule') {
                      await service.setTaskSchedule(
                        owner,
                        copy.id,
                        {
                          plannedDate: '2099-01-30',
                          plannedStartTime: null,
                          plannedEndTime: null,
                        },
                        copy.version,
                      )
                    } else {
                      await service.setTaskStatus(
                        owner,
                        copy.id,
                        'done',
                        copy.version,
                        [],
                        generateUuidV7(),
                      )
                    }
                  },
                  { code: 'task_version_conflict' },
                )
                assert.equal(
                  (await service.getTask(team, jan.id)).status,
                  'todo',
                )
              }
            } else if (
              action === 'owner-return' ||
              action === 'return-with-list'
            )
              await service.setTaskStatus(team, jan.id, 'todo', jan.version)
            else {
              const removed =
                action === 'delete-next' || action === 'delete-middle'
                  ? await service.getTask(other, feb.id)
                  : jan
              await service.removeTask(other, removed.id, removed.version)
            }
            if (changedStatus) {
              const actor = stage ? other : team
              const current = await service.getTask(actor, root.id)
              await service.setTaskStatus(
                actor,
                root.id,
                changedStatus,
                current.version,
              )
            }
            const remaining = await service.listTasks(team)
            if (replacement) {
              const newFeb = remaining.find(
                (t) => t.plannedDate === '2099-02-28',
              )
              assert.equal(newFeb?.status, 'todo')
              assert.notEqual(newFeb?.id, feb.id)
            }
            const expected = [
              [
                '2099-01-31',
                changedStatus ??
                  (late ||
                  action === 'owner-return' ||
                  action === 'return-with-list' ||
                  stage
                    ? 'todo'
                    : 'done'),
              ],
              ['2099-02-28', finishFebruary ? 'done' : 'todo'],
              ...(finishFebruary ? [['2099-03-31', 'todo']] : []),
            ]
            for (let read = 0; read < 2; read++) {
              const mine = await service.listTasks(owner)
              assert.equal(mine.length, expected.length)
              assert.ok(mine.some((row) => row.id === copy.id))
              for (const [date, status] of expected) {
                const parent =
                  replacement && date === '2099-02-28'
                    ? undefined
                    : remaining.find((t) => t.plannedDate === date)
                const row = mine.find((t) => t.plannedDate === date)
                assert.ok(row)
                assert.equal(row.status, status)
                assert.equal(row.linkedTask?.id, parent?.id)
                if (!parent) assert.equal(row.sourceWorkspace, null)
                if (action === 'return-with-list')
                  assert.equal(
                    row.checklist?.[0]?.items[0]?.checked,
                    date === '2099-01-31',
                  )
              }
            }
          } finally {
            await h.cleanup()
          }
        },
      )
    }

    for (const mode of [
      'second-member',
      'second-stage',
      'second-stage-edited',
      'second-stage-moved',
      'two-periods',
      'two-periods-with-list',
      'before-reopen',
      'late-member',
      'interval',
      'skipped',
      'moved',
      'gaps',
    ]) {
      void test(
        'синхронизирует только соответствующие периоды копии — ' + mode,
        async () => {
          const h = await input.createHarness()
          let today = '2099-01-31'
          const service = new TaskService(
            h.repository,
            () => new Date(today + 'T12:00:00Z'),
          )
          const shared = h.sharedContext
          const personal = h.personalContext
          try {
            const other = await h.secondMember()
            const itemId = generateUuidV7()
            const recurrence = {
              frequency: 'monthly' as const,
              interval: 1,
              seriesId: generateUuidV7(),
              startDate: today,
              endDate: null,
              daysOfWeek: [],
              isActive: true,
            }
            const inputTask = createTaskInput({
              plannedDate: today,
              recurrence,
              checklist: [
                {
                  id: generateUuidV7(),
                  title: 'Дом',
                  items: [{ id: itemId, title: 'Газ', checked: false }],
                },
              ],
            })
            const mark = (ctx: TaskWriteContext, t: StoredTaskRecord) =>
              service.updateChecklist(ctx, t.id, {
                itemId,
                checked: true,
                expectedVersion: t.version,
              })
            const finish = async (
              ctx: TaskWriteContext,
              t: StoredTaskRecord,
            ) => {
              const checked = t.checklist?.[0]?.items[0]?.checked
                ? t
                : await mark(ctx, t)
              return service.setTaskStatus(ctx, t.id, 'done', checked.version)
            }
            const plain = mode === 'two-periods' || mode === 'before-reopen'
            if (plain) delete inputTask.checklist
            const root = await service.createTask(shared, inputTask)
            const ready =
              mode === 'interval' ||
              mode === 'second-member' ||
              mode === 'two-periods-with-list' ||
              mode.startsWith('second-stage')
                ? await mark(shared, root)
                : root
            const copy = await service.copyTaskToPersonal(
              shared,
              root.id,
              ready.version,
            )
            const next = async (ctx: TaskWriteContext, id: string) => {
              const matches = (await service.listTasks(ctx)).filter(
                (t) => t.id !== id,
              )
              assert.equal(matches.length, 1)
              return matches[0]!
            }
            if (mode.startsWith('two-periods') || mode === 'before-reopen') {
              const closed = await service.setTaskStatus(
                other,
                root.id,
                'done',
                ready.version,
              )
              const feb = await next(shared, root.id)
              if (mode === 'before-reopen') {
                await service.setTaskStatus(
                  other,
                  root.id,
                  'todo',
                  closed.version,
                )
              } else if (plain) {
                await service.setTaskStatus(other, feb.id, 'done', feb.version)
              } else await finish(other, feb)
              const team = await service.listTasks(shared)
              // No personal read before the second command.
              for (let i = 0; i < 2; i++) {
                const mine = await service.listTasks(personal)
                if (plain) {
                  assert.equal(mine.length, team.length)
                  for (const row of team) {
                    const local = mine.find((c) => c.linkedTask?.id === row.id)
                    assert.equal(local?.status, row.status)
                    assert.equal(local?.plannedDate, row.plannedDate)
                  }
                } else {
                  assert.equal(mine.length, 2)
                  const local = mine.find((c) => c.linkedTask?.id === feb.id)
                  assert.equal(local?.status, 'todo')
                  assert.equal(local?.checklist?.[0]?.items[0]?.checked, false)
                }
              }
              return
            }
            if (mode.startsWith('second-stage')) {
              const stage = await service.createNextTaskStage(other, root.id, {
                completeCurrent: true,
                expectedVersion: ready.version,
                title: 'Оплата',
                plannedDate: null,
              })
              const february = await next(personal, copy.id)
              assert.equal(february.plannedDate, '2099-02-28')
              assert.equal(
                (await service.getTask(personal, copy.id)).status,
                'done',
              )
              if (mode !== 'second-stage') {
                const changed =
                  mode === 'second-stage-edited'
                    ? await mark(personal, february)
                    : await service.setTaskSchedule(
                        personal,
                        february.id,
                        {
                          plannedDate: '2099-03-03',
                          plannedStartTime: null,
                          plannedEndTime: null,
                        },
                        february.version,
                      )
                const parentId = february.linkedTask!.id
                await service.undoCreateNextTaskStage(
                  other,
                  root.id,
                  stage.undo,
                )
                const kept = await next(personal, copy.id)
                assert.equal(kept.version, changed.version)
                assert.equal(kept.linkedTask?.id, parentId)
                assert.equal((await next(shared, root.id)).id, parentId)
                await finish(other, await service.getTask(other, root.id))
                await mark(other, await next(shared, root.id))
                await finish(personal, kept)
                const march = (await service.listTasks(personal)).find(
                  (t) => t.plannedDate === '2099-03-31',
                )
                assert.ok(march?.linkedTask)
                assert.equal(
                  (await service.getTask(shared, march.linkedTask.id))
                    .plannedDate,
                  '2099-03-31',
                )
                return
              }
              await service.undoCreateNextTaskStage(other, root.id, stage.undo)
              assert.deepEqual(
                (await service.listTasks(personal)).map((t) => [
                  t.id,
                  t.status,
                ]),
                [[copy.id, 'todo']],
              )
              return
            }
            if (mode === 'gaps' || mode === 'second-member') {
              await finish(other, ready)
              const rows = await service.listTasks(personal)
              if (mode === 'gaps') {
                assert.deepEqual(
                  rows.map((t) => t.status),
                  ['todo'],
                )
                return
              }
              assert.equal(rows.find((t) => t.id === copy.id)?.status, 'done')
            } else {
              const current =
                mode === 'interval'
                  ? await service.updateTask(personal, copy.id, {
                      ...inputTask,
                      expectedVersion: copy.version,
                      recurrence: { ...recurrence, interval: 2 },
                    })
                  : copy
              await finish(personal, current)
              if (mode === 'moved') {
                const feb = await next(personal, copy.id)
                await service.setTaskSchedule(
                  personal,
                  feb.id,
                  {
                    plannedDate: '2099-03-03',
                    plannedStartTime: null,
                    plannedEndTime: null,
                  },
                  feb.version,
                )
              }
              if (mode === 'skipped') today = '2099-03-01'
              if (mode !== 'interval')
                await finish(mode === 'skipped' ? shared : other, root)
            }
            const child = await next(personal, copy.id)
            const parent = await next(shared, root.id)
            const separate = mode === 'skipped' || mode === 'interval'
            if (mode === 'moved') assert.equal(child.plannedDate, '2099-03-03')
            if (separate) assert.notEqual(child.plannedDate, parent.plannedDate)
            assert.equal(
              child.linkedTask?.id ?? null,
              separate ? null : parent.id,
            )
            await mark(shared, parent)
            await finish(personal, child)
            assert.equal(
              (await service.getTask(shared, parent.id)).status,
              separate ? 'todo' : 'done',
            )
          } finally {
            await h.cleanup()
          }
        },
      )
    }

    void test('этап отделён от копии, связанные повторы сохраняют связь на три месяца и при отмене', async () => {
      const h = await input.createHarness()
      const service = new TaskService(h.repository)
      const personal = h.personalContext
      const shared = h.sharedContext
      try {
        for (const kind of [
          'stage',
          'undo',
          'edited',
          'delayed',
          'ordinary',
          'shared',
        ]) {
          const itemId = generateUuidV7()
          const seriesId = generateUuidV7()
          const root = await service.createTask(
            shared,
            createTaskInput({
              title: kind,
              plannedDate: '2099-01-31',
              checklist: [
                {
                  id: generateUuidV7(),
                  title: 'Дом',
                  items: [{ id: itemId, title: 'Газ', checked: false }],
                },
              ],
              recurrence: {
                frequency: 'monthly',
                interval: 1,
                seriesId,
                startDate: '2099-01-31',
                endDate: null,
                daysOfWeek: [],
                isActive: true,
              },
            }),
          )
          const mark = (ctx: TaskWriteContext, t: StoredTaskRecord) =>
            service.updateChecklist(ctx, t.id, {
              itemId,
              checked: true,
              expectedVersion: t.version,
            })
          const source = kind === 'delayed' ? root : await mark(shared, root)
          const copy = await service.copyTaskToPersonal(
            shared,
            root.id,
            source.version,
          )
          const list = async (ctx: TaskWriteContext) =>
            (await service.listTasks(ctx)).filter(
              (t) => t.recurrence?.seriesId === seriesId,
            )
          if (kind === 'stage' || kind === 'undo' || kind === 'edited') {
            const result = await service.createNextTaskStage(
              personal,
              copy.id,
              {
                completeCurrent: true,
                expectedVersion: copy.version,
                title: 'Оплата',
                plannedDate: null,
              },
            )
            assert.equal(result.nextTask.linkedTask, null)
            assert.equal(result.nextTask.sourceWorkspace, null)
            assert.equal(
              (await list(shared)).find((t) => t.id === root.id)?.status,
              'done',
            )
            if (kind === 'edited') {
              const nextCopy = (await list(personal)).find(
                (t) => t.id !== copy.id,
              )!
              const edited = await mark(personal, nextCopy)
              await service.undoCreateNextTaskStage(
                personal,
                copy.id,
                result.undo,
              )
              const kept = (await list(personal)).find(
                (t) => t.id === edited.id,
              )
              assert.equal(kept?.checklist?.[0]?.items[0]?.checked, true)
              const counterpart = (await list(shared)).find(
                (t) => t.id === kept?.linkedTask?.id,
              )
              assert.equal(counterpart?.plannedDate, '2099-02-28')
              assert.equal(
                (await list(shared)).find((t) => t.id === root.id)?.status,
                'todo',
              )
              continue
            }
            if (kind === 'undo') {
              await service.undoCreateNextTaskStage(
                personal,
                copy.id,
                result.undo,
              )
              for (const ctx of [personal, shared])
                assert.deepEqual(
                  (await list(ctx)).map((t) => t.status),
                  ['todo'],
                )
              continue
            }
            await service.setTaskStatus(
              personal,
              result.nextTask.id,
              'done',
              result.nextTask.version,
            )
          } else if (kind === 'shared') {
            await service.setTaskStatus(shared, root.id, 'done', source.version)
          } else {
            const ready = kind === 'delayed' ? await mark(personal, copy) : copy
            await service.setTaskStatus(
              personal,
              copy.id,
              'done',
              ready.version,
            )
            if (kind === 'delayed') {
              assert.deepEqual(
                (await list(shared)).map((t) => t.status),
                ['todo'],
              )
              const checked = await mark(shared, source)
              await service.setTaskStatus(
                shared,
                checked.id,
                'done',
                checked.version,
              )
            }
          }
          const day = async (ctx: TaskWriteContext, date: string) => {
            const matches = (await list(ctx)).filter(
              (t) => t.plannedDate === date,
            )
            assert.equal(matches.length, 1)
            return matches[0]!
          }
          const feb = await day(personal, '2099-02-28')
          const febRoot = await day(shared, '2099-02-28')
          assert.equal(feb.linkedTask?.id, febRoot.id)
          await mark(shared, febRoot)
          const checked = await mark(personal, feb)
          await service.setTaskStatus(personal, feb.id, 'done', checked.version)
          assert.equal((await day(shared, '2099-02-28')).status, 'done')
          const march = await day(personal, '2099-03-31')
          assert.equal(
            march.linkedTask?.id,
            (await day(shared, '2099-03-31')).id,
          )
          assert.equal(march.checklist?.[0]?.items[0]?.checked, false)
        }
      } finally {
        await h.cleanup()
      }
    })

    void test('офлайн-завершение до полуночи сохраняет последний день серии при поздней отправке', async () => {
      const harness = await input.createHarness()
      const context = {
        ...harness.personalContext,
        clientTimeZone: 'Asia/Novosibirsk',
      }
      const service = new TaskService(
        harness.repository,
        () => new Date('2099-12-26T07:00:00.000Z'),
      )
      try {
        for (const kind of ['status', 'stage', 'online', 'future']) {
          const seriesId = generateUuidV7()
          const task = await service.createTask(
            context,
            createTaskInput({
              plannedDate: '2099-12-25',
              recurrence: {
                seriesId,
                frequency: 'daily',
                interval: 1,
                daysOfWeek: [],
                startDate: '2099-12-25',
                endDate: '2099-12-26',
                isActive: true,
              },
            }),
          )
          // 23:57 in the action zone but already the next day in the sync zone.
          const completion =
            kind === 'online'
              ? undefined
              : {
                  instantUtc:
                    kind === 'future'
                      ? '2100-01-01T12:00:00.000Z'
                      : '2099-12-25T20:57:00.000Z',
                  timeZone: 'Europe/Moscow',
                }
          const closed =
            kind === 'stage'
              ? (
                  await service.createNextTaskStage(context, task.id, {
                    completeCurrent: true,
                    expectedVersion: task.version,
                    completion,
                    plannedDate: null,
                    title: 'Оплатить',
                  })
                ).currentTask
              : await service.setTaskStatus(
                  context,
                  task.id,
                  'done',
                  task.version,
                  undefined,
                  generateUuidV7(),
                  completion,
                )
          const offline = kind === 'stage' || kind === 'status'
          assert.equal(
            closed.completedAt,
            offline ? completion?.instantUtc : '2099-12-26T07:00:00.000Z',
          )
          const next = (await service.listTasks(context)).filter(
            (row) =>
              row.id !== task.id && row.recurrence?.seriesId === seriesId,
          )
          assert.deepEqual(
            next.map((row) => row.plannedDate),
            offline ? ['2099-12-26'] : [],
          )
        }
      } finally {
        await harness.cleanup()
      }
    })

    void test('keeps shared to personal task transfer semantics consistent', async () => {
      const harness = await input.createHarness()

      try {
        const sharedTask = await harness.repository.create({
          context: harness.sharedContext,
          input: createTaskInput({
            plannedDate: '2026-05-23',
            plannedStartTime: '09:00',
            project: 'Shared project',
            requiresConfirmation: true,
            title: 'Shared task',
          }),
        })
        const personalCopy = await harness.repository.copyToPersonal({
          context: harness.sharedContext,
          expectedVersion: sharedTask.version,
          targetWorkspace: harness.personalWorkspace,
          task: sharedTask,
        })

        assert.equal(personalCopy.workspaceId, harness.personalWorkspace.id)
        assert.deepEqual(personalCopy.linkedTask, {
          id: sharedTask.id,
          workspaceId: harness.sharedContext.workspaceId,
        })
        assert.deepEqual(personalCopy.sourceWorkspace, {
          id: harness.sharedContext.workspaceId,
          name: harness.sharedContext.workspaceName,
        })
        assert.equal(personalCopy.project, '')
        assert.equal(personalCopy.projectId, null)
        assert.equal(personalCopy.requiresConfirmation, false)

        await harness.repository.updateStatus({
          context: harness.transferPersonalContext,
          expectedVersion: personalCopy.version,
          status: 'done',
          taskId: personalCopy.id,
        })

        const syncedSharedTask = await harness.repository.findById(
          harness.sharedContext,
          sharedTask.id,
        )

        assert.equal(syncedSharedTask?.status, 'done')

        const taskToMove = await harness.repository.create({
          context: harness.sharedContext,
          input: createTaskInput({
            title: 'Move me',
          }),
        })
        const movedTask = await harness.repository.moveToPersonal({
          context: harness.sharedContext,
          expectedVersion: taskToMove.version,
          targetWorkspace: harness.personalWorkspace,
          task: taskToMove,
        })

        assert.equal(movedTask.workspaceId, harness.personalWorkspace.id)
        assert.equal(movedTask.linkedTask, null)
        assert.equal(movedTask.sourceWorkspace, null)
        assert.equal(
          await harness.repository.findById(
            harness.sharedContext,
            taskToMove.id,
          ),
          null,
        )
        assert.equal(
          (
            await harness.repository.findById(
              harness.transferPersonalContext,
              movedTask.id,
            )
          )?.id,
          movedTask.id,
        )
      } finally {
        await harness.cleanup()
      }
    })
  })
}

export function createTaskInput(
  overrides: Partial<NewTaskInput> = {},
): NewTaskInput {
  return {
    assigneeUserId: null,
    dueDate: null,
    icon: '',
    importance: 'not_important',
    necessity: 'desired',
    note: '',
    plannedDate: null,
    plannedEndTime: null,
    plannedStartTime: null,
    project: '',
    projectId: null,
    recurrence: null,
    remindBeforeStart: false,
    resource: null,
    requiresConfirmation: false,
    routine: null,
    sphereId: null,
    title: 'Contract task',
    urgency: 'not_urgent',
    ...overrides,
  }
}

function createTaskUpdateInput(
  overrides: Partial<TaskUpdateInput> = {},
): TaskUpdateInput {
  const { id: _id, ...input } = createTaskInput()

  return {
    ...input,
    ...overrides,
  }
}

async function assertTaskIds(
  actual: Promise<StoredTaskRecord[]>,
  expectedIds: string[],
): Promise<void> {
  assert.deepEqual(
    (await actual).map((task) => task.id).sort(),
    [...expectedIds].sort(),
  )
}

function hasHttpErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  )
}
