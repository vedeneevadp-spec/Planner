import { emailVerificationStatusSchema } from '@planner/contracts'
import { useQuery } from '@tanstack/react-query'

import { plannerApiConfig } from '@/shared/config/planner-api'
import { createApiRequester } from '@/shared/lib/api-client'

import { SessionApiError } from './session-api'
import { usePlannerSession } from './usePlannerSession'
import { useSessionAuth } from './useSessionAuth'

export function useEmailVerification() {
  const auth = useSessionAuth()
  const session = usePlannerSession().data
  const key = ['email-verification', session?.actorUserId] as const
  const { request } = createApiRequester(
    {
      apiBaseUrl: plannerApiConfig.apiBaseUrl,
      accessToken: auth.accessToken ?? undefined,
    },
    (message, options) => new SessionApiError(message, options),
  )
  const status = useQuery({
    enabled: Boolean(auth.accessToken && session),
    queryKey: key,
    queryFn: ({ signal }) =>
      request({
        path: '/api/v1/email-verification',
        responseSchema: emailVerificationStatusSchema,
        signal,
      }),
    staleTime: 30_000,
  })

  return { key, request, status }
}
