import {
  feedbackInputSchema,
  feedbackListSchema,
  feedbackReplySchema,
} from '@planner/contracts'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'

import { HttpError } from '../../bootstrap/http-error.js'
import type { RateLimiter } from '../../bootstrap/rate-limit.js'
import { parseOrThrow } from '../../bootstrap/validation.js'
import { resolveRequiredSessionContext } from '../session/session.routes.js'
import type { SessionService } from '../session/session.service.js'
import {
  type FeedbackMailer,
  type FeedbackRepository,
  pageSize,
} from './feedback.repository.js'

const numberSchema = z.coerce.number().int().positive().max(2147483647)
export const feedbackQuerySchema = z.object({ before: numberSchema.optional() })

export function registerFeedbackRoutes(
  app: FastifyInstance,
  sessions: SessionService,
  repository: FeedbackRepository,
  limiter: RateLimiter,
  mailer?: FeedbackMailer,
) {
  async function owner(request: FastifyRequest) {
    const context = resolveRequiredSessionContext(request)
    const session = await sessions.resolveSession(context, { fresh: true })
    if (session.appRole !== 'owner')
      throw new HttpError(
        403,
        'owner_required',
        'Доступ только для владельца приложения.',
      )
    return context.auth
  }
  app.post('/api/v1/feedback', { bodyLimit: 16384 }, async (request) => {
    const context = resolveRequiredSessionContext(request)
    const { actor } = await sessions.resolveSession(context)
    const input = parseOrThrow(
      feedbackInputSchema,
      request.body,
      'invalid_body',
    )
    await limiter.consume({
      key: 'feedback:' + actor.id,
      limit: 10,
      windowMs: 60000,
    })
    return { number: await repository.submit(context.auth, actor, input) }
  })
  app.get('/api/v1/admin/feedback', async (request, reply) => {
    const auth = await owner(request)
    const { before } = parseOrThrow(
      feedbackQuerySchema,
      request.query,
      'invalid_query',
    )
    const rows = await repository.list(auth, before)
    reply.header('Cache-Control', 'no-store')
    return feedbackListSchema.parse({
      items: rows.slice(0, pageSize),
      nextCursor: rows.length > pageSize ? rows[pageSize - 1]?.number : null,
      canReply: !!mailer,
    })
  })
  app.post(
    '/api/v1/admin/feedback/:number/reply',
    async (request, response) => {
      const auth = await owner(request)
      const { number } = parseOrThrow(
        z.object({ number: numberSchema }),
        request.params,
        'invalid_params',
      )
      const { reply, confirmedAttempt } = parseOrThrow(
        feedbackReplySchema,
        request.body,
        'invalid_body',
      )
      if (!mailer)
        throw new HttpError(
          503,
          'feedback_mail_unavailable',
          'Почта не настроена.',
        )
      await repository.reply(auth, number, reply, mailer, confirmedAttempt)
      return response.code(204).send()
    },
  )
}
