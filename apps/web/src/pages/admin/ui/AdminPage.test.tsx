import type { AdminUserRecord } from '@planner/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { FeedbackError } from '@/features/feedback'

import { AdminPage } from './AdminPage'

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  reply: vi.fn(),
  users: [] as AdminUserRecord[],
  remove: vi.fn(),
  cancel: vi.fn(),
}))

vi.mock('@/features/feedback', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  feedbackApi: () => ({ list: mocks.list, reply: mocks.reply }),
}))

vi.mock('@/features/session', () => ({
  useSessionFeatureReadiness: () => ({
    session: { actorUserId: 'owner', appRole: 'owner' },
    apiConfig: {},
  }),
  usePlannerSession: () => ({
    data: { actorUserId: 'owner', appRole: 'owner' },
  }),
  useAdminUsers: () => ({
    data: { users: mocks.users, inactivityEmailsEnabled: true },
  }),
  useCancelInactivity: () => ({ mutateAsync: mocks.cancel }),
  useDeleteAdminUserAccount: () => ({
    mutateAsync: mocks.remove,
    reset: vi.fn(),
  }),
  useUpdateAdminUserRole: () => ({}),
  useUpdateWorkspaceSettings: () => ({}),
}))

vi.mock('@/features/emoji-library', () => ({
  useEmojiSets: () => ({}),
  useAddEmojiSetItems: () => ({}),
  useCreateEmojiSet: () => ({}),
  useDeleteEmojiSet: () => ({}),
  useDeleteEmojiSetItem: () => ({}),
}))

afterEach(() => {
  cleanup()
  sessionStorage.clear()
  vi.clearAllMocks()
})

it('показывает в первом фильтре будущих получателей и очередь без пояснения под фильтрами', () => {
  const user: AdminUserRecord = {
    id: 'later',
    displayName: 'Мария',
    email: 'later@example.test',
    appRole: 'user',
    lastSeenAt: null,
    taskCount: 0,
    updatedAt: '2026-10-01T10:00:00Z',
    inactivity: null,
  }
  const queued = {
    stage: 'queued',
    cycleId: null,
    firstSentOn: null,
    reminderSentOn: null,
    keepThrough: null,
    deliveryFailed: false,
  } as const
  mocks.users = [
    { ...user, firstNoticePreview: true },
    { ...user, id: 'due', displayName: 'Сергей', inactivity: queued },
    { ...user, id: 'recent', displayName: 'Павел' },
    {
      ...user,
      id: 'sent',
      displayName: 'Анна',
      inactivity: { ...queued, stage: 'waiting', firstSentOn: '2026-12-01' },
    },
  ]
  render(<AdminPage />)
  expect(screen.queryByText(/Рассылка включена/)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'К первому письму 2' }))
  expect(screen.getByText('Мария')).toBeVisible()
  expect(screen.getByText('Сергей')).toBeVisible()
  expect(screen.queryByText('Павел')).toBeNull()
  expect(screen.queryByText('Анна')).toBeNull()
  expect(screen.getByText('В очереди на первое письмо')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Ждём возвращения 1' }))
  expect(screen.getByText('Анна')).toBeVisible()
  expect(screen.queryByText('Мария')).toBeNull()
})

it.each(['queued', 'waiting', 'reminded', 'ready', 'cancelled'] as const)(
  'allows confirmed manual deletion at the %s stage without cancelling first',
  async (stage) => {
    const cycleId = '93e27745-d7ea-429f-9298-6cb045904dee'
    const user: AdminUserRecord = {
      id: 'member',
      displayName: 'Анна',
      email: 'anna@example.test',
      appRole: 'user',
      lastSeenAt: null,
      taskCount: 0,
      updatedAt: '2025-11-01T10:00:00Z',
      inactivity: {
        stage,
        cycleId: stage === 'queued' ? null : cycleId,
        firstSentOn: stage === 'queued' ? null : '2026-03-01',
        reminderSentOn:
          stage === 'ready' || stage === 'reminded' ? '2026-03-25' : null,
        keepThrough: stage === 'queued' ? null : '2026-04-01',
        deliveryFailed: false,
      },
    }
    mocks.users = [
      user,
      {
        ...user,
        id: 'other',
        displayName: 'Ольга',
        email: 'olga@example.test',
        inactivity: null,
      },
      {
        ...user,
        id: 'owner',
        appRole: 'owner',
        displayName: 'Владелец',
        email: 'owner@example.test',
        inactivity: null,
      },
    ]
    render(<AdminPage />)
    expect(
      screen.queryByRole('button', { name: 'Удалить аккаунт Владелец' }),
    ).toBeNull()
    fireEvent.click(
      screen.getByRole('button', { name: 'Удалить аккаунт Анна' }),
    )
    const confirm = screen.getByRole('button', { name: 'Удалить навсегда' })
    expect(confirm).toBeDisabled()
    expect(mocks.remove).not.toHaveBeenCalled()
    fireEvent.change(
      screen.getByLabelText('Email для подтверждения удаления'),
      {
        target: { value: user.email },
      },
    )
    fireEvent.click(confirm)
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(mocks.remove).toHaveBeenCalledExactlyOnceWith(
      stage === 'ready' ? { userId: user.id, inactivityId: cycleId } : user.id,
    )
    expect(mocks.cancel).not.toHaveBeenCalled()
    fireEvent.click(
      screen.getByRole('button', { name: 'Удалить аккаунт Ольга' }),
    )
    expect(
      screen.getByLabelText('Email для подтверждения удаления'),
    ).toHaveValue('')
  },
)

function inbox(reply: string | null = null) {
  return {
    items: [
      {
        number: 17,
        category: 'error',
        message: 'Газ',
        author: 'Автор',
        createdAt: '2026-12-01T10:00:00Z',
        reply,
      },
    ],
    nextCursor: null,
    canReply: true,
  }
}

async function openReplyAfterReload() {
  mocks.users = []
  mocks.list.mockResolvedValue(inbox())
  cleanup()
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AdminPage />
    </QueryClientProvider>,
  )
  fireEvent.click(screen.getByRole('tab', { name: 'Обращения' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Ответить' }))
  return screen.getByRole('textbox', { name: 'Ответ на почту автора' })
}

it('не открывает второй редактор при возврате во время отправки', async () => {
  const field = await openReplyAfterReload()
  let finish!: () => void
  mocks.reply.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finish = resolve
    }),
  )
  fireEvent.change(field, { target: { value: 'Отправляем первый' } })
  fireEvent.click(screen.getByRole('button', { name: 'Отправить ответ' }))
  fireEvent.click(screen.getByRole('tab', { name: 'Пользователи' }))
  fireEvent.click(screen.getByRole('tab', { name: 'Обращения' }))
  await screen.findByText('Газ')
  expect(screen.queryByRole('button', { name: 'Ответить' })).toBeNull()
  expect(screen.getByText('Отправляем…')).toBeVisible()
  mocks.list.mockResolvedValue(inbox('Отправляем первый'))
  finish()
  await screen.findByText('Ответ отправлен')
  expect(mocks.reply).toHaveBeenCalledTimes(1)
  expect(await openReplyAfterReload()).toHaveValue('')
})

it('показывает отказ почты после смены раздела до ручной повторной отправки', async () => {
  const message = 'Проверим показания'
  fireEvent.change(await openReplyAfterReload(), { target: { value: message } })
  let decline!: () => void
  mocks.reply.mockReturnValueOnce(
    new Promise<void>((_, reject) => {
      decline = () =>
        reject(new FeedbackError('SMTP 451', 503, 'feedback_mail_failed'))
    }),
  )
  const send = () =>
    fireEvent.click(screen.getByRole('button', { name: 'Отправить ответ' }))
  send()
  fireEvent.click(screen.getByRole('tab', { name: 'Пользователи' }))
  fireEvent.click(screen.getByRole('tab', { name: 'Обращения' }))
  await screen.findByText('Отправляем…')
  decline()
  const warning = /Почтовый сервер не принял ответ/
  expect(await screen.findByRole('alert')).toHaveTextContent(warning)
  expect(screen.queryByRole('textbox')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Ответить' }))
  expect(screen.getByRole('textbox')).toHaveValue(message)
  expect(screen.getByRole('alert')).toHaveTextContent(warning)
  expect(mocks.reply).toHaveBeenCalledTimes(1)
  mocks.reply.mockResolvedValueOnce(undefined)
  send()
  await screen.findByText('Ответ отправлен')
  expect(screen.queryByText(warning)).toBeNull()
  expect(mocks.reply).toHaveBeenCalledTimes(2)
})

it('оставляет для копирования другой черновик при получении ответа с сервера', async () => {
  fireEvent.change(await openReplyAfterReload(), {
    target: { value: 'Моя редакция' },
  })
  mocks.list.mockResolvedValue(inbox('Другой ответ'))
  fireEvent.click(screen.getByRole('button', { name: 'Обновить' }))
  await screen.findByText('Ответ отправлен')
  expect(screen.getByLabelText('Неотправленный черновик')).toHaveValue(
    'Моя редакция',
  )
  expect(await openReplyAfterReload()).toHaveValue('Моя редакция')
})

it('сохраняет предупреждение о несохранённом ответе при смене раздела', async () => {
  const field = await openReplyAfterReload()
  fireEvent.change(field, { target: { value: 'Первая версия' } })
  const save = vi
    .spyOn(Storage.prototype, 'setItem')
    .mockImplementationOnce(() => {
      throw new DOMException('Нет места', 'QuotaExceededError')
    })
  try {
    fireEvent.change(field, { target: { value: 'Новая версия' } })
  } finally {
    save.mockRestore()
  }
  const warning = /Скопируйте текст перед перезагрузкой/
  expect(screen.getByRole('alert')).toHaveTextContent(warning)
  fireEvent.click(screen.getByRole('tab', { name: 'Пользователи' }))
  fireEvent.click(screen.getByRole('tab', { name: 'Обращения' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Ответить' }))
  const restored = screen.getByRole('textbox', {
    name: 'Ответ на почту автора',
  })
  expect(restored).toHaveValue('Новая версия')
  expect(screen.getByRole('alert')).toHaveTextContent(warning)
  fireEvent.change(restored, { target: { value: 'Исправлено' } })
  expect(screen.queryByText(warning)).toBeNull()
  expect(await openReplyAfterReload()).toHaveValue('Исправлено')
})

it('восстанавливает отказанный почтой ответ после перезагрузки и очищает после успешной отправки', async () => {
  const send = () =>
    fireEvent.click(screen.getByRole('button', { name: 'Отправить ответ' }))
  fireEvent.change(await openReplyAfterReload(), {
    target: { value: 'Проверим показания' },
  })
  mocks.reply.mockRejectedValueOnce(
    new FeedbackError('SMTP 451', 503, 'feedback_mail_failed'),
  )
  send()
  await screen.findByText(/Почтовый сервер не принял ответ/)
  expect(await openReplyAfterReload()).toHaveValue('Проверим показания')
  expect(mocks.reply).toHaveBeenCalledTimes(1)
  mocks.reply.mockResolvedValueOnce(undefined)
  send()
  await screen.findByText('Ответ отправлен')
  expect(await openReplyAfterReload()).toHaveValue('')
})

it('сохраняет ответ между разделами и требует подтверждения после обрыва SMTP', async () => {
  const entry = {
    number: 1,
    category: 'question',
    message: 'Когда придёт письмо?',
    author: 'Автор',
    createdAt: '2026-12-01T10:00:00Z',
    reply: null,
  }
  const page = { items: [entry], nextCursor: null, canReply: true }
  mocks.users = []
  mocks.list.mockResolvedValue(page)
  const client = new QueryClient()
  render(
    <QueryClientProvider client={client}>
      <AdminPage />
    </QueryClientProvider>,
  )
  const tab = (name: string) =>
    fireEvent.click(screen.getByRole('tab', { name }))
  const edit = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Ответить' }))
    return screen.getByRole('textbox', { name: 'Ответ на почту автора' })
  }
  tab('Обращения')
  fireEvent.change(await edit(), { target: { value: 'Скоро' } })
  tab('Пользователи')
  tab('Обращения')
  expect(await edit()).toHaveValue('Скоро')
  mocks.reply.mockRejectedValueOnce(
    new FeedbackError('SMTP 451', 503, 'feedback_mail_failed'),
  )
  fireEvent.click(screen.getByRole('button', { name: 'Отправить ответ' }))
  expect(
    await screen.findByText(
      'Почтовый сервер не принял ответ. Попробуйте ещё раз.',
    ),
  ).toBeVisible()
  expect(
    screen.getByRole('textbox', { name: 'Ответ на почту автора' }),
  ).toHaveValue('Скоро')
  expect(screen.queryByText('Письмо могло дойти')).toBeNull()
  const attemptId = '01922222-2222-7222-8222-222222222222'
  mocks.reply.mockRejectedValueOnce(new Error('SMTP'))
  mocks.list.mockResolvedValue({
    ...page,
    items: [
      { ...entry, delivery: { attemptId, status: 'uncertain', text: 'Скоро' } },
    ],
  })
  fireEvent.click(screen.getByRole('button', { name: 'Отправить ответ' }))
  expect(await screen.findByText('Письмо могло дойти')).toBeVisible()
  const resend = screen.getByRole('button', { name: 'Отправить повторно' })
  expect(resend).toBeDisabled()
  expect(mocks.reply).toHaveBeenCalledTimes(2)
  fireEvent.click(
    screen.getByRole('checkbox', { name: 'Всё равно отправить ещё раз' }),
  )
  expect(resend).toBeEnabled()
  const retryId = '01922222-2222-7222-8222-222222222223'
  mocks.reply.mockRejectedValueOnce(new Error('SMTP 451'))
  mocks.list.mockResolvedValue({
    ...page,
    items: [
      {
        ...entry,
        delivery: {
          attemptId: retryId,
          status: 'uncertain',
          text: 'Скоро',
          retryOutcome: 'rejected',
        },
      },
    ],
  })
  fireEvent.click(resend)
  expect(await screen.findByText(/Повторное письмо не принято/)).toBeVisible()
  expect(mocks.reply).toHaveBeenLastCalledWith(1, 'Скоро', attemptId)
  expect(screen.getByText(/Предыдущее письмо могло дойти/)).toBeVisible()
  expect(resend).toBeDisabled()
  const check = screen.getByRole('checkbox', {
    name: 'Всё равно отправить ещё раз',
  })
  expect(check).not.toBeChecked()
  fireEvent.click(check)
  mocks.list.mockResolvedValue({
    ...page,
    items: [{ ...entry, reply: 'Скоро' }],
  })
  fireEvent.click(resend)
  expect(await screen.findByText('Ответ отправлен')).toBeVisible()
  expect(mocks.reply).toHaveBeenLastCalledWith(1, 'Скоро', retryId)
})
