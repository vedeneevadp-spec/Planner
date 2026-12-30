import { useLayoutEffect, useRef } from 'react'

import type { Sphere } from '@/entities/sphere'
import type { Task } from '@/entities/task'

interface CardSize {
  viewport: number
  returnWidth?: number
  width: number
  height: number
  layout: `${'portrait' | 'landscape'}${'' | '-narrow'}`
  sphereName: string | undefined
}

// Switching layouts can remount the section. Only reuse measurements for
// the same immutable task and layout, never an estimate for a different title.
function layoutCache() {
  return {
    sizes: new WeakMap<Task, CardSize>(),
    offscreen: new WeakSet<Task>(),
  }
}
const measurements = { card: layoutCache(), compact: layoutCache() }

export function useTaskCardSizes(
  tasks: Task[],
  variant: 'card' | 'compact',
  collapsed: boolean,
  sphereForTask?: (task: Task) => Sphere | undefined,
) {
  const stack = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const root = stack.current
    if (
      !root ||
      collapsed ||
      typeof ResizeObserver === 'undefined' ||
      typeof IntersectionObserver === 'undefined'
    ) {
      return
    }

    const { sizes, offscreen } = measurements[variant]
    const portrait = window.matchMedia?.('(orientation: portrait)')
    const narrow = window.matchMedia?.('(max-width: 560px)')
    const cards = new Map<HTMLElement, Task>()
    // Reading innerWidth during mount would force layout of the entire list
    // before reserve() can restore offscreen heights.
    let stackViewport: number | undefined
    let returnWidth: number | undefined
    function reserve(card: HTMLElement, task: Task) {
      const size = sizes.get(task)
      if (size && offscreen.has(task)) {
        card.style.containIntrinsicBlockSize = `${size.height}px`
        if (card.dataset.measured !== size.layout) {
          card.dataset.measured = size.layout
        }
        card.toggleAttribute(
          'data-rotation-stable',
          size.returnWidth !== undefined && size.returnWidth === returnWidth,
        )
      } else if (card.hasAttribute('data-measured')) {
        card.removeAttribute('data-measured')
        card.removeAttribute('data-rotation-stable')
        card.style.removeProperty('contain-intrinsic-block-size')
      }
    }
    // Paint containment rounds text positions differently in Chromium.
    // Restore normal painting before a card comes into view.
    const visibility = new IntersectionObserver(
      (entries) => {
        for (const { target, isIntersecting } of entries) {
          if (!(target instanceof HTMLElement)) continue
          const task = cards.get(target)
          if (!task) continue
          if (isIntersecting) offscreen.delete(task)
          else offscreen.add(task)
          reserve(target, task)
        }
      },
      { rootMargin: '100% 0px', scrollMargin: '100% 0px' },
    )
    // Apply styles outside ResizeObserver delivery to avoid a resize loop.
    const pending = new Map<HTMLElement, CardSize>()
    let frame: number | undefined
    const observer = new ResizeObserver((entries) => {
      const viewport = window.innerWidth
      const orientation = portrait?.matches ? 'portrait' : 'landscape'
      const layout: CardSize['layout'] = narrow?.matches
        ? `${orientation}-narrow`
        : orientation
      for (const {
        target,
        contentRect: { width, height },
      } of entries) {
        if (!(target instanceof HTMLElement)) continue
        const task = cards.get(target)
        if (!task) continue
        pending.set(target, {
          viewport,
          width,
          height,
          layout,
          sphereName: sphereForTask?.(task)?.name,
        })
      }
      frame ??= requestAnimationFrame(() => {
        frame = undefined
        for (const [card, size] of pending) {
          const task = cards.get(card)
          if (!task || !size.height) continue
          stackViewport ??= size.viewport
          if (stackViewport !== size.viewport) {
            returnWidth = stackViewport
            stackViewport = size.viewport
            root.style.setProperty('--task-return-width', `${returnWidth}px`)
          }
          const previous = sizes.get(task)
          // A layout change disables the previous CSS reservation before
          // measurement. Resizing within a layout still needs a second pass.
          const changedLayout =
            previous &&
            previous.viewport !== size.viewport &&
            previous.layout !== size.layout
          if (previous && previous.width !== size.width && !changedLayout) {
            // Reflow wrapped text at its new width before measuring it again.
            sizes.delete(task)
            reserve(card, task)
            observer.unobserve(card)
            observer.observe(card)
          } else if (
            previous?.height !== size.height ||
            previous.layout !== size.layout ||
            previous.viewport !== size.viewport
          ) {
            if (changedLayout && previous.height === size.height) {
              size.returnWidth = previous.viewport
            }
            sizes.set(task, size)
            reserve(card, task)
          }
        }
        pending.clear()
      })
    })

    // Extra section items follow the task cards and keep their own layout.
    tasks.forEach((task, index) => {
      const card = root.children[index]
      if (!(card instanceof HTMLElement)) return
      cards.set(card, task)
      // A late sphere adds an icon even when its name matches task.project.
      // Release the old height before observing the offscreen card again.
      if (sizes.get(task)?.sphereName !== sphereForTask?.(task)?.name) {
        sizes.delete(task)
      }
      reserve(card, task)
      observer.observe(card)
      visibility.observe(card)
    })

    return () => {
      root.style.removeProperty('--task-return-width')
      observer.disconnect()
      visibility.disconnect()
      cards.clear()
      if (frame !== undefined) cancelAnimationFrame(frame)
    }
  }, [collapsed, sphereForTask, tasks, variant])
  return stack
}
