import { isDeepStrictEqual } from 'node:util'

import {
  type FeedbackInput,
  type FeedbackRecord,
  generateUuidV7,
  getCurrentInstantMs,
} from '@planner/contracts'

import { HttpError } from '../../bootstrap/http-error.js'
import type { AuthenticatedRequestContext } from '../../bootstrap/request-auth.js'
import type { SessionActor } from '../session/session.model.js'

export type FeedbackAuth = AuthenticatedRequestContext | null
export interface FeedbackMailer {
  sendFeedbackReply(
    email: string,
    number: number,
    reply: string,
    messageId: string,
  ): Promise<void>
}
export interface FeedbackRepository {
  submit(
    auth: FeedbackAuth,
    actor: SessionActor,
    input: FeedbackInput,
  ): Promise<number>
  list(auth: FeedbackAuth, before?: number): Promise<FeedbackRecord[]>
  reply(
    auth: FeedbackAuth,
    number: number,
    reply: string,
    mailer: FeedbackMailer,
    confirmedAttempt?: string,
  ): Promise<void>
}
export const pageSize = 30

export function checkSubmission(
  input: FeedbackInput,
  saved: Pick<
    FeedbackRecord,
    'number' | 'message' | 'diagnostics' | 'category'
  >,
) {
  if (
    saved.category !== input.category ||
    saved.message !== input.message ||
    !isDeepStrictEqual(saved.diagnostics ?? null, input.diagnostics ?? null)
  )
    throw new HttpError(
      409,
      'feedback_changed',
      'Текст обращения с этим номером уже сохранён.',
    )
  return saved.number
}

export function checkReply(
  saved: { reply: string | null } | undefined,
  reply: string,
) {
  if (!saved)
    throw new HttpError(404, 'feedback_missing', 'Обращение не найдено.')
  if (saved.reply && saved.reply !== reply)
    throw new HttpError(
      409,
      'feedback_answered',
      'На это обращение уже ответили.',
    )
  return saved.reply === null
}

export interface Delivery {
  attemptId: string
  messageId: string
  text: string
  startedAt: number
  uncertain: boolean
  retryRejected?: boolean
}

// A crash between SMTP and the receipt leaves a durable reservation. Never
// automatically retry a timed-out delivery, even after an API restart.
export function deliveryState(
  delivery: Delivery | null | undefined,
): FeedbackRecord['delivery'] {
  if (!delivery) return undefined
  const uncertain =
    delivery.uncertain || getCurrentInstantMs() - delivery.startedAt >= 600_000
  return {
    attemptId: delivery.attemptId,
    text: delivery.text,
    status: uncertain ? 'uncertain' : 'sending',
    ...(uncertain && delivery.attemptId !== delivery.messageId
      ? { retryOutcome: delivery.retryRejected ? 'rejected' : 'uncertain' }
      : {}),
  }
}

export function reserveReply(
  text: string,
  previous: Delivery | null | undefined,
  confirmedAttempt?: string,
): Delivery {
  if (previous) {
    if (deliveryState(previous)?.status === 'sending')
      throw new HttpError(409, 'feedback_sending', 'Ответ уже отправляется.')
    if (previous.attemptId !== confirmedAttempt || text !== previous.text)
      throw new HttpError(
        409,
        'feedback_unconfirmed',
        'Сначала проверьте предыдущую отправку.',
      )
  } else if (confirmedAttempt) {
    throw new HttpError(409, 'feedback_changed', 'Обновите список обращений.')
  }
  const attemptId = generateUuidV7()
  return {
    attemptId,
    messageId: previous?.messageId ?? attemptId,
    text,
    startedAt: getCurrentInstantMs(),
    uncertain: false,
  }
}

function clearlyRejected(error: unknown) {
  if (!error || typeof error !== 'object') return false
  if ('responseCode' in error && typeof error.responseCode === 'number')
    return error.responseCode >= 400 && error.responseCode < 600
  return (
    'code' in error &&
    ['ENOTFOUND', 'ECONNREFUSED', 'EDNS', 'EAUTH'].includes(String(error.code))
  )
}

export async function deliverReply(
  mailer: FeedbackMailer,
  email: string,
  number: number,
  attempt: Delivery,
  settle: (result: 'sent' | Delivery | 'failed') => Promise<void>,
) {
  try {
    await mailer.sendFeedbackReply(
      email,
      number,
      attempt.text,
      attempt.messageId,
    )
  } catch (error) {
    // Even a definite failure on the second attempt cannot rule out delivery
    // of the first one.
    const rejected = clearlyRejected(error)
    if (rejected && attempt.attemptId === attempt.messageId) {
      await settle('failed')
      throw new HttpError(
        503,
        'feedback_mail_failed',
        'Почтовый сервер не принял ответ.',
      )
    }
    await settle({ ...attempt, uncertain: true, retryRejected: rejected })
    if (rejected)
      throw new HttpError(
        503,
        'feedback_retry_rejected',
        'Повторное письмо не принято. Предыдущее могло дойти.',
      )
    throw new HttpError(
      503,
      'feedback_mail_uncertain',
      'Письмо могло дойти. Проверьте отправку перед повтором.',
    )
  }
  await settle('sent')
}
