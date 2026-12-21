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
  // Start the handoff while deletion is excluded. Never wait for SMTP under the lock.
  withPendingInactivityNotice(
    attemptId: string,
    start: () => undefined,
  ): Promise<void>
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

// The mailing schedule never blocks ordinary owner deletion. Only a
// confirmation from a flagged row must match the current ready cycle.
export function checkInactivityBeforeDelete(
  state: AdminUserRecord['inactivity'],
  inactivityId?: string,
) {
  if (inactivityId) {
    if (state?.stage !== 'ready' || state.cycleId !== inactivityId) {
      throw inactivityChanged()
    }
  } else if (state?.stage === 'ready') {
    throw inactivityChanged()
  }
}
