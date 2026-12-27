import {
  EMERGENCY_FALLBACK_TIME_ZONE,
  getDeviceTimeZone,
  getTimeInTimeZone,
  makeFixedZoneDateTime,
} from '@planner/contracts'

export function getCurrentDeviceTime(): string {
  return getTimeInTimeZone(
    new Date(),
    getDeviceTimeZone() ?? EMERGENCY_FALLBACK_TIME_ZONE,
  )
}

export function getInstantMs(instantUtc: string): number {
  return Date.parse(instantUtc)
}

export function getStartOfDayMs(localDate: string, timeZone: string): number {
  const midnight = makeFixedZoneDateTime({
    localDate,
    localTime: '00:00',
    timeZone,
  })
  return Date.parse(midnight.instantUtc)
}

export {
  addDateDays,
  addDateMonthsClamped,
  compareDateOnly,
  EMERGENCY_FALLBACK_TIME_ZONE,
  enumerateDateRange,
  formatDateOnlyForLocale,
  formatForUser,
  getCurrentInstantMs,
  getDateDayOfMonth,
  getDateDistance,
  getDateKeyInTimeZone,
  getDateMonthKey,
  getDayRangeUtc,
  getDeviceTimeZone,
  getIsoWeekday,
  getIsoWeekStartDate,
  getMonthStartDate,
  getPlannerTimeZone,
  getTimeInTimeZone,
  getTodayDate,
  isValidTimeZone,
  makeFixedZoneDateTime,
  normalizeDateOnly,
  normalizeLocalTime,
  normalizeTimeZone,
  serializeDateOnly,
  timeService,
  toIsoUtc,
} from '@planner/contracts'
