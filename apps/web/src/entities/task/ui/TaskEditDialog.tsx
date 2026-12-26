import type { TaskChecklist, WorkspaceUserRecord } from '@planner/contracts'
import { type FormEvent, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import type { Sphere } from '@/entities/sphere'
import { SpherePicker } from '@/entities/sphere'
import { cx } from '@/shared/lib/classnames'
import {
  CalendarIcon,
  CheckIcon,
  type UploadedIconAsset,
} from '@/shared/ui/Icon'
import { ModalSurface } from '@/shared/ui/PlannerDialog/ModalSurface'
import { SelectPicker } from '@/shared/ui/SelectPicker'
import { TimePicker } from '@/shared/ui/TimePicker'

import { cleanChecklist } from '../model/checklist'
import { isActiveTaskStatus } from '../model/planner'
import {
  buildRoutineTaskFromForm,
  createRoutineTaskFormFromRoutine,
  type RoutineTaskFormState,
} from '../model/routine-task'
import type {
  Task,
  TaskNecessity,
  TaskReminderOffsetMinutes,
  TaskUpdateInput,
} from '../model/task.types'
import {
  getResourceFromValue,
  getResourceValueFromTaskResource,
} from '../model/task-meta'
import {
  buildTaskRecurrenceFromForm,
  createTaskRecurrenceFormFromRecurrence,
  type TaskRecurrenceFormState,
} from '../model/task-recurrence'
import { RoutineTaskFields } from './RoutineTaskFields'
import styles from './TaskCard.module.css'
import {
  type ChecklistEditorHandle,
  TaskChecklistEditor,
} from './TaskChecklistEditor'
import {
  ResourcePicker,
  TaskIconPickerDialog,
  TaskIconSelectButton,
  TaskImportanceToggle,
  TaskNecessityPicker,
  TaskReminderPicker,
} from './TaskMetaPickers'
import { TaskRecurrenceFields } from './TaskRecurrenceFields'

interface TaskEditDialogProps {
  currentActorUserId?: string | undefined
  isSharedWorkspace?: boolean | undefined
  task: Task
  todayKey: string
  spheres: Sphere[]
  uploadedIcons: UploadedIconAsset[]
  workspaceUsers?: WorkspaceUserRecord[] | undefined
  isPending?: boolean | undefined
  onClose: () => void
  onUpdate: (taskId: string, input: TaskUpdateInput) => Promise<boolean>
}

export function TaskEditDialog({
  currentActorUserId,
  isSharedWorkspace = false,
  task,
  todayKey,
  spheres,
  uploadedIcons,
  workspaceUsers = [],
  isPending = false,
  onClose,
  onUpdate,
}: TaskEditDialogProps) {
  const confirmationFieldId = useId()
  const scheduleId = useId()
  const submissionLockRef = useRef(false)
  const reminderAvailabilityRef = useRef(
    !isSharedWorkspace && Boolean(task.plannedDate && task.plannedStartTime),
  )
  const [assigneeUserId, setAssigneeUserId] = useState(
    task.assigneeUserId ?? '',
  )
  const [requiresConfirmation, setRequiresConfirmation] = useState(
    task.requiresConfirmation,
  )
  const [title, setTitle] = useState(task.title)
  const [projectId, setProjectId] = useState(task.projectId ?? '')
  const [dueDate, setDueDate] = useState(task.dueDate ?? null)
  const [plannedDate, setPlannedDate] = useState(task.plannedDate ?? '')
  const [isScheduleExpanded, setIsScheduleExpanded] = useState(false)
  const [plannedStartTime, setPlannedStartTime] = useState(
    task.plannedStartTime ?? '',
  )
  const [plannedEndTime, setPlannedEndTime] = useState(
    task.plannedEndTime ?? '',
  )
  const [reminderOffsets, setReminderOffsets] = useState<
    TaskReminderOffsetMinutes[]
  >(
    task.reminderOffsets && task.reminderOffsets.length > 0
      ? task.reminderOffsets
      : task.remindBeforeStart
        ? [15]
        : [],
  )
  const [icon, setIcon] = useState(task.icon)
  const [isIconPickerOpen, setIsIconPickerOpen] = useState(false)
  const [resource, setResource] = useState(
    getResourceValueFromTaskResource(task.resource),
  )
  const [isImportant, setIsImportant] = useState(
    task.importance === 'important',
  )
  const [necessity, setNecessity] = useState<TaskNecessity>(task.necessity)
  const [routineForm, setRoutineForm] = useState<RoutineTaskFormState>(() =>
    createRoutineTaskFormFromRoutine(task.routine),
  )
  const [recurrenceForm, setRecurrenceForm] = useState<TaskRecurrenceFormState>(
    () => createTaskRecurrenceFormFromRecurrence(task.recurrence),
  )
  const [initialTask] = useState(task)
  const [checklist, setChecklist] = useState<TaskChecklist>(
    task.checklist ?? [],
  )
  const canEditChecklist = isActiveTaskStatus(initialTask.status)
  const checklistRef = useRef<ChecklistEditorHandle>(null)
  const isStale = task.version !== initialTask.version
  const [note, setNote] = useState(task.note)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const canManageConfirmation =
    task.authorUserId !== null && task.authorUserId === currentActorUserId
  const isReminderAvailable =
    !isSharedWorkspace && Boolean(plannedDate && plannedStartTime)
  const isRoutineTask = Boolean(task.routine)
  const canEditRecurrence = !isRoutineTask
  const hasPlannedStartTime = Boolean(plannedStartTime)
  const showSchedule = Boolean(plannedDate || dueDate) || isScheduleExpanded
  const isSubmitPending = isPending || isSubmitting

  useEffect(() => {
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && !submissionLockRef.current && !isPending) {
        onClose()
      }
    }

    window.addEventListener('keydown', handleKeyDown)

    return () => {
      document.body.style.overflow = previousOverflow
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [isPending, onClose])

  function handleClose() {
    if (!submissionLockRef.current && !isPending) {
      onClose()
    }
  }

  function handlePlannedDateChange(nextPlannedDate: string) {
    setPlannedDate(nextPlannedDate)

    if (!nextPlannedDate) {
      setDueDate(null)
      setPlannedStartTime('')
      setPlannedEndTime('')
      setReminderOffsets([])
      reminderAvailabilityRef.current = false
    }
  }

  function handlePlannedStartTimeChange(nextStartTime: string) {
    const wasAvailable = reminderAvailabilityRef.current
    const nextAvailable =
      !isSharedWorkspace && Boolean(plannedDate && nextStartTime)

    setPlannedStartTime(nextStartTime)

    if (!nextAvailable) {
      setPlannedEndTime('')
      setReminderOffsets([])
      reminderAvailabilityRef.current = false
    } else if (!wasAvailable) {
      setReminderOffsets([15])
      reminderAvailabilityRef.current = true
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()

    if (submissionLockRef.current || isPending || isStale) {
      return
    }

    const normalizedTitle = title.trim()

    if (!normalizedTitle || checklistRef.current?.validate() === false) {
      return
    }

    submissionLockRef.current = true
    setIsSubmitting(true)

    let isUpdated = false

    try {
      const selectedSphere =
        spheres.find((sphere) => sphere.id === projectId) ?? null
      const projectInput = {
        project: selectedSphere?.name ?? '',
        projectId: selectedSphere?.id ?? null,
      }
      const hasPlannedDate = Boolean(plannedDate)
      const resolvedReminderOffsets =
        !isSharedWorkspace && hasPlannedDate && plannedStartTime
          ? reminderOffsets
          : []
      isUpdated = await onUpdate(task.id, {
        assigneeUserId: isSharedWorkspace ? assigneeUserId || null : null,
        ...(canEditChecklist &&
        (checklist.length || initialTask.checklist?.length)
          ? {
              checklist: cleanChecklist(checklist),
              expectedVersion: initialTask.version,
            }
          : {}),
        dueDate,
        icon,
        importance: isImportant ? 'important' : 'not_important',
        necessity,
        note,
        plannedDate: plannedDate || null,
        plannedEndTime:
          hasPlannedDate && plannedStartTime ? plannedEndTime || null : null,
        plannedStartTime: hasPlannedDate ? plannedStartTime || null : null,
        project: projectInput.project,
        projectId: projectInput.projectId,
        recurrence: canEditRecurrence
          ? buildTaskRecurrenceFromForm(
              recurrenceForm,
              task.recurrence?.startDate ?? (plannedDate || todayKey),
              task.recurrence?.seriesId,
            )
          : null,
        remindBeforeStart: resolvedReminderOffsets.length > 0,
        reminderOffsets: resolvedReminderOffsets,
        resource: getResourceFromValue(resource),
        requiresConfirmation: isSharedWorkspace ? requiresConfirmation : false,
        routine: isRoutineTask
          ? buildRoutineTaskFromForm(routineForm, task.routine?.seriesId)
          : null,
        sphereId: projectInput.projectId,
        title: normalizedTitle,
        urgency: isRoutineTask ? 'urgent' : 'not_urgent',
      })
    } finally {
      submissionLockRef.current = false
      setIsSubmitting(false)
    }

    if (isUpdated) {
      onClose()
    }
  }

  if (typeof document === 'undefined') {
    return null
  }

  return createPortal(
    <ModalSurface
      className={styles.editorOverlay}
      role="dialog"
      aria-modal="true"
      aria-label="Редактировать задачу"
      aria-busy={isSubmitPending || undefined}
    >
      <button
        className={styles.editorBackdrop}
        type="button"
        aria-label="Закрыть редактирование"
        disabled={isSubmitPending}
        onClick={handleClose}
      />

      <form
        className={styles.editorPanel}
        onSubmit={(event) => {
          void handleSubmit(event)
        }}
      >
        <div className={styles.editorHeader}>
          <h3>Редактировать задачу</h3>
          <button
            className={styles.closeButton}
            type="button"
            aria-label="Закрыть"
            disabled={isSubmitPending}
            onClick={handleClose}
          >
            <span aria-hidden="true">×</span>
          </button>
          <button
            className={styles.mobileHeaderSubmit}
            type="submit"
            aria-label={isSubmitting ? 'Сохраняем…' : 'Сохранить'}
            aria-busy={isSubmitting || undefined}
            disabled={isSubmitPending || isStale || !title.trim()}
          >
            {isSubmitting ? (
              <span className={styles.submitSpinner} aria-hidden="true" />
            ) : (
              <CheckIcon size={16} />
            )}
          </button>
        </div>

        <div className={styles.editorFormScroller}>
          <div className={styles.editorColumns}>
            <div className={styles.editorColumnPanel}>
              <section
                className={cx(styles.editorSection, styles.titleSection)}
              >
                <div className={styles.titleInputRow}>
                  <label className={cx(styles.field, styles.titleField)}>
                    <span>Задача</span>
                    <input
                      required
                      value={title}
                      placeholder="Например: собрать референсы"
                      onChange={(event) => setTitle(event.target.value)}
                    />
                  </label>

                  <TaskImportanceToggle
                    className={styles.titleImportanceToggle}
                    isImportant={isImportant}
                    onChange={setIsImportant}
                  />
                </div>
              </section>

              {canEditChecklist && (
                <TaskChecklistEditor
                  ref={checklistRef}
                  className={styles.checklist}
                  value={checklist}
                  onChange={setChecklist}
                  disabled={isSubmitPending || isStale}
                />
              )}
              <section
                className={cx(styles.editorSection, styles.scheduleSection)}
              >
                <button
                  className={styles.scheduleToggle}
                  type="button"
                  aria-expanded={showSchedule}
                  aria-controls={scheduleId}
                  disabled={isSubmitPending}
                  onClick={() => {
                    if (showSchedule) {
                      handlePlannedDateChange('')
                    }
                    setIsScheduleExpanded(!showSchedule)
                  }}
                >
                  <CalendarIcon size={16} />
                  <span>
                    {showSchedule ? 'Оставить без даты' : 'Указать дату'}
                  </span>
                </button>
                <div
                  id={scheduleId}
                  hidden={!showSchedule}
                  className={cx(
                    styles.editorGrid,
                    hasPlannedStartTime && styles.editorGridTimeline,
                    !hasPlannedStartTime && styles.editorGridPair,
                  )}
                >
                  <label className={styles.field}>
                    <span>План</span>
                    <input
                      type="date"
                      value={plannedDate}
                      onChange={(event) =>
                        handlePlannedDateChange(event.target.value)
                      }
                    />
                  </label>

                  <TimePicker
                    className={styles.field}
                    label="Старт"
                    value={plannedStartTime}
                    disabled={!plannedDate}
                    onChange={handlePlannedStartTimeChange}
                  />

                  {hasPlannedStartTime ? (
                    <TimePicker
                      className={cx(styles.field, styles.finishField)}
                      label="Финиш"
                      value={plannedEndTime}
                      disabled={!plannedDate || !plannedStartTime}
                      onChange={setPlannedEndTime}
                    />
                  ) : null}
                </div>
              </section>

              <section className={cx(styles.editorSection, styles.noteSection)}>
                <label className={cx(styles.field, styles.notePanel)}>
                  <span>Заметка</span>
                  <textarea
                    rows={3}
                    value={note}
                    placeholder="Контекст"
                    onChange={(event) => setNote(event.target.value)}
                  />
                </label>
              </section>
            </div>

            <div className={styles.editorColumnPanel}>
              <section
                className={cx(styles.editorSection, styles.projectSection)}
              >
                <div className={styles.projectIconRow}>
                  <SpherePicker
                    className={styles.fieldProject}
                    emptyLabel="Без сферы"
                    label="Сфера"
                    spheres={spheres}
                    uploadedIcons={uploadedIcons}
                    value={projectId}
                    onChange={setProjectId}
                  />

                  <TaskIconSelectButton
                    className={styles.projectIconButton}
                    uploadedIcons={uploadedIcons}
                    value={icon}
                    onClick={() => setIsIconPickerOpen(true)}
                  />
                </div>
              </section>

              {hasPlannedStartTime ? (
                <section
                  className={cx(
                    styles.editorSection,
                    styles.mobileFinishSection,
                  )}
                >
                  <TimePicker
                    className={styles.field}
                    label="Финиш"
                    value={plannedEndTime}
                    disabled={!plannedDate || !plannedStartTime}
                    onChange={setPlannedEndTime}
                  />
                </section>
              ) : null}

              {isReminderAvailable ? (
                <section
                  className={cx(
                    styles.editorSection,
                    styles.reminderSection,
                    hasPlannedStartTime && styles.reminderWithFinish,
                  )}
                >
                  <TaskReminderPicker
                    className={styles.field}
                    value={reminderOffsets}
                    onChange={setReminderOffsets}
                  />
                </section>
              ) : null}

              {isSharedWorkspace ? (
                <section
                  className={cx(styles.editorSection, styles.assigneeSection)}
                >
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
                    onChange={setAssigneeUserId}
                  />
                </section>
              ) : null}

              {isSharedWorkspace ? (
                <section
                  className={cx(
                    styles.editorSection,
                    styles.confirmationSection,
                  )}
                >
                  <div className={styles.checkboxField}>
                    <input
                      id={confirmationFieldId}
                      type="checkbox"
                      checked={requiresConfirmation}
                      disabled={!canManageConfirmation}
                      onChange={(event) =>
                        setRequiresConfirmation(event.target.checked)
                      }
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
                className={cx(styles.editorSection, styles.necessitySection)}
              >
                <TaskNecessityPicker
                  className={styles.fieldNecessity}
                  value={necessity}
                  onChange={setNecessity}
                />
              </section>

              {isRoutineTask ? (
                <section
                  className={cx(styles.editorSection, styles.routineSection)}
                >
                  <RoutineTaskFields
                    showTargetFields={false}
                    value={routineForm}
                    onChange={setRoutineForm}
                  />
                </section>
              ) : null}

              {canEditRecurrence ? (
                <section
                  className={cx(styles.editorSection, styles.recurrenceSection)}
                >
                  <TaskRecurrenceFields
                    value={recurrenceForm}
                    onChange={setRecurrenceForm}
                  />
                </section>
              ) : null}

              <section
                className={cx(styles.editorSection, styles.resourceSection)}
              >
                <ResourcePicker
                  className={styles.fieldResource}
                  value={resource}
                  onChange={setResource}
                />
              </section>
            </div>
          </div>

          {isIconPickerOpen ? (
            <TaskIconPickerDialog
              uploadedIcons={uploadedIcons}
              value={icon}
              onChange={setIcon}
              onClose={() => setIsIconPickerOpen(false)}
            />
          ) : null}

          {isStale && !isSubmitPending && (
            <p role="alert">
              Задача изменилась. Откройте её заново перед сохранением.
            </p>
          )}
          <div className={styles.editorActions}>
            <button
              className={cx(styles.primaryButton, styles.footerPrimaryButton)}
              type="submit"
              aria-busy={isSubmitting || undefined}
              disabled={isSubmitPending || isStale || !title.trim()}
            >
              <span className={styles.buttonIconStrong} aria-hidden="true">
                {isSubmitting ? (
                  <span className={styles.submitSpinner} />
                ) : (
                  <CheckIcon size={16} />
                )}
              </span>
              {isSubmitting ? 'Сохраняем…' : 'Сохранить'}
            </button>
          </div>
        </div>
      </form>
    </ModalSurface>,
    document.body,
  )
}
