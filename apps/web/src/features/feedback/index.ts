import {
  type FeedbackInput,
  feedbackInputSchema,
  feedbackListSchema,
  feedbackReceiptSchema,
  feedbackReplySchema,
} from '@planner/contracts'

import {
  type ApiClientConfig,
  createApiRequester,
} from '@/shared/lib/api-client'

export const feedbackTopics = {
  error: 'Ошибка',
  idea: 'Идея',
  question: 'Вопрос',
} as const

export class FeedbackError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message)
  }
}
export function feedbackApi(config: ApiClientConfig) {
  const { request } = createApiRequester(
    config,
    (message, options) =>
      new FeedbackError(message, options.status, options.code),
  )
  return {
    submit: (input: FeedbackInput) =>
      request({
        actorHeader: 'always',
        method: 'POST',
        path: '/api/v1/feedback',
        body: feedbackInputSchema.parse(input),
        responseSchema: feedbackReceiptSchema,
      }),
    list: (signal: AbortSignal, before?: number) =>
      request({
        actorHeader: 'always',
        path: '/api/v1/admin/feedback',
        query: { before },
        signal,
        responseSchema: feedbackListSchema,
      }),
    reply: (number: number, reply: string, confirmedAttempt?: string) =>
      request<void>({
        actorHeader: 'always',
        path: '/api/v1/admin/feedback/' + number + '/reply',
        method: 'POST',
        body: feedbackReplySchema.parse({ reply, confirmedAttempt }),
      }),
  }
}
