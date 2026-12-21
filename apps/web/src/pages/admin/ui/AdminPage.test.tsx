import type { AdminUserRecord } from '@planner/contracts'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { AdminPage } from './AdminPage'

const mocks = vi.hoisted(() => ({
  users: [] as AdminUserRecord[],
  remove: vi.fn(),
  cancel: vi.fn(),
}))

vi.mock('@/features/session', () => ({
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
  vi.clearAllMocks()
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
