import type { SessionResponse } from '@planner/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import type { PropsWithChildren } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { SessionAuthState } from '../model/session-auth-context'

interface PlannerSessionQueryStub {
  data: SessionResponse | undefined
  error: unknown
  isPending: boolean
  refetch: () => Promise<void>
}

const mocks = vi.hoisted(() => ({
  usePlannerSession: vi.fn<() => PlannerSessionQueryStub>(),
  useSessionAuth: vi.fn<() => SessionAuthState>(),
}))

vi.mock('@/shared/config/planner-api', () => ({
  getPlannerSessionOverrideHeaders: (options: {
    accessToken?: string
    actorUserId?: string
    workspaceId?: string
  }) => {
    const headers: Record<string, string> = {}

    if (options.accessToken) {
      headers.authorization = `Bearer ${options.accessToken}`
    }

    if (options.workspaceId) {
      headers['x-workspace-id'] = options.workspaceId
    }

    if (!options.accessToken && options.actorUserId && options.workspaceId) {
      headers['x-actor-user-id'] = options.actorUserId
    }

    return Object.keys(headers).length > 0 ? headers : undefined
  },
  plannerApiConfig: {
    apiBaseUrl: 'https://api.chaotika.test',
    authProvider: 'planner',
  },
}))

vi.mock('./usePlannerSession', () => ({
  usePlannerSession: () => mocks.usePlannerSession(),
}))

vi.mock('./useSessionAuth', () => ({
  useSessionAuth: () => mocks.useSessionAuth(),
}))

import {
  useAdminUsers,
  useCancelInactivity,
  useDeleteAdminUserAccount,
  useUpdateAdminUserRole,
} from './useAdminUsers'
import { useUpdateUserPreferences } from './useUserPreferences'
import { useUpdateUserProfile } from './useUserProfile'
import { useUpdateWorkspaceSettings } from './useWorkspaceSettings'

describe('session admin hooks', () => {
  let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>

  beforeEach(() => {
    fetchMock = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetchMock)
    mocks.useSessionAuth.mockReturnValue(createAuthState())
    mocks.usePlannerSession.mockReturnValue({
      data: createSessionResponse(),
      error: null,
      isPending: false,
      refetch: vi.fn(() => Promise.resolve()),
    })
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    mocks.usePlannerSession.mockReset()
    mocks.useSessionAuth.mockReset()
  })

  it('loads admin users through the protected API config', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        users: [createAdminUserRecord()],
      }),
    )

    const { result } = renderHook(() => useAdminUsers(), {
      wrapper: createQueryWrapper(),
    })

    await waitFor(() => {
      expect(result.current.data?.users[0]?.email).toBe('admin@example.test')
    })

    const [url, init] = fetchMock.mock.calls[0]!
    const headers = new Headers(init?.headers)

    expect(getRequestUrl(url)).toBe(
      'https://api.chaotika.test/api/v1/admin/users',
    )
    expect(headers.get('authorization')).toBe('Bearer access-token')
    expect(headers.get('x-workspace-id')).toBe('workspace-1')
  })

  it('updates admin roles and invalidates admin/session queries', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        ...createAdminUserRecord(),
        appRole: 'guest',
        id: 'user-2',
      }),
    )

    const { queryClient, wrapper } = createQueryWrapperWithClient()
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')
    const { result } = renderHook(() => useUpdateAdminUserRole(), { wrapper })

    await act(async () => {
      await expect(
        result.current.mutateAsync({
          role: 'guest',
          userId: 'user-2',
        }),
      ).resolves.toMatchObject({
        appRole: 'guest',
        id: 'user-2',
      })
    })

    const [url, init] = fetchMock.mock.calls[0]!
    const body = parseRequestBody<{ role: string }>(init)
    const headers = new Headers(init?.headers)

    expect(getRequestUrl(url)).toBe(
      'https://api.chaotika.test/api/v1/admin/users/user-2/role',
    )
    expect(init?.method).toBe('PATCH')
    expect(body.role).toBe('guest')
    expect(headers.get('authorization')).toBe('Bearer access-token')
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['admin-users', 'workspace-1'],
    })
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['planner', 'session'],
    })
  })

  it('deletes an admin user account and refreshes the list', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }))

    const { queryClient, wrapper } = createQueryWrapperWithClient()
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')
    const { result } = renderHook(() => useDeleteAdminUserAccount(), {
      wrapper,
    })

    await act(async () => {
      await expect(
        result.current.mutateAsync('user-2'),
      ).resolves.toBeUndefined()
    })

    const [url, init] = fetchMock.mock.calls[0]!

    expect(getRequestUrl(url)).toBe(
      'https://api.chaotika.test/api/v1/admin/users/user-2',
    )
    expect(init?.method).toBe('DELETE')
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['admin-users', 'workspace-1'],
    })
  })

  it('passes the reviewed inactivity cycle and refreshes the list on a stale confirmation', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: { code: 'inactivity_changed', message: 'Статус изменился.' },
        }),
        { status: 409, headers: { 'content-type': 'application/json' } },
      ),
    )
    const { queryClient, wrapper } = createQueryWrapperWithClient()
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
    const { result } = renderHook(() => useDeleteAdminUserAccount(), {
      wrapper,
    })
    const inactivityId = 'c16a1846-7788-470c-a427-fcc2facd1b51'
    await act(async () => {
      await expect(
        result.current.mutateAsync({ userId: 'user-2', inactivityId }),
      ).rejects.toMatchObject({ code: 'inactivity_changed' })
    })
    expect(getRequestUrl(fetchMock.mock.calls[0]![0])).toBe(
      `https://api.chaotika.test/api/v1/admin/users/user-2?inactivityId=${inactivityId}`,
    )
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ['admin-users', 'workspace-1'],
    })
  })

  it('keeps an account by cancelling only its current inactivity review', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }))
    const { result } = renderHook(() => useCancelInactivity(), {
      wrapper: createQueryWrapper(),
    })
    await act(() => result.current.mutateAsync('user-2'))
    const [url, init] = fetchMock.mock.calls[0]!
    expect(getRequestUrl(url)).toBe(
      'https://api.chaotika.test/api/v1/admin/users/user-2/inactivity/cancel',
    )
    expect(init?.method).toBe('POST')
    expect(new Headers(init?.headers).get('authorization')).toBe(
      'Bearer access-token',
    )
  })

  it('optimistically updates user preferences and stores the server result', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        calendarViewMode: 'month',
        energyMode: 'maximum',
      }),
    )

    const session = createSessionResponse()
    const { queryClient, wrapper } = createQueryWrapperWithClient()
    queryClient.setQueryData(['planner', 'session'], session)
    const { result } = renderHook(() => useUpdateUserPreferences(), {
      wrapper,
    })

    await act(async () => {
      await expect(
        result.current.mutateAsync({
          energyMode: 'maximum',
        }),
      ).resolves.toEqual({
        calendarViewMode: 'month',
        defaultTimeZone: null,
        energyMode: 'maximum',
        lastSeenTimeZone: null,
        timeZoneMode: 'device',
      })
    })

    const cachedSession = queryClient.getQueryData<SessionResponse>([
      'planner',
      'session',
    ])
    const [, init] = fetchMock.mock.calls[0]!
    const body = parseRequestBody<{ energyMode: string }>(init)

    expect(body.energyMode).toBe('maximum')
    expect(cachedSession?.userPreferences).toEqual({
      calendarViewMode: 'month',
      defaultTimeZone: null,
      energyMode: 'maximum',
      lastSeenTimeZone: null,
      timeZoneMode: 'device',
    })
  })

  it('applies timezone preferences before the server response arrives', async () => {
    const response = createDeferred<Response>()
    fetchMock.mockReturnValueOnce(response.promise)

    const { queryClient, wrapper } = createQueryWrapperWithClient()
    queryClient.setQueryData(['planner', 'session'], createSessionResponse())
    const { result } = renderHook(() => useUpdateUserPreferences(), {
      wrapper,
    })
    let mutationPromise: ReturnType<typeof result.current.mutateAsync>

    act(() => {
      mutationPromise = result.current.mutateAsync({
        defaultTimeZone: 'Europe/Samara',
        lastSeenTimeZone: 'Asia/Novosibirsk',
        timeZoneMode: 'device',
      })
    })

    await waitFor(() => {
      expect(
        queryClient.getQueryData<SessionResponse>(['planner', 'session'])
          ?.userPreferences,
      ).toMatchObject({
        defaultTimeZone: 'Europe/Samara',
        lastSeenTimeZone: 'Asia/Novosibirsk',
        timeZoneMode: 'device',
      })
    })

    response.resolve(
      jsonResponse({
        calendarViewMode: 'week',
        defaultTimeZone: 'Europe/Samara',
        energyMode: 'normal',
        lastSeenTimeZone: 'Asia/Novosibirsk',
        timeZoneMode: 'device',
      }),
    )

    await act(async () => {
      await mutationPromise
    })
  })

  it('optimistically updates shared task notification preferences', async () => {
    const response = createDeferred<Response>()
    fetchMock.mockReturnValueOnce(response.promise)

    const { queryClient, wrapper } = createQueryWrapperWithClient()
    queryClient.setQueryData(['planner', 'session'], createSessionResponse())
    const workspaceKey = ['planner', 'session', 'user-1', 'workspace-2']
    const otherKey = ['planner', 'session', 'user-2']
    const other = createSessionResponse('user-2')
    queryClient.setQueryData(workspaceKey, {
      ...createSessionResponse(),
      workspaceId: 'workspace-2',
    })
    queryClient.setQueryData(otherKey, other)
    const { result } = renderHook(() => useUpdateUserPreferences(), {
      wrapper,
    })
    let mutationPromise: ReturnType<typeof result.current.mutateAsync>

    act(() => {
      mutationPromise = result.current.mutateAsync({
        sharedTaskReadyForReviewNotificationsEnabled: false,
      })
    })

    await waitFor(() => {
      expect(
        queryClient.getQueryData<SessionResponse>(['planner', 'session'])
          ?.userPreferences.sharedTaskReadyForReviewNotificationsEnabled,
      ).toBe(false)
    })
    expect(
      queryClient.getQueryData<SessionResponse>(workspaceKey)?.userPreferences
        .sharedTaskReadyForReviewNotificationsEnabled,
    ).toBe(false)
    const otherWhileSaving = queryClient.getQueryData(otherKey)

    response.resolve(
      jsonResponse({
        calendarViewMode: 'week',
        defaultTimeZone: null,
        energyMode: 'normal',
        lastSeenTimeZone: null,
        sharedTaskAssignedNotificationsEnabled: true,
        sharedTaskCreatedNotificationsEnabled: true,
        sharedTaskReadyForReviewNotificationsEnabled: false,
        timeZoneMode: 'device',
      }),
    )

    await act(async () => {
      await mutationPromise
    })
    expect(
      queryClient.getQueryData<SessionResponse>(workspaceKey)?.userPreferences
        .sharedTaskCreatedNotificationsEnabled,
    ).toBe(true)
    expect(otherWhileSaving).toBe(other)
    expect(queryClient.getQueryData(otherKey)).toBe(other)
    expect(queryClient.getQueryState(otherKey)?.isInvalidated).toBe(false)
  })

  it.each([200, 503])(
    'ignores a late preferences response (%i) after switching accounts',
    async (status) => {
      const response = createDeferred<Response>()
      fetchMock.mockReturnValueOnce(response.promise)
      const { queryClient, wrapper } = createQueryWrapperWithClient()
      const firstKey = ['planner', 'session', 'user-1']
      const nextKey = ['planner', 'session', 'user-2']
      const first = createSessionResponse()
      const next = createSessionResponse('user-2')
      const patch = { sharedTaskCreatedNotificationsEnabled: false }
      queryClient.setQueryData(firstKey, first)
      const { result, rerender } = renderHook(
        () => useUpdateUserPreferences(),
        {
          wrapper,
        },
      )
      let save: ReturnType<typeof result.current.mutateAsync>
      act(() => {
        save = result.current.mutateAsync(patch)
      })
      await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())

      queryClient.clear()
      queryClient.setQueryData(nextKey, next)
      mocks.useSessionAuth.mockReturnValue(
        createAuthState({ userId: 'user-2' }),
      )
      mocks.usePlannerSession.mockReturnValue({
        ...mocks.usePlannerSession(),
        data: next,
      })
      rerender()

      response.resolve(
        jsonResponse({ ...first.userPreferences, ...patch }, status),
      )
      await act(async () => {
        if (status === 200) {
          await save
        } else {
          await expect(save).rejects.toMatchObject({ status })
        }
      })
      expect(queryClient.getQueryData(nextKey)).toBe(next)
      expect(queryClient.getQueryState(nextKey)?.isInvalidated).toBe(false)
      expect(queryClient.getQueryData(firstKey)).toBeUndefined()
    },
  )

  it('updates profile data in the cached planner session', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        avatarUrl: '/api/v1/profile-assets/user-1-new.webp',
        displayName: 'Planner Captain',
        email: 'captain@example.test',
        id: 'user-1',
        updatedAt: '2026-05-26T12:00:00.000Z',
      }),
    )

    const { queryClient, wrapper } = createQueryWrapperWithClient()
    queryClient.setQueryData(['planner', 'session'], createSessionResponse())
    const { result } = renderHook(() => useUpdateUserProfile(), { wrapper })

    await act(async () => {
      await expect(
        result.current.mutateAsync({
          displayName: 'Planner Captain',
        }),
      ).resolves.toMatchObject({
        displayName: 'Planner Captain',
        email: 'captain@example.test',
      })
    })

    const cachedSession = queryClient.getQueryData<SessionResponse>([
      'planner',
      'session',
    ])
    const [url, init] = fetchMock.mock.calls[0]!
    const body = parseRequestBody<{ displayName: string }>(init)

    expect(getRequestUrl(url)).toBe('https://api.chaotika.test/api/v1/profile')
    expect(body.displayName).toBe('Planner Captain')
    expect(cachedSession?.actor).toEqual({
      avatarUrl:
        'https://api.chaotika.test/api/v1/profile-assets/user-1-new.webp',
      displayName: 'Planner Captain',
      email: 'captain@example.test',
      id: 'user-1',
    })
  })

  it('rolls back workspace settings when the mutation fails', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        {
          error: {
            code: 'workspace_settings_update_forbidden',
            message: 'Forbidden.',
          },
        },
        403,
      ),
    )

    const { queryClient, wrapper } = createQueryWrapperWithClient()
    queryClient.setQueryData(['planner', 'session'], createSessionResponse())
    const { result } = renderHook(() => useUpdateWorkspaceSettings(), {
      wrapper,
    })

    await act(async () => {
      await expect(
        result.current.mutateAsync({
          taskCompletionConfettiEnabled: false,
        }),
      ).rejects.toThrow('Forbidden.')
    })

    const cachedSession = queryClient.getQueryData<SessionResponse>([
      'planner',
      'session',
    ])

    expect(cachedSession?.workspaceSettings).toEqual({
      defaultTimeZone: null,
      taskCompletionConfettiEnabled: true,
    })
  })
})

function createQueryWrapper() {
  return createQueryWrapperWithClient().wrapper
}

function createQueryWrapperWithClient() {
  const queryClient = new QueryClient({
    defaultOptions: {
      mutations: {
        retry: false,
      },
      queries: {
        retry: false,
      },
    },
  })

  function TestQueryWrapper({ children }: PropsWithChildren) {
    return (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
  }

  return {
    queryClient,
    wrapper: TestQueryWrapper,
  }
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    headers: {
      'content-type': 'application/json',
    },
    status,
  })
}

function getRequestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') {
    return input
  }

  if (input instanceof URL) {
    return input.toString()
  }

  return input.url
}

function parseRequestBody<T>(init: RequestInit | undefined): T {
  const body = init?.body

  if (typeof body !== 'string') {
    throw new Error('Expected string request body.')
  }

  return JSON.parse(body) as T
}

function createDeferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
} {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((promiseResolve) => {
    resolve = promiseResolve
  })

  return { promise, resolve }
}

function createAdminUserRecord() {
  return {
    appRole: 'admin',
    displayName: 'Admin User',
    email: 'admin@example.test',
    id: 'admin-1',
    lastSeenAt: '2026-05-26T12:00:00.000Z',
    taskCount: 3,
    updatedAt: '2026-05-26T12:00:00.000Z',
  }
}

function createAuthState(
  overrides: Partial<SessionAuthState> = {},
): SessionAuthState {
  return {
    accessToken: 'access-token',
    authNotice: null,
    canUseProtectedApi: true,
    clearAuthNotice: vi.fn(),
    createGoogleChallenge: vi.fn(),
    signInWithGoogle: vi.fn(),
    cancelPasswordRecovery: vi.fn(),
    email: 'user@example.test',
    expireSession: vi.fn(() => Promise.resolve()),
    isAuthEnabled: true,
    isLoading: false,
    isPasswordRecovery: false,
    isRecoveringSession: false,
    isSignInRequired: false,
    lifecycleStatus: 'authenticated',
    recoverSession: vi.fn(() => Promise.resolve('recovered' as const)),
    requestPasswordReset: vi.fn(() => Promise.resolve()),
    sessionVersion: 1,
    signInWithPassword: vi.fn(() => Promise.resolve()),
    signOut: vi.fn(() => Promise.resolve()),
    signUpWithPassword: vi.fn(() =>
      Promise.resolve({ requiresEmailConfirmation: false }),
    ),
    updatePassword: vi.fn(() => Promise.resolve()),
    userId: 'user-1',
    ...overrides,
  }
}

function createSessionResponse(actorUserId = 'user-1'): SessionResponse {
  return {
    actor: {
      avatarUrl: null,
      displayName: 'Planner User',
      email: 'user@example.test',
      id: actorUserId,
    },
    actorUserId,
    appRole: 'owner',
    groupRole: null,
    role: 'owner',
    source: 'access_token',
    userPreferences: {
      calendarViewMode: 'week',
      defaultTimeZone: null,
      energyMode: 'normal',
      lastSeenTimeZone: null,
      timeZoneMode: 'device',
    },
    workspace: {
      id: 'workspace-1',
      kind: 'personal',
      name: 'Planner Workspace',
      slug: 'planner-workspace',
    },
    workspaceId: 'workspace-1',
    workspaceSettings: {
      defaultTimeZone: null,
      taskCompletionConfettiEnabled: true,
    },
    workspaces: [
      {
        groupRole: null,
        id: 'workspace-1',
        kind: 'personal',
        name: 'Planner Workspace',
        role: 'owner',
        slug: 'planner-workspace',
      },
    ],
  }
}
