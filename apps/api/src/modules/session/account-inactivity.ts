import {
  addDateDays,
  addDateMonthsClamped,
  type AdminUserRecord,
} from '@planner/contracts'

import { HttpError } from '../../bootstrap/http-error.js'

export type Inactivity = NonNullable<AdminUserRecord['inactivity']>

export interface InactivityNotice {
  address: string
  attemptId: string
  firstSentOn: string | null
  today: string
}

export interface InactivityRepository {
  claimInactivityNotice(): Promise<InactivityNotice | null>
  finishInactivityNotice(attemptId: string, accepted: boolean): Promise<void>
}

export function keepThrough(
  firstSentOn: string,
  reminderSentOn: string | null,
) {
  const month = addDateMonthsClamped(firstSentOn, 1)
  const week = reminderSentOn && addDateDays(reminderSentOn, 7)
  return week && week > month ? week : month
}

export function inactivityChanged() {
  return new HttpError(
    409,
    'inactivity_changed',
    'Статус аккаунта изменился. Обновите список пользователей.',
  )
}

// For a flagged account the confirmation must refer to the current cycle.
// Self-service deletion is independent of this owner-only workflow.
export function checkInactivityBeforeDelete(
  state: AdminUserRecord['inactivity'],
  inactivityId?: string,
) {
  if (inactivityId) {
    if (state?.stage !== 'ready' || state.cycleId !== inactivityId) {
      throw inactivityChanged()
    }
  } else if (state && state.stage !== 'cancelled') {
    throw inactivityChanged()
  }
}
