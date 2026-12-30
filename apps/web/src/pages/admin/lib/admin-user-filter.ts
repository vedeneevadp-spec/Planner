import type { AdminUserRecord } from '@planner/contracts'

export type UserFilter = 'all' | 'queued' | 'waiting' | 'ready' | 'cancelled'

export function matchesFilter(user: AdminUserRecord, filter: UserFilter) {
  const stage = user.inactivity?.stage
  return (
    filter === 'all' ||
    stage === filter ||
    (filter === 'queued' && !stage && user.firstNoticePreview === true) ||
    (filter === 'waiting' && stage === 'reminded')
  )
}
