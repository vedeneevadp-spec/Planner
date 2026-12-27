import { useId, useState } from 'react'

import { cx } from '@/shared/lib/classnames'
import { addDateDays } from '@/shared/time/time.service'
import { CalendarIcon } from '@/shared/ui/Icon'
import { TimePicker } from '@/shared/ui/TimePicker'

import styles from './TaskComposer.module.css'

const dateShortcuts = [
  { label: 'Сегодня', daysFromToday: 0 },
  { label: 'Завтра', daysFromToday: 1 },
]

interface TaskComposerScheduleFieldsProps {
  compact?: boolean
  plannedDate: string
  plannedEndTime: string
  plannedStartTime: string
  showTimeFields: boolean
  todayKey: string
  onDateShortcut: (daysFromToday: number) => void
  onPlannedDateChange: (plannedDate: string) => void
  onPlannedEndTimeChange: (plannedEndTime: string) => void
  onPlannedStartTimeChange: (plannedStartTime: string) => void
}

export function TaskComposerScheduleFields({
  compact = false,
  plannedDate,
  plannedEndTime,
  plannedStartTime,
  showTimeFields,
  todayKey,
  onDateShortcut,
  onPlannedDateChange,
  onPlannedEndTimeChange,
  onPlannedStartTimeChange,
}: TaskComposerScheduleFieldsProps) {
  const scheduleId = useId()
  const [isScheduleExpanded, setIsScheduleExpanded] = useState(false)
  const shortcutSelected = dateShortcuts.some(
    ({ daysFromToday }) => plannedDate === addDateDays(todayKey, daysFromToday),
  )
  const showSchedule =
    isScheduleExpanded ||
    Boolean(plannedDate && (!compact || !shortcutSelected || plannedStartTime))

  const toggle = (
    <button
      className={styles.scheduleToggle}
      type="button"
      aria-expanded={showSchedule}
      aria-controls={scheduleId}
      onClick={() => {
        if (showSchedule) {
          onPlannedDateChange('')
        }
        setIsScheduleExpanded(!showSchedule)
      }}
    >
      <CalendarIcon size={16} />
      <span>{showSchedule ? 'Оставить без даты' : 'Указать дату'}</span>
    </button>
  )
  return (
    <section className={cx(styles.columnSection, styles.scheduleSection)}>
      <div className={styles.scheduleActions}>
        {!compact && toggle}
        {dateShortcuts.map(({ label, daysFromToday }) => (
          <button
            key={daysFromToday}
            className={styles.dateShortcut}
            type="button"
            aria-pressed={plannedDate === addDateDays(todayKey, daysFromToday)}
            onClick={() => {
              if (compact) setIsScheduleExpanded(false)
              onDateShortcut(daysFromToday)
            }}
          >
            {label}
          </button>
        ))}
        {compact && toggle}
      </div>
      <div
        id={scheduleId}
        hidden={!showSchedule}
        className={cx(
          styles.composerMain,
          showTimeFields
            ? styles.composerMainTimeline
            : styles.composerMainCompact,
          showTimeFields && !plannedStartTime && styles.composerMainPair,
        )}
      >
        <label className={styles.field}>
          <span>План</span>
          <input
            type="date"
            value={plannedDate}
            onChange={(event) => {
              onPlannedDateChange(event.target.value)
            }}
          />
        </label>

        {showTimeFields ? (
          <>
            <TimePicker
              className={styles.field}
              label="Старт"
              value={plannedStartTime}
              disabled={!plannedDate}
              onChange={onPlannedStartTimeChange}
            />

            {plannedStartTime ? (
              <TimePicker
                className={cx(styles.field, styles.finishField)}
                label="Финиш"
                value={plannedEndTime}
                disabled={!plannedDate || !plannedStartTime}
                onChange={onPlannedEndTimeChange}
              />
            ) : null}
          </>
        ) : null}
      </div>
    </section>
  )
}
