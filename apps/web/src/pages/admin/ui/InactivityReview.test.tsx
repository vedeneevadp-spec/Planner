import type { AdminUserRecord } from '@planner/contracts'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { InactivityFilters, InactivityReview } from './InactivityReview'

const notice = {
  cycleId: '4bf84545-c95a-4522-a6f1-e0f2ecc21b45',
  firstSentOn: '2026-03-01',
  reminderSentOn: '2026-03-25',
  keepThrough: '2026-04-01',
  deliveryFailed: false,
}

function row(
  stage: NonNullable<AdminUserRecord['inactivity']>['stage'],
): AdminUserRecord {
  return {
    id: stage,
    appRole: 'user',
    displayName: 'Имя',
    email: stage + '@example.test',
    lastSeenAt: null,
    taskCount: 0,
    updatedAt: '2025-11-01T10:00:00Z',
    inactivity: { ...notice, stage },
  }
}

afterEach(cleanup)

it('shows separate recipient and review counts even when sending is off', () => {
  const select = vi.fn()
  render(
    <InactivityFilters
      users={[
        row('queued'),
        row('waiting'),
        row('reminded'),
        row('ready'),
        row('cancelled'),
      ]}
      enabled={false}
      selected="all"
      onSelect={select}
    />,
  )
  expect(screen.getByText(/Рассылка выключена/)).toBeVisible()
  expect(
    screen.getByRole('button', { name: 'К первому письму 1' }),
  ).toBeVisible()
  expect(
    screen.getByRole('button', { name: 'Ждём возвращения 2' }),
  ).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'На удаление 1' }))
  expect(select).toHaveBeenCalledWith('ready')
})

it('only marks the final stage and lets the owner keep the account', () => {
  const props = { name: 'Анна', disabled: false, onCancel: vi.fn() }
  const { rerender } = render(
    <InactivityReview {...props} state={{ ...notice, stage: 'reminded' }} />,
  )
  expect(screen.queryByText('На удаление')).toBeNull()
  expect(screen.getByText(/Первое письмо — 1 мар/)).toBeVisible()
  expect(screen.getByText(/Напоминание — 25 мар/)).toBeVisible()
  rerender(
    <InactivityReview {...props} state={{ ...notice, stage: 'ready' }} />,
  )
  expect(screen.getByText('На удаление')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: /Оставить аккаунт Анна/ }))
  expect(props.onCancel).toHaveBeenCalledTimes(1)
  rerender(
    <InactivityReview {...props} state={{ ...notice, stage: 'cancelled' }} />,
  )
  expect(screen.queryByText('На удаление')).toBeNull()
  expect(screen.queryByRole('button')).toBeNull()
})
