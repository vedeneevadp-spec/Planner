import type { SelfCareItem, SelfCareTodayItem } from './self-care.js'

export function sortSelfCareTodayEntries(
  left: SelfCareTodayItem,
  right: SelfCareTodayItem,
): number {
  const leftTime = left.occurrence?.dueAt ?? left.appointment?.startsAt ?? ''
  const rightTime = right.occurrence?.dueAt ?? right.appointment?.startsAt ?? ''

  if (leftTime && rightTime && leftTime !== rightTime) {
    return leftTime.localeCompare(rightTime)
  }

  return left.item.title.localeCompare(right.item.title, 'ru')
}

export function sortSelfCarePlanEntries(
  left: SelfCareTodayItem,
  right: SelfCareTodayItem,
): number {
  const dateDiff = (left.occurrence?.scheduledFor ?? '').localeCompare(
    right.occurrence?.scheduledFor ?? '',
  )

  return dateDiff === 0 ? sortSelfCareTodayEntries(left, right) : dateDiff
}

export function sortSelfCareItems(items: SelfCareItem[]): SelfCareItem[] {
  return [...items].sort((left, right) => {
    if (left.isActive !== right.isActive) {
      return left.isActive ? -1 : 1
    }

    if (left.category !== right.category) {
      return left.category.localeCompare(right.category)
    }

    return left.title.localeCompare(right.title, 'ru')
  })
}
