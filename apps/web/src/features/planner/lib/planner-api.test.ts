import { isUuidV7 } from '@planner/contracts'
import { describe, expect, it, vi } from 'vitest'

import { createApiRequester } from '@/shared/lib/api-client'

import {
  createPlannerApiClient,
  isUnauthorizedPlannerApiError,
  PlannerApiError,
} from './planner-api'

const TEST_CONFIG = {
  actorUserId: 'user-1',
  apiBaseUrl: 'http://127.0.0.1:3001',
  workspaceId: 'workspace-1',
}

function parseJsonRequestBody<T>(requestInit: RequestInit | undefined): T {
  const body = requestInit?.body

  if (typeof body !== 'string') {
    throw new TypeError('Expected request body to be a JSON string.')
  }

  return JSON.parse(body) as T
}

describe('plannerApi', () => {
  it('собирает события из частей потока и прекращает чтение при отмене', async () => {
    const controller = new AbortController()
    const frame = {
      changed: ['shopping'],
      tasks: [],
      nextEventId: 7,
      revision: 'две части',
    }
    const bytes = new TextEncoder().encode(
      'data: ' + JSON.stringify(frame) + '\n\n',
    )
    const split = bytes.findIndex((byte) => byte > 127) + 1
    const cancel = vi.fn()
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        stream.enqueue(bytes.slice(0, split))
        stream.enqueue(
          new Uint8Array([...bytes.slice(split), ...bytes, ...bytes]),
        )
      },
      cancel,
    })
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(body, {
        headers: { 'content-type': 'text/event-stream' },
      }),
    )
    const api = createPlannerApiClient(TEST_CONFIG, fetchMock)
    const received: unknown[] = []
    await api.watchWorkspaceChanges(
      6,
      controller.signal,
      (event) => {
        received.push(event)
        if (received.length === 2) controller.abort()
        return Promise.resolve()
      },
      'previous',
    )
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      TEST_CONFIG.apiBaseUrl +
        '/api/v1/workspace-changes?afterEventId=6&revision=previous',
    )
    expect(received).toEqual([frame, frame])
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('использует первую версию из сессии даже если клиент создали до её загрузки', async () => {
    const fetchMock = vi.fn<typeof fetch>()
    const { send } = createApiRequester(
      TEST_CONFIG,
      (message) => new Error(message),
      fetchMock,
    )
    for (const value of ['first', 'refreshed']) {
      fetchMock.mockResolvedValueOnce(
        new Response(null, {
          headers: {
            'x-workspace-actor-id': TEST_CONFIG.actorUserId,
            'x-workspace-id': TEST_CONFIG.workspaceId,
            'x-workspace-revision': value,
          },
        }),
      )
      await send({ path: '/api/v1/session' })
    }
    fetchMock.mockResolvedValueOnce(new Response(null))
    await send({
      path: '/api/v1/workspace-changes',
      query: { afterEventId: 4 },
    })
    expect(fetchMock.mock.calls[2]?.[0]).toBe(
      TEST_CONFIG.apiBaseUrl +
        '/api/v1/workspace-changes?afterEventId=4&revision=first',
    )
  })

  it('requests task list with workspace header', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify([
          {
            assigneeDisplayName: null,
            assigneeUserId: null,
            authorDisplayName: null,
            authorUserId: null,
            completedAt: null,
            createdAt: '2026-04-15T10:00:00.000Z',
            deletedAt: null,
            dueDate: null,
            id: 'task-1',
            icon: '',
            importance: 'not_important',
            note: '',
            plannedDate: '2026-04-15',
            plannedEndTime: null,
            plannedStartTime: null,
            project: '',
            projectId: null,
            resource: null,
            requiresConfirmation: false,
            sphereId: null,
            status: 'todo',
            title: 'Inbox',
            urgency: 'not_urgent',
            updatedAt: '2026-04-15T10:00:00.000Z',
            version: 1,
            workspaceId: 'workspace-1',
          },
        ]),
        {
          status: 200,
        },
      ),
    )
    const api = createPlannerApiClient(TEST_CONFIG, fetchMock)

    const tasks = await api.listTasks({ plannedDate: '2026-04-15' })

    expect(tasks).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const [url, requestInit] = fetchMock.mock.calls[0]!
    const requestUrl = url instanceof URL ? url.href : url

    expect(requestUrl).toBe(
      'http://127.0.0.1:3001/api/v1/tasks?plannedDate=2026-04-15',
    )
    expect(new Headers(requestInit?.headers).get('x-workspace-id')).toBe(
      'workspace-1',
    )
    expect(new Headers(requestInit?.headers).get('x-actor-user-id')).toBeNull()
  })

  it('requests paginated task list with pagination metadata', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          hasMore: true,
          items: [
            {
              assigneeDisplayName: null,
              assigneeUserId: null,
              authorDisplayName: null,
              authorUserId: null,
              completedAt: null,
              createdAt: '2026-04-15T10:00:00.000Z',
              deletedAt: null,
              dueDate: null,
              id: 'task-1',
              icon: '',
              importance: 'not_important',
              note: '',
              plannedDate: '2026-04-15',
              plannedEndTime: null,
              plannedStartTime: null,
              project: '',
              projectId: null,
              resource: null,
              requiresConfirmation: false,
              sphereId: null,
              status: 'todo',
              title: 'Inbox',
              urgency: 'not_urgent',
              updatedAt: '2026-04-15T10:00:00.000Z',
              version: 1,
              workspaceId: 'workspace-1',
            },
          ],
          limit: 1,
          nextOffset: 1,
          offset: 0,
        }),
        {
          status: 200,
        },
      ),
    )
    const api = createPlannerApiClient(TEST_CONFIG, fetchMock)

    const page = await api.listTasksPage({ limit: 1, offset: 0 })

    expect(page.items).toHaveLength(1)
    expect(page.nextOffset).toBe(1)

    const [url] = fetchMock.mock.calls[0]!
    const requestUrl = url instanceof URL ? url.href : url

    expect(requestUrl).toBe(
      'http://127.0.0.1:3001/api/v1/tasks/page?limit=1&offset=0',
    )
  })

  it('requests bounded task read models and keyset pages', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            eventCursor: 42,
            items: [],
            returnedCount: 0,
            sources: {
              active: { returnedCount: 0, totalCount: 0, truncated: false },
              history: { returnedCount: 0, totalCount: 0, truncated: false },
              range: { returnedCount: 0, totalCount: 0, truncated: false },
            },
            totalCount: 0,
            truncated: false,
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            hasMore: false,
            items: [],
            limit: 25,
            nextCursor: null,
            returnedCount: 0,
            totalCount: 0,
            truncated: false,
          }),
          { status: 200 },
        ),
      )
    const api = createPlannerApiClient(TEST_CONFIG, fetchMock)

    const snapshot = await api.getTaskReadModel({
      dateFrom: '2026-04-15',
      dateTo: '2026-04-16',
    })
    const page = await api.listTasksCursor({
      dateFrom: '2026-04-15',
      dateTo: '2026-04-16',
      limit: 25,
    })

    expect(snapshot.eventCursor).toBe(42)
    expect(snapshot.historyNextCursor).toBeNull()
    expect(page.limit).toBe(25)

    const [readModelInput] = fetchMock.mock.calls[0]!
    const [cursorInput] = fetchMock.mock.calls[1]!
    const readModelUrl = new URL(
      readModelInput instanceof Request ? readModelInput.url : readModelInput,
    )
    const cursorUrl = new URL(
      cursorInput instanceof Request ? cursorInput.url : cursorInput,
    )

    expect(readModelUrl.pathname).toBe('/api/v1/tasks/read-model')
    expect(readModelUrl.searchParams.get('activeLimit')).toBe('500')
    expect(readModelUrl.searchParams.get('historyLimit')).toBe('100')
    expect(readModelUrl.searchParams.get('rangeLimit')).toBe('250')
    expect(cursorUrl.pathname).toBe('/api/v1/tasks/cursor')
    expect(cursorUrl.searchParams.get('dateMode')).toBe('relevant')
    expect(cursorUrl.searchParams.get('direction')).toBe('asc')
    expect(cursorUrl.searchParams.get('scope')).toBe('all')
  })

  it('forwards abort signals for query-driven task fetches', async () => {
    const fetchMock = vi.fn<typeof fetch>(() => new Promise(() => {}))
    const api = createPlannerApiClient(TEST_CONFIG, fetchMock)
    const controller = new AbortController()
    const reason = new DOMException('Task query cancelled.', 'AbortError')
    const pending = api.listTasks({}, controller.signal)
    const rejected = expect(pending).rejects.toBe(reason)
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))

    const [, requestInit] = fetchMock.mock.calls[0]!

    controller.abort(reason)
    await rejected
    expect(requestInit?.signal?.aborted).toBe(true)
    expect(requestInit?.signal?.reason).toBe(reason)
  })

  it('sends the configured client timezone header', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify([]), {
        status: 200,
      }),
    )
    const api = createPlannerApiClient(
      {
        ...TEST_CONFIG,
        clientTimeZone: 'America/New_York',
      },
      fetchMock,
    )

    await api.listTasks()

    const [, requestInit] = fetchMock.mock.calls[0]!

    expect(new Headers(requestInit?.headers).get('x-client-timezone')).toBe(
      'America/New_York',
    )
  })

  it('requests task event cursor with workspace header', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          events: [],
          nextEventId: 42,
        }),
        {
          status: 200,
        },
      ),
    )
    const api = createPlannerApiClient(TEST_CONFIG, fetchMock)

    const result = await api.listTaskEvents({
      afterEventId: 41,
      limit: 100,
    })

    expect(result.nextEventId).toBe(42)

    const [url, requestInit] = fetchMock.mock.calls[0]!
    const requestUrl = url instanceof URL ? url.href : url

    expect(requestUrl).toBe(
      'http://127.0.0.1:3001/api/v1/task-events?afterEventId=41&limit=100',
    )
    expect(new Headers(requestInit?.headers).get('x-workspace-id')).toBe(
      'workspace-1',
    )
    expect(new Headers(requestInit?.headers).get('x-actor-user-id')).toBeNull()
  })

  it('creates and updates spheres through the planner API', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            color: '#2f6f62',
            createdAt: '2026-04-16T02:00:00.000Z',
            deletedAt: null,
            description: '',
            icon: 'folder',
            id: '01963dd0-7f58-7de6-9c7f-9a5f7bdfd8b2',
            isActive: true,
            isDefault: false,
            name: 'Planner',
            sortOrder: 0,
            updatedAt: '2026-04-16T02:00:00.000Z',
            userId: 'user-1',
            version: 1,
            workspaceId: 'workspace-1',
          }),
          { status: 201 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            color: '#3f5f9f',
            createdAt: '2026-04-16T02:00:00.000Z',
            deletedAt: null,
            description: 'Updated',
            icon: 'target',
            id: 'project-1',
            isActive: true,
            isDefault: false,
            name: 'Planner App',
            sortOrder: 0,
            updatedAt: '2026-04-16T03:00:00.000Z',
            userId: 'user-1',
            version: 2,
            workspaceId: 'workspace-1',
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    const api = createPlannerApiClient(TEST_CONFIG, fetchMock)

    await api.createLifeSphere({
      color: '#2f6f62',
      description: '',
      icon: 'folder',
      name: 'Planner',
    })
    await api.updateLifeSphere('project-1', {
      color: '#3f5f9f',
      description: 'Updated',
      expectedVersion: 1,
      icon: 'target',
      name: 'Planner App',
    })
    await api.removeLifeSphere('project-1')

    const [createUrl, createRequestInit] = fetchMock.mock.calls[0]!
    const [updateUrl, updateRequestInit] = fetchMock.mock.calls[1]!
    const [deleteUrl, deleteRequestInit] = fetchMock.mock.calls[2]!
    const createRequestUrl =
      createUrl instanceof URL ? createUrl.href : createUrl
    const updateRequestUrl =
      updateUrl instanceof URL ? updateUrl.href : updateUrl
    const deleteRequestUrl =
      deleteUrl instanceof URL ? deleteUrl.href : deleteUrl
    const createBody = parseJsonRequestBody<{ id: string; name: string }>(
      createRequestInit,
    )
    const updateBody = parseJsonRequestBody<{
      color: string
      description: string
      expectedVersion: number
      icon: string
      name: string
    }>(updateRequestInit)

    expect(createRequestUrl).toBe('http://127.0.0.1:3001/api/v1/life-spheres')
    expect(updateRequestUrl).toBe(
      'http://127.0.0.1:3001/api/v1/life-spheres/project-1',
    )
    expect(deleteRequestUrl).toBe(
      'http://127.0.0.1:3001/api/v1/life-spheres/project-1',
    )
    expect(deleteRequestInit?.method).toBe('DELETE')
    expect(isUuidV7(createBody.id)).toBe(true)
    expect(createBody.name).toBe('Planner')
    expect(updateBody).toEqual({
      color: '#3f5f9f',
      description: 'Updated',
      expectedVersion: 1,
      icon: 'target',
      name: 'Planner App',
    })
    expect(new Headers(createRequestInit?.headers).get('x-actor-user-id')).toBe(
      'user-1',
    )
    expect(new Headers(updateRequestInit?.headers).get('x-actor-user-id')).toBe(
      'user-1',
    )
    expect(new Headers(deleteRequestInit?.headers).get('x-actor-user-id')).toBe(
      'user-1',
    )
  })

  it('throws structured API error for failed writes', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            code: 'invalid_body',
            message: 'Title is required.',
          },
        }),
        {
          status: 400,
        },
      ),
    )
    const api = createPlannerApiClient(TEST_CONFIG, fetchMock)

    await expect(
      api.createTask({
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
        title: 'Task title',
      }),
    ).rejects.toThrow(PlannerApiError)

    const [, requestInit] = fetchMock.mock.calls[0]!
    expect(new Headers(requestInit?.headers).get('x-actor-user-id')).toBe(
      'user-1',
    )
  })

  it('detects unauthorized planner API errors', () => {
    const error = new PlannerApiError('Unauthorized.', {
      code: 'authentication_required',
      status: 401,
    })

    expect(isUnauthorizedPlannerApiError(error)).toBe(true)
    expect(isUnauthorizedPlannerApiError(new Error('Network failed.'))).toBe(
      false,
    )
  })

  it('generates a stable UUIDv7 for task creation requests', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          completedAt: null,
          createdAt: '2026-04-16T03:00:00.000Z',
          deletedAt: null,
          dueDate: null,
          assigneeDisplayName: null,
          assigneeUserId: null,
          authorDisplayName: null,
          authorUserId: null,
          id: '01963dd0-7f58-7de6-9c7f-9a5f7bdfd8b2',
          icon: '',
          importance: 'not_important',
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
          title: 'Task title',
          urgency: 'not_urgent',
          updatedAt: '2026-04-16T03:00:00.000Z',
          version: 1,
          workspaceId: 'workspace-1',
        }),
        { status: 201 },
      ),
    )
    const api = createPlannerApiClient(TEST_CONFIG, fetchMock)

    await api.createTask({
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
      title: 'Task title',
    })

    const [, requestInit] = fetchMock.mock.calls[0]!
    const body = parseJsonRequestBody<{ id: string }>(requestInit)

    expect(isUuidV7(body.id)).toBe(true)
  })

  it('lists, creates and removes task templates through the planner API', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify([
            {
              createdAt: '2026-04-16T03:00:00.000Z',
              deletedAt: null,
              dueDate: null,
              id: 'template-1',
              note: '',
              plannedDate: null,
              plannedEndTime: null,
              plannedStartTime: null,
              project: '',
              projectId: null,
              title: 'Template title',
              updatedAt: '2026-04-16T03:00:00.000Z',
              version: 1,
              workspaceId: 'workspace-1',
            },
          ]),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            createdAt: '2026-04-16T03:00:00.000Z',
            deletedAt: null,
            dueDate: null,
            id: '01963dd0-7f58-7de6-9c7f-9a5f7bdfd8b2',
            note: '',
            plannedDate: null,
            plannedEndTime: null,
            plannedStartTime: null,
            project: '',
            projectId: null,
            title: 'Template title',
            updatedAt: '2026-04-16T03:00:00.000Z',
            version: 1,
            workspaceId: 'workspace-1',
          }),
          { status: 201 },
        ),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    const api = createPlannerApiClient(TEST_CONFIG, fetchMock)

    await api.listTaskTemplates()
    await api.createTaskTemplate({
      dueDate: null,
      note: '',
      plannedDate: null,
      plannedEndTime: null,
      plannedStartTime: null,
      project: '',
      projectId: null,
      title: 'Template title',
    })
    await api.removeTaskTemplate('template-1')

    const [listUrl, listRequestInit] = fetchMock.mock.calls[0]!
    const [createUrl, createRequestInit] = fetchMock.mock.calls[1]!
    const [deleteUrl, deleteRequestInit] = fetchMock.mock.calls[2]!
    const listRequestUrl = listUrl instanceof URL ? listUrl.href : listUrl
    const createRequestUrl =
      createUrl instanceof URL ? createUrl.href : createUrl
    const deleteRequestUrl =
      deleteUrl instanceof URL ? deleteUrl.href : deleteUrl
    const createBody = parseJsonRequestBody<{ id: string }>(createRequestInit)

    expect(listRequestUrl).toBe('http://127.0.0.1:3001/api/v1/task-templates')
    expect(createRequestUrl).toBe('http://127.0.0.1:3001/api/v1/task-templates')
    expect(deleteRequestUrl).toBe(
      'http://127.0.0.1:3001/api/v1/task-templates/template-1',
    )
    expect(isUuidV7(createBody.id)).toBe(true)
    expect(new Headers(listRequestInit?.headers).get('x-actor-user-id')).toBe(
      null,
    )
    expect(new Headers(createRequestInit?.headers).get('x-actor-user-id')).toBe(
      'user-1',
    )
    expect(new Headers(deleteRequestInit?.headers).get('x-actor-user-id')).toBe(
      'user-1',
    )
  })

  it('sends expectedVersion for versioned task mutations', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            completedAt: null,
            createdAt: '2026-04-16T02:00:00.000Z',
            deletedAt: null,
            dueDate: null,
            assigneeDisplayName: null,
            assigneeUserId: null,
            authorDisplayName: null,
            authorUserId: null,
            icon: '',
            id: 'task-1',
            importance: 'important',
            note: 'Updated',
            plannedDate: '2026-04-16',
            plannedEndTime: null,
            plannedStartTime: '09:00',
            project: '',
            projectId: null,
            resource: null,
            requiresConfirmation: false,
            sphereId: null,
            status: 'todo',
            title: 'Updated task',
            updatedAt: '2026-04-16T02:30:00.000Z',
            urgency: 'not_urgent',
            version: 2,
            workspaceId: 'workspace-1',
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            completedAt: '2026-04-16T03:00:00.000Z',
            createdAt: '2026-04-16T02:00:00.000Z',
            deletedAt: null,
            dueDate: null,
            assigneeDisplayName: null,
            assigneeUserId: null,
            authorDisplayName: null,
            authorUserId: null,
            icon: '',
            id: 'task-1',
            importance: 'important',
            note: '',
            plannedDate: null,
            plannedEndTime: null,
            plannedStartTime: null,
            project: '',
            projectId: null,
            resource: null,
            requiresConfirmation: false,
            sphereId: null,
            status: 'done',
            title: 'Task title',
            updatedAt: '2026-04-16T03:00:00.000Z',
            urgency: 'not_urgent',
            version: 3,
            workspaceId: 'workspace-1',
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    const api = createPlannerApiClient(TEST_CONFIG, fetchMock)

    await api.updateTask('task-1', {
      assigneeUserId: null,
      dueDate: null,
      expectedVersion: 1,
      icon: '',
      importance: 'important',
      note: 'Updated',
      plannedDate: '2026-04-16',
      plannedEndTime: null,
      plannedStartTime: '09:00',
      project: '',
      projectId: null,
      resource: null,
      requiresConfirmation: false,
      sphereId: null,
      title: 'Updated task',
      urgency: 'not_urgent',
    })
    await api.setTaskStatus('task-1', {
      expectedVersion: 2,
      status: 'done',
    })
    await api.removeTask('task-1', 3)

    const [updateUrl, updateRequestInit] = fetchMock.mock.calls[0]!
    const [, statusRequestInit] = fetchMock.mock.calls[1]!
    const updateBody = parseJsonRequestBody<{ expectedVersion: number }>(
      updateRequestInit,
    )
    const statusBody = parseJsonRequestBody<{
      expectedVersion: number
      status: string
    }>(statusRequestInit)
    const updateRequestUrl =
      updateUrl instanceof URL ? updateUrl.href : updateUrl
    const [deleteUrl] = fetchMock.mock.calls[2]!
    const deleteRequestUrl =
      deleteUrl instanceof URL ? deleteUrl.href : deleteUrl

    expect(updateRequestUrl).toBe('http://127.0.0.1:3001/api/v1/tasks/task-1')
    expect(updateBody.expectedVersion).toBe(1)
    expect(statusBody).toEqual({
      expectedVersion: 2,
      status: 'done',
    })
    expect(deleteRequestUrl).toBe(
      'http://127.0.0.1:3001/api/v1/tasks/task-1?expectedVersion=3',
    )
  })

  it('sends expectedVersion for task personal transfer mutations', async () => {
    const taskResponse = {
      assigneeDisplayName: null,
      assigneeUserId: null,
      authorDisplayName: 'Darya',
      authorUserId: 'user-1',
      completedAt: null,
      createdAt: '2026-04-16T02:00:00.000Z',
      deletedAt: null,
      dueDate: null,
      icon: '',
      id: 'task-personal',
      importance: 'not_important',
      linkedTask: {
        id: 'task-1',
        workspaceId: 'workspace-1',
      },
      note: '',
      plannedDate: null,
      plannedEndTime: null,
      plannedStartTime: null,
      project: '',
      projectId: null,
      resource: null,
      requiresConfirmation: false,
      sourceWorkspace: {
        id: 'workspace-1',
        name: 'Family',
      },
      sphereId: null,
      status: 'todo',
      title: 'Task title',
      updatedAt: '2026-04-16T02:00:00.000Z',
      urgency: 'not_urgent',
      version: 1,
      workspaceId: 'personal-workspace',
    }
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(taskResponse), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ...taskResponse,
            linkedTask: null,
            sourceWorkspace: null,
          }),
          { status: 200 },
        ),
      )
    const api = createPlannerApiClient(TEST_CONFIG, fetchMock)

    await api.copyTaskToPersonal('task-1', { expectedVersion: 2 })
    await api.moveTaskToPersonal('task-1', { expectedVersion: 3 })

    const [copyUrl, copyRequestInit] = fetchMock.mock.calls[0]!
    const [moveUrl, moveRequestInit] = fetchMock.mock.calls[1]!
    const copyRequestUrl = copyUrl instanceof URL ? copyUrl.href : copyUrl
    const moveRequestUrl = moveUrl instanceof URL ? moveUrl.href : moveUrl

    expect(copyRequestUrl).toBe(
      'http://127.0.0.1:3001/api/v1/tasks/task-1/copy-to-personal',
    )
    expect(moveRequestUrl).toBe(
      'http://127.0.0.1:3001/api/v1/tasks/task-1/move-to-personal',
    )
    expect(parseJsonRequestBody(copyRequestInit)).toEqual({
      expectedVersion: 2,
    })
    expect(parseJsonRequestBody(moveRequestInit)).toEqual({
      expectedVersion: 3,
    })
  })

  it('sends expectedVersion when closing a task chain', async () => {
    const taskResponse = {
      assigneeDisplayName: null,
      assigneeUserId: null,
      authorDisplayName: null,
      authorUserId: null,
      chainId: 'chain-1',
      completedAt: '2026-04-16T03:00:00.000Z',
      completionType: 'completed',
      createdAt: '2026-04-16T02:00:00.000Z',
      deletedAt: null,
      dueDate: null,
      icon: '',
      id: 'task-1',
      importance: 'not_important',
      note: '',
      plannedDate: null,
      plannedEndTime: null,
      plannedStartTime: null,
      previousTaskId: null,
      project: '',
      projectId: null,
      resource: null,
      requiresConfirmation: false,
      sphereId: null,
      stageIndex: 1,
      stageType: 'task',
      status: 'done',
      title: 'Task title',
      updatedAt: '2026-04-16T03:00:00.000Z',
      urgency: 'not_urgent',
      version: 4,
      workspaceId: 'workspace-1',
    }
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(JSON.stringify(taskResponse), { status: 200 }),
      )
    const api = createPlannerApiClient(TEST_CONFIG, fetchMock)

    await api.closeTaskChain('task-1', { expectedVersion: 4 })

    const [url, requestInit] = fetchMock.mock.calls[0]!
    const requestUrl = url instanceof URL ? url.href : url

    expect(requestUrl).toBe(
      'http://127.0.0.1:3001/api/v1/tasks/task-1/chain/close',
    )
    expect(parseJsonRequestBody(requestInit)).toEqual({
      expectedVersion: 4,
    })
  })
})
