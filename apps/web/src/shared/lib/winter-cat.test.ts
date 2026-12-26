import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { getTodayDate } from '@/shared/time/time.service'

import { useWinterGreeting } from './winter-cat'

function useGreeting(timeZone: string) {
  return useWinterGreeting(getTodayDate(timeZone), timeZone, true)
}

describe('новогодний отсчёт до полуночи в часовом поясе пользователя', () => {
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it.each([
    ['2026-11-30', null],
    ['2026-12-01', 'До Нового года 31 день'],
    ['2026-12-21T21:56:00Z', 'До Нового года 10 дней 2 часа'],
    ['2026-12-21T23:59:59Z', 'До Нового года 10 дней'],
    ['2026-12-30', 'До Нового года 2 дня'],
    ['2026-12-31', 'До Нового года 1 день'],
    ['2026-12-31T02:37:00Z', 'До Нового года 21 час 23 минуты'],
    ['2026-12-31T23:59:30Z', 'До Нового года меньше минуты'],
    ['2027-01-01', 'С Новым годом!'],
    ['2027-01-10', 'С Новым годом!'],
    ['2027-01-11', null],
    ['2028-02-29', null],
    ['2028-12-31', 'До Нового года 1 день'],
  ])('%s', (instant, label) => {
    vi.useFakeTimers()
    vi.setSystemTime(instant)
    const { result } = renderHook(() => useGreeting('UTC'))
    expect(result.current).toBe(label)
  })

  it('пересчитывает один и тот же момент при смене часового пояса', () => {
    vi.useFakeTimers()
    vi.setSystemTime('2026-12-31T17:00:00Z')
    const { result, rerender } = renderHook(useGreeting, {
      initialProps: 'Europe/Moscow',
    })
    expect(result.current).toBe('До Нового года 4 часа')
    rerender('Asia/Kathmandu')
    expect(result.current).toBe('До Нового года 1 час 15 минут')
    rerender('Asia/Novosibirsk')
    expect(result.current).toBe('С Новым годом!')
  })

  it('обновляется после сна и встречает Новый год без перезагрузки', () => {
    vi.useFakeTimers()
    vi.setSystemTime('2026-12-21T14:56:00Z')
    const { result, unmount } = renderHook(() =>
      useGreeting('Asia/Novosibirsk'),
    )
    expect(result.current).toBe('До Нового года 10 дней 2 часа')
    act(() => {
      vi.advanceTimersByTime(4 * 60_000 + 1)
    })
    expect(result.current).toBe('До Нового года 10 дней 1 час')
    vi.setSystemTime('2026-12-31T16:59:59Z')
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(result.current).toBe('До Нового года меньше минуты')
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(result.current).toBe('С Новым годом!')
    unmount()
    expect(vi.getTimerCount()).toBe(0)
  })
})
