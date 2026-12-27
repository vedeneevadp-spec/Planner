import { plannerApiConfig } from '@/shared/config/planner-api'

// Ответ владельца остаётся только в текущей вкладке. Номера обращений
// уникальны в пределах сервера, у каждого владельца свой набор черновиков.
function prefix(owner: string | null) {
  return (
    'planner.feedback.reply:' +
    plannerApiConfig.apiBaseUrl +
    ':' +
    (owner ? owner + ':' : '')
  )
}

export function readReplyDraft(owner: string, number: number) {
  try {
    const text = sessionStorage.getItem(prefix(owner) + number)
    return text && text.length <= 4000 ? text : ''
  } catch {
    return ''
  }
}

export function writeReplyDraft(owner: string, number: number, text: string) {
  try {
    const key = prefix(owner) + number
    if (text) sessionStorage.setItem(key, text)
    else sessionStorage.removeItem(key)
    return true
  } catch {
    return false
  }
}

export function clearReplyDrafts(owner: string | null) {
  const start = prefix(owner)
  for (let i = sessionStorage.length - 1; i >= 0; i--) {
    const key = sessionStorage.key(i)
    if (key?.startsWith(start)) sessionStorage.removeItem(key)
  }
}
