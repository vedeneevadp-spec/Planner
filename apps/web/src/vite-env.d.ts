/// <reference types="vite/client" />

declare const __PLANNER_VERSION__: string

declare module '*.module.css' {
  const classes: Record<string, string>
  export default classes
}

declare module 'lottie-web/build/player/lottie_light_canvas' {
  import type { LottiePlayer } from 'lottie-web'

  const Lottie: LottiePlayer
  export default Lottie
}
