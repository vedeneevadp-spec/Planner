import {
  newTaskInputSchema,
  taskChainCloseInputSchema,
  taskChainDetachInputSchema,
  taskChecklistUpdateSchema,
  taskCursorListFiltersSchema,
  taskCursorListResponseSchema,
  taskDetailsUpdateInputSchema,
  taskEventListFiltersSchema,
  taskEventListResponseSchema,
  taskListFiltersSchema,
  taskListPageResponseSchema,
  taskListResponseSchema,
  taskNextStageInputSchema,
  taskNextStageResponseSchema,
  taskNextStageUndoInputSchema,
  taskNextStageUndoResponseSchema,
  taskPersonalTransferInputSchema,
  taskReadModelFiltersSchema,
  taskReadModelResponseSchema,
  taskRecordSchema,
  taskScheduleUpdateInputSchema,
  taskStatusUpdateInputSchema,
} from '@planner/contracts'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'

import { HttpError } from '../../bootstrap/http-error.js'
import {
  resolveRouteReadContext,
  resolveRouteWriteContext,
} from '../../bootstrap/route-context.js'
import { parseOrThrow } from '../../bootstrap/validation.js'
import type { SessionService } from '../session/index.js'
import type { TaskService } from './task.service.js'

const taskParamsSchema = z.object({
  taskId: z.string().min(1),
})

export function registerTaskRoutes(
  app: FastifyInstance,
  sessionService: SessionService,
  service: TaskService,
): void {
  app.get('/api/v1/tasks', async (request) => {
    const filters = parseOrThrow(
      taskListFiltersSchema,
      request.query,
      'invalid_query',
    )
    const context = await resolveRouteReadContext(request, sessionService)
    const tasks = await service.listTasks(context, filters)

    return taskListResponseSchema.parse(tasks)
  })

  app.get('/api/v1/tasks/page', async (request) => {
    const filters = parseOrThrow(
      taskListFiltersSchema,
      request.query,
      'invalid_query',
    )
    const context = await resolveRouteReadContext(request, sessionService)
    const result = await service.listTaskPage(context, filters)

    return taskListPageResponseSchema.parse(result)
  })

  app.get('/api/v1/tasks/cursor', async (request) => {
    const filters = parseOrThrow(
      taskCursorListFiltersSchema,
      request.query,
      'invalid_query',
    )
    const context = await resolveRouteReadContext(request, sessionService)
    const result = await service.listTasksCursor(context, filters)

    return taskCursorListResponseSchema.parse(result)
  })

  app.get('/api/v1/tasks/read-model', async (request) => {
    const filters = parseOrThrow(
      taskReadModelFiltersSchema,
      request.query,
      'invalid_query',
    )
    const context = await resolveRouteReadContext(request, sessionService)
    const result = await service.getTaskReadModel(context, filters)

    return taskReadModelResponseSchema.parse(result)
  })

  app.get('/api/v1/tasks/:taskId', async (request) => {
    const params = parseOrThrow(
      taskParamsSchema,
      request.params,
      'invalid_params',
    )
    const context = await resolveRouteReadContext(request, sessionService)
    const task = await service.getTask(context, params.taskId)

    return taskRecordSchema.parse(task)
  })

  app.get('/api/v1/task-events', async (request) => {
    const filters = parseOrThrow(
      taskEventListFiltersSchema,
      request.query,
      'invalid_query',
    )
    const context = await resolveRouteReadContext(request, sessionService)
    const result = await service.listTaskEvents(context, filters)

    return taskEventListResponseSchema.parse(result)
  })

  app.post('/api/v1/tasks', async (request, reply) => {
    const input = parseOrThrow(newTaskInputSchema, request.body, 'invalid_body')
    const context = await resolveRouteWriteContext(request, sessionService)
    const task = await service.createTask(context, input)

    reply.code(201)

    return taskRecordSchema.parse(task)
  })

  app.post('/api/v1/tasks/:taskId/copy-to-personal', async (request) => {
    const params = parseOrThrow(
      taskParamsSchema,
      request.params,
      'invalid_params',
    )
    const body = parseOrThrow(
      taskPersonalTransferInputSchema,
      request.body ?? {},
      'invalid_body',
    )
    const context = await resolveRouteWriteContext(request, sessionService)
    const task = await service.copyTaskToPersonal(
      context,
      params.taskId,
      body.expectedVersion,
    )

    return taskRecordSchema.parse(task)
  })

  app.post('/api/v1/tasks/:taskId/move-to-personal', async (request) => {
    const params = parseOrThrow(
      taskParamsSchema,
      request.params,
      'invalid_params',
    )
    const body = parseOrThrow(
      taskPersonalTransferInputSchema,
      request.body ?? {},
      'invalid_body',
    )
    const context = await resolveRouteWriteContext(request, sessionService)
    const task = await service.moveTaskToPersonal(
      context,
      params.taskId,
      body.expectedVersion,
    )

    return taskRecordSchema.parse(task)
  })

  app.post('/api/v1/tasks/:taskId/next-stage', async (request) => {
    const params = parseOrThrow(
      taskParamsSchema,
      request.params,
      'invalid_params',
    )
    const body = parseOrThrow(
      taskNextStageInputSchema,
      request.body ?? {},
      'invalid_body',
    )
    const context = await resolveRouteWriteContext(request, sessionService)
    const result = await service.createNextTaskStage(
      context,
      params.taskId,
      body,
    )

    return taskNextStageResponseSchema.parse(result)
  })

  app.post('/api/v1/tasks/:taskId/next-stage/undo', async (request) => {
    const params = parseOrThrow(
      taskParamsSchema,
      request.params,
      'invalid_params',
    )
    const body = parseOrThrow(
      taskNextStageUndoInputSchema,
      request.body,
      'invalid_body',
    )
    const context = await resolveRouteWriteContext(request, sessionService)
    const result = await service.undoCreateNextTaskStage(
      context,
      params.taskId,
      body,
    )

    return taskNextStageUndoResponseSchema.parse(result)
  })

  app.post('/api/v1/tasks/:taskId/chain/detach', async (request) => {
    const params = parseOrThrow(
      taskParamsSchema,
      request.params,
      'invalid_params',
    )
    const body = parseOrThrow(
      taskChainDetachInputSchema,
      request.body ?? {},
      'invalid_body',
    )
    const context = await resolveRouteWriteContext(request, sessionService)
    const task = await service.detachTaskFromChain(
      context,
      params.taskId,
      body.expectedVersion,
    )

    return taskRecordSchema.parse(task)
  })

  app.post('/api/v1/tasks/:taskId/chain/close', async (request) => {
    const params = parseOrThrow(
      taskParamsSchema,
      request.params,
      'invalid_params',
    )
    const body = parseOrThrow(
      taskChainCloseInputSchema,
      request.body ?? {},
      'invalid_body',
    )
    const context = await resolveRouteWriteContext(request, sessionService)
    const task = await service.closeTaskChain(
      context,
      params.taskId,
      body.expectedVersion,
    )

    return taskRecordSchema.parse(task)
  })

  app.patch('/api/v1/tasks/:taskId', async (request) => {
    const params = parseOrThrow(
      taskParamsSchema,
      request.params,
      'invalid_params',
    )
    const input = parseOrThrow(
      taskDetailsUpdateInputSchema,
      request.body,
      'invalid_body',
    )
    const context = await resolveRouteWriteContext(request, sessionService)
    const task = await service.updateTask(context, params.taskId, input)

    return taskRecordSchema.parse(task)
  })

  app.patch('/api/v1/tasks/:taskId/checklist', async (request) => {
    const params = parseOrThrow(
      taskParamsSchema,
      request.params,
      'invalid_params',
    )
    const input = parseOrThrow(
      taskChecklistUpdateSchema,
      request.body,
      'invalid_body',
    )
    const context = await resolveRouteWriteContext(request, sessionService)
    return taskRecordSchema.parse(
      await service.updateChecklist(context, params.taskId, input),
    )
  })

  app.patch('/api/v1/tasks/:taskId/status', async (request) => {
    const params = parseOrThrow(
      taskParamsSchema,
      request.params,
      'invalid_params',
    )
    const body = parseOrThrow(
      taskStatusUpdateInputSchema,
      request.body,
      'invalid_body',
    )
    const context = await resolveRouteWriteContext(request, sessionService)
    const task = await service.setTaskStatus(
      context,
      params.taskId,
      body.status,
      body.expectedVersion,
      body.confirmedUncheckedIds,
      body.mutationId,
      body.completion,
    )

    return taskRecordSchema.parse(task)
  })

  app.patch('/api/v1/tasks/:taskId/schedule', async (request) => {
    const params = parseOrThrow(
      taskParamsSchema,
      request.params,
      'invalid_params',
    )
    const body = parseOrThrow(
      taskScheduleUpdateInputSchema,
      request.body,
      'invalid_body',
    )
    const context = await resolveRouteWriteContext(request, sessionService)
    const task = await service.setTaskSchedule(
      context,
      params.taskId,
      body.schedule,
      body.expectedVersion,
      body.mutationId,
    )

    return taskRecordSchema.parse(task)
  })

  app.delete('/api/v1/tasks/:taskId', async (request, reply) => {
    const params = parseOrThrow(
      taskParamsSchema,
      request.params,
      'invalid_params',
    )
    const expectedVersion = parseExpectedVersion(request)
    const context = await resolveRouteWriteContext(request, sessionService)

    await service.removeTask(context, params.taskId, expectedVersion)

    reply.code(204)

    return null
  })
}

function parseExpectedVersion(request: { query: unknown }): number | undefined {
  const query = request.query as { expectedVersion?: string } | undefined

  if (!query?.expectedVersion) {
    return undefined
  }

  const parsedVersion = Number(query.expectedVersion)

  if (!Number.isInteger(parsedVersion) || parsedVersion <= 0) {
    throw new HttpError(
      400,
      'invalid_query',
      'expectedVersion must be a positive integer when provided.',
    )
  }

  return parsedVersion
}
