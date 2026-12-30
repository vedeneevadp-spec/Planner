import type { SessionResponse } from '@planner/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  waitFor,
} from '@testing-library/react'
import type { PropsWithChildren } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { SessionAuthState } from '../model/session-auth-context'
import {
  type WorkspaceParticipantsApiClient,
  WorkspaceParticipantsApiError,
} from './workspace-participants-api'

interface PlannerSessionQueryStub {
  data: SessionResponse | undefined
  error: unknown
  isPending: boolean
  refetch: () => Promise<void | { data: SessionResponse; isSuccess: boolean }>
}

interface SessionFeatureReadinessStub {
  apiConfig: {
    accessToken: string
    actorUserId: string
    apiBaseUrl: string
    workspaceId: string
  } | null
  isApiEnabled: boolean
  session:
    | {
        actorUserId: string
        workspaceId: string
      }
    | undefined
  workspaceId: string
}

const mocks = vi.hoisted(() => ({
  createWorkspaceParticipantsApiClient: vi.fn(),
  setSelectedWorkspaceIdForActors: vi.fn(),
  usePlannerSession: vi.fn<() => PlannerSessionQueryStub>(),
  useSessionAuth: vi.fn<() => SessionAuthState>(),
  useSessionFeatureReadiness: vi.fn<() => SessionFeatureReadinessStub>(),
}))

vi.mock('./workspace-participants-api', async (importOriginal) => {
  const actual = await importOriginal()

  return {
    ...(actual as object),
    createWorkspaceParticipantsApiClient:
      mocks.createWorkspaceParticipantsApiClient,
  }
})

vi.mock('./workspace-selection', () => ({
  setSelectedWorkspaceIdForActors: mocks.setSelectedWorkspaceIdForActors,
}))

vi.mock('./usePlannerSession', () => ({
  usePlannerSession: () => mocks.usePlannerSession(),
}))

vi.mock('./useSessionAuth', () => ({
  useSessionAuth: () => mocks.useSessionAuth(),
}))

vi.mock('./useSessionFeatureReadiness', () => ({
  useSessionFeatureReadiness: () => mocks.useSessionFeatureReadiness(),
}))

import { WorkspaceParticipantsDialog } from '../ui/WorkspaceParticipantsDialog'
import {
  getWorkspaceParticipantsErrorMessage,
  useAcceptWorkspaceInvitation,
  useCreateWorkspaceInvitation,
  useWorkspaceInvitations,
  useWorkspaceUsers,
} from './useWorkspaceParticipants'

describe('workspace participant hooks', () => {
  let apiClient: WorkspaceParticipantsApiClient

  beforeEach(() => {
    apiClient = createWorkspaceParticipantsApiClientStub()
    mocks.createWorkspaceParticipantsApiClient.mockReturnValue(apiClient)
    mocks.useSessionAuth.mockReturnValue(createAuthState())
    mocks.usePlannerSession.mockReturnValue({
      data: createSessionResponse(),
      error: null,
      isPending: false,
      refetch: vi.fn(() => Promise.resolve()),
    })
    mocks.useSessionFeatureReadiness.mockReturnValue(createReadinessStub())
  })

  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it('loads workspace users through session feature readiness', async () => {
    vi.mocked(apiClient.listWorkspaceUsers).mockResolvedValueOnce({
      users: [
        {
          displayName: 'Dasha',
          email: 'dasha@example.test',
          groupRole: 'group_admin',
          id: 'user-1',
          isOwner: true,
          joinedAt: '2026-06-28T10:00:00.000Z',
          membershipId: 'membership-1',
          updatedAt: '2026-06-28T10:00:00.000Z',
        },
      ],
    })

    const { result } = renderHook(() => useWorkspaceUsers(), {
      wrapper: createQueryWrapper(),
    })

    await waitFor(() => {
      expect(result.current.data?.users[0]?.email).toBe('dasha@example.test')
    })

    expect(mocks.createWorkspaceParticipantsApiClient).toHaveBeenCalledWith({
      accessToken: 'access-token',
      actorUserId: 'user-1',
      apiBaseUrl: 'https://api.chaotika.test',
      workspaceId: 'workspace-1',
    })
    expect(apiClient.listWorkspaceUsers).toHaveBeenCalledWith(
      expect.any(AbortSignal),
    )
  })

  it('обновляет участников и приглашения при повторном открытии окна владельцем', async () => {
    const session = createSessionResponse()
    session.workspace.kind = 'shared'
    mocks.usePlannerSession.mockReturnValue({
      data: session,
      error: null,
      isPending: false,
      refetch: vi.fn(),
    })
    vi.mocked(apiClient.listWorkspaceUsers)
      .mockResolvedValueOnce({
        users: [
          {
            ...session.actor,
            groupRole: 'group_admin',
            isOwner: true,
            joinedAt: '2026-06-28T10:00:00.000Z',
            membershipId: 'membership-1',
            updatedAt: '2026-06-28T10:00:00.000Z',
          },
        ],
      })
      .mockResolvedValueOnce({ users: [] })
    vi.mocked(apiClient.listWorkspaceInvitations).mockResolvedValue({
      invitations: [],
    })
    const wrapper = createQueryWrapper()
    const open = () =>
      render(<WorkspaceParticipantsDialog isOpen onClose={vi.fn()} />, {
        wrapper,
      })
    const first = open()
    await first.findByText('Сейчас нет активных приглашений.')
    first.unmount()
    const second = open()
    await waitFor(() => {
      expect(apiClient.listWorkspaceUsers).toHaveBeenCalledTimes(2)
      expect(apiClient.listWorkspaceInvitations).toHaveBeenCalledTimes(2)
    })
    await second.findByText('Текущие участники')
    expect(second.queryByRole('button', { name: 'Пригласить' })).toBeNull()
  })

  it('после повышения показывает новую роль и управление при открытии без перезагрузки', async () => {
    const refetch = mockGroupRole('member', 'group_admin')
    const view = render(
      <WorkspaceParticipantsDialog isOpen onClose={vi.fn()} />,
      {
        wrapper: createQueryWrapper(),
      },
    )
    await view.findByRole('button', { name: 'Пригласить' })
    expect(view.getByText('Моя роль').parentElement).toHaveTextContent(
      'Group Admin',
    )
    expect(refetch).toHaveBeenCalledOnce()
  })

  it('при 503 списка приглашений оставляет управление участниками и скрывает старые приглашения', async () => {
    mockGroupRole('group_admin', 'group_admin')
    const { users } = roster('group_admin')
    vi.mocked(apiClient.listWorkspaceUsers).mockResolvedValue({
      users: [
        ...users,
        {
          ...users[0]!,
          id: 'admin-2',
          membershipId: 'membership-3',
          displayName: 'Анна',
          email: 'anna@example.test',
        },
      ],
    })
    vi.mocked(apiClient.listWorkspaceInvitations).mockRejectedValue(
      new WorkspaceParticipantsApiError('Service unavailable', {
        status: 503,
        code: 'service_unavailable',
      }),
    )
    const { queryClient, wrapper } = createQueryWrapperWithClient()
    queryClient.setQueryData(['workspace-invitations', 'workspace-1'], {
      invitations: [{ email: 'old@example.test' }],
    })
    const view = render(
      <WorkspaceParticipantsDialog isOpen onClose={vi.fn()} />,
      {
        wrapper,
      },
    )
    await view.findByText('Текущие участники')
    expect(view.getByRole('button', { name: 'Пригласить' })).toBeEnabled()
    expect(view.getByRole('button', { name: 'Убрать' })).toBeEnabled()
    expect(
      view.getByRole('button', { name: 'Групповая роль Group Admin' }),
    ).toBeEnabled()
    expect(
      view.getByText('Не удалось загрузить список приглашений.'),
    ).toBeVisible()
    expect(view.queryByText('old@example.test')).toBeNull()
    expect(view.queryByText('Сейчас нет активных приглашений.')).toBeNull()
    expect(view.getByText('Приглашения').parentElement).toHaveTextContent('—')
  })

  it('после отказа в открытом окне убирает адреса и управление и загружает состав заново', async () => {
    mockGroupRole('group_admin', 'group_admin')
    vi.mocked(apiClient.createWorkspaceInvitation).mockRejectedValue(
      new WorkspaceParticipantsApiError('Denied', {
        status: 403,
        code: 'workspace_participants_manage_forbidden',
      }),
    )
    const view = render(
      <WorkspaceParticipantsDialog isOpen onClose={vi.fn()} />,
      {
        wrapper: createQueryWrapper(),
      },
    )
    await view.findByText('guest@example.test')
    expect(view.getByText('owner@example.test')).toBeVisible()
    vi.mocked(apiClient.listWorkspaceUsers).mockResolvedValue(roster('member'))
    fireEvent.change(view.getByPlaceholderText('teammate@example.com'), {
      target: { value: 'friend@example.test' },
    })
    fireEvent.click(view.getByRole('button', { name: 'Пригласить' }))
    await waitFor(() =>
      expect(apiClient.listWorkspaceUsers).toHaveBeenCalledTimes(2),
    )
    await view.findByText('Владелец')
    expect(view.getByText('Моя роль').parentElement).toHaveTextContent('Member')
    expect(view.queryByText('owner@example.test')).toBeNull()
    expect(view.queryByText('guest@example.test')).toBeNull()
    expect(view.queryByRole('button', { name: 'Пригласить' })).toBeNull()
  })

  function roster(groupRole: 'group_admin' | 'member') {
    const updatedAt = '2026-06-28T10:00:00.000Z'
    const self = {
      ...createSessionResponse().actor,
      groupRole,
      isOwner: false,
      joinedAt: updatedAt,
      updatedAt,
      membershipId: 'membership-1',
    }
    return {
      users: [
        self,
        {
          ...self,
          displayName: 'Владелец',
          id: 'owner',
          membershipId: 'membership-2',
          groupRole: 'group_admin' as const,
          isOwner: true,
          email: groupRole === 'member' ? '' : 'owner@example.test',
        },
      ],
    }
  }

  function mockGroupRole(
    previous: 'group_admin' | 'member',
    current: 'group_admin' | 'member',
  ) {
    const session = createSessionResponse()
    session.workspace.kind = 'shared'
    session.role = previous === 'member' ? 'user' : 'admin'
    session.groupRole = previous
    const refetch = vi.fn(() => Promise.resolve())
    mocks.usePlannerSession.mockReturnValue({
      data: session,
      error: null,
      isPending: false,
      refetch,
    })
    vi.mocked(apiClient.listWorkspaceUsers).mockResolvedValue(roster(current))
    const updatedAt = '2026-06-28T10:00:00.000Z'
    vi.mocked(apiClient.listWorkspaceInvitations).mockResolvedValue({
      invitations: [
        {
          email: 'guest@example.test',
          id: 'invite-1',
          groupRole: 'member',
          status: 'pending',
          invitedAt: updatedAt,
          updatedAt,
        },
      ],
    })
    return refetch
  }

  it('не показывает прошлый состав и адреса до проверки прав при открытии', () => {
    const session = createSessionResponse()
    session.workspace.kind = 'shared'
    mocks.usePlannerSession.mockReturnValue({
      data: session,
      error: null,
      isPending: false,
      refetch: vi.fn(),
    })
    const { queryClient, wrapper } = createQueryWrapperWithClient()
    queryClient.setQueryData(['workspace-users', session.workspaceId], {
      users: [
        {
          displayName: 'Бывший участник',
          membershipId: 'old',
          joinedAt: '2026-05-01T08:00:00.000Z',
        },
      ],
    })
    queryClient.setQueryData(['workspace-invitations', session.workspaceId], {
      invitations: [
        {
          email: 'old@example.test',
          id: 'old',
          invitedAt: '2026-05-01T08:00:00.000Z',
        },
      ],
    })
    vi.mocked(apiClient.listWorkspaceUsers).mockReturnValue(
      new Promise(() => {}),
    )
    vi.mocked(apiClient.listWorkspaceInvitations).mockReturnValue(
      new Promise(() => {}),
    )
    const view = render(
      <WorkspaceParticipantsDialog isOpen onClose={vi.fn()} />,
      { wrapper },
    )
    expect(view.queryByText('Бывший участник')).toBeNull()
    expect(view.queryByText('old@example.test')).toBeNull()
    expect(view.queryByRole('button', { name: 'Пригласить' })).toBeNull()
  })

  it('закрывает окно участников при потере доступа к группе', async () => {
    const session = createSessionResponse()
    session.workspace.kind = 'shared'
    mocks.usePlannerSession.mockReturnValue({
      data: session,
      error: null,
      isPending: false,
      refetch: vi.fn(),
    })
    vi.mocked(apiClient.listWorkspaceUsers).mockRejectedValue(
      new WorkspaceParticipantsApiError('Denied', {
        status: 403,
        code: 'workspace_access_denied',
      }),
    )
    const onClose = vi.fn()
    render(<WorkspaceParticipantsDialog isOpen onClose={onClose} />, {
      wrapper: createQueryWrapper(),
    })
    await waitFor(() => expect(onClose).toHaveBeenCalled())
  })

  it('creates invitations and invalidates workspace invitation state', async () => {
    vi.mocked(apiClient.createWorkspaceInvitation).mockResolvedValueOnce({
      email: 'friend@example.test',
      invitedAt: '2026-06-28T10:00:00.000Z',
      groupRole: 'member',
      id: 'invitation-1',
      status: 'pending',
      updatedAt: '2026-06-28T10:00:00.000Z',
    })

    const { queryClient, wrapper } = createQueryWrapperWithClient()
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')
    const { result } = renderHook(() => useCreateWorkspaceInvitation(), {
      wrapper,
    })

    await act(async () => {
      await expect(
        result.current.mutateAsync({
          email: 'friend@example.test',
          groupRole: 'member',
        }),
      ).resolves.toMatchObject({ id: 'invitation-1' })
    })

    expect(apiClient.createWorkspaceInvitation).toHaveBeenCalledWith({
      email: 'friend@example.test',
      groupRole: 'member',
    })
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['workspace-invitations', 'workspace-1'],
    })
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['planner', 'session'],
    })
  })

  it.each([
    'workspace_access_denied',
    'workspace_participants_manage_forbidden',
  ])('очищает закрытые данные и обновляет сессию после %s', async (code) => {
    const { queryClient, wrapper } = createQueryWrapperWithClient()
    const users = ['workspace-users', 'workspace-1']
    const invitations = ['workspace-invitations', 'workspace-1']
    queryClient.setQueryData(users, { users: [{ id: 'old' }] })
    queryClient.setQueryData(invitations, {
      invitations: [{ email: 'old@example.test' }],
    })
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
    const denied = new WorkspaceParticipantsApiError('Denied', {
      status: 403,
      code,
    })
    if (code === 'workspace_access_denied') {
      vi.mocked(apiClient.listWorkspaceUsers).mockRejectedValue(denied)
      renderHook(() => useWorkspaceUsers({ staleTime: 0 }), { wrapper })
    } else {
      vi.mocked(apiClient.listWorkspaceInvitations).mockRejectedValue(denied)
      renderHook(() => useWorkspaceInvitations(), { wrapper })
    }
    await waitFor(() =>
      expect(queryClient.getQueryData(invitations)).toEqual({
        invitations: [],
      }),
    )
    if (code === 'workspace_access_denied') {
      expect(queryClient.getQueryData(users)).toEqual({ users: [] })
    }
    expect(invalidate).toHaveBeenCalledWith(
      { queryKey: ['planner', 'session'] },
      { cancelRefetch: false },
    )
  })

  it.each([true, false])(
    'после потери ответа сверяет членство перед переходом в группу (%s)',
    async (joined) => {
      const updated = createSessionResponse()
      if (joined) {
        updated.workspaces.push({
          ...updated.workspace,
          id: 'shared',
          kind: 'shared',
          role: 'user',
          groupRole: 'member',
        })
      }
      const refetch = vi.fn(() =>
        Promise.resolve({ data: updated, isSuccess: true }),
      )
      mocks.usePlannerSession.mockReturnValue({
        data: createSessionResponse(),
        error: null,
        isPending: false,
        refetch,
      })
      vi.mocked(apiClient.acceptWorkspaceInvitation).mockRejectedValue(
        new TypeError('Failed to fetch'),
      )
      const { result } = renderHook(() => useAcceptWorkspaceInvitation(), {
        wrapper: createQueryWrapper(),
      })
      const input = { invitationId: 'invitation', workspaceId: 'shared' }
      await act(async () => {
        const response = result.current.mutateAsync(input)
        if (joined) await expect(response).resolves.toEqual(input)
        else await expect(response).rejects.toThrow('Failed to fetch')
      })
      expect(apiClient.acceptWorkspaceInvitation).toHaveBeenCalledOnce()
      expect(refetch).toHaveBeenCalledOnce()
      expect(mocks.setSelectedWorkspaceIdForActors).toHaveBeenCalledTimes(
        joined ? 1 : 0,
      )
    },
  )

  it('accepts invitations, selects the new workspace, and refreshes session', async () => {
    vi.mocked(apiClient.acceptWorkspaceInvitation).mockResolvedValueOnce(
      undefined,
    )

    const { queryClient, wrapper } = createQueryWrapperWithClient()
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')
    const { result } = renderHook(() => useAcceptWorkspaceInvitation(), {
      wrapper,
    })

    await act(async () => {
      await result.current.mutateAsync({
        invitationId: 'invitation-1',
        workspaceId: 'shared-workspace-1',
      })
    })

    expect(apiClient.acceptWorkspaceInvitation).toHaveBeenCalledWith(
      'invitation-1',
    )
    expect(mocks.setSelectedWorkspaceIdForActors).toHaveBeenCalledWith(
      'shared-workspace-1',
      ['user-1', 'user-1'],
    )
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['workspace-invitations', 'received', 'user-1'],
    })
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['planner', 'session'],
    })
  })

  it('maps workspace participant errors to user-facing messages', () => {
    expect(
      getWorkspaceParticipantsErrorMessage({
        code: 'workspace_owner_removal_forbidden',
      }),
    ).toBe('Owner нельзя удалить из workspace.')
    expect(
      getWorkspaceParticipantsErrorMessage(new Error('Network down.')),
    ).toBe('Network down.')
    expect(getWorkspaceParticipantsErrorMessage(null)).toBe(
      'Не удалось обновить участников workspace.',
    )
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

function createReadinessStub(): SessionFeatureReadinessStub {
  return {
    apiConfig: {
      accessToken: 'access-token',
      actorUserId: 'user-1',
      apiBaseUrl: 'https://api.chaotika.test',
      workspaceId: 'workspace-1',
    },
    isApiEnabled: true,
    session: {
      actorUserId: 'user-1',
      workspaceId: 'workspace-1',
    },
    workspaceId: 'workspace-1',
  }
}

function createWorkspaceParticipantsApiClientStub(): WorkspaceParticipantsApiClient {
  return {
    acceptWorkspaceInvitation: vi.fn(),
    createWorkspaceInvitation: vi.fn(),
    declineWorkspaceInvitation: vi.fn(),
    listReceivedWorkspaceInvitations: vi.fn(),
    listWorkspaceInvitations: vi.fn(),
    listWorkspaceUsers: vi.fn(),
    removeWorkspaceUser: vi.fn(),
    revokeWorkspaceInvitation: vi.fn(),
    updateWorkspaceUserGroupRole: vi.fn(),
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

function createSessionResponse(): SessionResponse {
  return {
    actor: {
      avatarUrl: null,
      displayName: 'Planner User',
      email: 'user@example.test',
      id: 'user-1',
    },
    actorUserId: 'user-1',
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
    workspaces: [],
  }
}
