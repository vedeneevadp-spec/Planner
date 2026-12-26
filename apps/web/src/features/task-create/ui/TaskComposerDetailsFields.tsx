import { useState } from 'react'

import type { Sphere } from '@/entities/sphere'
import { SpherePicker } from '@/entities/sphere'
import {
  getResourceFromValue,
  getTaskNecessityLabel,
  getTaskRecurrenceLabel,
  type ResourceValue,
  type RoutineTaskFormState,
  type TaskNecessity,
  type TaskRecurrenceFormState,
  type TaskReminderOffsetMinutes,
} from '@/entities/task'
import {
  ResourcePicker,
  RoutineTaskFields,
  TaskIconPickerDialog,
  TaskIconSelectButton,
  TaskNecessityPicker,
  TaskRecurrenceFields,
  TaskReminderPicker,
  TaskResourceMeter,
} from '@/entities/task/ui'
import { cx } from '@/shared/lib/classnames'
import {
  canRenderIconValue,
  IconMark,
  type UploadedIconAsset,
} from '@/shared/ui/Icon'
import { SelectPicker } from '@/shared/ui/SelectPicker'
import { TimePicker } from '@/shared/ui/TimePicker'

import {
  getEmptyProjectLabel,
  getSpherePickerLabel,
} from '../model/task-composer-model'
import styles from './TaskComposer.module.css'

interface WorkspaceUserOption {
  displayName: string
  id: string
}

interface TaskComposerDetailsFieldsProps {
  compact?: boolean
  assigneeUserId: string
  canUseRecurrence: boolean
  confirmationFieldId: string
  icon: string
  isReminderAvailable: boolean
  isRoutineLikeTaskType: boolean
  isSharedWorkspace: boolean
  plannedDate: string
  plannedEndTime: string
  plannedStartTime: string
  projectId: string
  necessity: TaskNecessity
  recurrenceForm: TaskRecurrenceFormState
  reminderOffsets: TaskReminderOffsetMinutes[]
  requiresConfirmation: boolean
  resource: ResourceValue
  routineForm: RoutineTaskFormState
  showTimeFields: boolean
  spheres: Sphere[]
  uploadedIcons: UploadedIconAsset[]
  workspaceUsers: WorkspaceUserOption[]
  onAssigneeUserIdChange: (assigneeUserId: string) => void
  onIconChange: (icon: string) => void
  onPlannedEndTimeChange: (plannedEndTime: string) => void
  onProjectIdChange: (projectId: string) => void
  onNecessityChange: (necessity: TaskNecessity) => void
  onRecurrenceChange: (recurrenceForm: TaskRecurrenceFormState) => void
  onReminderOffsetsChange: (
    reminderOffsets: TaskReminderOffsetMinutes[],
  ) => void
  onRequiresConfirmationChange: (requiresConfirmation: boolean) => void
  onResourceChange: (resource: ResourceValue) => void
  onRoutineFormChange: (routineForm: RoutineTaskFormState) => void
}

export function TaskComposerDetailsFields({
  compact = false,
  assigneeUserId,
  canUseRecurrence,
  confirmationFieldId,
  icon,
  isReminderAvailable,
  isRoutineLikeTaskType,
  isSharedWorkspace,
  plannedDate,
  plannedEndTime,
  plannedStartTime,
  projectId,
  necessity,
  recurrenceForm,
  reminderOffsets,
  requiresConfirmation,
  resource,
  routineForm,
  showTimeFields,
  spheres,
  uploadedIcons,
  workspaceUsers,
  onAssigneeUserIdChange,
  onIconChange,
  onPlannedEndTimeChange,
  onProjectIdChange,
  onNecessityChange,
  onRecurrenceChange,
  onReminderOffsetsChange,
  onRequiresConfirmationChange,
  onResourceChange,
  onRoutineFormChange,
}: TaskComposerDetailsFieldsProps) {
  const [isIconPickerOpen, setIsIconPickerOpen] = useState(false)
  const [expanded, setExpanded] = useState('')
  const sphere = spheres.find((s) => s.id === projectId)
  const meter = getResourceFromValue(resource)
  const options = [
    {
      key: 'sphere',
      label: 'Сфера',
      text: sphere?.name ?? getEmptyProjectLabel(),
    },
    {
      key: 'recurrence',
      label: 'Повтор',
      text: recurrenceForm.isEnabled
        ? getTaskRecurrenceLabel(recurrenceForm)
        : 'Без повтора',
    },
    {
      key: 'necessity',
      label: 'Обязательность',
      text: getTaskNecessityLabel(necessity),
    },
    {
      key: 'resource',
      label: 'Ресурс',
      text: meter ? <TaskResourceMeter value={meter} /> : 'Ресурс',
    },
  ]
  const showMobileFinish = showTimeFields && Boolean(plannedStartTime)

  const timing = (
    <>
      {' '}
      {showMobileFinish ? (
        <section
          className={cx(styles.columnSection, styles.mobileFinishSection)}
        >
          <TimePicker
            className={styles.field}
            label="Финиш"
            value={plannedEndTime}
            disabled={!plannedDate || !plannedStartTime}
            onChange={onPlannedEndTimeChange}
          />
        </section>
      ) : null}
      {isReminderAvailable ? (
        <section
          className={cx(
            styles.columnSection,
            styles.reminderSection,
            showMobileFinish && styles.reminderWithFinish,
          )}
        >
          <TaskReminderPicker
            className={styles.field}
            value={reminderOffsets}
            onChange={onReminderOffsetsChange}
          />
        </section>
      ) : null}
    </>
  )
  return (
    <div className={styles.columnPanel}>
      {compact && timing}
      {compact && (
        <div
          className={styles.summary}
          role="group"
          aria-label="Параметры задачи"
        >
          {options.map(({ key, label, text }) => (
            <button
              key={key}
              type="button"
              aria-expanded={key === expanded}
              title={label}
              onClick={() => setExpanded(expanded === key ? '' : key)}
            >
              {key === 'sphere' &&
                sphere &&
                canRenderIconValue(sphere.icon, uploadedIcons) && (
                  <IconMark
                    value={sphere.icon}
                    uploadedIcons={uploadedIcons}
                    className={styles.summaryIcon}
                  />
                )}
              {text}
              <svg
                viewBox="0 0 16 16"
                width="14"
                height="14"
                aria-hidden="true"
              >
                <path
                  d="M4 6l4 4 4-4"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                />
              </svg>
            </button>
          ))}
        </div>
      )}
      <section
        hidden={compact && expanded !== 'sphere'}
        className={cx(styles.columnSection, styles.projectSection)}
      >
        <div className={styles.projectIconRow}>
          <SpherePicker
            className={styles.fieldProject}
            emptyLabel={getEmptyProjectLabel()}
            label={getSpherePickerLabel()}
            spheres={spheres}
            uploadedIcons={uploadedIcons}
            value={projectId}
            onChange={onProjectIdChange}
          />

          <TaskIconSelectButton
            className={styles.projectIconButton}
            uploadedIcons={uploadedIcons}
            value={icon}
            onClick={() => setIsIconPickerOpen(true)}
          />
        </div>
      </section>

      {!compact && timing}
      {isSharedWorkspace ? (
        <section className={cx(styles.columnSection, styles.assigneeSection)}>
          <SelectPicker
            className={styles.field}
            label="Исполнитель"
            value={assigneeUserId}
            options={[
              { label: 'Без исполнителя', value: '' },
              ...workspaceUsers.map((user) => ({
                label: user.displayName,
                value: user.id,
              })),
            ]}
            onChange={onAssigneeUserIdChange}
          />
        </section>
      ) : null}

      {isSharedWorkspace ? (
        <section
          className={cx(styles.columnSection, styles.confirmationSection)}
        >
          <div className={styles.checkboxField}>
            <input
              id={confirmationFieldId}
              type="checkbox"
              checked={requiresConfirmation}
              onChange={(event) => {
                onRequiresConfirmationChange(event.target.checked)
              }}
            />
            <span className={styles.checkboxCopy}>
              <label
                className={styles.checkboxLabel}
                htmlFor={confirmationFieldId}
              >
                Требуется подтверждение
              </label>
              <small id={`${confirmationFieldId}-hint`}>
                Завершить такую задачу сможет только её автор.
              </small>
            </span>
          </div>
        </section>
      ) : null}

      <section
        hidden={compact && expanded !== 'necessity'}
        className={cx(styles.columnSection, styles.necessitySection)}
      >
        <TaskNecessityPicker
          className={styles.fieldNecessity}
          value={necessity}
          onChange={onNecessityChange}
        />
      </section>

      {isRoutineLikeTaskType ? (
        <section className={cx(styles.columnSection, styles.routineSection)}>
          <RoutineTaskFields
            showTargetFields={false}
            value={routineForm}
            onChange={onRoutineFormChange}
          />
        </section>
      ) : null}

      {canUseRecurrence ? (
        <section
          hidden={compact && expanded !== 'recurrence'}
          className={cx(styles.columnSection, styles.recurrenceSection)}
        >
          <TaskRecurrenceFields
            value={recurrenceForm}
            onChange={onRecurrenceChange}
          />
        </section>
      ) : null}

      <section
        hidden={compact && expanded !== 'resource'}
        className={cx(styles.columnSection, styles.resourceSection)}
      >
        <ResourcePicker
          className={styles.fieldResource}
          value={resource}
          onChange={onResourceChange}
        />
      </section>

      {isIconPickerOpen ? (
        <TaskIconPickerDialog
          uploadedIcons={uploadedIcons}
          value={icon}
          onChange={onIconChange}
          onClose={() => setIsIconPickerOpen(false)}
        />
      ) : null}
    </div>
  )
}
