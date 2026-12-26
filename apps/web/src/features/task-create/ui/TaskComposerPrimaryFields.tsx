import type { ReactNode, RefObject } from 'react'

import { TaskImportanceToggle } from '@/entities/task/ui'
import { cx } from '@/shared/lib/classnames'

import styles from './TaskComposer.module.css'
import { TaskComposerScheduleFields } from './TaskComposerScheduleFields'

interface TaskComposerPrimaryFieldsProps {
  children?: ReactNode
  details: ReactNode
  compact?: boolean
  isImportant: boolean
  note: string
  plannedDate: string
  plannedEndTime: string
  plannedStartTime: string
  showTimeFields: boolean
  title: string
  titleFieldLabel: string
  titleInputRef: RefObject<HTMLInputElement | null>
  todayKey: string
  onDateShortcut: (daysFromToday: number) => void
  onImportantChange: (isImportant: boolean) => void
  onNoteChange: (note: string) => void
  onPlannedDateChange: (plannedDate: string) => void
  onPlannedEndTimeChange: (plannedEndTime: string) => void
  onPlannedStartTimeChange: (plannedStartTime: string) => void
  onTitleChange: (title: string) => void
}

export function TaskComposerPrimaryFields({
  children,
  details,
  compact = false,
  isImportant,
  note,
  plannedDate,
  plannedEndTime,
  plannedStartTime,
  showTimeFields,
  title,
  titleFieldLabel,
  titleInputRef,
  todayKey,
  onDateShortcut,
  onImportantChange,
  onNoteChange,
  onPlannedDateChange,
  onPlannedEndTimeChange,
  onPlannedStartTimeChange,
  onTitleChange,
}: TaskComposerPrimaryFieldsProps) {
  const noteField = (
    <section className={cx(styles.columnSection, styles.noteSection)}>
      <label className={cx(styles.field, styles.notePanel)}>
        <span>Заметка</span>
        <textarea
          rows={1}
          value={note}
          placeholder="Добавить заметку"
          onChange={(event) => {
            onNoteChange(event.target.value)
          }}
        />
      </label>
    </section>
  )
  const schedule = (
    <TaskComposerScheduleFields
      compact={compact}
      plannedDate={plannedDate}
      plannedEndTime={plannedEndTime}
      plannedStartTime={plannedStartTime}
      showTimeFields={showTimeFields}
      todayKey={todayKey}
      onDateShortcut={onDateShortcut}
      onPlannedDateChange={onPlannedDateChange}
      onPlannedEndTimeChange={onPlannedEndTimeChange}
      onPlannedStartTimeChange={onPlannedStartTimeChange}
    />
  )
  return (
    <>
      <div className={styles.columnPanel}>
        <section className={cx(styles.columnSection, styles.titleSection)}>
          <div className={styles.titleInputRow}>
            <label className={cx(styles.field, styles.titleField)}>
              <span>{titleFieldLabel}</span>
              <input
                ref={titleInputRef}
                required
                value={title}
                placeholder="Например: собрать референсы"
                onChange={(event) => {
                  onTitleChange(event.target.value)
                }}
              />
            </label>

            <TaskImportanceToggle
              className={styles.titleImportanceToggle}
              isImportant={isImportant}
              onChange={onImportantChange}
            />
          </div>
        </section>

        {compact && schedule}
        {compact && details}
        {compact && noteField}
        {children}
        {!compact && noteField}
        {!compact && schedule}
      </div>
      {!compact && details}
    </>
  )
}
