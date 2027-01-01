import 'fake-indexeddb/auto'

import type {
  LifeSphereRecord,
  NewLifeSphereInput,
  NewTaskInput,
  TaskRecord,
  TaskUpdateInput,
} from '@planner/contracts'
import { generateUuidV7 } from '@planner/contracts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  canReviewTaskConflict,
  conflictSnapshot,
  groupPlannerOfflineConflicts,
  inspectStageConflicts,
  reviewChecklist,
} from './offline-planner-conflicts'
import {
  clearPlannerOfflineWorkspaceData,
  countConflictedPlannerOfflineMutations,
  countRetryablePlannerOfflineMutations,
  enqueuePlannerOfflineMutation,
  getLastTaskEventId,
  getPlannerDataLastSuccessfulSyncAt,
  listPlannerOfflineMutations,
  loadCachedLifeSphereRecords,
  loadCachedTaskRecords,
  replaceCachedTaskRecords,
  replaceCachedTaskRecordsFromServer,
  resetPlannerOfflineDatabaseForTests,
  resetPlannerOfflineRuntimeForTests,
  resolvePlannerOfflineConflict,
  setPlannerDataLastSuccessfulSyncAt,
} from './offline-planner-store'
import { drainPlannerOfflineQueue } from './offline-planner-sync'
import { changedTaskFields } from './offline-task-edits'
import { type PlannerApiClient, PlannerApiError } from './planner-api'

const WORKSPACE_ID = 'workspace-1'
const ACTOR_USER_ID = 'user-1'

const createInput: NewTaskInput = {
  assigneeUserId: null,
  dueDate: null,
  id: '01963dd0-7f58-7de6-9c7f-9a5f7bdfd8b2',
  note: '',
  plannedDate: null,
  plannedEndTime: null,
  plannedStartTime: null,
  project: '',
  projectId: null,
  resource: null,
  requiresConfirmation: false,
  sphereId: null,
  title: 'Offline task',
}

const updateInput: TaskUpdateInput = {
  assigneeUserId: null,
  dueDate: null,
  note: '',
  plannedDate: null,
  plannedEndTime: null,
  plannedStartTime: null,
  project: '',
  projectId: null,
  resource: null,
  requiresConfirmation: false,
  sphereId: null,
  title: 'Offline task',
}

const createSphereInput: NewLifeSphereInput = {
  color: '#2f6f62',
  description: 'Offline sphere',
  icon: 'folder',
  id: '01963dd0-7f58-7de6-9c7f-9a5f7bdfd8b3',
  name: 'Offline sphere',
}

describe('offline planner sync', () => {
  beforeEach(async () => {
    await resetPlannerOfflineDatabaseForTests()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('повреждённая строка из старой очереди не задерживает другие задачи', async () => {
    const base = { actorUserId: ACTOR_USER_ID, workspaceId: WORKSPACE_ID }
    const groupId = '01963dd0-7f58-7de6-9c7f-9a5f7bdfd8c1'
    const itemId = '01963dd0-7f58-7de6-9c7f-9a5f7bdfd8c2'
    const createTask = vi
      .fn()
      .mockImplementation((input: NewTaskInput) =>
        Promise.resolve(createTaskRecord(input.id!)),
      )
    const api = createPlannerApiClientMock({ createTask })
    const bad = await enqueuePlannerOfflineMutation({
      ...base,
      type: 'task.create',
      taskId: 'bad',
      input: {
        ...createInput,
        id: 'bad',
        checklist: [
          {
            title: 'Дом\ud83c 1',
            id: groupId,
            items: [{ id: itemId, title: 'Газ', checked: false }],
          },
        ],
      },
    })
    await enqueuePlannerOfflineMutation({
      ...base,
      type: 'task.create',
      taskId: 'independent',
      input: { ...createInput, id: 'independent' },
    })
    expect(await drainPlannerOfflineQueue({ ...base, api })).toMatchObject({
      synced: 1,
      failed: 0,
      conflicted: 1,
    })
    expect(createTask).toHaveBeenCalledTimes(1)
    expect(
      await listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID),
    ).toMatchObject([
      {
        status: 'conflicted',
        taskId: 'bad',
        conflictCode: 'invalid_checklist_text',
      },
    ])
    await resolvePlannerOfflineConflict(WORKSPACE_ID, ACTOR_USER_ID, bad!.id, {
      type: 'repair-checklist',
      titles: { [groupId]: 'Дом 1' },
    })
    expect(await drainPlannerOfflineQueue({ ...base, api })).toMatchObject({
      synced: 1,
      failed: 0,
      conflicted: 0,
    })
    expect(createTask.mock.calls[1]?.[0]).toMatchObject({
      checklist: [{ title: 'Дом 1', items: [{ id: itemId, title: 'Газ' }] }],
    })
  })

  it('повторно отправляет перенос с прежним идентификатором операции', async () => {
    const base = { actorUserId: ACTOR_USER_ID, workspaceId: WORKSPACE_ID }
    const schedule = {
      plannedDate: '2099-01-19',
      plannedStartTime: null,
      plannedEndTime: null,
    }
    const queued = await enqueuePlannerOfflineMutation({
      ...base,
      type: 'task.schedule.update',
      taskId: 't',
      schedule,
      expectedVersion: 1,
    })
    const setTaskSchedule = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValue({ ...createTaskRecord('t'), version: 2 })
    const api = createPlannerApiClientMock({ setTaskSchedule })
    await drainPlannerOfflineQueue({ ...base, api })
    await drainPlannerOfflineQueue({ ...base, api })
    expect(setTaskSchedule).toHaveBeenCalledTimes(2)
    expect(setTaskSchedule.mock.calls[0]).toEqual([
      't',
      { schedule, expectedVersion: 1, mutationId: queued!.id },
    ])
    expect(setTaskSchedule.mock.calls[1]).toEqual(setTaskSchedule.mock.calls[0])
  })

  it('при смене версии пространства новый клиент отправляет только новый ввод', async () => {
    const base = { actorUserId: ACTOR_USER_ID, workspaceId: WORKSPACE_ID }
    const key = 'planner.workspaceWriteEpoch:' + WORKSPACE_ID
    const createTask = vi.fn().mockResolvedValue(createTaskRecord('new'))
    const api = createPlannerApiClientMock({ createTask })
    try {
      await enqueuePlannerOfflineMutation({
        ...base,
        type: 'task.create',
        taskId: 'old',
        input: { ...createInput, id: 'old' },
      })
      localStorage.setItem(key, '1')
      await enqueuePlannerOfflineMutation({
        ...base,
        type: 'task.create',
        taskId: 'new',
        input: { ...createInput, id: 'new' },
      })
      await drainPlannerOfflineQueue({ ...base, api })
      expect(createTask).not.toHaveBeenCalled()
      expect(
        await drainPlannerOfflineQueue({
          ...base,
          api: { ...api, writeEpoch: '1' },
        }),
      ).toMatchObject({ synced: 1, conflicted: 1 })
      expect(createTask).toHaveBeenCalledExactlyOnceWith({
        ...createInput,
        id: 'new',
      })
      expect(
        await listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID),
      ).toMatchObject([
        { taskId: 'old', writeEpoch: '0', conflictCode: 'workspace_restored' },
      ])
    } finally {
      localStorage.removeItem(key)
    }
  })

  it('передаёт отметки перед завершением и сохраняет подтверждение пропусков', async () => {
    const base = {
      actorUserId: ACTOR_USER_ID,
      workspaceId: WORKSPACE_ID,
      taskId: 'reading',
    }
    const updateChecklist = vi
      .fn()
      .mockResolvedValue({ ...createTaskRecord(base.taskId), version: 2 })
    const setTaskStatus = vi.fn().mockResolvedValue({
      ...createTaskRecord(base.taskId),
      status: 'done',
      version: 3,
    })
    const api = createPlannerApiClientMock({ updateChecklist, setTaskStatus })
    const mark = await enqueuePlannerOfflineMutation({
      ...base,
      type: 'task.checklist.update',
      expectedVersion: 1,
      itemId: 'gas',
      checked: true,
    })
    const completion = {
      instantUtc: '2026-12-25T16:57:00.000Z',
      timeZone: 'Asia/Novosibirsk',
    }
    const finish = await enqueuePlannerOfflineMutation({
      ...base,
      completion,
      type: 'task.status.update',
      expectedVersion: 2,
      statusValue: 'done',
      confirmedUncheckedIds: ['light'],
    })
    const result = await drainPlannerOfflineQueue({ ...base, api })
    expect(result.synced).toBe(2)
    expect(updateChecklist).toHaveBeenCalledWith(base.taskId, {
      mutationId: mark!.id,
      itemId: 'gas',
      checked: true,
      expectedVersion: 1,
    })
    expect(setTaskStatus).toHaveBeenCalledWith(base.taskId, {
      mutationId: finish!.id,
      completion,
      status: 'done',
      confirmedUncheckedIds: ['light'],
      expectedVersion: 2,
    })
    expect(updateChecklist).toHaveBeenCalledBefore(setTaskStatus)
  })

  it('подтверждение из другой вкладки не удаляет новый пункт или изменённую команду', async () => {
    const base = {
      workspaceId: WORKSPACE_ID,
      actorUserId: ACTOR_USER_ID,
      taskId: 'meter',
    }
    const api = createPlannerApiClientMock({
      updateChecklist: vi.fn().mockRejectedValue(
        new PlannerApiError('Конфликт', {
          status: 409,
          code: 'task_version_conflict',
        }),
      ),
    })
    const mark = (itemId: string) =>
      enqueuePlannerOfflineMutation({
        ...base,
        type: 'task.checklist.update',
        itemId,
        checked: true,
        expectedVersion: 1,
      })
    await mark('gas')
    await drainPlannerOfflineQueue({ ...base, api })
    const read = () => listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID)
    const [group] = groupPlannerOfflineConflicts(await read())
    const seen = conflictSnapshot(group!)
    const discard = (snapshot: typeof seen) =>
      resolvePlannerOfflineConflict(WORKSPACE_ID, ACTOR_USER_ID, group!.id, {
        type: 'discard',
        snapshot,
      })
    await mark('light')
    await expect(discard(seen)).rejects.toThrow(/Группа изменилась/)
    await drainPlannerOfflineQueue({ ...base, api })
    const current = await read()
    const snapshot = conflictSnapshot(groupPlannerOfflineConflicts(current)[0]!)
    await expect(discard(seen)).rejects.toThrow(/Группа изменилась/)
    await expect(discard([...snapshot].reverse())).rejects.toThrow(
      /Группа изменилась/,
    )
    await expect(
      discard(snapshot.map((op) => ({ ...op, status: 'pending' }))),
    ).rejects.toThrow(/Группа изменилась/)
    await expect(
      discard(snapshot.map((op) => ({ ...op, updatedAt: 'earlier' }))),
    ).rejects.toThrow(/Группа изменилась/)
    expect(await read()).toEqual(current)
    expect(current).toHaveLength(2)
    await discard(snapshot)
    expect(await read()).toHaveLength(0)
  })

  it.each(['edit', 'separate-stage', 'held', 'held-stage'])(
    'не отправляет отменённое завершение между командами — %s',
    async (mode) => {
      const base = {
        workspaceId: WORKSPACE_ID,
        actorUserId: ACTOR_USER_ID,
        taskId: 'bill',
      }
      const task = { ...createTaskRecord(base.taskId), version: 2 }
      const next = createTaskRecord('next')
      const held = mode.startsWith('held')
      const combined = mode === 'held-stage'
      const back = () =>
        enqueuePlannerOfflineMutation({
          ...base,
          type: 'task.status.update',
          statusValue: 'todo',
          expectedVersion: held ? 3 : 4,
        })
      const api = createPlannerApiClientMock({
        updateChecklist: vi.fn().mockImplementation(async () => {
          if (held) await back()
          return task
        }),
        getTask: vi.fn().mockResolvedValue(task),
        setTaskStatus: vi.fn().mockResolvedValue(task),
        updateTask: vi.fn().mockResolvedValue({ ...task, version: 3 }),
        createNextTaskStage: vi.fn().mockResolvedValue({
          currentTask: { ...task, version: 3 },
          nextTask: next,
        }),
      })
      await enqueuePlannerOfflineMutation({
        ...base,
        type: 'task.checklist.update',
        itemId: 'gas',
        checked: true,
        expectedVersion: 1,
      })
      if (!combined)
        await enqueuePlannerOfflineMutation({
          ...base,
          type: 'task.status.update',
          statusValue: 'done',
          expectedVersion: 2,
        })
      if (mode === 'edit')
        await enqueuePlannerOfflineMutation({
          ...base,
          type: 'task.update',
          input: { ...updateInput, expectedVersion: 3 },
          expectedVersion: 3,
        })
      if (combined || mode === 'separate-stage') {
        const expectedVersion = combined ? 2 : 3
        await enqueuePlannerOfflineMutation(
          {
            ...base,
            type: 'task.next-stage',
            expectedVersion,
            nextTaskId: next.id,
            input: {
              chainId: 'chain',
              nextTaskId: next.id,
              title: 'Этап',
              completeCurrent: combined,
              plannedDate: null,
              expectedVersion,
            },
          },
          { optimisticTasks: [task, next] },
        )
      }
      if (!held) await back()
      await drainPlannerOfflineQueue({ ...base, api })
      expect(api.setTaskStatus).not.toHaveBeenCalled()
      expect(api.updateChecklist).toHaveBeenCalledTimes(1)
      if (mode === 'edit')
        expect(api.updateTask).toHaveBeenCalledExactlyOnceWith(task.id, {
          ...updateInput,
          expectedVersion: 2,
        })
      if (mode.endsWith('stage'))
        expect(api.createNextTaskStage).toHaveBeenCalledExactlyOnceWith(
          task.id,
          expect.objectContaining({
            nextTaskId: next.id,
            completeCurrent: false,
            expectedVersion: 2,
          }),
        )
      expect(
        await listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID),
      ).toEqual([])
    },
  )

  it.each(['edit', 'finish', 'keep', 'reopen', 'cancel'])(
    'после сверки сохраняет изменения нового этапа — %s',
    async (mode) => {
      const base = {
        workspaceId: WORKSPACE_ID,
        actorUserId: ACTOR_USER_ID,
        taskId: 'bill',
      }
      const next = createTaskRecord('next')
      const closed = mode === 'keep' || mode === 'reopen'
      const serverTask: TaskRecord = {
        ...createTaskRecord(base.taskId),
        status: closed ? 'done' : 'todo',
        version: 4,
        checklist: [
          {
            id: 'home',
            title: 'Дом',
            items: [
              { id: 'gas', title: 'Газ', checked: false },
              { id: 'light', title: 'Свет', checked: true },
            ],
          },
        ],
      }
      const api = createPlannerApiClientMock({
        updateChecklist: vi
          .fn()
          .mockRejectedValueOnce(
            new PlannerApiError('Конфликт', {
              status: 409,
              code: 'task_version_conflict',
            }),
          )
          .mockResolvedValue({ ...serverTask, version: closed ? 6 : 5 }),
        setTaskStatus: vi
          .fn()
          .mockImplementation((id: string) =>
            Promise.resolve(
              id === next.id
                ? { ...next, status: 'done', version: 3 }
                : { ...serverTask, status: 'todo', version: 5 },
            ),
          ),
        updateTask: vi
          .fn()
          .mockResolvedValue({ ...next, title: 'Новый заголовок', version: 2 }),
        createNextTaskStage: vi.fn().mockResolvedValue({
          currentTask: { ...serverTask, version: 7 },
          nextTask: next,
        }),
      })
      await enqueuePlannerOfflineMutation({
        ...base,
        type: 'task.checklist.update',
        itemId: 'gas',
        checked: true,
        expectedVersion: 1,
      })
      await enqueuePlannerOfflineMutation(
        {
          ...base,
          type: 'task.next-stage',
          expectedVersion: 2,
          nextTaskId: next.id,
          input: {
            chainId: 'chain',
            nextTaskId: next.id,
            title: 'Этап',
            completeCurrent: true,
            plannedDate: null,
            expectedVersion: 2,
          },
        },
        { optimisticTasks: [serverTask, next] },
      )
      await enqueuePlannerOfflineMutation({
        ...base,
        type: 'task.update',
        taskId: next.id,
        input: { ...updateInput, title: 'Новый заголовок', expectedVersion: 1 },
        expectedVersion: 1,
      })
      if (mode !== 'edit')
        await enqueuePlannerOfflineMutation({
          ...base,
          type: 'task.status.update',
          taskId: next.id,
          statusValue: 'done',
          expectedVersion: 2,
        })
      if (mode === 'cancel') {
        await enqueuePlannerOfflineMutation({
          ...base,
          type: 'task.status.update',
          statusValue: 'todo',
          expectedVersion: 3,
        })
        await enqueuePlannerOfflineMutation({
          ...base,
          type: 'task.checklist.update',
          itemId: 'light',
          checked: false,
          expectedVersion: 4,
        })
      }
      const queued = () =>
        listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID)
      await drainPlannerOfflineQueue({ ...base, api })
      const mutations = await queued()
      expect(mutations.every((op) => op.status === 'conflicted')).toBe(true)
      await resolvePlannerOfflineConflict(
        WORKSPACE_ID,
        ACTOR_USER_ID,
        mutations[0]!.id,
        {
          type: 'review-checklist',
          serverTask,
          keepServer: [],
          mutationIds: mutations.map((op) => op.id),
          ...(closed ? { reopen: mode === 'reopen' } : {}),
        },
      )
      expect((await queued()).map((op) => op.type)).toEqual([
        ...(mode === 'reopen' ? ['task.status.update'] : []),
        ...(mode === 'keep' ? [] : ['task.checklist.update']),
        ...(mode === 'cancel' ? ['task.checklist.update'] : []),
        'task.next-stage',
        'task.update',
        ...(mode === 'edit' ? [] : ['task.status.update']),
      ])
      await drainPlannerOfflineQueue({ ...base, api })
      expect(api.createNextTaskStage).toHaveBeenCalledExactlyOnceWith(
        base.taskId,
        expect.objectContaining({
          nextTaskId: next.id,
          completeCurrent: !closed && mode !== 'cancel',
        }),
      )
      expect(api.updateTask).toHaveBeenCalledExactlyOnceWith(
        next.id,
        expect.objectContaining({
          expectedVersion: 1,
          title: 'Новый заголовок',
        }),
      )
      if (mode !== 'edit')
        expect(api.setTaskStatus).toHaveBeenLastCalledWith(
          next.id,
          expect.objectContaining({ status: 'done', expectedVersion: 2 }),
        )
      expect(await queued()).toEqual([])
    },
  )

  it.each([
    'simple',
    'stage',
    'continued',
    'stage-continued',
    'retry',
    'two-cycles',
  ])(
    'отмена до синхронизации не отправляет завершение и сохраняет остальные действия (%s)',
    async (mode) => {
      const base = {
        actorUserId: ACTOR_USER_ID,
        workspaceId: WORKSPACE_ID,
        taskId: 'monthly',
      }
      const source = createTaskRecord(base.taskId)
      const next = createTaskRecord('next')
      const stage = mode.startsWith('stage')
      const continued = mode.endsWith('continued')
      const api = createPlannerApiClientMock({
        getTask: vi.fn().mockResolvedValue(source),
        setTaskStatus: vi.fn().mockResolvedValue(source),
        createNextTaskStage: vi.fn().mockResolvedValue({
          currentTask: { ...source, version: 2 },
          nextTask: next,
        }),
        updateChecklist: vi
          .fn()
          .mockResolvedValue({ ...source, version: stage ? 3 : 2 }),
      })
      const done = {
        ...base,
        type: 'task.status.update' as const,
        expectedVersion: 1,
        statusValue: 'done' as const,
      }
      if (stage) {
        await enqueuePlannerOfflineMutation(
          {
            ...base,
            type: 'task.next-stage',
            expectedVersion: 1,
            nextTaskId: next.id,
            input: {
              chainId: 'chain',
              nextTaskId: next.id,
              title: 'Этап',
              plannedDate: null,
              completeCurrent: true,
              expectedVersion: 1,
              confirmedUncheckedIds: ['light'],
              completion: {
                instantUtc: '2026-12-25T23:59:00.000Z',
                timeZone: 'UTC',
              },
            },
          },
          {
            optimisticTasks: [{ ...source, version: 2, status: 'done' }, next],
          },
        )
      } else {
        await enqueuePlannerOfflineMutation(done)
      }
      const back = { ...done, statusValue: 'todo' as const, expectedVersion: 2 }
      await enqueuePlannerOfflineMutation(back, {
        optimisticTask: { ...source, version: 3 },
      })
      if (mode === 'two-cycles') {
        await enqueuePlannerOfflineMutation({ ...done, expectedVersion: 3 })
        await enqueuePlannerOfflineMutation({ ...back, expectedVersion: 4 })
      }
      if (continued)
        await enqueuePlannerOfflineMutation({
          ...base,
          type: 'task.checklist.update',
          itemId: 'light',
          checked: true,
          expectedVersion: 3,
        })
      if (mode === 'retry') {
        vi.mocked(api.getTask).mockRejectedValueOnce(new Error('Нет сети'))
        expect(await drainPlannerOfflineQueue({ ...base, api })).toMatchObject({
          failed: 1,
        })
        expect(
          await listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID),
        ).toHaveLength(2)
      }
      await drainPlannerOfflineQueue({ ...base, api })
      expect(api.setTaskStatus).not.toHaveBeenCalled()
      expect(api.createNextTaskStage).toHaveBeenCalledTimes(stage ? 1 : 0)
      if (stage)
        expect(api.createNextTaskStage).toHaveBeenCalledWith(source.id, {
          chainId: 'chain',
          nextTaskId: next.id,
          title: 'Этап',
          plannedDate: null,
          completeCurrent: false,
          expectedVersion: 1,
        })
      if (continued)
        expect(api.updateChecklist).toHaveBeenCalledWith(
          source.id,
          expect.objectContaining({
            expectedVersion: stage ? 2 : 1,
            checked: true,
          }),
        )
      expect(
        await listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID),
      ).toEqual([])
    },
  )

  it.each([false, true])(
    'сверяет отмену после потери ответа, сервер принял завершение — %s',
    async (accepted) => {
      const base = {
        actorUserId: ACTOR_USER_ID,
        workspaceId: WORKSPACE_ID,
        taskId: 'bill',
      }
      const task = createTaskRecord(base.taskId)
      const done = { ...task, version: 2, status: 'done' as const }
      const api = createPlannerApiClientMock({
        getTask: vi.fn().mockResolvedValue(accepted ? done : task),
        setTaskStatus: vi
          .fn()
          .mockRejectedValueOnce(new Error('Обрыв сети'))
          .mockResolvedValueOnce(done)
          .mockResolvedValueOnce({ ...task, version: 3 }),
      })
      const op = await enqueuePlannerOfflineMutation({
        ...base,
        type: 'task.status.update',
        statusValue: 'done',
        expectedVersion: 1,
      })
      await drainPlannerOfflineQueue({ ...base, api })
      await enqueuePlannerOfflineMutation({
        ...base,
        type: 'task.status.update',
        statusValue: 'todo',
        expectedVersion: 2,
      })
      await drainPlannerOfflineQueue({ ...base, api })
      expect(api.setTaskStatus).toHaveBeenCalledTimes(accepted ? 3 : 1)
      if (accepted) {
        expect(api.setTaskStatus).toHaveBeenNthCalledWith(2, task.id, {
          expectedVersion: 1,
          mutationId: op!.id,
          status: 'done',
        })
        expect(api.setTaskStatus).toHaveBeenLastCalledWith(
          task.id,
          expect.objectContaining({ expectedVersion: 2, status: 'todo' }),
        )
      }
      expect(
        await listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID),
      ).toEqual([])
    },
  )

  it('сохраняет новую отметку из другой вкладки, пока проверяется отмена', async () => {
    const base = {
      actorUserId: ACTOR_USER_ID,
      workspaceId: WORKSPACE_ID,
      taskId: 'bill',
    }
    const task = createTaskRecord(base.taskId)
    const api = createPlannerApiClientMock({
      getTask: vi
        .fn()
        .mockImplementationOnce(async () => {
          await enqueuePlannerOfflineMutation({
            ...base,
            type: 'task.checklist.update',
            itemId: 'gas',
            checked: true,
            expectedVersion: 3,
          })
          return task
        })
        .mockResolvedValue(task),
      setTaskStatus: vi.fn(),
      updateChecklist: vi.fn().mockResolvedValue({ ...task, version: 2 }),
    })
    await enqueuePlannerOfflineMutation({
      ...base,
      type: 'task.status.update',
      statusValue: 'done',
      expectedVersion: 1,
    })
    await enqueuePlannerOfflineMutation({
      ...base,
      type: 'task.status.update',
      statusValue: 'todo',
      expectedVersion: 2,
    })
    await drainPlannerOfflineQueue({ ...base, api })
    expect(
      await listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID),
    ).toHaveLength(3)
    await drainPlannerOfflineQueue({ ...base, api })
    expect(api.setTaskStatus).not.toHaveBeenCalled()
    expect(api.updateChecklist).toHaveBeenCalledExactlyOnceWith(
      task.id,
      expect.objectContaining({
        itemId: 'gas',
        checked: true,
        expectedVersion: 1,
      }),
    )
    expect(
      await listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID),
    ).toEqual([])
  })

  it('после сверки отправляет только подтверждённый возврат на показанной версии', async () => {
    const base = {
      actorUserId: ACTOR_USER_ID,
      workspaceId: WORKSPACE_ID,
      taskId: 'monthly',
    }
    const setTaskStatus = vi
      .fn()
      .mockResolvedValue({ ...createTaskRecord(base.taskId), version: 6 })
    const api = createPlannerApiClientMock({
      setTaskStatus,
      getTask: vi.fn().mockResolvedValue({
        ...createTaskRecord(base.taskId),
        status: 'done',
        version: 5,
      }),
    })
    for (const [i, statusValue] of (['done', 'todo'] as const).entries()) {
      await enqueuePlannerOfflineMutation({
        ...base,
        type: 'task.status.update',
        expectedVersion: i + 1,
        statusValue,
      })
    }
    expect(await drainPlannerOfflineQueue({ ...base, api })).toMatchObject({
      conflicted: 2,
    })
    const saved = await listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID)
    const apply = (mutationIds: string[]) =>
      resolvePlannerOfflineConflict(WORKSPACE_ID, ACTOR_USER_ID, saved[0]!.id, {
        type: 'review-status',
        serverTask: {
          ...createTaskRecord(base.taskId),
          status: 'done',
          version: 5,
        },
        mutationIds,
        reopen: true,
      })
    await expect(apply([saved[0]!.id])).rejects.toThrow(
      /Статус задачи изменился/,
    )
    expect(
      await listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID),
    ).toEqual(saved)
    await apply(saved.map((op) => op.id))
    expect(await drainPlannerOfflineQueue({ ...base, api })).toMatchObject({
      synced: 1,
    })
    expect(setTaskStatus).toHaveBeenCalledTimes(1)
    expect(setTaskStatus).toHaveBeenLastCalledWith(base.taskId, {
      mutationId: saved[1]!.id,
      status: 'todo',
      expectedVersion: 5,
    })
  })

  it.each([
    'closed',
    'reopen',
    'active',
    'continued',
    'cycles',
    'closed-continued',
    'refinish',
  ])(
    'восстанавливает заблокированный этап при сверке с другим устройством, режим %s',
    async (mode) => {
      const continued = [
        'continued',
        'cycles',
        'refinish',
        'closed-continued',
      ].includes(mode)
      const reopen = mode === 'reopen' || mode === 'closed-continued'
      const active = mode === 'active' || (continued && !reopen)
      const base = {
        workspaceId: WORKSPACE_ID,
        actorUserId: ACTOR_USER_ID,
        taskId: 'reading',
      }
      const completion = {
        instantUtc: '2026-12-25T23:57:00.000Z',
        timeZone: 'UTC',
      }
      const input = {
        chainId: 'chain',
        nextTaskId: 'new',
        title: 'Платёж',
        note: 'Квитанция за декабрь',
        plannedDate: '2026-12-26',
        completeCurrent: true,
        confirmedUncheckedIds: ['light'],
        completion,
        expectedVersion: 2,
      }
      const serverTask: TaskRecord = {
        ...createTaskRecord(base.taskId),
        status: active ? 'todo' : 'done',
        version: 4,
        checklist: [
          {
            id: 'home',
            title: 'Дом',
            items: [
              { id: 'gas', title: 'Газ', checked: false },
              { id: 'light', title: 'Свет', checked: false },
            ],
          },
        ],
      }
      const api = createPlannerApiClientMock({
        updateChecklist: vi
          .fn()
          .mockRejectedValueOnce(
            new PlannerApiError('Конфликт', {
              status: 409,
              code: 'task_version_conflict',
            }),
          )
          .mockResolvedValue({
            ...serverTask,
            status: 'todo',
            version: active ? 5 : 6,
          }),
        setTaskStatus: vi
          .fn()
          .mockResolvedValue({ ...serverTask, status: 'todo', version: 5 }),
        createNextTaskStage: vi.fn().mockResolvedValue({
          currentTask: {
            ...serverTask,
            status: reopen || active ? 'todo' : 'done',
            version: reopen ? 7 : 5,
          },
          nextTask: createTaskRecord(input.nextTaskId),
        }),
      })
      await enqueuePlannerOfflineMutation({
        ...base,
        type: 'task.checklist.update',
        itemId: 'gas',
        checked: true,
        expectedVersion: 1,
      })
      await enqueuePlannerOfflineMutation(
        {
          ...base,
          type: 'task.next-stage',
          nextTaskId: input.nextTaskId,
          input,
          expectedVersion: 2,
        },
        {
          optimisticTasks: [
            createTaskRecord(base.taskId),
            createTaskRecord(input.nextTaskId),
          ],
        },
      )
      if (reopen || active)
        await enqueuePlannerOfflineMutation({
          ...base,
          type: 'task.status.update',
          statusValue: 'todo',
          expectedVersion: 3,
        })
      if (mode === 'cycles') {
        await enqueuePlannerOfflineMutation({
          ...base,
          type: 'task.status.update',
          statusValue: 'done',
          expectedVersion: 4,
          completion,
          confirmedUncheckedIds: ['light'],
        })
        await enqueuePlannerOfflineMutation({
          ...base,
          type: 'task.status.update',
          statusValue: 'todo',
          expectedVersion: 5,
        })
      }
      if (continued)
        await enqueuePlannerOfflineMutation({
          ...base,
          type: 'task.checklist.update',
          itemId: 'light',
          checked: true,
          expectedVersion: mode === 'cycles' ? 6 : 4,
        })
      const lastCompletion = {
        ...completion,
        instantUtc: '2026-12-25T23:59:00.000Z',
      }
      if (mode === 'refinish')
        await enqueuePlannerOfflineMutation({
          ...base,
          type: 'task.status.update',
          statusValue: 'done',
          expectedVersion: 5,
          completion: lastCompletion,
        })
      await drainPlannerOfflineQueue({ ...base, api })
      const read = () =>
        listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID)
      const saved = await read()
      expect(saved.every((op) => op.status === 'conflicted')).toBe(true)
      const review = {
        type: 'review-checklist',
        serverTask,
        mutationIds: saved.map((op) => op.id),
      } as const
      const resolve = (decision?: boolean) =>
        resolvePlannerOfflineConflict(
          WORKSPACE_ID,
          ACTOR_USER_ID,
          saved[0]!.id,
          {
            ...review,
            keepServer: [],
            ...(decision !== undefined ? { reopen: decision } : {}),
          },
        )
      if (active) await resolve()
      else {
        await expect(resolve()).rejects.toThrow(/вернуть ли задачу/)
        expect(await read()).toEqual(saved)
        await resolve(reopen)
      }
      const queued = await read()
      expect(queued.map((op) => op.type)).toEqual(
        continued
          ? [
              ...(reopen ? ['task.status.update'] : []),
              'task.checklist.update',
              'task.checklist.update',
              'task.next-stage',
            ]
          : reopen
            ? ['task.status.update', 'task.checklist.update', 'task.next-stage']
            : active
              ? ['task.checklist.update', 'task.next-stage']
              : ['task.next-stage'],
      )
      const expectedVersion =
        reopen && continued ? 7 : reopen || continued ? 6 : active ? 5 : 4
      const followUp = {
        chainId: input.chainId,
        nextTaskId: input.nextTaskId,
        title: input.title,
        note: input.note,
        plannedDate: input.plannedDate,
        completeCurrent: mode === 'refinish',
        ...(mode === 'refinish'
          ? { completion: lastCompletion, confirmedUncheckedIds: [] }
          : {}),
        expectedVersion,
      }
      await drainPlannerOfflineQueue({ ...base, api })
      expect(await read()).toEqual([])
      expect(api.setTaskStatus).toHaveBeenCalledTimes(reopen ? 1 : 0)
      if (reopen) {
        expect(api.setTaskStatus).toHaveBeenCalledWith(
          base.taskId,
          expect.objectContaining({ status: 'todo', expectedVersion: 4 }),
        )
        expect(api.updateChecklist).toHaveBeenCalledWith(
          base.taskId,
          expect.objectContaining({
            itemId: 'gas',
            expectedVersion: 5,
            checked: true,
          }),
        )
      }
      expect(api.createNextTaskStage).toHaveBeenCalledExactlyOnceWith(
        base.taskId,
        followUp,
      )
    },
  )

  it.each([
    'local',
    'server',
    'legacy',
    'done',
    'complete-stage',
    'standalone',
    'stage-edit',
    'both-sides',
    'keep-after',
  ])(
    'сверяет перенос и название без потери более новой заметки (%s)',
    async (mode) => {
      const base = {
        workspaceId: WORKSPACE_ID,
        actorUserId: ACTOR_USER_ID,
        taskId: 'reading',
      }
      const original = createTaskRecord(base.taskId)
      const input = {
        ...original,
        title: 'Показания',
        plannedDate: '2026-12-27',
        reminderOffsets: [],
        remindBeforeStart: false,
      }
      const editedFields = changedTaskFields(original, input)
      expect(editedFields).toEqual(['title', 'plannedDate'])
      const serverTask = {
        ...original,
        title: 'Версия сервера',
        note: 'Свежая заметка',
        version: 6,
        checklist: [
          {
            id: 'house',
            title: 'Дом',
            items: [
              { id: 'gas', title: 'Газ', checked: false },
              { id: 'light', title: 'Свет', checked: true },
            ],
          },
        ],
      }
      const api = createPlannerApiClientMock({
        updateChecklist: vi.fn().mockRejectedValue(
          new PlannerApiError('Конфликт', {
            status: 409,
            code: 'task_version_conflict',
          }),
        ),
      })
      const returned = ['local', 'server', 'legacy'].includes(mode)
      const stage = (completeCurrent: boolean, version: number) =>
        enqueuePlannerOfflineMutation(
          {
            ...base,
            type: 'task.next-stage',
            nextTaskId: 'payment',
            expectedVersion: version,
            input: {
              chainId: 'series',
              nextTaskId: 'payment',
              title: 'Оплатить',
              plannedDate: null,
              completeCurrent,
              expectedVersion: version,
            },
          },
          { optimisticTasks: [original, createTaskRecord('payment')] },
        )
      let version = 1
      await enqueuePlannerOfflineMutation({
        ...base,
        type: 'task.checklist.update',
        expectedVersion: version++,
        itemId: 'gas',
        checked: true,
      })
      if (mode === 'both-sides')
        await enqueuePlannerOfflineMutation({
          ...base,
          type: 'task.update',
          expectedVersion: version++,
          input: { ...input, title: 'Для следующих месяцев' },
          editedFields: ['title'],
        })
      if (mode === 'complete-stage') await stage(true, version++)
      else
        await enqueuePlannerOfflineMutation({
          ...base,
          type: 'task.status.update',
          expectedVersion: version++,
          statusValue: 'done',
        })
      if (mode === 'standalone' || mode === 'stage-edit')
        await stage(false, version++)
      if (mode !== 'standalone')
        await enqueuePlannerOfflineMutation({
          ...base,
          type: 'task.update',
          expectedVersion: version++,
          input,
          editedFields: mode === 'legacy' ? undefined : editedFields,
        })
      if (returned)
        await enqueuePlannerOfflineMutation({
          ...base,
          type: 'task.status.update',
          expectedVersion: version,
          statusValue: 'todo',
        })
      await drainPlannerOfflineQueue({ ...base, api })
      const read = () =>
        listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID)
      const saved = await read()
      await resolvePlannerOfflineConflict(
        WORKSPACE_ID,
        ACTOR_USER_ID,
        saved[0]!.id,
        {
          type: 'review-checklist',
          serverTask,
          mutationIds: saved.map((op) => op.id),
          keepServer:
            mode === 'keep-after'
              ? ['after:title', 'after:plannedDate']
              : mode === 'server'
                ? ['edit:title', 'edit:plannedDate']
                : mode === 'legacy'
                  ? ['edit:note']
                  : [],
        },
      )
      const next = await read()
      if (!returned) {
        const operations = [...next]
        let current = serverTask.version
        if (mode === 'both-sides')
          expect(operations.shift()).toMatchObject({
            type: 'task.update',
            expectedVersion: current++,
            input: { title: 'Для следующих месяцев', note: 'Свежая заметка' },
          })
        expect(operations.shift()).toMatchObject({
          type: 'task.checklist.update',
          expectedVersion: current++,
          checked: true,
        })
        if (mode === 'complete-stage') {
          expect(operations.shift()).toMatchObject({
            type: 'task.next-stage',
            expectedVersion: current++,
            input: { completeCurrent: true },
          })
        } else {
          expect(operations.shift()).toMatchObject({
            type: 'task.status.update',
            expectedVersion: current++,
            statusValue: 'done',
          })
        }
        if (mode === 'standalone' || mode === 'stage-edit') {
          expect(operations.shift()).toMatchObject({
            type: 'task.next-stage',
            expectedVersion: current,
            input: { completeCurrent: false, expectedVersion: current },
          })
          current++
        }
        if (mode !== 'standalone' && mode !== 'keep-after') {
          const edit = operations.shift()
          expect(edit).toMatchObject({
            type: 'task.update',
            expectedVersion: current,
            input: {
              title: 'Показания',
              plannedDate: '2026-12-27',
              note: 'Свежая заметка',
              expectedVersion: current,
            },
          })
          if (edit?.type === 'task.update')
            expect(edit.input.checklist).toBeUndefined()
        }
        expect(operations).toHaveLength(0)
        return
      }
      expect(next.at(-1)).toMatchObject({
        type: 'task.checklist.update',
        itemId: 'gas',
        checked: true,
        expectedVersion: mode === 'server' ? 6 : 7,
      })
      expect(next).toHaveLength(mode === 'server' ? 1 : 2)
      if (mode !== 'server') {
        const step = next[0]!
        expect(step).toMatchObject({
          type: 'task.update',
          expectedVersion: 6,
          input: {
            title: 'Показания',
            note: 'Свежая заметка',
            plannedDate: '2026-12-27',
            expectedVersion: 6,
          },
        })
        if (step.type === 'task.update') {
          expect(step.input.checklist).toBeUndefined()
          expect(step.input.mutationId).toBeTypeOf('string')
        }
      }
      expect(api.setTaskStatus).not.toHaveBeenCalled()
    },
  )

  it('пропускает только подтверждённую отметку удалённого пункта и сохраняет остальные', async () => {
    const base = {
      actorUserId: ACTOR_USER_ID,
      workspaceId: WORKSPACE_ID,
      taskId: 'readings',
    }
    const removed = generateUuidV7()
    const gas = { id: generateUuidV7(), title: 'Газ', checked: false }
    const serverTask: TaskRecord = {
      ...createTaskRecord(base.taskId),
      version: 3,
      checklist: [{ id: generateUuidV7(), title: 'Дом 2', items: [gas] }],
    }
    for (const [index, itemId] of [removed, gas.id].entries())
      await enqueuePlannerOfflineMutation({
        ...base,
        type: 'task.checklist.update',
        itemId,
        expectedVersion: index + 1,
        checked: true,
      })
    const api = createPlannerApiClientMock({
      updateChecklist: vi.fn().mockRejectedValue(
        new PlannerApiError('Список изменился.', {
          status: 409,
          code: 'checklist_item_missing',
        }),
      ),
    })
    await drainPlannerOfflineQueue({ ...base, api })
    const read = () => listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID)
    const saved = await read()
    expect(saved).toHaveLength(2)
    const mutationIds = saved.map((op) => op.id)
    const apply = (confirmedSkippedIds: string[]) =>
      resolvePlannerOfflineConflict(WORKSPACE_ID, ACTOR_USER_ID, saved[0]!.id, {
        type: 'review-checklist',
        mutationIds,
        serverTask,
        keepServer: [],
        confirmedSkippedIds,
      })
    await expect(apply([saved[1]!.id])).rejects.toThrow('Подтвердите пропуск')
    expect(await read()).toEqual(saved)
    await apply([saved[0]!.id])
    expect(await read()).toMatchObject([
      {
        type: 'task.checklist.update',
        itemId: gas.id,
        expectedVersion: 3,
        status: 'pending',
        checked: true,
      },
    ])
  })

  it('оставляет устаревшее нажатие виджета на сверку без записи поверх возврата', async () => {
    const base = {
      actorUserId: ACTOR_USER_ID,
      workspaceId: WORKSPACE_ID,
      taskId: 'readings',
    }
    const input = {
      ...base,
      type: 'task.status.update',
      statusValue: 'done',
      expectedVersion: 1,
      mutationId: generateUuidV7(),
    } as const
    for (let i = 0; i < 2; i++)
      await enqueuePlannerOfflineMutation(input, { widgetConflictVersion: 3 })
    const api = createPlannerApiClientMock({})
    await drainPlannerOfflineQueue({ ...base, api })
    expect(api.setTaskStatus).not.toHaveBeenCalled()
    const queue = await listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID)
    expect(queue).toHaveLength(1)
    expect(queue[0]).toMatchObject({
      status: 'conflicted',
      conflictCode: 'task_version_conflict',
      conflictExpectedVersion: 1,
      conflictActualVersion: 3,
    })
    const review = reviewChecklist(
      { id: queue[0]!.id, mutations: queue },
      { ...createTaskRecord('readings'), version: 3 },
      [],
    )
    expect(review?.steps).toMatchObject([
      { type: 'task.status.update', statusValue: 'done', expectedVersion: 3 },
    ])
  })

  it.each([
    'rename',
    'schedule',
    'cancel',
    'plain',
    'add',
    'structure',
    'server',
  ])(
    'восстанавливает сверку независимо от первого действия и выбора состава списка (%s)',
    async (mode) => {
      const base = {
        actorUserId: ACTOR_USER_ID,
        workspaceId: WORKSPACE_ID,
        taskId: 'reading',
      }
      const item = (title: string) => ({
        id: generateUuidV7(),
        title,
        checked: false,
      })
      const gas = item('Газ'),
        light = item('Свет'),
        water = item('Вода')
      const home = { id: generateUuidV7(), title: 'Дом 1', items: [gas, light] }
      const empty = mode === 'plain' || mode === 'add'
      const listEdit =
        mode === 'structure' || mode === 'server' || mode === 'add'
      const local = [
        { ...home, items: [gas, { ...light, title: 'Электричество' }] },
      ]
      const serverTask: TaskRecord = {
        ...createTaskRecord('reading'),
        note: 'Изменено на сайте',
        version: 4,
        checklist: empty
          ? undefined
          : [{ ...home, items: [gas, { ...light, checked: true }, water] }],
      }
      const fail = new PlannerApiError('Конфликт', {
        status: 409,
        code: 'task_version_conflict',
      })
      const api = createPlannerApiClientMock({
        updateTask: vi.fn().mockRejectedValue(fail),
        setTaskSchedule: vi.fn().mockRejectedValue(fail),
        setTaskStatus: vi.fn().mockRejectedValue(fail),
        updateChecklist: vi.fn().mockRejectedValue(fail),
      })
      let v = 1
      const mark = () =>
        enqueuePlannerOfflineMutation({
          ...base,
          type: 'task.checklist.update',
          expectedVersion: v++,
          checked: true,
          itemId: gas.id,
        })
      const finish = () =>
        enqueuePlannerOfflineMutation({
          ...base,
          type: 'task.status.update',
          statusValue: 'done',
          expectedVersion: v++,
        })
      if (mode === 'plain') await finish()
      if (mode === 'structure') await mark()
      if (mode === 'schedule')
        await enqueuePlannerOfflineMutation({
          ...base,
          type: 'task.schedule.update',
          expectedVersion: v++,
          schedule: {
            plannedDate: '2026-12-27',
            plannedStartTime: null,
            plannedEndTime: null,
          },
        })
      else
        await enqueuePlannerOfflineMutation({
          ...base,
          type: 'task.update',
          expectedVersion: v++,
          input: {
            ...updateInput,
            title: 'Новое имя',
            ...(listEdit ? { checklist: local } : {}),
          },
          editedFields: listEdit ? ['checklist'] : ['title'],
          baseChecklist: empty ? [] : [home],
        })
      if (mode !== 'plain') {
        if (mode !== 'structure') await mark()
        await finish()
      }
      if (mode === 'cancel')
        await enqueuePlannerOfflineMutation({
          ...base,
          type: 'task.status.update',
          statusValue: 'todo',
          expectedVersion: v++,
        })
      await drainPlannerOfflineQueue({ ...base, api })
      const saved = await listPlannerOfflineMutations(
        WORKSPACE_ID,
        ACTOR_USER_ID,
      )
      expect(saved[0]?.status).toBe('conflicted')
      await resolvePlannerOfflineConflict(
        WORKSPACE_ID,
        ACTOR_USER_ID,
        saved[0]!.id,
        {
          type: 'review-checklist',
          mutationIds: saved.map((op) => op.id),
          serverTask,
          keepServer: mode === 'server' ? ['edit:checklist'] : [],
        },
      )
      const next = await listPlannerOfflineMutations(
        WORKSPACE_ID,
        ACTOR_USER_ID,
      )
      expect(
        next.map((op) => 'expectedVersion' in op && op.expectedVersion),
      ).toEqual(next.map((_, index) => 4 + index))
      const edit = next.find((op) => op.type === 'task.update')
      if (mode === 'server') expect(edit).toBeUndefined()
      else expect(edit?.input.note).toBe('Изменено на сайте')
      if (mode === 'structure')
        expect(edit?.input.checklist?.[0]?.items).toEqual([
          gas,
          { ...light, title: 'Электричество', checked: true },
          water,
        ])
      if (mode === 'add') expect(edit?.input.checklist).toEqual(local)
      if (mode !== 'plain')
        expect(
          next.some(
            (op) => op.type === 'task.checklist.update' && op.itemId === gas.id,
          ),
        ).toBe(true)
      if (mode === 'plain')
        expect(next.map((op) => op.type)).toEqual([
          'task.status.update',
          'task.update',
        ])
      if (mode === 'cancel')
        expect(next.some((op) => op.type === 'task.status.update')).toBe(false)
      else
        expect(
          next.find((op) => op.type === 'task.status.update')
            ?.confirmedUncheckedIds,
        ).toEqual(
          mode === 'plain' ? [] : mode === 'add' ? [light.id] : [water.id],
        )
    },
  )

  it('сверяет отметку после возврата одной задачи на двух устройствах', async () => {
    const base = {
      actorUserId: ACTOR_USER_ID,
      workspaceId: WORKSPACE_ID,
      taskId: 'reading',
    }
    const serverTask = {
      ...createTaskRecord(base.taskId),
      version: 3,
      checklist: [
        {
          id: 'home',
          title: 'Дом 1',
          items: [{ id: 'gas', title: 'Газ', checked: false }],
        },
      ],
    }
    const api = createPlannerApiClientMock({
      setTaskStatus: vi.fn().mockRejectedValue(
        new PlannerApiError('Конфликт', {
          status: 409,
          code: 'task_version_conflict',
        }),
      ),
      updateChecklist: vi.fn().mockResolvedValue({ ...serverTask, version: 4 }),
    })
    await enqueuePlannerOfflineMutation({
      ...base,
      type: 'task.status.update',
      statusValue: 'todo',
      expectedVersion: 2,
    })
    await enqueuePlannerOfflineMutation({
      ...base,
      type: 'task.checklist.update',
      itemId: 'gas',
      checked: true,
      expectedVersion: 3,
    })
    await drainPlannerOfflineQueue({ ...base, api })
    const saved = await listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID)
    const group = groupPlannerOfflineConflicts(saved)[0]!
    expect(
      reviewChecklist(group, { ...serverTask, status: 'archived' }, []),
    ).toBeNull()
    expect(reviewChecklist(group, serverTask, [])?.steps).toMatchObject([
      {
        type: 'task.checklist.update',
        itemId: 'gas',
        checked: true,
        expectedVersion: 3,
      },
    ])
    await resolvePlannerOfflineConflict(WORKSPACE_ID, ACTOR_USER_ID, group.id, {
      type: 'review-checklist',
      serverTask,
      mutationIds: saved.map((op) => op.id),
      keepServer: [],
    })
    expect(await drainPlannerOfflineQueue({ ...base, api })).toMatchObject({
      synced: 1,
      conflicted: 0,
    })
    expect(api.setTaskStatus).toHaveBeenCalledTimes(1)
    expect(api.updateChecklist).toHaveBeenCalledExactlyOnceWith(
      'reading',
      expect.objectContaining({
        itemId: 'gas',
        checked: true,
        expectedVersion: 3,
      }),
    )
    expect(
      await listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID),
    ).toEqual([])
  })

  it.each([false, true])(
    'привязывает этап к первой цепочке с другого устройства только по выбору пользователя, отмена %s',
    async (undo) => {
      const base = { actorUserId: ACTOR_USER_ID, workspaceId: WORKSPACE_ID }
      const { source, current, next } = createTaskNextStageRecords()
      const serverTask = {
        ...source,
        version: 2,
        chainId: 'other-chain',
        stageIndex: 1,
      }
      const api = createPlannerApiClientMock({
        createNextTaskStage: vi.fn().mockRejectedValue(
          new PlannerApiError('Конфликт', {
            status: 409,
            code: 'task_version_conflict',
          }),
        ),
        getTask: vi.fn((id: string) => {
          if (id === serverTask.id) return Promise.resolve(serverTask)
          return Promise.reject(
            new PlannerApiError('Нет этапа', {
              status: 404,
              code: 'task_not_found',
            }),
          )
        }),
      })
      const stage = (
        taskId: string,
        nextTaskId: string,
        completeCurrent: boolean,
      ) =>
        enqueuePlannerOfflineMutation(
          {
            ...base,
            type: 'task.next-stage',
            taskId,
            nextTaskId,
            expectedVersion: 1,
            input: {
              chainId: current.chainId!,
              nextTaskId,
              completeCurrent,
              plannedDate: null,
              expectedVersion: 1,
            },
          },
          {
            optimisticTasks: [
              createTaskRecord(taskId),
              createTaskRecord(nextTaskId),
            ],
          },
        )
      await stage(source.id, next.id, undo)
      await stage(next.id, 'grandchild', false)
      await enqueuePlannerOfflineMutation({
        ...base,
        type: 'task.update',
        taskId: next.id,
        expectedVersion: 2,
        input: { ...updateInput, note: 'Газ' },
      })
      if (undo)
        await enqueuePlannerOfflineMutation({
          ...base,
          type: 'task.status.update',
          taskId: source.id,
          expectedVersion: 2,
          statusValue: 'todo',
        })
      await drainPlannerOfflineQueue({ ...base, api })
      const saved = await listPlannerOfflineMutations(
        WORKSPACE_ID,
        ACTOR_USER_ID,
      )
      const group = groupPlannerOfflineConflicts(saved)[0]!
      expect(
        reviewChecklist(
          group,
          { ...serverTask, previousTaskId: 'other', stageIndex: 2 },
          [],
        ),
      ).toBeNull()
      const action = {
        type: 'review-checklist' as const,
        serverTask,
        mutationIds: saved.map((op) => op.id),
        keepServer: [],
      }
      await expect(
        resolvePlannerOfflineConflict(
          WORKSPACE_ID,
          ACTOR_USER_ID,
          group.id,
          action,
        ),
      ).rejects.toThrow(/цепочк/)
      expect(
        await listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID),
      ).toEqual(saved)
      await resolvePlannerOfflineConflict(
        WORKSPACE_ID,
        ACTOR_USER_ID,
        group.id,
        { ...action, attachToChainId: serverTask.chainId },
      )
      expect(
        await listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID),
      ).toMatchObject([
        {
          taskId: source.id,
          nextTaskId: next.id,
          expectedVersion: 2,
          input: { chainId: serverTask.chainId, completeCurrent: false },
        },
        {
          taskId: next.id,
          nextTaskId: 'grandchild',
          expectedVersion: 1,
          input: { chainId: serverTask.chainId },
        },
        { taskId: next.id, expectedVersion: 2, input: { note: 'Газ' } },
      ])
    },
  )

  it('сохраняет порядок двух этапов, более позднюю заметку и отмену без повтора', async () => {
    const base = {
      actorUserId: ACTOR_USER_ID,
      workspaceId: WORKSPACE_ID,
      taskId: 'reading',
    }
    const task = createTaskRecord(base.taskId)
    const stage = (
      nextTaskId: string,
      expectedVersion: number,
      completeCurrent: boolean,
    ) =>
      enqueuePlannerOfflineMutation(
        {
          ...base,
          type: 'task.next-stage',
          nextTaskId,
          expectedVersion,
          input: {
            chainId: 'chain',
            plannedDate: null,
            completeCurrent,
            nextTaskId,
            expectedVersion,
          },
        },
        { optimisticTasks: [task, createTaskRecord(nextTaskId)] },
      )
    await stage('one', 1, true)
    await enqueuePlannerOfflineMutation({
      ...base,
      type: 'task.update',
      input: { ...updateInput, note: 'Только этот месяц' },
      editedFields: ['note'],
      expectedVersion: 2,
    })
    await stage('two', 3, false)
    await enqueuePlannerOfflineMutation({
      ...base,
      type: 'task.status.update',
      statusValue: 'todo',
      expectedVersion: 4,
    })
    const serverTask = { ...task, version: 5 }
    const api = createPlannerApiClientMock({
      getTask: vi.fn().mockResolvedValue(serverTask),
    })
    await drainPlannerOfflineQueue({ ...base, api })
    const saved = await listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID)
    await resolvePlannerOfflineConflict(
      WORKSPACE_ID,
      ACTOR_USER_ID,
      saved[0]!.id,
      {
        type: 'review-checklist',
        serverTask,
        mutationIds: saved.map((op) => op.id),
        keepServer: [],
      },
    )
    const next = await listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID)
    expect(next).toMatchObject([
      {
        type: 'task.next-stage',
        nextTaskId: 'one',
        expectedVersion: 5,
        input: { completeCurrent: false },
      },
      {
        type: 'task.update',
        expectedVersion: 6,
        input: { note: 'Только этот месяц' },
      },
      {
        type: 'task.next-stage',
        nextTaskId: 'two',
        expectedVersion: 7,
        input: { completeCurrent: false },
      },
    ])
  })

  it.each(['status', 'stage', 'matched-stage'])(
    'сверяет отметки перед завершением после конфликта (%s)',
    async (mode) => {
      const base = {
        actorUserId: ACTOR_USER_ID,
        workspaceId: WORKSPACE_ID,
        taskId: 'reading',
      }
      const api = createPlannerApiClientMock({
        updateChecklist: vi.fn().mockRejectedValue(
          new PlannerApiError('Список изменился', {
            status: 409,
            code: 'task_version_conflict',
          }),
        ),
      })
      await enqueuePlannerOfflineMutation({
        ...base,
        type: 'task.checklist.update',
        expectedVersion: 1,
        itemId: 'gas',
        checked: true,
      })
      const stageInput = {
        chainId: 'chain',
        nextTaskId: 'new',
        completeCurrent: true,
        title: 'Оплатить',
        plannedDate: '2099-03-01',
        note: 'Квитанция',
        expectedVersion: 2,
        confirmedUncheckedIds: ['light', 'water'],
      }
      await enqueuePlannerOfflineMutation(
        mode === 'status'
          ? {
              ...base,
              type: 'task.status.update',
              expectedVersion: 2,
              statusValue: 'done',
            }
          : {
              ...base,
              type: 'task.next-stage',
              nextTaskId: 'new',
              input: stageInput,
              expectedVersion: 2,
            },
        mode === 'status'
          ? {}
          : {
              optimisticTasks: [
                createTaskRecord(base.taskId),
                createTaskRecord('new'),
              ],
            },
      )
      await drainPlannerOfflineQueue({ ...base, api })
      await drainPlannerOfflineQueue({ ...base, api })
      expect(api.updateChecklist).toHaveBeenCalledTimes(1)
      expect(api.setTaskStatus).not.toHaveBeenCalled()
      const saved = await listPlannerOfflineMutations(
        WORKSPACE_ID,
        ACTOR_USER_ID,
      )
      expect(saved).toHaveLength(2)
      const serverTask = {
        ...createTaskRecord(base.taskId),
        version: 3,
        checklist: [
          {
            id: 'home',
            title: 'Дом',
            items: [
              { id: 'gas', title: 'Газ', checked: mode === 'matched-stage' },
              { id: 'light', title: 'Свет', checked: true },
              { id: 'water', title: 'Вода', checked: false },
            ],
          },
        ],
      }
      const apply = (ids: string[]) =>
        resolvePlannerOfflineConflict(
          WORKSPACE_ID,
          ACTOR_USER_ID,
          saved[0]!.id,
          {
            type: 'review-checklist',
            serverTask,
            mutationIds: ids,
            keepServer: [],
          },
        )
      await expect(apply([saved[0]!.id])).rejects.toThrow(/Список изменился/)
      expect(
        await listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID),
      ).toEqual(saved)
      await apply(saved.map((op) => op.id))
      const next = await listPlannerOfflineMutations(
        WORKSPACE_ID,
        ACTOR_USER_ID,
      )
      if (mode !== 'status') {
        const expectedVersion = mode === 'stage' ? 4 : 3
        expect(next).toHaveLength(mode === 'stage' ? 2 : 1)
        expect(next.at(-1)).toMatchObject({
          type: 'task.next-stage',
          status: 'pending',
          nextTaskId: 'new',
          expectedVersion,
          input: {
            ...stageInput,
            expectedVersion,
            confirmedUncheckedIds: ['water'],
          },
        })
        return
      }
      expect(next[0]).toMatchObject({
        type: 'task.checklist.update',
        expectedVersion: 3,
        itemId: 'gas',
        status: 'pending',
      })
      expect(next[1]).toMatchObject({
        type: 'task.status.update',
        expectedVersion: 4,
        confirmedUncheckedIds: ['water'],
        status: 'pending',
      })
    },
  )

  it.each([400, 403, 409, 422])(
    'retains a permanent %s refusal without poisoning independent commands or later drains',
    async (status) => {
      const refused = await enqueuePlannerOfflineMutation({
        actorUserId: ACTOR_USER_ID,
        workspaceId: WORKSPACE_ID,
        type: 'task.update',
        taskId: 'refused',
        expectedVersion: 3,
        input: {
          ...updateInput,
          title: 'Сохранить ввод',
          note: 'Важная заметка',
        },
      })
      await enqueuePlannerOfflineMutation({
        actorUserId: ACTOR_USER_ID,
        workspaceId: WORKSPACE_ID,
        type: 'task.status.update',
        taskId: 'independent',
        expectedVersion: 1,
        statusValue: 'done',
      })
      const api = createPlannerApiClientMock({
        updateTask: vi.fn().mockRejectedValue(
          new PlannerApiError('Изменение отклонено', {
            status,
            code: 'task_manage_forbidden',
          }),
        ),
        setTaskStatus: vi
          .fn()
          .mockResolvedValue(createTaskRecord('independent')),
      })
      expect(
        await drainPlannerOfflineQueue({
          actorUserId: ACTOR_USER_ID,
          workspaceId: WORKSPACE_ID,
          api,
        }),
      ).toEqual({ conflicted: 1, failed: 0, processed: 2, synced: 1 })
      await drainPlannerOfflineQueue({
        actorUserId: ACTOR_USER_ID,
        workspaceId: WORKSPACE_ID,
        api,
      })
      expect(api.updateTask).toHaveBeenCalledTimes(1)
      expect(api.setTaskStatus).toHaveBeenCalledTimes(1)
      expect(
        await listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID),
      ).toEqual([
        expect.objectContaining({
          id: refused?.id,
          status: 'conflicted',
          conflictCode: 'task_manage_forbidden',
          attemptCount: 1,
          expectedVersion: 3,
          input: {
            ...updateInput,
            title: 'Сохранить ввод',
            note: 'Важная заметка',
          },
        }),
      ])
    },
  )

  it.each([401, 408, 429, 500, 503])(
    'preserves queue ordering during a transient %s response',
    async (status) => {
      for (const taskId of ['first', 'second'])
        await enqueuePlannerOfflineMutation({
          actorUserId: ACTOR_USER_ID,
          workspaceId: WORKSPACE_ID,
          type: 'task.status.update',
          taskId,
          expectedVersion: 1,
          statusValue: 'done',
        })
      const api = createPlannerApiClientMock({
        setTaskStatus: vi.fn().mockRejectedValue(
          new PlannerApiError('Попробуйте позже', {
            status,
            code: 'unavailable',
          }),
        ),
      })
      expect(
        await drainPlannerOfflineQueue({
          actorUserId: ACTOR_USER_ID,
          workspaceId: WORKSPACE_ID,
          api,
        }),
      ).toEqual({ conflicted: 0, failed: 1, processed: 1, synced: 0 })
      expect(api.setTaskStatus).toHaveBeenCalledTimes(1)
      expect(
        (await listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID)).map(
          ({ status, attemptCount }) => ({ status, attemptCount }),
        ),
      ).toEqual([
        { status: 'failed', attemptCount: 1 },
        { status: 'pending', attemptCount: 0 },
      ])
    },
  )

  it('после двух ответов 500 изолирует только проблемную группу и сохраняет её для повтора', async () => {
    const base = { actorUserId: ACTOR_USER_ID, workspaceId: WORKSPACE_ID }
    const read = () => listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID)
    const original = createTaskRecord('original')
    const other = createTaskRecord('other')
    await enqueuePlannerOfflineMutation({
      ...base,
      type: 'task.update',
      taskId: original.id,
      expectedVersion: 1,
      input: { ...updateInput, note: 'Правка до завершения' },
    })
    for (const record of [original, other]) {
      await enqueuePlannerOfflineMutation({
        ...base,
        type: 'task.status.update',
        taskId: record.id,
        expectedVersion: record === original ? 2 : 1,
        statusValue: 'done',
      })
    }
    const failure = new PlannerApiError('Internal error', {
      status: 500,
      code: 'internal_error',
    })
    const api = createPlannerApiClientMock({
      updateTask: vi
        .fn()
        .mockRejectedValueOnce(failure)
        .mockRejectedValueOnce(failure)
        .mockResolvedValue({ ...original, version: 2 }),
      setTaskStatus: vi.fn((id: string) =>
        Promise.resolve({ ...createTaskRecord(id), status: 'done' as const }),
      ),
    })
    const drain = () => drainPlannerOfflineQueue({ ...base, api })
    expect(await drain()).toMatchObject({ failed: 1, synced: 0 })
    resetPlannerOfflineRuntimeForTests()
    expect(await drain()).toMatchObject({ conflicted: 2, synced: 1 })
    expect(api.setTaskStatus).toHaveBeenCalledExactlyOnceWith(
      other.id,
      expect.anything(),
    )
    const group = groupPlannerOfflineConflicts(await read())[0]!
    expect(group.mutations).toMatchObject([
      {
        conflictCode: 'sync_server_error',
        input: { note: 'Правка до завершения' },
      },
      { conflictCode: 'dependency_blocked' },
    ])
    await resolvePlannerOfflineConflict(
      WORKSPACE_ID,
      ACTOR_USER_ID,
      group.id,
      'retry',
    )
    expect(await drain()).toMatchObject({ synced: 2 })
    expect(api.setTaskStatus).toHaveBeenLastCalledWith(
      original.id,
      expect.objectContaining({ expectedVersion: 2 }),
    )
    expect(await read()).toEqual([])
  })

  it('blocks a refused create, its next stage and later edits across drains; retry preserves the entire sequence', async () => {
    const stage = createTaskNextStageRecords()
    const root = await enqueuePlannerOfflineMutation({
      actorUserId: ACTOR_USER_ID,
      workspaceId: WORKSPACE_ID,
      type: 'task.create',
      taskId: stage.source.id,
      input: { ...createInput, id: stage.source.id },
    })
    await waitForNextMutationTimestamp()
    await enqueueNextStageMutation(stage)
    const api = createPlannerApiClientMock({
      createTask: vi.fn().mockRejectedValue(
        new PlannerApiError('Отклонено', {
          status: 403,
          code: 'task_manage_forbidden',
        }),
      ),
      createNextTaskStage: vi.fn().mockResolvedValue(stage.response),
      updateTask: vi.fn().mockResolvedValue(stage.next),
      setTaskStatus: vi.fn().mockResolvedValue(createTaskRecord('independent')),
    })
    await drainPlannerOfflineQueue({
      actorUserId: ACTOR_USER_ID,
      workspaceId: WORKSPACE_ID,
      api,
    })
    await waitForNextMutationTimestamp()
    await enqueuePlannerOfflineMutation({
      actorUserId: ACTOR_USER_ID,
      workspaceId: WORKSPACE_ID,
      type: 'task.update',
      taskId: stage.next.id,
      expectedVersion: 1,
      input: { ...updateInput, note: 'Следующий этап: сохранить' },
    })
    await enqueuePlannerOfflineMutation({
      actorUserId: ACTOR_USER_ID,
      workspaceId: WORKSPACE_ID,
      type: 'task.status.update',
      taskId: 'independent',
      expectedVersion: 1,
      statusValue: 'done',
    })
    await drainPlannerOfflineQueue({
      actorUserId: ACTOR_USER_ID,
      workspaceId: WORKSPACE_ID,
      api,
    })
    expect(api.createTask).toHaveBeenCalledTimes(1)
    expect(api.createNextTaskStage).not.toHaveBeenCalled()
    expect(api.updateTask).not.toHaveBeenCalled()
    expect(api.setTaskStatus).toHaveBeenCalledTimes(1)
    const saved = await listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID)
    expect(
      saved.map(({ status, attemptCount }) => ({ status, attemptCount })),
    ).toEqual([
      { status: 'conflicted', attemptCount: 1 },
      { status: 'conflicted', attemptCount: 0 },
      { status: 'conflicted', attemptCount: 0 },
    ])
    await resolvePlannerOfflineConflict(
      WORKSPACE_ID,
      ACTOR_USER_ID,
      root!.id,
      'retry',
    )
    const retried = await listPlannerOfflineMutations(
      WORKSPACE_ID,
      ACTOR_USER_ID,
    )
    expect(
      retried.map(({ id, createdAt, type }) => ({ id, createdAt, type })),
    ).toEqual(saved.map(({ id, createdAt, type }) => ({ id, createdAt, type })))
    expect(retried.every(({ status }) => status === 'pending')).toBe(true)
    vi.mocked(api.createTask).mockResolvedValue(stage.source)
    await drainPlannerOfflineQueue({
      actorUserId: ACTOR_USER_ID,
      workspaceId: WORKSPACE_ID,
      api,
    })
    expect(api.createNextTaskStage).toHaveBeenCalledWith(
      stage.source.id,
      expect.objectContaining({ expectedVersion: 1 }),
    )
    expect(api.updateTask).toHaveBeenCalledWith(stage.next.id, {
      ...updateInput,
      expectedVersion: 1,
      note: 'Следующий этап: сохранить',
    })
    expect(
      await listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID),
    ).toEqual([])
  })

  it.each([
    { clock: 'does not advance', deltaMs: 0 },
    { clock: 'moves backwards', deltaMs: -60_000 },
  ])(
    'blocks a refused sphere and discards only its actor-scoped dependent group when the clock $clock',
    async ({ deltaMs }) => {
      const timestamp = Date.parse('2026-11-02T10:00:00.000Z')
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(timestamp)
      let randomByte = 255
      vi.spyOn(crypto, 'getRandomValues').mockImplementation((array) => {
        if (array) {
          new Uint8Array(array.buffer, array.byteOffset, array.byteLength).fill(
            randomByte--,
          )
        }
        return array
      })
      const root = await enqueuePlannerOfflineMutation({
        actorUserId: ACTOR_USER_ID,
        workspaceId: WORKSPACE_ID,
        type: 'lifeSphere.create',
        sphereId: createSphereInput.id!,
        input: createSphereInput,
      })
      resetPlannerOfflineRuntimeForTests()
      vi.setSystemTime(timestamp + deltaMs)
      await enqueuePlannerOfflineMutation({
        actorUserId: ACTOR_USER_ID,
        workspaceId: WORKSPACE_ID,
        type: 'task.create',
        taskId: 'dependent',
        input: {
          ...createInput,
          id: 'dependent',
          sphereId: createSphereInput.id!,
        },
      })
      await enqueuePlannerOfflineMutation({
        actorUserId: 'other-user',
        workspaceId: WORKSPACE_ID,
        type: 'task.create',
        taskId: 'other-actor',
        input: {
          ...createInput,
          id: 'other-actor',
          sphereId: createSphereInput.id!,
        },
      })
      await enqueuePlannerOfflineMutation({
        actorUserId: ACTOR_USER_ID,
        workspaceId: WORKSPACE_ID,
        type: 'task.create',
        taskId: 'independent',
        input: { ...createInput, id: 'independent' },
      })
      const api = createPlannerApiClientMock({
        createLifeSphere: vi.fn().mockRejectedValue(
          new PlannerApiError('Ошибка данных', {
            status: 400,
            code: 'invalid_request',
          }),
        ),
        createTask: vi.fn().mockResolvedValue(createTaskRecord('independent')),
      })
      await drainPlannerOfflineQueue({
        actorUserId: ACTOR_USER_ID,
        workspaceId: WORKSPACE_ID,
        api,
      })
      expect(api.createTask).toHaveBeenCalledTimes(1)
      expect(api.createTask).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'independent' }),
      )
      const [group] = groupPlannerOfflineConflicts(
        await listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID),
      )
      const discard = {
        type: 'discard',
        snapshot: conflictSnapshot(group!),
      } as const
      await expect(
        resolvePlannerOfflineConflict(
          WORKSPACE_ID,
          'other-user',
          root!.id,
          discard,
        ),
      ).rejects.toThrow(/Группа изменилась/)
      expect(
        await countConflictedPlannerOfflineMutations(
          WORKSPACE_ID,
          ACTOR_USER_ID,
        ),
      ).toBe(2)
      await resolvePlannerOfflineConflict(
        WORKSPACE_ID,
        ACTOR_USER_ID,
        root!.id,
        discard,
      )
      expect(
        await listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID),
      ).toEqual([])
      expect(
        await listPlannerOfflineMutations(WORKSPACE_ID, 'other-user'),
      ).toHaveLength(1)
    },
  )

  it('does not block a task referencing an existing sphere whose edit was refused', async () => {
    await enqueuePlannerOfflineMutation({
      actorUserId: ACTOR_USER_ID,
      workspaceId: WORKSPACE_ID,
      type: 'lifeSphere.update',
      sphereId: createSphereInput.id!,
      input: { ...createSphereInput, expectedVersion: 1 },
    })
    await enqueuePlannerOfflineMutation({
      actorUserId: ACTOR_USER_ID,
      workspaceId: WORKSPACE_ID,
      type: 'task.create',
      taskId: 'independent',
      input: {
        ...createInput,
        id: 'independent',
        sphereId: createSphereInput.id!,
      },
    })
    const api = createPlannerApiClientMock({
      updateLifeSphere: vi.fn().mockRejectedValue(
        new PlannerApiError('Версия сферы изменилась', {
          status: 409,
          code: 'life_sphere_version_conflict',
        }),
      ),
      createTask: vi.fn().mockResolvedValue(createTaskRecord('independent')),
    })
    expect(
      await drainPlannerOfflineQueue({
        actorUserId: ACTOR_USER_ID,
        workspaceId: WORKSPACE_ID,
        api,
      }),
    ).toEqual({ conflicted: 1, failed: 0, processed: 2, synced: 1 })
    expect(api.createTask).toHaveBeenCalledTimes(1)
  })

  it('keeps original versions when retrying a conflict and blocks a later same-task edit', async () => {
    const root = await enqueuePlannerOfflineMutation({
      actorUserId: ACTOR_USER_ID,
      workspaceId: WORKSPACE_ID,
      type: 'task.update',
      taskId: 'stale',
      input: { ...updateInput, title: 'Мой заголовок' },
      expectedVersion: 2,
    })
    await waitForNextMutationTimestamp()
    await enqueuePlannerOfflineMutation({
      actorUserId: ACTOR_USER_ID,
      workspaceId: WORKSPACE_ID,
      type: 'task.status.update',
      taskId: 'stale',
      statusValue: 'done',
      expectedVersion: 3,
    })
    const api = createPlannerApiClientMock({
      updateTask: vi.fn().mockRejectedValue(
        new PlannerApiError('Версия изменилась', {
          status: 409,
          code: 'task_version_conflict',
          details: { actualVersion: 5, expectedVersion: 2 },
        }),
      ),
    })
    await drainPlannerOfflineQueue({
      actorUserId: ACTOR_USER_ID,
      workspaceId: WORKSPACE_ID,
      api,
    })
    await resolvePlannerOfflineConflict(
      WORKSPACE_ID,
      ACTOR_USER_ID,
      root!.id,
      'retry',
    )
    await drainPlannerOfflineQueue({
      actorUserId: ACTOR_USER_ID,
      workspaceId: WORKSPACE_ID,
      api,
    })
    expect(api.updateTask).toHaveBeenCalledTimes(2)
    expect(api.updateTask).toHaveBeenLastCalledWith('stale', {
      ...updateInput,
      title: 'Мой заголовок',
      expectedVersion: 2,
    })
    expect(api.setTaskStatus).not.toHaveBeenCalled()
    expect(
      await countConflictedPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID),
    ).toBe(2)
  })

  it('tracks server freshness separately from local cache writes', async () => {
    const firstSync = '2026-08-06T08:00:00.000Z'
    const secondSync = '2026-08-06T09:00:00.000Z'

    await setPlannerDataLastSuccessfulSyncAt(WORKSPACE_ID, 'tasks', secondSync)
    await setPlannerDataLastSuccessfulSyncAt(
      WORKSPACE_ID,
      'life-spheres',
      firstSync,
    )
    await replaceCachedTaskRecords(WORKSPACE_ID, [createTaskRecord('task-1')])

    expect(
      await getPlannerDataLastSuccessfulSyncAt(WORKSPACE_ID, 'tasks'),
    ).toBe(secondSync)
    expect(await getPlannerDataLastSuccessfulSyncAt(WORKSPACE_ID)).toBeNull()

    await setPlannerDataLastSuccessfulSyncAt(
      WORKSPACE_ID,
      'task-templates',
      secondSync,
    )

    expect(await getPlannerDataLastSuccessfulSyncAt(WORKSPACE_ID)).toBe(
      firstSync,
    )
  })

  it('commits an empty server snapshot and its freshness atomically', async () => {
    const syncedAt = '2026-08-06T08:30:00.000Z'

    await replaceCachedTaskRecordsFromServer(
      WORKSPACE_ID,
      [],
      syncedAt,
      undefined,
      42,
    )

    expect(await loadCachedTaskRecords(WORKSPACE_ID)).toEqual([])
    expect(await getLastTaskEventId(WORKSPACE_ID)).toBe(42)
    expect(
      await getPlannerDataLastSuccessfulSyncAt(WORKSPACE_ID, 'tasks'),
    ).toBe(syncedAt)
  })

  it.each([
    ['query cache', replaceCachedTaskRecords],
    ['server', replaceCachedTaskRecordsFromServer],
  ] as const)(
    'keeps a queued edit and deletion when an older %s snapshot arrives',
    async (_source, replaceSnapshot) => {
      const original = createTaskRecord('edited')
      const edited = { ...original, title: 'Edited offline' }
      const deleted = createTaskRecord('deleted')
      const other = createTaskRecord('other')
      await replaceCachedTaskRecords(WORKSPACE_ID, [original, deleted])
      await enqueuePlannerOfflineMutation(
        {
          actorUserId: ACTOR_USER_ID,
          workspaceId: WORKSPACE_ID,
          taskId: original.id,
          type: 'task.update',
          expectedVersion: original.version,
          input: { ...updateInput, title: edited.title },
        },
        { optimisticTask: edited },
      )
      await enqueuePlannerOfflineMutation(
        {
          actorUserId: ACTOR_USER_ID,
          workspaceId: WORKSPACE_ID,
          taskId: deleted.id,
          type: 'task.delete',
          expectedVersion: deleted.version,
        },
        { removeCachedTaskId: deleted.id },
      )

      await replaceSnapshot(WORKSPACE_ID, [original, deleted, other])
      expect(await loadCachedTaskRecords(WORKSPACE_ID)).toEqual([edited, other])
      await replaceSnapshot(WORKSPACE_ID, [])
      expect(await loadCachedTaskRecords(WORKSPACE_ID)).toEqual([edited])
    },
  )

  it('allows a queue-only caller to persist its optimistic edit separately', async () => {
    const original = createTaskRecord('edited')
    const edited = { ...original, title: 'Edited offline' }
    await replaceCachedTaskRecords(WORKSPACE_ID, [original])
    await enqueuePlannerOfflineMutation({
      actorUserId: ACTOR_USER_ID,
      workspaceId: WORKSPACE_ID,
      taskId: original.id,
      type: 'task.update',
      expectedVersion: original.version,
      input: { ...updateInput, title: edited.title },
    })
    await replaceCachedTaskRecords(WORKSPACE_ID, [edited])
    expect(await loadCachedTaskRecords(WORKSPACE_ID)).toEqual([edited])
  })

  it('does not advance freshness when a server snapshot cannot be stored', async () => {
    const invalidRecord = {
      ...createTaskRecord('task-invalid'),
      nonCloneableValue: () => undefined,
    } as unknown as TaskRecord

    await expect(
      replaceCachedTaskRecordsFromServer(
        WORKSPACE_ID,
        [invalidRecord],
        '2026-08-06T08:30:00.000Z',
        undefined,
        43,
      ),
    ).rejects.toBeDefined()
    expect(
      await getPlannerDataLastSuccessfulSyncAt(WORKSPACE_ID, 'tasks'),
    ).toBeNull()
    expect(await getLastTaskEventId(WORKSPACE_ID)).toBe(0)
    expect(await loadCachedTaskRecords(WORKSPACE_ID)).toEqual([])
  })

  it('never regresses the task event cursor with an older snapshot', async () => {
    await replaceCachedTaskRecordsFromServer(
      WORKSPACE_ID,
      [createTaskRecord('task-newer')],
      '2026-08-06T09:00:00.000Z',
      undefined,
      42,
    )
    await replaceCachedTaskRecordsFromServer(
      WORKSPACE_ID,
      [createTaskRecord('task-older')],
      '2026-08-06T08:30:00.000Z',
      undefined,
      41,
    )

    expect(await getLastTaskEventId(WORKSPACE_ID)).toBe(42)
    expect(
      (await loadCachedTaskRecords(WORKSPACE_ID)).map((task) => task.id),
    ).toEqual(['task-newer'])
  })

  it('replays queued creates through the API and caches the server record', async () => {
    const taskRecord = createTaskRecord(createInput.id!)
    const api = createPlannerApiClientMock({
      createTask: vi.fn().mockResolvedValue(taskRecord),
    })

    await enqueuePlannerOfflineMutation({
      actorUserId: ACTOR_USER_ID,
      input: createInput,
      taskId: createInput.id!,
      type: 'task.create',
      workspaceId: WORKSPACE_ID,
    })

    const result = await drainPlannerOfflineQueue({
      actorUserId: ACTOR_USER_ID,
      api,
      workspaceId: WORKSPACE_ID,
    })

    expect(result).toEqual({
      conflicted: 0,
      failed: 0,
      processed: 1,
      synced: 1,
    })
    expect(api.createTask).toHaveBeenCalledWith(createInput)
    expect(await countRetryablePlannerOfflineMutations(WORKSPACE_ID)).toBe(0)
    expect(await loadCachedTaskRecords(WORKSPACE_ID)).toEqual([taskRecord])
  })

  it('replays a next-stage command with its stable id and commits both tasks', async () => {
    const stage = createTaskNextStageRecords()
    const onTaskSynced = vi.fn()
    const api = createPlannerApiClientMock({
      createNextTaskStage: vi.fn().mockResolvedValue(stage.response),
    })

    await enqueueNextStageMutation(stage)

    const result = await drainPlannerOfflineQueue({
      actorUserId: ACTOR_USER_ID,
      api,
      onTaskSynced,
      workspaceId: WORKSPACE_ID,
    })

    expect(result).toEqual({
      conflicted: 0,
      failed: 0,
      processed: 1,
      synced: 1,
    })
    expect(api.createNextTaskStage).toHaveBeenCalledWith(stage.source.id, {
      chainId: 'chain-1',
      completeCurrent: true,
      expectedVersion: stage.source.version,
      nextTaskId: stage.next.id,
      plannedDate: null,
    })
    expect(onTaskSynced).toHaveBeenCalledTimes(2)
    expect(await loadCachedTaskRecords(WORKSPACE_ID)).toEqual(
      expect.arrayContaining([stage.current, stage.next]),
    )
  })

  it.each([
    { reopen: false, details: { deletedStage: true } },
    { reopen: true, details: { deletedStage: true } },
    { reopen: false, details: { deletedTask: true } },
    { reopen: true, details: { deletedTask: true } },
  ])(
    'после удаления этапа переносит правки только по подтверждению и синхронизирует независимую задачу %o',
    async ({ reopen, details }) => {
      const base = { actorUserId: ACTOR_USER_ID, workspaceId: WORKSPACE_ID }
      const stage = createTaskNextStageRecords()
      const other = createTaskRecord('other')
      const api = createPlannerApiClientMock({
        createNextTaskStage: vi
          .fn()
          .mockRejectedValueOnce(new TypeError('Ответ потерян')),
        getTask: vi.fn().mockRejectedValue(
          new PlannerApiError('Недоступен', {
            status: 404,
            code: 'task_not_found',
            details,
          }),
        ),
        createTask: vi.fn().mockResolvedValue(other),
      })
      await enqueueNextStageMutation(stage)
      await enqueuePlannerOfflineMutation({
        ...base,
        type: 'task.update',
        taskId: stage.next.id,
        expectedVersion: 1,
        input: { ...updateInput, note: 'Не забыть воду' },
      })
      await enqueuePlannerOfflineMutation({
        ...base,
        type: 'task.create',
        taskId: other.id,
        input: { ...createInput, id: other.id },
      })
      const drain = () => drainPlannerOfflineQueue({ ...base, api })
      expect(await drain()).toMatchObject({ failed: 1 })
      expect(await drain()).toMatchObject({
        conflicted: 2,
        synced: 1,
        failed: 0,
      })
      expect(api.createNextTaskStage).toHaveBeenCalledTimes(1)
      expect(api.createTask).toHaveBeenCalledOnce()
      expect(api.setTaskStatus).not.toHaveBeenCalled()
      expect(api.updateTask).not.toHaveBeenCalled()
      const read = () =>
        listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID)
      const ops = await read()
      expect(ops).toMatchObject([
        { conflictCode: 'task_stage_deleted' },
        { conflictCode: 'dependency_blocked' },
      ])
      const resolve = (recreateStageIds: string[]) =>
        resolvePlannerOfflineConflict(WORKSPACE_ID, ACTOR_USER_ID, ops[0]!.id, {
          type: 'review-checklist',
          serverTask: stage.current,
          reopen,
          mutationIds: ops.map((op) => op.id),
          keepServer: [],
          recreateStageIds,
        })
      await expect(resolve([])).rejects.toThrow()
      expect(await read()).toEqual(ops)
      await resolve([stage.next.id])
      resetPlannerOfflineRuntimeForTests()
      const pending = await read()
      const replacement = pending.find((op) => op.type === 'task.next-stage')!
      expect(replacement.nextTaskId).not.toBe(stage.next.id)
      expect(replacement.input).toMatchObject({
        completeCurrent: false,
        nextTaskId: replacement.nextTaskId,
      })
      expect(replacement.expectedVersion).toBe(
        stage.current.version + Number(reopen),
      )
      expect(pending.map((op) => op.type)).toEqual([
        ...(reopen ? ['task.status.update'] : []),
        'task.next-stage',
        'task.update',
      ])
      expect(pending.at(-1)).toMatchObject({
        taskId: replacement.nextTaskId,
        expectedVersion: 1,
        input: { note: 'Не забыть воду' },
      })
      const cached = await loadCachedTaskRecords(WORKSPACE_ID)
      expect(cached.some((row) => row.id === stage.next.id)).toBe(false)
      expect(cached.some((row) => row.id === replacement.nextTaskId)).toBe(true)
      vi.mocked(api.createNextTaskStage).mockResolvedValue({
        ...stage.response,
        nextTask: { ...stage.next, id: replacement.nextTaskId },
      })
      vi.mocked(api.updateTask).mockResolvedValue({
        ...stage.next,
        id: replacement.nextTaskId,
        version: 2,
      })
      vi.mocked(api.setTaskStatus).mockResolvedValue({
        ...stage.current,
        status: 'todo',
        version: 3,
      })
      expect(await drain()).toMatchObject({
        failed: 0,
        conflicted: 0,
        synced: pending.length,
      })
      expect(api.setTaskStatus).toHaveBeenCalledTimes(Number(reopen))
      expect(api.updateTask).toHaveBeenCalledWith(
        replacement.nextTaskId,
        expect.objectContaining({ note: 'Не забыть воду' }),
      )
      expect(await read()).toEqual([])
    },
  )

  it('разрешает старый конфликт занятого ID только после подтверждения замены этапа', async () => {
    const stage = createTaskNextStageRecords()
    const api = createPlannerApiClientMock({
      getTask: vi.fn().mockRejectedValue(
        new PlannerApiError('Нет задачи', {
          status: 404,
          code: 'task_not_found',
        }),
      ),
      createNextTaskStage: vi.fn().mockRejectedValue(
        new PlannerApiError('Task identifier is already in use.', {
          status: 409,
          code: 'task_id_conflict',
        }),
      ),
    })
    await enqueueNextStageMutation(stage)
    const read = () => listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID)
    await drainPlannerOfflineQueue({
      actorUserId: ACTOR_USER_ID,
      workspaceId: WORKSPACE_ID,
      api,
    })
    resetPlannerOfflineRuntimeForTests()
    const queue = await read()
    const first = queue[0]!
    expect(first.conflictCode).toBe('task_id_conflict')
    expect(canReviewTaskConflict(first)).toBe(true)
    const group = await inspectStageConflicts(api, queue, stage.current)
    expect(group.replacementStageIds).toEqual([stage.next.id])
    const apply = (recreateStageIds: string[]) =>
      resolvePlannerOfflineConflict(WORKSPACE_ID, ACTOR_USER_ID, first.id, {
        type: 'review-checklist',
        serverTask: stage.current,
        reopen: true,
        mutationIds: [first.id],
        keepServer: [],
        recreateStageIds,
      })
    await expect(apply([])).rejects.toThrow(/Подтвердите/)
    expect(await read()).toEqual(queue)
    await apply([stage.next.id])
    const pending = await read()
    expect(pending).toMatchObject([
      { type: 'task.status.update' },
      { type: 'task.next-stage' },
    ])
    expect(pending[1]).not.toMatchObject({ nextTaskId: stage.next.id })
    expect(api.setTaskStatus).not.toHaveBeenCalled()
  })

  it.each(['saved', 'unrelated', 'network', 'detached', 'unverified'])(
    'перед повторной отправкой проверяет ID этапа, не теряя правки дочерней задачи (%s)',
    async (mode) => {
      const base = { actorUserId: ACTOR_USER_ID, workspaceId: WORKSPACE_ID }
      const stage = createTaskNextStageRecords()
      const detached = mode === 'detached' || mode === 'unverified'
      const child = detached
        ? {
            ...stage.next,
            version: 2,
            previousTaskId: null,
            chainId: null,
            stageIndex: null,
          }
        : {
            ...stage.next,
            stageIndex: 3,
            previousTaskId:
              mode === 'unrelated' ? 'other-parent' : stage.source.id,
          }
      const getTask = vi.fn((id: string) =>
        Promise.resolve(id === child.id ? child : stage.current),
      )
      const api = createPlannerApiClientMock({
        getTask,
        listTaskEvents: vi.fn().mockResolvedValue({
          events: [
            {
              ...base,
              taskId: child.id,
              eventType: 'task.created',
              payload: {
                origin: mode === 'detached' ? 'next_stage' : 'manual',
                task: stage.next,
              },
            },
          ],
        }),
        createNextTaskStage: vi
          .fn()
          .mockRejectedValue(new TypeError('Ответ потерян')),
        updateTask: vi
          .fn()
          .mockResolvedValue({ ...child, note: 'Свет', version: 2 }),
      })
      await enqueueNextStageMutation(stage)
      await enqueuePlannerOfflineMutation({
        ...base,
        type: 'task.update',
        taskId: child.id,
        expectedVersion: 1,
        input: { ...updateInput, note: 'Свет' },
      })
      expect(await drainPlannerOfflineQueue({ ...base, api })).toMatchObject({
        failed: 1,
      })
      if (mode === 'network') {
        getTask.mockRejectedValueOnce(new TypeError('Нет сети'))
        expect(await drainPlannerOfflineQueue({ ...base, api })).toMatchObject({
          failed: 1,
          conflicted: 0,
        })
        expect(
          await listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID),
        ).toHaveLength(2)
      }
      const result = await drainPlannerOfflineQueue({ ...base, api })
      expect(api.createNextTaskStage).toHaveBeenCalledTimes(1)
      expect(api.setTaskStatus).not.toHaveBeenCalled()
      if (mode === 'unrelated' || mode === 'unverified') {
        expect(result.conflicted).toBe(2)
        expect(api.updateTask).not.toHaveBeenCalled()
        const queue = await listPlannerOfflineMutations(
          WORKSPACE_ID,
          ACTOR_USER_ID,
        )
        expect(queue).toMatchObject([
          { conflictCode: 'task_stage_mismatch' },
          { conflictCode: 'dependency_blocked' },
        ])
        expect(
          (await inspectStageConflicts(api, queue, stage.current))
            .replacementStageIds,
        ).toEqual([child.id])
      } else {
        expect(result.synced).toBe(2)
        expect(api.updateTask).toHaveBeenCalledExactlyOnceWith(
          child.id,
          expect.objectContaining({ expectedVersion: 1, note: 'Свет' }),
        )
        expect(
          await listPlannerOfflineMutations(WORKSPACE_ID, ACTOR_USER_ID),
        ).toEqual([])
      }
    },
  )

  it.each([2, 3, 7])(
    'распознаёт сохранённый этап %i после потери ответа без повторного создания',
    async (stageIndex) => {
      const stage = createTaskNextStageRecords()
      stage.next.stageIndex = stageIndex
      const api = createPlannerApiClientMock({
        createNextTaskStage: vi.fn().mockRejectedValue(
          new PlannerApiError('Version conflict', {
            code: 'task_version_conflict',
            details: {
              actualVersion: stage.current.version,
              expectedVersion: stage.source.version,
            },
            status: 409,
          }),
        ),
        getTask: vi.fn((taskId: string) =>
          Promise.resolve(
            taskId === stage.current.id ? stage.current : stage.next,
          ),
        ),
      })

      await enqueueNextStageMutation(stage)

      await expect(
        drainPlannerOfflineQueue({
          actorUserId: ACTOR_USER_ID,
          api,
          workspaceId: WORKSPACE_ID,
        }),
      ).resolves.toEqual({
        conflicted: 0,
        failed: 0,
        processed: 1,
        synced: 1,
      })
      expect(api.createNextTaskStage).toHaveBeenCalledTimes(1)
      expect(api.getTask).toHaveBeenCalledTimes(2)
      expect(api.getTask).toHaveBeenCalledWith(stage.current.id)
      expect(api.getTask).toHaveBeenCalledWith(stage.next.id)
      expect(await countConflictedPlannerOfflineMutations(WORKSPACE_ID)).toBe(0)
      expect(await loadCachedTaskRecords(WORKSPACE_ID)).toEqual(
        expect.arrayContaining([stage.current, stage.next]),
      )
    },
  )

  it('does not overwrite newer task projections with older replay responses', async () => {
    const createdTask = createTaskRecord(createInput.id!)
    const updatedTask = {
      ...createdTask,
      title: 'Updated offline task',
      version: 2,
    }
    const completedTask = {
      ...updatedTask,
      completedAt: '2026-08-10T09:00:00.000Z',
      status: 'done' as const,
      version: 3,
    }
    const updateInput = {
      assigneeUserId: createInput.assigneeUserId,
      dueDate: createInput.dueDate,
      note: createInput.note,
      plannedDate: createInput.plannedDate,
      plannedEndTime: createInput.plannedEndTime,
      plannedStartTime: createInput.plannedStartTime,
      project: createInput.project,
      projectId: createInput.projectId,
      requiresConfirmation: createInput.requiresConfirmation,
      resource: createInput.resource,
      sphereId: createInput.sphereId,
      title: updatedTask.title,
    }
    const onTaskSynced = vi.fn()
    const api = createPlannerApiClientMock({
      createTask: vi.fn().mockResolvedValue(createdTask),
      setTaskStatus: vi.fn().mockResolvedValue(completedTask),
      updateTask: vi.fn().mockResolvedValue(updatedTask),
    })

    await enqueuePlannerOfflineMutation(
      {
        actorUserId: ACTOR_USER_ID,
        input: createInput,
        taskId: createInput.id!,
        type: 'task.create',
        workspaceId: WORKSPACE_ID,
      },
      { optimisticTask: createdTask },
    )
    await waitForNextMutationTimestamp()
    await enqueuePlannerOfflineMutation(
      {
        actorUserId: ACTOR_USER_ID,
        expectedVersion: 1,
        input: updateInput,
        taskId: createInput.id!,
        type: 'task.update',
        workspaceId: WORKSPACE_ID,
      },
      { optimisticTask: updatedTask },
    )
    await waitForNextMutationTimestamp()
    await enqueuePlannerOfflineMutation(
      {
        actorUserId: ACTOR_USER_ID,
        expectedVersion: 2,
        statusValue: 'done',
        taskId: createInput.id!,
        type: 'task.status.update',
        workspaceId: WORKSPACE_ID,
      },
      { optimisticTask: completedTask },
    )

    const result = await drainPlannerOfflineQueue({
      actorUserId: ACTOR_USER_ID,
      api,
      onTaskSynced,
      workspaceId: WORKSPACE_ID,
    })

    expect(result).toEqual({
      conflicted: 0,
      failed: 0,
      processed: 3,
      synced: 3,
    })
    expect(onTaskSynced).toHaveBeenCalledTimes(1)
    expect(onTaskSynced).toHaveBeenCalledWith(completedTask)
    expect(await loadCachedTaskRecords(WORKSPACE_ID)).toEqual([completedTask])
  })

  it('treats an already missing queued task delete as successful', async () => {
    const task = createTaskRecord('already-deleted-task')
    const onTaskDeleted = vi.fn()
    const api = createPlannerApiClientMock({
      removeTask: vi.fn().mockRejectedValue(
        new PlannerApiError('Task was not found.', {
          code: 'task_not_found',
          status: 404,
        }),
      ),
    })
    await replaceCachedTaskRecords(WORKSPACE_ID, [task])
    await enqueuePlannerOfflineMutation({
      actorUserId: ACTOR_USER_ID,
      expectedVersion: task.version,
      taskId: task.id,
      type: 'task.delete',
      workspaceId: WORKSPACE_ID,
    })

    const result = await drainPlannerOfflineQueue({
      actorUserId: ACTOR_USER_ID,
      api,
      onTaskDeleted,
      workspaceId: WORKSPACE_ID,
    })

    expect(result).toEqual({
      conflicted: 0,
      failed: 0,
      processed: 1,
      synced: 1,
    })
    expect(onTaskDeleted).toHaveBeenCalledWith(task.id)
    expect(await loadCachedTaskRecords(WORKSPACE_ID)).toEqual([])
  })

  it('never replays another actor mutation from the same workspace', async () => {
    const otherActorUserId = 'user-2'
    const taskRecord = createTaskRecord(createInput.id!)
    const api = createPlannerApiClientMock({
      createTask: vi.fn().mockResolvedValue(taskRecord),
    })

    await enqueuePlannerOfflineMutation({
      actorUserId: otherActorUserId,
      input: { ...createInput, title: 'Other actor task' },
      taskId: createInput.id!,
      type: 'task.create',
      workspaceId: WORKSPACE_ID,
    })
    await enqueuePlannerOfflineMutation({
      actorUserId: ACTOR_USER_ID,
      input: createInput,
      taskId: createInput.id!,
      type: 'task.create',
      workspaceId: WORKSPACE_ID,
    })

    const result = await drainPlannerOfflineQueue({
      actorUserId: ACTOR_USER_ID,
      api,
      workspaceId: WORKSPACE_ID,
    })

    expect(result.processed).toBe(1)
    expect(api.createTask).toHaveBeenCalledTimes(1)
    expect(api.createTask).toHaveBeenCalledWith(createInput)
    expect(
      await countRetryablePlannerOfflineMutations(
        WORKSPACE_ID,
        otherActorUserId,
      ),
    ).toBe(1)
  })

  it('marks stale queued mutations as conflicted', async () => {
    const api = createPlannerApiClientMock({
      setTaskStatus: vi.fn().mockRejectedValue(
        new PlannerApiError('Task version conflict.', {
          code: 'task_version_conflict',
          details: {
            actualVersion: 3,
            expectedVersion: 1,
          },
          status: 409,
        }),
      ),
    })

    await enqueuePlannerOfflineMutation({
      actorUserId: ACTOR_USER_ID,
      expectedVersion: 1,
      statusValue: 'done',
      taskId: 'task-1',
      type: 'task.status.update',
      workspaceId: WORKSPACE_ID,
    })

    const result = await drainPlannerOfflineQueue({
      actorUserId: ACTOR_USER_ID,
      api,
      workspaceId: WORKSPACE_ID,
    })

    expect(result.conflicted).toBe(1)
    expect(await countRetryablePlannerOfflineMutations(WORKSPACE_ID)).toBe(0)
    expect(await countConflictedPlannerOfflineMutations(WORKSPACE_ID)).toBe(1)
  })

  it('marks terminal stale mutations as conflicted and continues replaying the queue', async () => {
    const taskRecord = createTaskRecord(createInput.id!)
    const api = createPlannerApiClientMock({
      createTask: vi.fn().mockResolvedValue(taskRecord),
      updateTask: vi.fn().mockRejectedValue(
        new PlannerApiError('Task was deleted on the server.', {
          code: 'task_not_found',
          status: 404,
        }),
      ),
    })
    const updateInput = {
      assigneeUserId: createInput.assigneeUserId,
      dueDate: createInput.dueDate,
      note: createInput.note,
      plannedDate: createInput.plannedDate,
      plannedEndTime: createInput.plannedEndTime,
      plannedStartTime: createInput.plannedStartTime,
      project: createInput.project,
      projectId: createInput.projectId,
      requiresConfirmation: createInput.requiresConfirmation,
      resource: createInput.resource,
      sphereId: createInput.sphereId,
      title: 'Stale offline update',
    }

    await enqueuePlannerOfflineMutation({
      actorUserId: ACTOR_USER_ID,
      expectedVersion: 1,
      input: updateInput,
      taskId: 'stale-task',
      type: 'task.update',
      workspaceId: WORKSPACE_ID,
    })
    await waitForNextMutationTimestamp()
    await enqueuePlannerOfflineMutation({
      actorUserId: ACTOR_USER_ID,
      input: createInput,
      taskId: createInput.id!,
      type: 'task.create',
      workspaceId: WORKSPACE_ID,
    })

    const result = await drainPlannerOfflineQueue({
      actorUserId: ACTOR_USER_ID,
      api,
      workspaceId: WORKSPACE_ID,
    })

    expect(result).toEqual({
      conflicted: 1,
      failed: 0,
      processed: 2,
      synced: 1,
    })
    expect(api.updateTask).toHaveBeenCalledWith('stale-task', {
      ...updateInput,
      expectedVersion: 1,
    })
    expect(api.createTask).toHaveBeenCalledWith(createInput)
    expect(await countRetryablePlannerOfflineMutations(WORKSPACE_ID)).toBe(0)
    expect(await countConflictedPlannerOfflineMutations(WORKSPACE_ID)).toBe(1)
    expect(await loadCachedTaskRecords(WORKSPACE_ID)).toEqual([taskRecord])
  })

  it('replays queued sphere creates through the API and caches the server record', async () => {
    const sphereRecord = createLifeSphereRecord(createSphereInput.id!)
    const api = createPlannerApiClientMock({
      createLifeSphere: vi.fn().mockResolvedValue(sphereRecord),
    })

    await enqueuePlannerOfflineMutation({
      actorUserId: ACTOR_USER_ID,
      input: createSphereInput,
      sphereId: createSphereInput.id!,
      type: 'lifeSphere.create',
      workspaceId: WORKSPACE_ID,
    })

    const result = await drainPlannerOfflineQueue({
      actorUserId: ACTOR_USER_ID,
      api,
      workspaceId: WORKSPACE_ID,
    })

    expect(result.synced).toBe(1)
    expect(api.createLifeSphere).toHaveBeenCalledWith(createSphereInput)
    expect(await countRetryablePlannerOfflineMutations(WORKSPACE_ID)).toBe(0)
    expect(await loadCachedLifeSphereRecords(WORKSPACE_ID)).toEqual([
      sphereRecord,
    ])
  })

  it('lets workspace cleanup win over a delayed task replay and removes the remaining queue', async () => {
    const deferredTask = createDeferred<TaskRecord>()
    const onLifeSphereSynced = vi.fn()
    const onTaskSynced = vi.fn()
    const api = createPlannerApiClientMock({
      createLifeSphere: vi
        .fn()
        .mockResolvedValue(createLifeSphereRecord(createSphereInput.id!)),
      createTask: vi.fn().mockReturnValue(deferredTask.promise),
    })

    await enqueuePlannerOfflineMutation({
      actorUserId: ACTOR_USER_ID,
      input: createInput,
      taskId: createInput.id!,
      type: 'task.create',
      workspaceId: WORKSPACE_ID,
    })
    await waitForNextMutationTimestamp()
    await enqueuePlannerOfflineMutation({
      actorUserId: ACTOR_USER_ID,
      input: createSphereInput,
      sphereId: createSphereInput.id!,
      type: 'lifeSphere.create',
      workspaceId: WORKSPACE_ID,
    })

    const drainPromise = drainPlannerOfflineQueue({
      actorUserId: ACTOR_USER_ID,
      api,
      onLifeSphereSynced,
      onTaskSynced,
      workspaceId: WORKSPACE_ID,
    })

    await vi.waitFor(() => expect(api.createTask).toHaveBeenCalledTimes(1))
    await clearPlannerOfflineWorkspaceData(WORKSPACE_ID)
    deferredTask.resolve(createTaskRecord(createInput.id!))

    await expect(drainPromise).resolves.toEqual({
      conflicted: 0,
      failed: 0,
      processed: 1,
      synced: 0,
    })
    expect(api.createLifeSphere).not.toHaveBeenCalled()
    expect(onTaskSynced).not.toHaveBeenCalled()
    expect(onLifeSphereSynced).not.toHaveBeenCalled()
    await expect(loadCachedTaskRecords(WORKSPACE_ID)).resolves.toEqual([])
    await expect(loadCachedLifeSphereRecords(WORKSPACE_ID)).resolves.toEqual([])
    await expect(
      countRetryablePlannerOfflineMutations(WORKSPACE_ID),
    ).resolves.toBe(0)
    await expect(
      countConflictedPlannerOfflineMutations(WORKSPACE_ID),
    ).resolves.toBe(0)
  })

  it('does not resurrect a sphere returned after workspace cleanup', async () => {
    const deferredSphere = createDeferred<LifeSphereRecord>()
    const onLifeSphereSynced = vi.fn()
    const api = createPlannerApiClientMock({
      createLifeSphere: vi.fn().mockReturnValue(deferredSphere.promise),
    })

    await enqueuePlannerOfflineMutation({
      actorUserId: ACTOR_USER_ID,
      input: createSphereInput,
      sphereId: createSphereInput.id!,
      type: 'lifeSphere.create',
      workspaceId: WORKSPACE_ID,
    })

    const drainPromise = drainPlannerOfflineQueue({
      actorUserId: ACTOR_USER_ID,
      api,
      onLifeSphereSynced,
      workspaceId: WORKSPACE_ID,
    })

    await vi.waitFor(() =>
      expect(api.createLifeSphere).toHaveBeenCalledTimes(1),
    )
    await clearPlannerOfflineWorkspaceData(WORKSPACE_ID)
    deferredSphere.resolve(createLifeSphereRecord(createSphereInput.id!))

    await expect(drainPromise).resolves.toEqual({
      conflicted: 0,
      failed: 0,
      processed: 1,
      synced: 0,
    })
    expect(onLifeSphereSynced).not.toHaveBeenCalled()
    await expect(loadCachedLifeSphereRecords(WORKSPACE_ID)).resolves.toEqual([])
    await expect(
      countRetryablePlannerOfflineMutations(WORKSPACE_ID),
    ).resolves.toBe(0)
    await expect(
      countConflictedPlannerOfflineMutations(WORKSPACE_ID),
    ).resolves.toBe(0)
  })
})

function createPlannerApiClientMock(
  overrides: Partial<PlannerApiClient>,
): PlannerApiClient {
  return {
    autoBuildDailyPlan: vi.fn(),
    closeTaskChain: vi.fn(),
    copyTaskToPersonal: vi.fn(),
    createLifeSphere: vi.fn(),
    createNextTaskStage: vi.fn(),
    createTask: vi.fn(),
    createTaskTemplate: vi.fn(),
    detachTaskFromChain: vi.fn(),
    getDailyPlan: vi.fn(),
    getLifeSphereWeeklyStats: vi.fn(),
    getTask: vi.fn(),
    getTaskReadModel: vi.fn(),
    listLifeSpheres: vi.fn(),
    listTaskEvents: vi.fn(),
    listTasks: vi.fn(),
    listTasksCursor: vi.fn(),
    listTasksPage: vi.fn(),
    listTaskTemplates: vi.fn(),
    removeLifeSphere: vi.fn(),
    moveTaskToPersonal: vi.fn(),
    removeTask: vi.fn(),
    removeTaskTemplate: vi.fn(),
    saveDailyPlan: vi.fn(),
    setTaskSchedule: vi.fn(),
    setTaskStatus: vi.fn(),
    undoCreateNextTaskStage: vi.fn(),
    updateChecklist: vi.fn(),
    updateLifeSphere: vi.fn(),
    updateTask: vi.fn(),
    unloadDailyPlan: vi.fn(),
    watchWorkspaceChanges: vi.fn(),
    ...overrides,
  }
}

function createTaskRecord(taskId: string): TaskRecord {
  return {
    assigneeDisplayName: null,
    assigneeUserId: null,
    authorDisplayName: null,
    authorUserId: null,
    completedAt: null,
    createdAt: '2026-04-20T00:00:00.000Z',
    deletedAt: null,
    dueDate: null,
    id: taskId,
    icon: '',
    importance: 'not_important',
    necessity: 'desired',
    note: '',
    plannedDate: null,
    plannedEndTime: null,
    plannedStartTime: null,
    project: '',
    projectId: null,
    resource: null,
    requiresConfirmation: false,
    sphereId: null,
    status: 'todo',
    title: 'Offline task',
    urgency: 'not_urgent',
    updatedAt: '2026-04-20T00:00:00.000Z',
    version: 1,
    workspaceId: WORKSPACE_ID,
  }
}

function createTaskNextStageRecords() {
  const source = createTaskRecord('chain-current')
  const current: TaskRecord = {
    ...source,
    chainId: 'chain-1',
    completedAt: '2026-08-11T05:00:00.000Z',
    completionType: 'advanced',
    stageIndex: 1,
    stageType: 'task',
    status: 'done',
    version: 2,
  }
  const next: TaskRecord = {
    ...source,
    chainId: 'chain-1',
    id: 'chain-next',
    previousTaskId: source.id,
    stageIndex: 2,
    stageType: 'task',
    version: 1,
  }

  return {
    current,
    next,
    response: {
      currentTask: current,
      nextTask: next,
      undo: {
        createdTaskExpectedVersion: next.version,
        createdTaskId: next.id,
        previousChainId: null,
        previousCompletionType: null,
        previousCompletedAt: null,
        previousPreviousTaskId: null,
        previousStageIndex: null,
        previousStageType: null,
        previousStatus: source.status,
        previousTaskExpectedVersion: current.version,
      },
    },
    source,
  }
}

async function enqueueNextStageMutation(
  stage: ReturnType<typeof createTaskNextStageRecords>,
): Promise<void> {
  await enqueuePlannerOfflineMutation(
    {
      actorUserId: ACTOR_USER_ID,
      expectedVersion: stage.source.version,
      input: {
        chainId: 'chain-1',
        completeCurrent: true,
        expectedVersion: stage.source.version,
        nextTaskId: stage.next.id,
        plannedDate: null,
      },
      nextTaskId: stage.next.id,
      taskId: stage.source.id,
      type: 'task.next-stage',
      workspaceId: WORKSPACE_ID,
    },
    { optimisticTasks: [stage.current, stage.next] },
  )
}

function createLifeSphereRecord(sphereId: string): LifeSphereRecord {
  return {
    color: '#2f6f62',
    createdAt: '2026-04-20T00:00:00.000Z',
    deletedAt: null,
    description: 'Offline sphere',
    icon: 'folder',
    id: sphereId,
    isActive: true,
    isDefault: false,
    name: 'Offline sphere',
    sortOrder: 0,
    updatedAt: '2026-04-20T00:00:00.000Z',
    userId: ACTOR_USER_ID,
    version: 1,
    workspaceId: WORKSPACE_ID,
  }
}

function waitForNextMutationTimestamp(): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, 1)
  })
}

function createDeferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
} {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })

  return { promise, resolve }
}
