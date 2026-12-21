import { useEffect, useMemo, useReducer, useState } from 'react'

import {
  getCurrentInstantMs,
  getStartOfDayMs,
} from '@/shared/time/time.service'

const minuteMs = 60_000
const hourMs = 60 * minuteMs
const dayMs = 24 * hourMs
const days = unitFormatter('day')
const hours = unitFormatter('hour')
const minutes = unitFormatter('minute')
const storageKey = 'chaotika.winter-cat.v1'

function unitFormatter(unit: string) {
  return new Intl.NumberFormat('ru', {
    style: 'unit',
    unit,
    unitDisplay: 'long',
  })
}

export function isWinterSeason(today: string): boolean {
  const monthDay = today.slice(5)
  return monthDay <= '01-10' || monthDay >= '12-01'
}

function formatCountdown(remainingMs: number): string {
  const dayCount = Math.floor(remainingMs / dayMs)
  const hourCount = Math.floor((remainingMs % dayMs) / hourMs)
  const minuteCount = Math.floor((remainingMs % hourMs) / minuteMs)
  const parts = []
  if (dayCount) parts.push(days.format(dayCount))
  if (hourCount) parts.push(hours.format(hourCount))
  if (!dayCount && minuteCount) parts.push(minutes.format(minuteCount))
  return `До Нового года ${parts.join(' ') || 'меньше минуты'}`
}

export function useWinterGreeting(
  today: string,
  timeZone: string,
  enabled: boolean,
) {
  const [tick, refresh] = useReducer((value: number) => value + 1, 0)
  const newYear =
    enabled && today.slice(5, 7) === '12'
      ? `${Number(today.slice(0, 4)) + 1}-01-01`
      : null
  const newYearMs = useMemo(
    () => (newYear ? getStartOfDayMs(newYear, timeZone) : null),
    [newYear, timeZone],
  )
  const now = getCurrentInstantMs()
  const left = newYearMs === null ? 0 : newYearMs - now
  // Полный час или минута перестаёт входить в остаток сразу после границы.
  const unit = left >= dayMs ? hourMs : minuteMs
  const nextChange = left > 0 ? now + Math.min(left, (left % unit) + 1) : null

  useEffect(() => {
    if (nextChange === null) return
    const timer = window.setTimeout(
      update,
      Math.max(0, nextChange - getCurrentInstantMs()),
    )
    function update() {
      if (!document.hidden) refresh()
    }
    document.addEventListener('visibilitychange', update)
    window.addEventListener('focus', update)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', update)
      window.removeEventListener('focus', update)
    }
  }, [nextChange, tick])

  if (!enabled || !isWinterSeason(today)) return null
  return left > 0 ? formatCountdown(left) : 'С Новым годом!'
}

interface WinterCatSettings {
  visible: boolean
  animated: boolean
  purr: boolean
  sideLights: boolean
}

function readSettings(): WinterCatSettings {
  try {
    const saved = window.localStorage.getItem(storageKey)
    if (saved) {
      const settings: unknown = JSON.parse(saved)
      if (settings && typeof settings === 'object') {
        return {
          visible: !('visible' in settings && settings.visible === false),
          animated: !('animated' in settings && settings.animated === false),
          purr: !('purr' in settings && settings.purr === false),
          sideLights: !(
            'sideLights' in settings && settings.sideLights === false
          ),
        }
      }
    }
  } catch {
    // The local appearance preference is optional in private browsing.
  }
  return { visible: true, animated: true, purr: true, sideLights: true }
}

export function useWinterCatSettings() {
  const [settings, setSettings] = useState(readSettings)

  function toggle(key: keyof WinterCatSettings) {
    const next = { ...settings, [key]: !settings[key] }
    setSettings(next)
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(next))
    } catch {
      // Storage can be unavailable on this device.
    }
  }
  return { ...settings, toggle }
}
