import { randomUUID } from 'node:crypto'
import { PassThrough } from 'node:stream'

import {
  type TaskRecord,
  taskRecordSchema,
  workspaceChangesQuerySchema,
  type WorkspaceChangesResponse,
} from '@planner/contracts'
import type { FastifyInstance, FastifyRequest } from 'fastify'

import type { RequestAuthenticator } from '../../bootstrap/request-auth.js'
import { resolveRouteReadContext } from '../../bootstrap/route-context.js'
import { parseOrThrow } from '../../bootstrap/validation.js'
import type { TaskService } from '../tasks/task.service.js'
import type { SessionService } from './session.service.js'

type Area = WorkspaceChangesResponse['changed'][number]
type Listener = {
  notify: (area: Area, sender: FastifyRequest, task?: TaskRecord) => void
  close: () => void
}

function changedAreas(request: FastifyRequest): Area[] {
  const path = request.routeOptions.url
  switch (path?.split('/')[3]) {
    case 'tasks':
      return ['tasks']
    case 'cleaning':
      return ['cleaning']
    case 'self-care': {
      const command = request.selfCareCommand
      if (
        path?.endsWith('/ritual-step-drafts') ||
        command === 'upsert_ritual_step_draft'
      )
        return ['self-care-drafts']
      if (
        path === '/api/v1/self-care' ||
        command === 'create_item' ||
        command === 'create_item_from_template'
      )
        return ['self-care-created']
      return ['self-care']
    }
    case 'chaos-inbox':
      return path?.includes('convert-to-task')
        ? ['shopping', 'tasks']
        : ['shopping']
    default:
      return []
  }
}

function actor(request: FastifyRequest) {
  return request.authContext?.claims.sub ?? request.headers['x-actor-user-id']
}

export function registerWorkspaceChanges(
  app: FastifyInstance,
  sessions: SessionService,
  tasks: TaskService,
  authenticator: RequestAuthenticator,
) {
  const listeners = new Map<string, Set<Listener>>()
  // These sections have no event journal. Keep only opaque markers, never
  // user data. Restart/eviction changes the default and forces revalidation.
  const sections = ['shopping', 'cleaning', 'self-care'] as const
  const revisions = new Map<string, string>()
  let initialRevision = randomUUID()
  const key = (area: Area, workspace: string, user: unknown) =>
    JSON.stringify([
      area.startsWith('self-care') ? ['self-care', user] : area,
      workspace,
    ])
  const marks = (workspace: string, user: unknown) =>
    sections.map(
      (area) => revisions.get(key(area, workspace, user)) ?? initialRevision,
    )
  let closing = false
  app.addHook('preClose', (done) => {
    closing = true
    for (const waiting of listeners.values())
      waiting.forEach((listener) => listener.close())
    done()
  })

  // Only validated task records can take the direct path to another session of the same actor.
  app.addHook('onSend', async (request, reply, payload) => {
    // Capture the starting point before the client's first data queries.
    if (
      request.routeOptions.url === '/api/v1/session' &&
      reply.statusCode === 200
    ) {
      const workspace = reply.getHeader('x-workspace-id')
      if (typeof workspace === 'string')
        reply.header(
          'x-workspace-revision',
          marks(workspace, reply.getHeader('x-workspace-actor-id')).join('.'),
        )
    }
    if (
      reply.statusCode < 200 ||
      reply.statusCode >= 300 ||
      !['POST', 'PATCH', 'PUT', 'DELETE'].includes(request.method)
    )
      return payload
    const workspace = request.headers['x-workspace-id']
    if (typeof workspace !== 'string') return payload
    const path = request.routeOptions.url
    const task =
      listeners.size &&
      path?.startsWith('/api/v1/tasks') &&
      typeof payload === 'string' &&
      payload.startsWith('{')
        ? taskRecordSchema.safeParse(JSON.parse(payload)).data
        : undefined
    if (task && path?.endsWith('-to-personal')) {
      listeners
        .get(task.workspaceId)
        ?.forEach((l) => l.notify('tasks', request, task))
      if (path.endsWith('/copy-to-personal')) return payload
    }
    for (const area of changedAreas(request)) {
      if (area !== 'tasks') {
        if (revisions.size >= 4096) {
          revisions.clear()
          initialRevision = randomUUID()
        }
        revisions.set(key(area, workspace, actor(request)), randomUUID())
      }
      listeners.get(workspace)?.forEach((l) => l.notify(area, request, task))
    }
    return payload
  })

  app.get('/api/v1/workspace-changes', async (request, reply) => {
    const { afterEventId, revision } = parseOrThrow(
      workspaceChangesQuerySchema,
      request.query,
      'invalid_query',
    )
    const context = await resolveRouteReadContext(request, sessions)
    const { workspaceId } = context
    if (closing || reply.raw.destroyed) return reply.code(503).send()
    const stream = new PassThrough()
    const waiting = listeners.get(workspaceId) ?? new Set<Listener>()
    const pending = new Set<Area>()
    const currentMarks = () => marks(workspaceId, actor(request))
    const previous = revision?.split('.')
    const present = currentMarks()
    sections.forEach((area, i) => {
      if (present[i] !== (previous?.[i] ?? initialRevision)) pending.add(area)
    })
    const saved = new Map<string, TaskRecord>()
    let shoppingChange: WorkspaceChangesResponse['shoppingChange']
    let cleaningChange: WorkspaceChangesResponse['cleaningChange']
    let selfCareChange: WorkspaceChangesResponse['selfCareChange']
    let cursor = afterEventId
    let busy = false
    let timer: NodeJS.Timeout | undefined
    let reconcile = true
    let stopped = false
    const close = () => {
      if (stopped) return
      stopped = true
      clearTimeout(timer)
      clearInterval(heartbeat)
      waiting.delete(listener)
      if (!waiting.size) listeners.delete(workspaceId)
      stream.end()
    }
    const schedule = () => {
      if (timer || busy || stopped) return
      timer = setTimeout(() => void flush(), 150)
    }
    const listener: Listener = {
      close,
      notify(area, sender, task) {
        const client = request.headers['x-workspace-client']
        if (client && client === sender.headers['x-workspace-client']) return
        if (area.startsWith('self-care')) {
          if (actor(request) !== actor(sender)) return
          // Combined changes and missed revisions need the full refresh.
          selfCareChange =
            context.actorUserId &&
            !pending.has('self-care') &&
            !pending.has('self-care-drafts') &&
            !pending.has('self-care-created')
              ? sender.selfCareChange
              : undefined
        }
        const sameActor =
          !!context.actorUserId &&
          context.actorUserId === sender.authContext?.claims.sub
        if (area === 'shopping') {
          shoppingChange =
            sameActor &&
            !pending.has(area) &&
            sender.shoppingChange?.workspaceId === workspaceId
              ? sender.shoppingChange
              : undefined
        }
        if (area === 'cleaning') {
          cleaningChange =
            sameActor && !pending.has(area) ? sender.cleaningChange : undefined
        }
        if (task?.workspaceId === workspaceId && sameActor) {
          if (task.version > (saved.get(task.id)?.version ?? 0))
            saved.set(task.id, task)
        } else pending.add(area)
        schedule()
      },
    }
    async function flush() {
      timer = undefined
      if (stopped || busy) return
      busy = true
      const check = reconcile
      reconcile = false
      const currentRevision = currentMarks().join('.')
      const changed = new Set(pending)
      const shopping = shoppingChange
      shoppingChange = undefined
      const care = selfCareChange
      const cleaning = cleaningChange
      cleaningChange = undefined
      selfCareChange = undefined
      pending.clear()
      const records = [...saved.values()]
      saved.clear()
      try {
        if (!initial) {
          await authenticator.authenticate(request)
          await resolveRouteReadContext(request, sessions)
        }
        initial = false
        if (changed.delete('tasks') || check) {
          const batch = await tasks.readLiveTaskEvents(context, cursor, check)
          cursor = batch.nextEventId
          if (!batch.events) changed.add('tasks')
          for (const event of batch.events ?? []) {
            const task = taskRecordSchema.safeParse(event.payload.task)
            if (
              !task.success ||
              task.data.workspaceId !== workspaceId ||
              task.data.id !== event.taskId
            ) {
              changed.add('tasks')
              break
            }
            records.push(task.data)
          }
        }
        if (stopped) return
        const frame: WorkspaceChangesResponse = {
          revision: currentRevision,
          shoppingChange: shopping,
          cleaningChange: cleaning,
          selfCareChange: care,
          changed: [...changed],
          nextEventId: cursor,
          tasks: changed.has('tasks') ? [] : records,
        }
        stream.write('data: ' + JSON.stringify(frame) + '\n\n')
        // A slow reader can catch up from its last applied cursor on reconnect.
        if (stream.readableLength + stream.writableLength > 1_048_576) close()
      } catch {
        close()
      } finally {
        busy = false
        if (pending.size || saved.size || reconcile) schedule()
      }
    }
    let initial = true
    const heartbeat = setInterval(() => {
      reconcile = true
      schedule()
    }, 30_000)
    waiting.add(listener)
    listeners.set(workspaceId, waiting)
    reply.raw.once('close', close)
    stream.once('close', close)
    reply.header('Cache-Control', 'no-store, no-transform')
    reply.type('text/event-stream; charset=utf-8')
    void flush()
    return reply.send(stream)
  })
}
