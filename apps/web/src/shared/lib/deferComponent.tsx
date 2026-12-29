import { type ComponentType, useEffect, useState } from 'react'

// Show the component as soon as its chunk arrives, without Suspense's
// fallback delay. Only the code is shared across openings, never the props.
export function deferComponent<Props extends object>(
  load: () => Promise<ComponentType<Props>>,
  Fallback: ComponentType<Props>,
) {
  type Ready = { Component: ComponentType<Props> }
  let ready: Ready | null = null
  let pending: Promise<Ready> | null = null

  function loadOnce() {
    pending ??= load().then((Component) => {
      ready = { Component }
      return ready
    })
    return pending
  }

  return function DeferredComponent(props: Props) {
    const [state, setState] = useState<Ready | { error: unknown } | null>(
      () => ready,
    )

    useEffect(() => {
      if (state) return
      let active = true
      void loadOnce().then(
        (result) => {
          if (active) setState(result)
        },
        (error: unknown) => {
          if (active) setState({ error })
        },
      )
      return () => {
        active = false
      }
    }, [state])

    if (!state) return <Fallback {...props} />
    if ('error' in state) throw state.error
    return <state.Component {...props} />
  }
}
