import type { SelfCareTodayItem } from '@planner/contracts'
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import * as selfCare from '../lib/today-self-care'
import { SelfCareTodayTaskCard } from './SelfCareTodayTaskCard'

function createEntry(icon: string | null): SelfCareTodayItem {
  return {
    appointment: null,
    occurrence: null,
    scheduleRule: null,
    item: { icon, id: 'care-1', title: 'Йога' },
  } as unknown as SelfCareTodayItem
}

function renderCard(icon: string | null) {
  return render(
    <MemoryRouter>
      <SelfCareTodayTaskCard
        entry={createEntry(icon)}
        plannerTimeZone="Europe/Moscow"
        uploadedIcons={[]}
        variant="card"
      />
    </MemoryRouter>,
  )
}

describe('SelfCareTodayTaskCard', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('skips unrelated task updates but renders changes to the care item', () => {
    const format = vi.spyOn(selfCare, 'formatSelfCareTaskMeta')
    const entry = createEntry('🧘')
    const props = { plannerTimeZone: 'Europe/Moscow', uploadedIcons: [] }
    const card = (item: SelfCareTodayItem) => (
      <MemoryRouter>
        <SelfCareTodayTaskCard {...props} entry={item} variant="card" />
      </MemoryRouter>
    )
    const { rerender } = render(card(entry))
    format.mockClear()
    rerender(card(entry))
    expect(format).not.toHaveBeenCalled()

    rerender(card({ ...entry, item: { ...entry.item, title: 'Прогулка' } }))
    expect(
      screen.getByRole('link', { name: 'Открыть заботу: Прогулка' }),
    ).toBeVisible()
  })

  it.each([null, 'image:missing-asset', 'credit-card'])(
    'does not show a done-looking check mark for icon %s',
    (icon) => {
      renderCard(icon)

      const link = screen.getByRole('link', { name: 'Открыть заботу: Йога' })

      expect(link).not.toHaveTextContent('✓')
      expect(link.querySelector('svg')).toBeInTheDocument()
    },
  )

  it('keeps an emoji icon as is', () => {
    renderCard('🧘')

    expect(
      screen.getByRole('link', { name: 'Открыть заботу: Йога' }),
    ).toHaveTextContent('🧘')
  })
})
