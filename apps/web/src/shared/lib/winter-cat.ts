import { useState } from 'react'

import { getDateDistance } from '@/shared/time/time.service'

const days = new Intl.PluralRules('ru')
const storageKey = 'chaotika.winter-cat.v1'

export function getWinterGreeting(today: string): string | null {
  const monthDay = today.slice(5)
  if (monthDay <= '01-10') return 'С Новым годом!'
  if (monthDay < '12-01') return null

  const remaining = getDateDistance(
    today,
    `${Number(today.slice(0, 4)) + 1}-01-01`,
  )
  const unit = days.select(remaining)
  const label = unit === 'one' ? 'день' : unit === 'few' ? 'дня' : 'дней'
  return `До Нового года ${remaining} ${label}`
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
