import {
  cleaningListResponseSchema,
  cleaningSeedInputSchema,
  cleaningTaskActionInputSchema,
  cleaningTaskActionResponseSchema,
  cleaningTaskDeleteInputSchema,
  cleaningTaskRecordSchema,
  cleaningTaskUpdateInputSchema,
  cleaningTodayQuerySchema,
  cleaningTodayResponseSchema,
  cleaningZoneDeleteInputSchema,
  cleaningZoneRecordSchema,
  cleaningZoneUpdateInputSchema,
  getTodayDate,
  newCleaningTaskInputSchema,
  newCleaningZoneInputSchema,
  uuidV7Schema,
  type WorkspaceChangesResponse,
} from '@planner/contracts'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'

import {
  resolveRouteReadContext,
  resolveRouteWriteContext,
} from '../../bootstrap/route-context.js'
import { parseOrThrow } from '../../bootstrap/validation.js'
import type { SessionService } from '../session/index.js'
import type { CleaningService } from './cleaning.service.js'

declare module 'fastify' {
  interface FastifyRequest {
    cleaningChange?: WorkspaceChangesResponse['cleaningChange']
  }
}

const cleaningZoneParamsSchema = z.object({
  zoneId: z.string().min(1),
})

const cleaningTaskParamsSchema = z.object({
  taskId: z.string().min(1),
})

const cleaningOperationHeadersSchema = z.object({
  'idempotency-key': uuidV7Schema.optional(),
})

export function registerCleaningRoutes(
  app: FastifyInstance,
  sessionService: SessionService,
  service: CleaningService,
): void {
  app.get('/api/v1/cleaning', async (request) => {
    const context = await resolveRouteReadContext(request, sessionService)
    const result = await service.listCleaning(context)

    return cleaningListResponseSchema.parse(result)
  })

  app.get('/api/v1/cleaning/today', async (request) => {
    const query = parseOrThrow(
      cleaningTodayQuerySchema,
      request.query,
      'invalid_query',
    )
    const context = await resolveRouteReadContext(request, sessionService)
    const result = await service.getToday(
      context,
      query.date ?? getTodayDate(context.clientTimeZone ?? 'UTC'),
    )

    return cleaningTodayResponseSchema.parse(result)
  })

  app.post('/api/v1/cleaning/zones', async (request, reply) => {
    const input = parseOrThrow(
      newCleaningZoneInputSchema,
      request.body,
      'invalid_body',
    )
    const context = await resolveRouteWriteContext(request, sessionService)
    let activeZoneCount: number | undefined
    const zone = await service.createZone(
      context,
      input,
      readCleaningOperationId(request.headers),
      (count) => {
        activeZoneCount = count
      },
    )

    reply.code(201)

    const record = cleaningZoneRecordSchema.parse(zone)
    if (activeZoneCount !== undefined)
      request.cleaningChange = { ...record, activeZoneCount }
    return record
  })

  app.patch('/api/v1/cleaning/zones/:zoneId', async (request) => {
    const params = parseOrThrow(
      cleaningZoneParamsSchema,
      request.params,
      'invalid_params',
    )
    const input = parseOrThrow(
      cleaningZoneUpdateInputSchema,
      request.body,
      'invalid_body',
    )
    const context = await resolveRouteWriteContext(request, sessionService)
    const zone = await service.updateZone(
      context,
      params.zoneId,
      input,
      readCleaningOperationId(request.headers),
    )

    request.cleaningChange = cleaningZoneRecordSchema.parse(zone)
    return request.cleaningChange
  })

  app.delete('/api/v1/cleaning/zones/:zoneId', async (request, reply) => {
    const params = parseOrThrow(
      cleaningZoneParamsSchema,
      request.params,
      'invalid_params',
    )
    const input = parseOrThrow(
      cleaningZoneDeleteInputSchema,
      request.body ?? {},
      'invalid_body',
    )
    const context = await resolveRouteWriteContext(request, sessionService)

    await service.removeZone(
      context,
      params.zoneId,
      input.expectedVersion,
      input.expectedTaskVersions,
      readCleaningOperationId(request.headers),
    )

    reply.code(204)

    return null
  })

  app.post('/api/v1/cleaning/tasks', async (request, reply) => {
    const input = parseOrThrow(
      newCleaningTaskInputSchema,
      request.body,
      'invalid_body',
    )
    const context = await resolveRouteWriteContext(request, sessionService)
    // A replayed receipt can refer to an already deleted task.
    let inserted = false
    const task = await service.createTask(
      context,
      input,
      readCleaningOperationId(request.headers),
      () => {
        inserted = true
      },
    )

    reply.code(201)

    const record = cleaningTaskRecordSchema.parse(task)
    if (inserted) request.cleaningChange = record
    return record
  })

  app.patch('/api/v1/cleaning/tasks/:taskId', async (request) => {
    const params = parseOrThrow(
      cleaningTaskParamsSchema,
      request.params,
      'invalid_params',
    )
    const input = parseOrThrow(
      cleaningTaskUpdateInputSchema,
      request.body,
      'invalid_body',
    )
    const context = await resolveRouteWriteContext(request, sessionService)
    const task = await service.updateTask(
      context,
      params.taskId,
      input,
      readCleaningOperationId(request.headers),
    )

    const record = cleaningTaskRecordSchema.parse(task)
    request.cleaningChange =
      input.title &&
      Object.keys(input).every(
        (key) => key === 'title' || key === 'expectedVersion',
      )
        ? { ...record, titleOnly: true }
        : record
    return record
  })

  app.delete('/api/v1/cleaning/tasks/:taskId', async (request, reply) => {
    const params = parseOrThrow(
      cleaningTaskParamsSchema,
      request.params,
      'invalid_params',
    )
    const input = parseOrThrow(
      cleaningTaskDeleteInputSchema,
      request.body ?? {},
      'invalid_body',
    )
    const context = await resolveRouteWriteContext(request, sessionService)

    await service.removeTask(
      context,
      params.taskId,
      input.expectedVersion,
      readCleaningOperationId(request.headers),
    )

    reply.code(204)

    return null
  })

  app.post('/api/v1/cleaning/tasks/:taskId/complete', async (request) => {
    const params = parseOrThrow(
      cleaningTaskParamsSchema,
      request.params,
      'invalid_params',
    )
    const input = parseOrThrow(
      cleaningTaskActionInputSchema,
      request.body ?? {},
      'invalid_body',
    )
    const context = await resolveRouteWriteContext(request, sessionService)
    const result = await service.completeTask(
      context,
      params.taskId,
      input,
      readCleaningOperationId(request.headers),
    )

    request.cleaningChange = cleaningTaskActionResponseSchema.parse(result)
    return request.cleaningChange
  })

  app.post('/api/v1/cleaning/tasks/:taskId/postpone', async (request) => {
    const params = parseOrThrow(
      cleaningTaskParamsSchema,
      request.params,
      'invalid_params',
    )
    const input = parseOrThrow(
      cleaningTaskActionInputSchema,
      request.body ?? {},
      'invalid_body',
    )
    const context = await resolveRouteWriteContext(request, sessionService)
    const result = await service.postponeTask(
      context,
      params.taskId,
      input,
      readCleaningOperationId(request.headers),
    )

    request.cleaningChange = cleaningTaskActionResponseSchema.parse(result)
    return request.cleaningChange
  })

  app.post('/api/v1/cleaning/tasks/:taskId/skip', async (request) => {
    const params = parseOrThrow(
      cleaningTaskParamsSchema,
      request.params,
      'invalid_params',
    )
    const input = parseOrThrow(
      cleaningTaskActionInputSchema,
      request.body ?? {},
      'invalid_body',
    )
    const context = await resolveRouteWriteContext(request, sessionService)
    const result = await service.skipTask(
      context,
      params.taskId,
      input,
      readCleaningOperationId(request.headers),
    )

    request.cleaningChange = cleaningTaskActionResponseSchema.parse(result)
    return request.cleaningChange
  })

  app.post('/api/v1/cleaning/seed', async (request, reply) => {
    const input = parseOrThrow(
      cleaningSeedInputSchema,
      request.body,
      'invalid_body',
    )
    const context = await resolveRouteWriteContext(request, sessionService)
    const result = await service.seed(
      context,
      input,
      readCleaningOperationId(request.headers),
    )

    reply.code(201)

    return cleaningListResponseSchema.parse(result)
  })
}

function readCleaningOperationId(
  headers: Record<string, string | string[] | undefined>,
): string | undefined {
  return parseOrThrow(
    cleaningOperationHeadersSchema,
    headers,
    'invalid_headers',
  )['idempotency-key']
}
