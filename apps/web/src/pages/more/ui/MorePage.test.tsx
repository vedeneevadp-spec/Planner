import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ThemeProvider } from '@/shared/lib/theme'

import { MorePage } from './MorePage'

type AppRole = 'admin' | 'guest' | 'owner' | 'test' | 'user'

interface MoreSessionStub {
  actor: {
    avatarUrl: string | null
    displayName: string
    email: string
    id: string
  }
  actorUserId: string
  appRole: AppRole
  role: 'owner'
  workspace: {
    id: string
    kind: 'personal' | 'shared'
    name: string
  }
  workspaceId: string
  workspaces: Array<{
    id: string
    kind: 'personal' | 'shared'
    name: string
  }>
}

interface PlannerStub {
  conflictedMutationCount: number
  debugErrorDetails: string | null
  errorMessage: string | null
  isLoading: boolean
  isSyncing: boolean
  queuedMutationCount: number
  readiness: {
    canReadCachedData: boolean
    canRenderAppContent: boolean
    canUseProtectedApi: boolean
    canWriteProtectedData: boolean
    reason: string
    status: string
  }
  refresh: () => void
}

interface SessionAuthStub {
  accessToken: string | null
  canUseProtectedApi: boolean
  email: string | null
  isAuthEnabled: boolean
  recoverSession: (options?: {
    retryDeniedRefresh?: boolean
  }) => Promise<'deferred' | 'recovered' | 'signed_out'>
  signOut: () => Promise<void>
}

const mocks = vi.hoisted(() => ({
  accept: vi.fn(),
  decline: vi.fn(),
  refreshInvitations: vi.fn(),
  received: vi.fn<() => { data: { invitations: unknown[] } }>(),
  verification: vi.fn<() => { status: { data: { verified: boolean } } }>(),
  createSharedWorkspace: {
    isPending: false,
    mutateAsync: vi.fn(() => Promise.resolve(undefined)),
    reset: vi.fn(),
  },
  downloadUserBackup: vi.fn(),
  prepareWorkspaceForUserBackupRestore: vi.fn(() => Promise.resolve()),
  previewUserBackupImport: vi.fn(),
  reloadAfterUserBackupRestore: vi.fn(),
  recoverSession: vi.fn(() => Promise.resolve('recovered' as const)),
  restoreUserBackupImport: vi.fn(),
  saveUserBackupFile: vi.fn(),
  signOut: vi.fn<() => Promise<void>>(),
  usePlanner: vi.fn<() => PlannerStub>(),
  usePlannerSession: vi.fn<() => { data: MoreSessionStub }>(),
  useSessionAuth: vi.fn<() => SessionAuthStub>(),
}))

vi.mock('@/features/planner', () => ({
  usePlanner: () => mocks.usePlanner(),
}))

vi.mock('@/features/user-backup', () => ({
  downloadUserBackup: mocks.downloadUserBackup,
  getUserBackupErrorMessage: (error: unknown) =>
    error instanceof Error
      ? error.message
      : 'Не удалось обработать резервную копию.',
  parseUserBackupArchiveText: (text: string) =>
    JSON.parse(text) as Record<string, unknown>,
  previewUserBackupImport: mocks.previewUserBackupImport,
  prepareWorkspaceForUserBackupRestore:
    mocks.prepareWorkspaceForUserBackupRestore,
  reloadAfterUserBackupRestore: mocks.reloadAfterUserBackupRestore,
  restoreUserBackupImport: mocks.restoreUserBackupImport,
  saveUserBackupFile: mocks.saveUserBackupFile,
  takeUserBackupRestoreMessage: () => null,
}))

vi.mock('@/features/session', () => ({
  useAcceptWorkspaceInvitation: () => ({ mutateAsync: mocks.accept }),
  useDeclineWorkspaceInvitation: () => ({ mutateAsync: mocks.decline }),
  useEmailVerification: mocks.verification,
  useReceivedWorkspaceInvitations: () => ({
    ...mocks.received(),
    refetch: mocks.refreshInvitations,
  }),
  getWorkspaceParticipantsErrorMessage: () => 'Приглашение уже недоступно.',
  getCreateSharedWorkspaceErrorMessage: () =>
    'Не удалось создать пространство.',
  getSessionReadinessConnectionView: (
    readiness: PlannerStub['readiness'],
    input: {
      featureErrorMessage?: string | null
      isFeatureLoading?: boolean
      isFeatureSyncing?: boolean
    },
  ) => {
    if (input.featureErrorMessage) {
      return {
        errorMessage: input.featureErrorMessage,
        label: 'Connection issue',
      }
    }

    if (readiness.status === 'offlineWithCache') {
      return {
        errorMessage: 'Auth session unavailable',
        label: 'Connection issue',
      }
    }

    if (input.isFeatureLoading) {
      return {
        errorMessage: null,
        label: 'Loading',
      }
    }

    if (input.isFeatureSyncing) {
      return {
        errorMessage: null,
        label: 'Syncing',
      }
    }

    return {
      errorMessage: null,
      label: 'Connected',
    }
  },
  useCreateSharedWorkspace: () => mocks.createSharedWorkspace,
  usePlannerSession: () => mocks.usePlannerSession(),
  usePlannerTimeZone: () => 'UTC',
  UserAvatar: ({ displayName }: { displayName: string }) => (
    <span>{displayName.slice(0, 2)}</span>
  ),
  useSessionAuth: () => mocks.useSessionAuth(),
}))

function renderMorePage(
  options: {
    appRole?: AppRole
    page?: 'more' | 'appearance'
    workspaceKind?: 'personal' | 'shared'
    auth?: Partial<SessionAuthStub>
    planner?: Partial<PlannerStub>
  } = {},
) {
  const session: MoreSessionStub = {
    actor: {
      avatarUrl: null,
      displayName: 'Tikondra',
      email: 'vedeneeva.d.p@gmail.com',
      id: 'actor-1',
    },
    actorUserId: 'actor-1',
    appRole: options.appRole ?? 'owner',
    role: 'owner',
    workspace: {
      id: 'personal-workspace',
      kind: options.workspaceKind ?? 'personal',
      name: 'Personal Workspace',
    },
    workspaceId: 'personal-workspace',
    workspaces: [
      {
        id: 'personal-workspace',
        kind: options.workspaceKind ?? 'personal',
        name: 'Personal Workspace',
      },
    ],
  }

  mocks.usePlannerSession.mockReturnValue({ data: session })
  mocks.usePlanner.mockReturnValue({
    conflictedMutationCount: 0,
    debugErrorDetails: null,
    errorMessage: null,
    isLoading: false,
    isSyncing: false,
    queuedMutationCount: 0,
    readiness: {
      canReadCachedData: true,
      canRenderAppContent: true,
      canUseProtectedApi: false,
      canWriteProtectedData: false,
      reason: 'auth_deferred',
      status: 'offlineWithCache',
    },
    refresh: vi.fn(),
    ...options.planner,
  })
  mocks.useSessionAuth.mockReturnValue({
    accessToken: null,
    canUseProtectedApi: false,
    email: 'vedeneeva.d.p@gmail.com',
    isAuthEnabled: true,
    recoverSession: mocks.recoverSession,
    signOut: mocks.signOut,
    ...options.auth,
  })

  const queryClient = new QueryClient({
    defaultOptions: {
      mutations: { retry: false },
      queries: { retry: false },
    },
  })
  const rendered = render(
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <MemoryRouter>
          <MorePage section={options.page ?? 'more'} />
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
  )

  return { ...rendered, queryClient }
}

describe('MorePage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.received.mockReturnValue({ data: { invitations: [] } })
    mocks.verification.mockReturnValue({ status: { data: { verified: true } } })
    mocks.prepareWorkspaceForUserBackupRestore
      .mockReset()
      .mockResolvedValue(undefined)
    mocks.downloadUserBackup.mockResolvedValue({
      fileName: 'planner-backup.json',
      text: '{"format":"planner.user-backup"}',
    })
    mocks.previewUserBackupImport.mockResolvedValue({
      archive: {
        exportedAt: '2026-07-09T09:50:22.414Z',
        format: 'planner.user-backup',
        sourceAppVersion: '1.0.0',
        version: 1,
        workspaceId: 'personal-workspace',
        workspaceKind: 'personal',
        workspaceName: 'Personal Workspace',
      },
      assets: {
        count: 0,
        totalBytes: 0,
      },
      canRestore: true,
      tables: [],
      warnings: [],
    })
    mocks.saveUserBackupFile.mockResolvedValue({
      destination: 'android-downloads',
      displayPath: 'Загрузки/Chaotika/planner-backup.json',
      fileName: 'planner-backup.json',
    })
    mocks.restoreUserBackupImport.mockResolvedValue({
      archiveDigest: 'a'.repeat(64),
      assets: {
        restored: 0,
        reused: 0,
      },
      operationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      status: 'completed',
      tables: [],
      totals: {
        inserted: 2,
        kept: 3,
        resurrected: 1,
        skipped: 0,
        updated: 2,
      },
    })
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it('показывает входящие приглашения без открытия настроек пространства', async ({
    onTestFinished,
  }) => {
    const scroll = vi.fn()
    const prototype = HTMLElement.prototype
    const original = Object.getOwnPropertyDescriptor(
      prototype,
      'scrollIntoView',
    )
    prototype.scrollIntoView = scroll
    onTestFinished(() => {
      if (original) Object.defineProperty(prototype, 'scrollIntoView', original)
      else Reflect.deleteProperty(prototype, 'scrollIntoView')
    })
    mocks.received.mockReturnValue({
      data: {
        invitations: [
          {
            id: 'a',
            workspace: { id: 'home', name: 'Семья' },
            groupRole: 'member',
          },
          {
            id: 'b',
            workspace: { id: 'team', name: 'Проект' },
            groupRole: 'group_admin',
          },
        ],
      },
    })
    renderMorePage()
    const home = within(screen.getByRole('article', { name: 'Семья' }))
    const team = within(screen.getByRole('article', { name: 'Проект' }))
    expect(scroll.mock.contexts).toEqual([
      screen.getByRole('article', { name: 'Семья' }),
    ])
    fireEvent.click(team.getByRole('button', { name: 'Отклонить' }))
    expect(mocks.decline).toHaveBeenCalledWith('b')
    expect(mocks.accept).not.toHaveBeenCalled()
    fireEvent.click(home.getByRole('button', { name: 'Вступить' }))
    expect(mocks.accept).toHaveBeenCalledWith({
      invitationId: 'a',
      workspaceId: 'home',
    })
    await waitFor(() =>
      expect(
        screen.getByRole('heading', { name: 'Personal Workspace' }),
      ).toHaveFocus(),
    )
  })

  it('обновляет список, если владелец успел отозвать приглашение', async () => {
    mocks.received.mockReturnValue({
      data: {
        invitations: [
          {
            id: 'a',
            workspace: { id: 'home', name: 'Семья' },
            groupRole: 'member',
          },
        ],
      },
    })
    mocks.accept.mockRejectedValueOnce({
      code: 'workspace_invitation_not_found',
    })
    renderMorePage()
    fireEvent.click(screen.getByRole('button', { name: 'Вступить' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Приглашение уже недоступно.',
    )
    expect(mocks.refreshInvitations).toHaveBeenCalledOnce()
  })

  it('подсказывает, как открыть приглашения при неподтверждённой почте', () => {
    mocks.verification.mockReturnValue({
      status: { data: { verified: false } },
    })
    renderMorePage()
    expect(
      screen.getByRole('link', { name: 'Подтвердить почту' }),
    ).toHaveAttribute('href', '/profile')
    expect(screen.queryByRole('button', { name: 'Вступить' })).toBeNull()
  })

  it('не показывает пустой раздел приглашений при подтверждённой почте', () => {
    renderMorePage()
    expect(screen.queryByText('Приглашения')).toBeNull()
    expect(screen.queryByText('Подтвердить почту')).toBeNull()
  })

  it('keeps seasonal visibility and motion settings separate on this device', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime('2026-12-21T11:00:00Z')
    const view = renderMorePage({ page: 'appearance' })
    const appearance = () =>
      within(screen.getByRole('region', { name: 'Оформление' }))
    const button = (name: RegExp) => appearance().getByRole('button', { name })
    expect(appearance().getAllByRole('button', { pressed: true })).toHaveLength(
      3,
    )
    fireEvent.click(appearance().getByRole('radio', { name: 'Тёмная тема' }))
    expect(
      appearance().getByRole('radio', { name: 'Тёмная тема' }),
    ).toBeChecked()
    fireEvent.click(appearance().getByRole('radio', { name: 'Светлая тема' }))
    fireEvent.click(button(/Анимация кота/))
    expect(button(/Мурчание кота/)).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(button(/Мурчание кота/))
    fireEvent.click(button(/Новогодний кот/))
    expect(screen.queryByRole('button', { name: /Мурчание кота/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Анимация кота/ })).toBeNull()
    expect(
      appearance().getByRole('radio', { name: 'Светлая тема' }),
    ).toBeChecked()
    view.unmount()
    const next = renderMorePage({ page: 'appearance' })
    expect(button(/Новогодний кот/)).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(button(/Новогодний кот/))
    expect(button(/Анимация кота/)).toHaveAttribute('aria-pressed', 'false')
    expect(button(/Мурчание кота/)).toHaveAttribute('aria-pressed', 'false')
    next.unmount()
    vi.setSystemTime('2027-01-11T00:00:00Z')
    renderMorePage({ page: 'appearance' })
    expect(screen.queryByRole('button', { name: /Новогодний кот/ })).toBeNull()
    expect(appearance().getAllByRole('radio')).toHaveLength(2)
    window.localStorage.removeItem('chaotika.winter-cat.v1')
  })

  it('в общем пространстве оставляет тему без личных настроек кота и копий', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime('2026-12-21T11:00:00Z')
    const more = renderMorePage({
      workspaceKind: 'shared',
      auth: { accessToken: 'access-token' },
    })
    expect(screen.getByRole('link', { name: 'Оформление' })).toHaveAttribute(
      'href',
      '/more/appearance',
    )
    expect(
      screen.queryByRole('region', { name: 'Резервные копии' }),
    ).not.toBeInTheDocument()
    more.unmount()
    renderMorePage({ page: 'appearance', workspaceKind: 'shared' })
    expect(screen.getAllByRole('radio')).toHaveLength(2)
    expect(
      screen.queryByRole('button', { name: /кот/i }),
    ).not.toBeInTheDocument()
  })

  it('retries auth before planner sync for a deferred session', () => {
    const refresh = vi.fn()

    renderMorePage({
      planner: {
        refresh,
      },
    })

    expect(screen.getByText('Auth session unavailable')).toBeVisible()

    fireEvent.click(
      screen.getByRole('button', { name: 'Повторить синхронизацию' }),
    )

    expect(mocks.recoverSession).toHaveBeenCalledWith({
      retryDeniedRefresh: true,
    })
    expect(refresh).not.toHaveBeenCalled()
  })

  it('retries planner queries when auth is already usable', () => {
    const refresh = vi.fn()

    renderMorePage({
      auth: {
        accessToken: 'access-token',
        canUseProtectedApi: true,
      },
      planner: {
        errorMessage: 'Network unavailable',
        refresh,
      },
    })

    fireEvent.click(
      screen.getByRole('button', { name: 'Повторить синхронизацию' }),
    )

    expect(refresh).toHaveBeenCalledTimes(1)
    expect(mocks.recoverSession).not.toHaveBeenCalled()
  })

  it('shows connection debug details only to the global owner', () => {
    renderMorePage({
      planner: {
        conflictedMutationCount: 1,
        debugErrorDetails: '[tasksQuery.error]\nname=TypeError',
        queuedMutationCount: 2,
      },
    })

    expect(screen.getByText('Детали ошибки')).toBeVisible()
    expect(
      screen.getByText(/readiness\.status=offlineWithCache/),
    ).toBeInTheDocument()
    expect(screen.getByText(/queuedMutations=2/)).toBeInTheDocument()
    expect(screen.getByText(/\[tasksQuery\.error\]/)).toBeInTheDocument()
  })

  it('hides connection debug details from non-owner admins', () => {
    renderMorePage({
      appRole: 'admin',
      planner: {
        debugErrorDetails: '[tasksQuery.error]\nmessage=secret details',
      },
    })

    expect(screen.queryByText('Детали ошибки')).not.toBeInTheDocument()
    expect(screen.queryByText(/secret details/)).not.toBeInTheDocument()
  })

  it('отделяет оформление от уведомлений, интеграций и резервных копий', () => {
    renderMorePage({
      auth: { accessToken: 'access-token' },
      planner: {
        readiness: {
          canReadCachedData: true,
          canRenderAppContent: true,
          canUseProtectedApi: true,
          canWriteProtectedData: true,
          reason: 'ready',
          status: 'ready',
        },
      },
    })

    expect(
      screen
        .getAllByRole('heading', { name: /^(Разделы|Настройки)$/ })
        .map((heading) => heading.textContent),
    ).toEqual(['Разделы', 'Настройки'])
    const settings = screen.getByRole('region', { name: 'Настройки' })
    const controls = Array.from(settings.querySelectorAll('button, a'))

    expect(
      within(settings).getByRole('link', { name: 'Уведомления' }),
    ).toHaveAttribute('href', '/notifications/settings')
    expect(
      within(settings).queryByRole('link', { name: 'Голосовой помощник' }),
    ).not.toBeInTheDocument()
    expect(controls.map((control) => control.textContent?.trim())).toEqual([
      'Уведомления',
      'API и интеграции',
    ])
    const sections = within(screen.getByRole('region', { name: 'Разделы' }))
    expect(
      sections.getByRole('link', { name: 'Обратная связь' }),
    ).toHaveAttribute('href', '/more/feedback')
    const links = sections.getAllByRole('link').map((link) => link.textContent)
    const index = links.indexOf('Оформление')
    expect(links.slice(index, index + 3)).toEqual([
      'Оформление',
      'Обратная связь',
      'Контакты',
    ])
    expect(sections.getByRole('link', { name: 'Оформление' })).toHaveAttribute(
      'href',
      '/more/appearance',
    )
    expect(screen.queryByRole('radio')).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: /тема|кот/i }),
    ).not.toBeInTheDocument()
    const backups = screen.getByRole('region', { name: 'Резервные копии' })
    expect(
      within(backups)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['Скачать копию', 'Проверить файл'])
    expect(
      screen.queryByText('Сохранить старые изменения привычек'),
    ).not.toBeInTheDocument()
  })

  it('shows contacts as a section link', () => {
    renderMorePage()

    const sections = screen.getByRole('region', { name: 'Разделы' })

    expect(
      within(sections).getByRole('link', { name: 'Контакты' }),
    ).toHaveAttribute('href', '/contacts')
  })

  it('shows backup progress and saves the archive through the platform helper', async () => {
    let resolveDownload!: (value: { fileName: string; text: string }) => void

    mocks.downloadUserBackup.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveDownload = resolve
        }),
    )

    renderMorePage({
      auth: {
        accessToken: 'access-token',
        canUseProtectedApi: true,
      },
      planner: {
        readiness: {
          canReadCachedData: true,
          canRenderAppContent: true,
          canUseProtectedApi: true,
          canWriteProtectedData: true,
          reason: 'ready',
          status: 'ready',
        },
      },
    })

    fireEvent.click(screen.getByRole('button', { name: 'Скачать копию' }))

    expect(screen.getByText('Готовим архив...')).toBeVisible()
    expect(screen.getByRole('progressbar')).toBeInTheDocument()

    resolveDownload?.({
      fileName: 'planner-backup.json',
      text: '{"format":"planner.user-backup"}',
    })

    await waitFor(() => {
      expect(mocks.saveUserBackupFile).toHaveBeenCalledWith({
        fileName: 'planner-backup.json',
        text: '{"format":"planner.user-backup"}',
      })
    })
    expect(
      await screen.findByText(
        'Резервная копия сохранена: Загрузки/Chaotika/planner-backup.json.',
      ),
    ).toBeVisible()
  })

  it('uses a broad file picker filter for mobile backup archive selection', () => {
    renderMorePage({
      auth: {
        accessToken: 'access-token',
        canUseProtectedApi: true,
      },
    })

    expect(screen.getByLabelText('Файл резервной копии')).toHaveAttribute(
      'accept',
      expect.stringContaining('*/*'),
    )

    fireEvent.click(screen.getByRole('button', { name: 'Проверить файл' }))

    expect(screen.getByText(/Открылся выбор файла/)).toBeVisible()
  })

  it('clears workspace-local state before and after restoring a checked archive', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const file = {
      name: 'backup.json',
      size: 32,
      stream: undefined,
      text: vi.fn(() => Promise.resolve('{"format":"planner.user-backup"}')),
    } as unknown as File

    const { queryClient } = renderMorePage({
      auth: {
        accessToken: 'access-token',
        canUseProtectedApi: true,
      },
      planner: {
        readiness: {
          canReadCachedData: true,
          canRenderAppContent: true,
          canUseProtectedApi: true,
          canWriteProtectedData: true,
          reason: 'ready',
          status: 'ready',
        },
      },
    })

    fireEvent.change(screen.getByLabelText('Файл резервной копии'), {
      target: { files: [file] },
    })

    fireEvent.click(
      await screen.findByRole('button', { name: 'Восстановить данные' }),
    )

    await waitFor(() => {
      expect(
        mocks.prepareWorkspaceForUserBackupRestore,
      ).toHaveBeenNthCalledWith(1, 'personal-workspace', queryClient)
      expect(mocks.restoreUserBackupImport).toHaveBeenCalledWith(
        expect.objectContaining({
          accessToken: 'access-token',
          workspaceId: 'personal-workspace',
        }),
      )
      expect(
        mocks.prepareWorkspaceForUserBackupRestore,
      ).toHaveBeenNthCalledWith(
        2,
        'personal-workspace',
        queryClient,
        'after-restore',
      )
    })
    expect(
      mocks.prepareWorkspaceForUserBackupRestore.mock.invocationCallOrder[0],
    ).toBeLessThan(mocks.restoreUserBackupImport.mock.invocationCallOrder[0]!)
    expect(
      mocks.restoreUserBackupImport.mock.invocationCallOrder[0],
    ).toBeLessThan(
      mocks.prepareWorkspaceForUserBackupRestore.mock.invocationCallOrder[1]!,
    )
    expect(
      mocks.prepareWorkspaceForUserBackupRestore.mock.invocationCallOrder[1],
    ).toBeLessThan(
      mocks.reloadAfterUserBackupRestore.mock.invocationCallOrder[0]!,
    )
    expect(mocks.reloadAfterUserBackupRestore).toHaveBeenCalledWith(
      'Восстановление завершено: изменено 5, сохранено без изменений 3, пропущено 0.',
    )

    confirm.mockRestore()
  })

  it('does not start restore or reload when safe local cleanup is incomplete', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const cleanupMessage =
      'Не удалось завершить безопасную очистку локальных данных. Восстановление не начато. Закройте другие вкладки приложения, проверьте доступ браузера к хранилищу и повторите.'
    mocks.prepareWorkspaceForUserBackupRestore.mockRejectedValueOnce(
      new Error(cleanupMessage),
    )
    const file = {
      name: 'backup.json',
      size: 32,
      stream: undefined,
      text: vi.fn(() => Promise.resolve('{"format":"planner.user-backup"}')),
    } as unknown as File

    renderMorePage({
      auth: {
        accessToken: 'access-token',
        canUseProtectedApi: true,
      },
    })

    fireEvent.change(screen.getByLabelText('Файл резервной копии'), {
      target: { files: [file] },
    })
    fireEvent.click(
      await screen.findByRole('button', { name: 'Восстановить данные' }),
    )

    expect(await screen.findByText(cleanupMessage)).toBeVisible()
    expect(mocks.restoreUserBackupImport).not.toHaveBeenCalled()
    expect(mocks.reloadAfterUserBackupRestore).not.toHaveBeenCalled()

    confirm.mockRestore()
  })

  it('does not reload when the post-restore local cleanup is incomplete', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const cleanupMessage =
      'Данные на сервере восстановлены, но безопасно обновить локальные данные не удалось. Закройте другие вкладки приложения, проверьте доступ браузера к хранилищу и повторите восстановление.'
    mocks.prepareWorkspaceForUserBackupRestore
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error(cleanupMessage))
    const file = {
      name: 'backup.json',
      size: 32,
      stream: undefined,
      text: vi.fn(() => Promise.resolve('{"format":"planner.user-backup"}')),
    } as unknown as File

    renderMorePage({
      auth: {
        accessToken: 'access-token',
        canUseProtectedApi: true,
      },
    })

    fireEvent.change(screen.getByLabelText('Файл резервной копии'), {
      target: { files: [file] },
    })
    fireEvent.click(
      await screen.findByRole('button', { name: 'Восстановить данные' }),
    )

    expect(await screen.findByText(cleanupMessage)).toBeVisible()
    expect(mocks.restoreUserBackupImport).toHaveBeenCalledTimes(1)
    expect(mocks.prepareWorkspaceForUserBackupRestore).toHaveBeenCalledTimes(2)
    expect(mocks.reloadAfterUserBackupRestore).not.toHaveBeenCalled()

    fireEvent.click(
      await screen.findByRole('button', { name: 'Восстановить данные' }),
    )

    await waitFor(() => {
      expect(mocks.reloadAfterUserBackupRestore).toHaveBeenCalledTimes(1)
    })
    expect(mocks.restoreUserBackupImport).toHaveBeenCalledTimes(1)
    expect(mocks.prepareWorkspaceForUserBackupRestore).toHaveBeenCalledTimes(3)
    expect(mocks.prepareWorkspaceForUserBackupRestore.mock.calls[2]).toEqual([
      'personal-workspace',
      expect.any(QueryClient),
      'after-restore',
    ])

    confirm.mockRestore()
  })
})
