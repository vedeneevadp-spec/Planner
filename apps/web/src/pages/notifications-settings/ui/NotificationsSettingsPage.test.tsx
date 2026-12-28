import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { NotificationsSettingsPage } from './NotificationsSettingsPage'

type NativePermissionStatus =
  'denied' | 'granted' | 'prompt' | 'prompt-with-rationale' | 'unavailable'

interface TestNotificationInput {
  body: string
  data: Record<string, string>
  title: string
}

interface TestNotificationResponse {
  deliveredCount: number
  failedCount: number
  invalidTokenCount: number
}

interface TestPushNotificationsApiClient {
  sendTestNotification: (
    input: TestNotificationInput,
  ) => Promise<TestNotificationResponse>
}

const mocks = vi.hoisted(() => ({
  browserOffline: false,
  createPushNotificationsApiClient:
    vi.fn<(config: unknown) => TestPushNotificationsApiClient>(),
  getNativePushPermissionStatus: vi.fn<() => Promise<NativePermissionStatus>>(),
  isAndroidPushNotificationsRuntime: vi.fn<() => boolean>(),
  mutateAsync: vi.fn<(input: Record<string, boolean>) => Promise<void>>(),
  openAndroidSystemAppSettings: vi.fn<() => Promise<void>>(),
  refetchSession: vi.fn<() => Promise<void>>(),
  requestNativePushPermission: vi.fn<() => Promise<NativePermissionStatus>>(),
  sendTestNotification:
    vi.fn<
      (input: TestNotificationInput) => Promise<TestNotificationResponse>
    >(),
  session: undefined as
    | undefined
    | {
        actorUserId: string
        userPreferences: {
          sharedTaskAssignedNotificationsEnabled?: boolean
          sharedTaskCreatedNotificationsEnabled?: boolean
          sharedTaskReadyForReviewNotificationsEnabled?: boolean
        }
      },
  sessionPending: false,
  updatePending: false,
  readiness: {
    canWriteProtectedData: true,
  },
  apiConfig: {
    actorUserId: 'user-1',
    apiBaseUrl: 'https://api.chaotika.test',
    clientTimeZone: 'Asia/Novosibirsk',
    workspaceId: 'workspace-1',
  },
}))

vi.mock('@/features/session', () => ({
  createPushNotificationsApiClient: (config: unknown) =>
    mocks.createPushNotificationsApiClient(config),
  usePlannerSession: () => ({
    data: mocks.session,
    isPending: mocks.sessionPending,
    refetch: mocks.refetchSession,
  }),
  useSessionFeatureReadiness: () => ({
    apiConfig: mocks.apiConfig,
    readiness: mocks.readiness,
  }),
  useUpdateUserPreferences: () => ({
    isPending: mocks.updatePending,
    mutateAsync: mocks.mutateAsync,
  }),
}))

vi.mock('@/features/session/native-push', () => ({
  getNativePushPermissionStatus: () => mocks.getNativePushPermissionStatus(),
  requestNativePushPermission: () => mocks.requestNativePushPermission(),
}))

vi.mock('@/shared/lib/native-app-settings', () => ({
  openAndroidSystemAppSettings: () => mocks.openAndroidSystemAppSettings(),
}))

vi.mock('@/shared/lib/native-runtime', () => ({
  isAndroidNativeRuntime: () => mocks.isAndroidPushNotificationsRuntime(),
}))

vi.mock('@/shared/lib/offline-sync', () => ({
  useBrowserOffline: () => mocks.browserOffline,
}))

function renderSettings(client = new QueryClient()) {
  return render(<NotificationsSettingsPage />, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  })
}

describe('NotificationsSettingsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.browserOffline = false
    mocks.isAndroidPushNotificationsRuntime.mockReturnValue(false)
    mocks.getNativePushPermissionStatus.mockResolvedValue('unavailable')
    mocks.requestNativePushPermission.mockResolvedValue('granted')
    mocks.openAndroidSystemAppSettings.mockResolvedValue(undefined)
    mocks.mutateAsync.mockResolvedValue(undefined)
    mocks.refetchSession.mockResolvedValue(undefined)
    mocks.sendTestNotification.mockResolvedValue({
      deliveredCount: 1,
      failedCount: 0,
      invalidTokenCount: 0,
    })
    mocks.createPushNotificationsApiClient.mockReturnValue({
      sendTestNotification: mocks.sendTestNotification,
    })
    mocks.session = {
      actorUserId: 'user-1',
      userPreferences: {},
    }
    mocks.sessionPending = false
    mocks.updatePending = false
    mocks.readiness = {
      canWriteProtectedData: true,
    }
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('enables all three account preferences by default and saves each toggle', async () => {
    renderSettings()

    const switches = [
      screen.getByRole('switch', {
        name: 'Новые задачи в общих пространствах',
      }),
      screen.getByRole('switch', { name: 'Задачи, назначенные мне' }),
      screen.getByRole('switch', { name: 'Задачи, готовые к проверке' }),
    ]

    for (const control of switches) {
      expect(control).toHaveAttribute('aria-checked', 'true')
      fireEvent.click(control)
    }

    await waitFor(() => {
      expect(mocks.mutateAsync).toHaveBeenCalledTimes(3)
    })
    expect(mocks.mutateAsync).toHaveBeenNthCalledWith(1, {
      sharedTaskCreatedNotificationsEnabled: false,
    })
    expect(mocks.mutateAsync).toHaveBeenNthCalledWith(2, {
      sharedTaskAssignedNotificationsEnabled: false,
    })
    expect(mocks.mutateAsync).toHaveBeenNthCalledWith(3, {
      sharedTaskReadyForReviewNotificationsEnabled: false,
    })
  })

  it('accepts a second switch immediately and saves it even if the first request fails', async () => {
    let rejectFirst!: (error: Error) => void
    mocks.mutateAsync.mockReturnValueOnce(
      new Promise<void>((_, reject) => {
        rejectFirst = reject
      }),
    )
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { rerender } = renderSettings()
    const created = screen.getByRole('switch', {
      name: 'Новые задачи в общих пространствах',
    })
    const assigned = screen.getByRole('switch', {
      name: 'Задачи, назначенные мне',
    })
    const review = screen.getByRole('switch', {
      name: 'Задачи, готовые к проверке',
    })

    fireEvent.click(created)
    await waitFor(() => expect(mocks.mutateAsync).toHaveBeenCalledOnce())
    mocks.updatePending = true
    rerender(<NotificationsSettingsPage />)
    expect(created).toBeDisabled()
    expect(assigned).toBeEnabled()
    fireEvent.click(assigned)
    await waitFor(() =>
      expect(assigned).toHaveAttribute('aria-checked', 'false'),
    )
    expect(review).toBeEnabled()
    expect(mocks.mutateAsync).toHaveBeenCalledOnce()

    rejectFirst(new Error('Save failed'))
    expect(
      await screen.findByText(/Не удалось сохранить настройку/),
    ).toBeVisible()
    expect(created).toHaveAttribute('aria-checked', 'true')
    expect(mocks.mutateAsync).toHaveBeenNthCalledWith(2, {
      sharedTaskAssignedNotificationsEnabled: false,
    })
  })

  it('keeps pending switches and the order of writes when returning to settings', async () => {
    const client = new QueryClient()
    let finishFirst!: () => void
    let finishSecond!: () => void
    mocks.mutateAsync
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishFirst = resolve
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishSecond = resolve
          }),
      )
    const page = renderSettings(client)
    for (const control of screen.getAllByRole('switch')) {
      fireEvent.click(control)
    }
    await waitFor(() => expect(mocks.mutateAsync).toHaveBeenCalledOnce())
    page.unmount()

    renderSettings(client)
    for (const control of screen.getAllByRole('switch')) {
      expect(control).toHaveAttribute('aria-checked', 'false')
      expect(control).toBeDisabled()
    }

    mocks.session = {
      actorUserId: 'user-1',
      userPreferences: { sharedTaskCreatedNotificationsEnabled: false },
    }
    finishFirst()
    const created = screen.getByRole('switch', {
      name: 'Новые задачи в общих пространствах',
    })
    await waitFor(() => expect(created).toBeEnabled())
    fireEvent.click(created)
    await waitFor(() => expect(created).toHaveAttribute('aria-checked', 'true'))
    expect(mocks.mutateAsync).toHaveBeenCalledTimes(2)
    finishSecond()
    await waitFor(() => expect(mocks.mutateAsync).toHaveBeenCalledTimes(4))
    expect(mocks.mutateAsync.mock.calls.map(([patch]) => patch)).toEqual([
      { sharedTaskCreatedNotificationsEnabled: false },
      { sharedTaskAssignedNotificationsEnabled: false },
      { sharedTaskReadyForReviewNotificationsEnabled: false },
      { sharedTaskCreatedNotificationsEnabled: true },
    ])
  })

  it('reports a failed write on the reopened page and isolates other accounts', async () => {
    const client = new QueryClient()
    let reject!: (error: Error) => void
    mocks.mutateAsync.mockReturnValueOnce(
      new Promise<void>((_, rejectSave) => {
        reject = rejectSave
      }),
    )
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { unmount } = renderSettings(client)
    const assigned = () =>
      screen.getByRole('switch', { name: 'Задачи, назначенные мне' })
    fireEvent.click(assigned())
    await waitFor(() => expect(mocks.mutateAsync).toHaveBeenCalledOnce())
    unmount()

    mocks.session = { actorUserId: 'user-2', userPreferences: {} }
    const other = renderSettings(client)
    expect(assigned()).toBeEnabled()
    expect(assigned()).toHaveAttribute('aria-checked', 'true')
    other.unmount()

    mocks.session = { actorUserId: 'user-1', userPreferences: {} }
    renderSettings(client)
    expect(assigned()).toBeDisabled()
    reject(new Error('Save failed'))
    expect(
      await screen.findByText(/Не удалось сохранить настройку/),
    ).toBeVisible()
    expect(assigned()).toBeEnabled()
    expect(assigned()).toHaveAttribute('aria-checked', 'true')
  })

  it('renders saved disabled preferences', () => {
    mocks.session = {
      actorUserId: 'user-1',
      userPreferences: {
        sharedTaskAssignedNotificationsEnabled: false,
        sharedTaskCreatedNotificationsEnabled: false,
        sharedTaskReadyForReviewNotificationsEnabled: false,
      },
    }

    renderSettings()

    for (const control of screen.getAllByRole('switch')) {
      expect(control).toHaveAttribute('aria-checked', 'false')
    }
  })

  it('keeps account switches read-only while offline', () => {
    mocks.browserOffline = true

    renderSettings()

    expect(screen.getByText('Нет подключения')).toBeVisible()
    for (const control of screen.getAllByRole('switch')) {
      expect(control).toBeDisabled()
    }
  })

  it('shows Android permission and sends a test push', async () => {
    mocks.isAndroidPushNotificationsRuntime.mockReturnValue(true)
    mocks.getNativePushPermissionStatus.mockResolvedValue('granted')

    renderSettings()

    const testButton = await screen.findByRole('button', {
      name: 'Отправить тестовое уведомление',
    })
    fireEvent.click(testButton)

    await waitFor(() => {
      expect(mocks.sendTestNotification).toHaveBeenCalledWith({
        body: 'Уведомления Chaotika работают.',
        data: {
          path: '/notifications/settings',
          type: 'test-notification',
        },
        title: 'Тестовое уведомление',
      })
    })
    expect(
      await screen.findByText('Тестовое уведомление отправлено.'),
    ).toBeVisible()
  })

  it('requests Android permission and registers push', async () => {
    mocks.isAndroidPushNotificationsRuntime.mockReturnValue(true)
    mocks.getNativePushPermissionStatus.mockResolvedValue('prompt')

    renderSettings()

    fireEvent.click(await screen.findByRole('button', { name: 'Разрешить' }))

    await waitFor(() => {
      expect(mocks.requestNativePushPermission).toHaveBeenCalledTimes(1)
    })
    expect(await screen.findByText(/Устройство регистрируется/)).toBeVisible()
  })

  it('explains that native delivery controls are Android-only on web', () => {
    renderSettings()

    expect(
      screen.getByText(/доступны в приложении Chaotika для Android/),
    ).toBeVisible()
    expect(
      screen.queryByRole('button', { name: 'Отправить тестовое уведомление' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Открыть настройки' }),
    ).not.toBeInTheDocument()
  })

  it('opens Android app settings when notifications are denied', async () => {
    mocks.isAndroidPushNotificationsRuntime.mockReturnValue(true)
    mocks.getNativePushPermissionStatus.mockResolvedValue('denied')

    renderSettings()
    fireEvent.click(
      await screen.findByRole('button', { name: 'Открыть настройки' }),
    )

    await waitFor(() => {
      expect(mocks.openAndroidSystemAppSettings).toHaveBeenCalledOnce()
    })
  })

  it('reports system settings errors and allows another attempt', async () => {
    mocks.isAndroidPushNotificationsRuntime.mockReturnValue(true)
    mocks.getNativePushPermissionStatus.mockResolvedValue('denied')
    mocks.openAndroidSystemAppSettings.mockRejectedValueOnce(
      new Error('Unavailable'),
    )
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    renderSettings()
    const button = await screen.findByRole('button', {
      name: 'Открыть настройки',
    })
    fireEvent.click(button)

    expect(
      await screen.findByText('Не удалось выполнить действие'),
    ).toBeVisible()
    expect(button).toBeEnabled()
    fireEvent.click(button)
    await waitFor(() => {
      expect(mocks.openAndroidSystemAppSettings).toHaveBeenCalledTimes(2)
    })
  })
})
