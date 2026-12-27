import { useCallback, useEffect } from 'react'

import { useBrowserOffline } from '@/shared/lib/offline-sync'

const loadConfetti = () => import('canvas-confetti')

export function useTaskCompletionConfetti(enabled: boolean) {
  const offline = useBrowserOffline()
  useEffect(() => {
    if (
      !enabled ||
      offline ||
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    )
      return
    // Cache the optional animation while online, before the first completion.
    void loadConfetti().catch(() => undefined)
  }, [enabled, offline])

  return useCallback(() => {
    void loadConfetti()
      .then(({ default: confetti }) => {
        void confetti({
          angle: 60,
          disableForReducedMotion: true,
          drift: 0.1,
          gravity: 1,
          origin: { x: 0.15, y: 0.72 },
          particleCount: 70,
          scalar: 0.95,
          spread: 68,
          startVelocity: 42,
          ticks: 220,
          zIndex: 2400,
        })

        void confetti({
          angle: 120,
          disableForReducedMotion: true,
          drift: -0.1,
          gravity: 1,
          origin: { x: 0.85, y: 0.72 },
          particleCount: 70,
          scalar: 0.95,
          spread: 68,
          startVelocity: 42,
          ticks: 220,
          zIndex: 2400,
        })
      })
      .catch(() => undefined)
  }, [])
}
