import type { FeedbackInput } from '@planner/contracts'
type Screen = NonNullable<FeedbackInput['diagnostics']>['screen']

const screens: Record<string, Screen> = {
  today: 'Сегодня',
  calendar: 'Календарь',
  shopping: 'Покупки',
  'self-care': 'Забота',
  cleaning: 'Уборка',
  spheres: 'Сферы',
  profile: 'Профиль',
  contacts: 'Контакты',
  notifications: 'Уведомления',
}
let last: { actor: string; screen: Screen } | undefined

// Only keep a public section name, never the URL, identifiers or query string.
export function rememberFeedbackScreen(
  actor: string | undefined,
  path: string,
) {
  if (!actor) {
    last = undefined
    return
  }
  if (path === '/more' || path === '/more/feedback') return
  const screen =
    path === '/more/appearance'
      ? 'Оформление'
      : (screens[path.split('/')[1] ?? ''] ?? 'Ещё')
  last = { actor, screen }
}
export function feedbackScreen(actor: string): Screen {
  return last?.actor === actor ? last.screen : 'Ещё'
}
