import type {
  SessionResponse,
  UserPreferencesUpdateInput,
} from '@planner/contracts'
import {
  type QueryFilters,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query'

import { plannerApiConfig } from '@/shared/config/planner-api'

import { assertCanUseProtectedSessionApi } from './session-auth-lifecycle'
import { usePlannerSession } from './usePlannerSession'
import {
  createUserPreferencesApiClient,
  type UserPreferencesApiClientConfig,
} from './user-preferences-api'
import { useSessionAuth } from './useSessionAuth'

interface UserPreferencesMutationContext {
  previousSessions: Array<[readonly unknown[], SessionResponse | undefined]>
}

export function useUpdateUserPreferences() {
  const auth = useSessionAuth()
  const sessionQuery = usePlannerSession()
  const session = sessionQuery.data
  const queryClient = useQueryClient()
  const actorUserId = session?.actorUserId
  // Preferences span workspaces, but a pending save can outlive its account.
  const actorSessionQueries: QueryFilters = {
    queryKey: ['planner', 'session'],
    predicate: ({ state: { data } }) =>
      actorUserId !== undefined &&
      typeof data === 'object' &&
      data !== null &&
      'actorUserId' in data &&
      data.actorUserId === actorUserId,
  }

  return useMutation({
    mutationKey: ['planner', 'user-preferences', actorUserId],
    mutationFn: async (input: UserPreferencesUpdateInput) => {
      if (!session) {
        throw new Error('Planner session is required to update preferences.')
      }

      assertCanUseProtectedSessionApi(auth)

      return createUserPreferencesApiClient(
        createUserPreferencesApiClientConfig({
          accessToken: auth.accessToken,
          actorUserId: session.actorUserId,
          workspaceId: session.workspaceId,
        }),
      ).updateUserPreferences(input)
    },
    onMutate: async (input): Promise<UserPreferencesMutationContext> => {
      await queryClient.cancelQueries(actorSessionQueries)

      const previousSessions =
        queryClient.getQueriesData<SessionResponse>(actorSessionQueries)

      queryClient.setQueriesData<SessionResponse>(
        actorSessionQueries,
        (current) =>
          current
            ? {
                ...current,
                userPreferences: {
                  ...current.userPreferences,
                  ...(input.calendarViewMode
                    ? { calendarViewMode: input.calendarViewMode }
                    : {}),
                  ...(input.defaultTimeZone !== undefined
                    ? { defaultTimeZone: input.defaultTimeZone }
                    : {}),
                  ...(input.energyMode ? { energyMode: input.energyMode } : {}),
                  ...(input.lastSeenTimeZone !== undefined
                    ? { lastSeenTimeZone: input.lastSeenTimeZone }
                    : {}),
                  ...(input.sharedTaskAssignedNotificationsEnabled !== undefined
                    ? {
                        sharedTaskAssignedNotificationsEnabled:
                          input.sharedTaskAssignedNotificationsEnabled,
                      }
                    : {}),
                  ...(input.sharedTaskCreatedNotificationsEnabled !== undefined
                    ? {
                        sharedTaskCreatedNotificationsEnabled:
                          input.sharedTaskCreatedNotificationsEnabled,
                      }
                    : {}),
                  ...(input.sharedTaskReadyForReviewNotificationsEnabled !==
                  undefined
                    ? {
                        sharedTaskReadyForReviewNotificationsEnabled:
                          input.sharedTaskReadyForReviewNotificationsEnabled,
                      }
                    : {}),
                  ...(input.timeZoneMode
                    ? { timeZoneMode: input.timeZoneMode }
                    : {}),
                },
              }
            : current,
      )

      return { previousSessions }
    },
    onError: (_error, _input, context) => {
      for (const [queryKey, snapshot] of context?.previousSessions ?? []) {
        queryClient.setQueryData<SessionResponse>(queryKey, (current) =>
          current && snapshot && current.actorUserId === snapshot.actorUserId
            ? { ...current, userPreferences: snapshot.userPreferences }
            : undefined,
        )
      }
    },
    onSuccess: async (preferences) => {
      queryClient.setQueriesData<SessionResponse>(
        actorSessionQueries,
        (current) =>
          current
            ? {
                ...current,
                userPreferences: preferences,
              }
            : current,
      )
      await queryClient.invalidateQueries(actorSessionQueries)
    },
  })
}

function createUserPreferencesApiClientConfig(input: {
  accessToken: string | null
  actorUserId: string
  workspaceId: string
}): UserPreferencesApiClientConfig {
  return {
    actorUserId: input.actorUserId,
    apiBaseUrl: plannerApiConfig.apiBaseUrl,
    workspaceId: input.workspaceId,
    ...(input.accessToken ? { accessToken: input.accessToken } : {}),
  }
}
