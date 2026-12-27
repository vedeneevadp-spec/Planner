import type { TaskChecklist } from '@planner/contracts'
import { type FormEvent, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import {
  cleanChecklist,
  createDefaultRoutineTaskForm,
  createDefaultTaskRecurrenceForm,
  type NewTaskInput,
  type ResourceValue,
  type RoutineTaskFormState,
  type TaskNecessity,
  type TaskRecurrenceFormState,
  type TaskReminderOffsetMinutes,
  type TaskTypeValue,
} from '@/entities/task'
import {
  type ChecklistEditorHandle,
  TaskChecklistEditor,
} from '@/entities/task/ui'
import { useUploadedIconAssets } from '@/features/emoji-library'
import { usePlanner } from '@/features/planner'
import {
  usePlannerSession,
  usePlannerTimeZone,
  useWorkspaceUsers,
} from '@/features/session'
import { addDateDays, getTodayDate } from '@/shared/time/time.service'
import { ModalSurface } from '@/shared/ui/PlannerDialog/ModalSurface'

import {
  buildTaskComposerTaskInput,
  type TaskComposerDraft,
} from '../model/task-composer-model'
import styles from './TaskComposer.module.css'
import { TaskComposerDetailsFields } from './TaskComposerDetailsFields'
import { TaskComposerFooter } from './TaskComposerFooter'
import { TaskComposerModalHeader } from './TaskComposerModalHeader'
import { TaskComposerOpenButton } from './TaskComposerOpenButton'
import { TaskComposerPrimaryFields } from './TaskComposerPrimaryFields'

interface TaskComposerProps {
  desktopOpenButtonHidden?: boolean | undefined
  hideOpenButton?: boolean
  initialPlannedDate: string | null
  mobileOpenButtonMode?: 'fab' | 'inline'
  openDraft?: TaskComposerDraft | null | undefined
  openButtonAriaLabel?: string | undefined
  openButtonLabel?: string | undefined
  showTimeFields?: boolean
  defaultTaskType?: TaskTypeValue | undefined
  onTaskCreated?: ((input: NewTaskInput) => Promise<void> | void) | undefined
  onClose?: (() => void) | undefined
}

export function TaskComposer(props: TaskComposerProps) {
  const { data: session } = usePlannerSession()
  // Resume only inside the account and workspace that own this draft.
  return (
    <TaskComposerForm
      key={
        session ? `${session.actorUserId}:${session.workspaceId}` : 'loading'
      }
      {...props}
      isSharedWorkspace={session?.workspace.kind === 'shared'}
    />
  )
}

function TaskComposerForm({
  isSharedWorkspace,
  desktopOpenButtonHidden = false,
  hideOpenButton = false,
  initialPlannedDate,
  mobileOpenButtonMode = 'fab',
  openDraft,
  openButtonAriaLabel,
  openButtonLabel = 'Новая задача',
  showTimeFields = true,
  defaultTaskType = '',
  onTaskCreated,
  onClose,
}: TaskComposerProps & { isSharedWorkspace: boolean }) {
  const { addTask, spheres } = usePlanner()
  const [isOpen, setIsOpen] = useState(false)
  const workspaceUsersQuery = useWorkspaceUsers({
    enabled: isOpen && isSharedWorkspace,
  })
  const workspaceUsers = workspaceUsersQuery.data?.users ?? []
  const { uploadedIcons } = useUploadedIconAssets()
  const titleId = useId()
  const confirmationFieldId = useId()
  const openButtonRef = useRef<HTMLButtonElement>(null)
  const [openedRequestId, setOpenedRequestId] = useState<string | null>(null)
  const reminderAvailabilityRef = useRef(false)
  const submitLockRef = useRef(false)
  const titleInputRef = useRef<HTMLInputElement>(null)
  const plannerTimeZone = usePlannerTimeZone()
  const todayKey = getTodayDate(plannerTimeZone)
  const normalizedDefaultTaskType =
    normalizeTaskComposerTaskType(defaultTaskType)
  const defaultIsImportant = normalizedDefaultTaskType === 'important'
  const defaultTaskKind = defaultIsImportant ? '' : normalizedDefaultTaskType
  const [title, setTitle] = useState('')
  const [icon, setIcon] = useState('')
  const [taskType, setTaskType] = useState<TaskTypeValue>(defaultTaskKind)
  const [isImportant, setIsImportant] = useState(defaultIsImportant)
  const [necessity, setNecessity] = useState<TaskNecessity>('desired')
  const [resource, setResource] = useState<ResourceValue>('')
  const [routineForm, setRoutineForm] = useState<RoutineTaskFormState>(() =>
    createDefaultRoutineTaskForm(),
  )
  const [recurrenceForm, setRecurrenceForm] = useState<TaskRecurrenceFormState>(
    () => createDefaultTaskRecurrenceForm(),
  )
  const [projectId, setProjectId] = useState('')
  const [assigneeUserId, setAssigneeUserId] = useState('')
  const [requiresConfirmation, setRequiresConfirmation] = useState(false)
  const [plannedDate, setPlannedDate] = useState(initialPlannedDate ?? '')
  const [plannedStartTime, setPlannedStartTime] = useState('')
  const [dateSource, setDateSource] = useState<
    'manual' | 'shortcut' | 'fixedDraft'
  >('manual')
  const [plannedEndTime, setPlannedEndTime] = useState('')
  const [reminderOffsets, setReminderOffsets] = useState<
    TaskReminderOffsetMinutes[]
  >([])
  const [checklist, setChecklist] = useState<TaskChecklist>([])
  const checklistRef = useRef<ChecklistEditorHandle>(null)
  const [note, setNote] = useState('')
  const [isSubmitting, setIsSubmitting] = useState(false)

  useEffect(() => {
    if (!isOpen) {
      return
    }

    const previousOverflow = document.body.style.overflow
    const rootStyle = document.documentElement.style
    const previousViewportHeight = rootStyle.getPropertyValue(
      '--task-composer-viewport-height',
    )
    const previousViewportOffsetTop = rootStyle.getPropertyValue(
      '--task-composer-viewport-offset-top',
    )
    const returnFocusElement =
      document.activeElement instanceof HTMLElement &&
      document.activeElement !== document.body
        ? document.activeElement
        : openButtonRef.current
    document.body.style.overflow = 'hidden'

    function syncVisualViewport() {
      const visualViewport = window.visualViewport
      const viewportHeight = visualViewport?.height ?? window.innerHeight
      const viewportOffsetTop = visualViewport?.offsetTop ?? 0

      rootStyle.setProperty(
        '--task-composer-viewport-height',
        `${viewportHeight}px`,
      )
      rootStyle.setProperty(
        '--task-composer-viewport-offset-top',
        `${viewportOffsetTop}px`,
      )
    }

    syncVisualViewport()

    const visualViewport = window.visualViewport
    visualViewport?.addEventListener('resize', syncVisualViewport)
    visualViewport?.addEventListener('scroll', syncVisualViewport)
    window.addEventListener('resize', syncVisualViewport)

    const focusFrame = window.requestAnimationFrame(() => {
      if (!window.matchMedia('(max-width: 560px)').matches) {
        titleInputRef.current?.focus({ preventScroll: true })
      }
    })

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && !submitLockRef.current) {
        setIsOpen(false)
        onClose?.()
      }
    }

    window.addEventListener('keydown', handleKeyDown)

    return () => {
      document.body.style.overflow = previousOverflow
      window.cancelAnimationFrame(focusFrame)
      visualViewport?.removeEventListener('resize', syncVisualViewport)
      visualViewport?.removeEventListener('scroll', syncVisualViewport)
      window.removeEventListener('resize', syncVisualViewport)
      restoreCssVariable(
        rootStyle,
        '--task-composer-viewport-height',
        previousViewportHeight,
      )
      restoreCssVariable(
        rootStyle,
        '--task-composer-viewport-offset-top',
        previousViewportOffsetTop,
      )
      window.removeEventListener('keydown', handleKeyDown)
      if (returnFocusElement?.isConnected) {
        returnFocusElement.focus({ preventScroll: true })
      }
    }
  }, [isOpen, onClose])

  if (openDraft && openedRequestId !== openDraft.requestId) {
    setOpenedRequestId(openDraft.requestId)
    // The desktop shortcut should resume the current form like the mobile FAB.
    // A dated calendar slot or imported event still supplies a fresh draft.
    if (!openDraft.resumeExisting) {
      setTitle(openDraft.title ?? '')
      setIcon(openDraft.icon ?? '')
      const nextTaskType = normalizeTaskComposerTaskType(
        openDraft.taskType ?? defaultTaskType,
      )
      setTaskType(nextTaskType === 'important' ? '' : nextTaskType)
      setIsImportant(openDraft.isImportant ?? nextTaskType === 'important')
      setNecessity(openDraft.necessity ?? 'desired')
      setResource(openDraft.resource ?? '')
      setRoutineForm(createDefaultRoutineTaskForm())
      setRecurrenceForm(createDefaultTaskRecurrenceForm())
      setProjectId(openDraft.projectId ?? '')
      setAssigneeUserId('')
      setRequiresConfirmation(false)
      const draftDate =
        openDraft.plannedDate === undefined
          ? (initialPlannedDate ?? '')
          : (openDraft.plannedDate ?? '')
      setPlannedDate(draftDate)
      setPlannedStartTime(openDraft.plannedStartTime ?? '')
      setDateSource(openDraft.preservePlannedDate ? 'fixedDraft' : 'manual')
      setPlannedEndTime(openDraft.plannedEndTime ?? '')
      setReminderOffsets(
        !isSharedWorkspace && draftDate && openDraft.plannedStartTime
          ? [15]
          : [],
      )
      setChecklist([])
      setNote(openDraft.note ?? '')
    }
    setIsOpen(true)
  }

  const isReminderAvailable =
    !isSharedWorkspace && Boolean(plannedDate && plannedStartTime)
  const isRoutineLikeTaskType = taskType === 'routine'
  const canUseRecurrence = !isRoutineLikeTaskType
  const composerTitle =
    taskType === 'routine' || defaultTaskType === 'routine'
      ? 'Новая рутина'
      : 'Новая задача'
  const titleFieldLabel = 'Задача'
  const compact =
    checklist.length > 0 && !isSharedWorkspace && !isRoutineLikeTaskType
  const submitLabel = compact ? 'Создать задачу' : 'Добавить задачу'

  useEffect(() => {
    const wasAvailable = reminderAvailabilityRef.current

    if (!isReminderAvailable) {
      if (wasAvailable || reminderOffsets.length > 0) {
        setReminderOffsets([])
      }
      reminderAvailabilityRef.current = false
      return
    }

    if (!wasAvailable) {
      setReminderOffsets([15])
    }

    reminderAvailabilityRef.current = true
  }, [isReminderAvailable, reminderOffsets.length])

  function handlePlannedDateChange(
    nextPlannedDate: string,
    source: 'manual' | 'shortcut' = 'manual',
  ) {
    setPlannedDate(nextPlannedDate)
    setDateSource((current) => (current === 'fixedDraft' ? current : source))

    if (!nextPlannedDate) {
      setPlannedStartTime('')
      setPlannedEndTime('')
    }
  }

  function handleDateShortcut(daysFromToday: number) {
    handlePlannedDateChange(
      addDateDays(getTodayDate(plannerTimeZone), daysFromToday),
      'shortcut',
    )
  }

  function handlePlannedStartTimeChange(nextStartTime: string) {
    setPlannedStartTime(nextStartTime)

    if (!nextStartTime) {
      setPlannedEndTime('')
    }
  }

  function handleRecurrenceChange(nextForm: TaskRecurrenceFormState) {
    setRecurrenceForm(nextForm)
  }

  function buildCurrentTaskInput(): NewTaskInput | null {
    const input = buildTaskComposerTaskInput({
      assigneeUserId,
      canUseRecurrence,
      icon,
      initialPlannedDate,
      isImportant,
      isSharedWorkspace: Boolean(isSharedWorkspace),
      note,
      necessity,
      plannedDate,
      plannedEndTime,
      plannedStartTime,
      preservePlannedDate: dateSource !== 'manual',
      plannerTimeZone,
      projectId,
      recurrenceForm,
      reminderOffsets,
      requiresConfirmation,
      resource,
      routineForm,
      spheres,
      taskType,
      title,
      todayKey,
    })
    const groups = cleanChecklist(checklist)
    return input && groups.length ? { ...input, checklist: groups } : input
  }

  function resetForm() {
    setTitle('')
    setIcon('')
    setTaskType(defaultTaskKind)
    setIsImportant(defaultIsImportant)
    setNecessity('desired')
    setResource('')
    setRoutineForm(createDefaultRoutineTaskForm())
    setRecurrenceForm(createDefaultTaskRecurrenceForm())
    setProjectId('')
    setAssigneeUserId('')
    setRequiresConfirmation(false)
    setPlannedDate(initialPlannedDate ?? '')
    setPlannedStartTime('')
    setDateSource('manual')
    setPlannedEndTime('')
    setReminderOffsets([])
    reminderAvailabilityRef.current = false
    setChecklist([])
    setNote('')
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()

    if (submitLockRef.current || checklistRef.current?.validate() === false) {
      return
    }

    const input = buildCurrentTaskInput()

    if (!input) {
      return
    }

    submitLockRef.current = true
    setIsSubmitting(true)
    let isCreated = false

    try {
      isCreated = await addTask(input)

      if (!isCreated) {
        return
      }

      resetForm()
      setIsOpen(false)
      onClose?.()
    } finally {
      submitLockRef.current = false
      setIsSubmitting(false)
    }

    if (isCreated) {
      await onTaskCreated?.(input)
    }
  }

  function openComposer() {
    if (submitLockRef.current) {
      return
    }

    setIsOpen(true)
  }

  function cancelComposer() {
    if (submitLockRef.current) return
    resetForm()
    closeComposer()
  }

  function closeComposer() {
    if (!submitLockRef.current) {
      setIsOpen(false)
      onClose?.()
    }
  }

  const details = (
    <TaskComposerDetailsFields
      compact={compact}
      assigneeUserId={assigneeUserId}
      canUseRecurrence={canUseRecurrence}
      confirmationFieldId={confirmationFieldId}
      icon={icon}
      isReminderAvailable={isReminderAvailable}
      isRoutineLikeTaskType={isRoutineLikeTaskType}
      isSharedWorkspace={Boolean(isSharedWorkspace)}
      plannedDate={plannedDate}
      plannedEndTime={plannedEndTime}
      plannedStartTime={plannedStartTime}
      projectId={projectId}
      necessity={necessity}
      recurrenceForm={recurrenceForm}
      reminderOffsets={reminderOffsets}
      requiresConfirmation={requiresConfirmation}
      resource={resource}
      routineForm={routineForm}
      showTimeFields={showTimeFields}
      spheres={spheres}
      uploadedIcons={uploadedIcons}
      workspaceUsers={workspaceUsers}
      onAssigneeUserIdChange={setAssigneeUserId}
      onIconChange={setIcon}
      onPlannedEndTimeChange={setPlannedEndTime}
      onProjectIdChange={setProjectId}
      onNecessityChange={setNecessity}
      onRecurrenceChange={handleRecurrenceChange}
      onReminderOffsetsChange={setReminderOffsets}
      onRequiresConfirmationChange={setRequiresConfirmation}
      onResourceChange={setResource}
      onRoutineFormChange={setRoutineForm}
    />
  )
  return (
    <>
      {hideOpenButton ? null : (
        <TaskComposerOpenButton
          ariaLabel={openButtonAriaLabel}
          buttonRef={openButtonRef}
          desktopHidden={desktopOpenButtonHidden}
          label={openButtonLabel}
          mode={mobileOpenButtonMode}
          onOpen={openComposer}
        />
      )}

      {isOpen && typeof document !== 'undefined'
        ? createPortal(
            <ModalSurface
              className={styles.modalOverlay}
              role="dialog"
              aria-modal="true"
              aria-labelledby={titleId}
              aria-busy={isSubmitting || undefined}
            >
              <button
                className={styles.backdropButton}
                type="button"
                tabIndex={-1}
                aria-label="Закрыть окно создания задачи"
                disabled={isSubmitting}
                onClick={closeComposer}
              />

              <form
                className={styles.panel}
                data-checklist={compact || undefined}
                onSubmit={(event) => {
                  void handleSubmit(event)
                }}
              >
                <TaskComposerModalHeader
                  isCloseDisabled={isSubmitting}
                  isSubmitDisabled={!title.trim() || isSubmitting}
                  isSubmitting={isSubmitting}
                  submitLabel={submitLabel}
                  title={composerTitle}
                  titleId={titleId}
                  onClose={closeComposer}
                />

                <div className={styles.formScroller}>
                  <div className={styles.formColumns}>
                    <TaskComposerPrimaryFields
                      details={details}
                      compact={compact}
                      isImportant={isImportant}
                      note={note}
                      plannedDate={plannedDate}
                      plannedEndTime={plannedEndTime}
                      plannedStartTime={plannedStartTime}
                      showTimeFields={showTimeFields}
                      title={title}
                      titleFieldLabel={titleFieldLabel}
                      titleInputRef={titleInputRef}
                      todayKey={todayKey}
                      onDateShortcut={handleDateShortcut}
                      onImportantChange={setIsImportant}
                      onNoteChange={setNote}
                      onPlannedDateChange={handlePlannedDateChange}
                      onPlannedEndTimeChange={setPlannedEndTime}
                      onPlannedStartTimeChange={handlePlannedStartTimeChange}
                      onTitleChange={setTitle}
                    >
                      <TaskChecklistEditor
                        ref={checklistRef}
                        className={styles.checklist}
                        value={checklist}
                        onChange={setChecklist}
                        disabled={isSubmitting}
                      />
                    </TaskComposerPrimaryFields>
                  </div>

                  <TaskComposerFooter
                    onCancel={compact ? cancelComposer : undefined}
                    isSubmitDisabled={!title.trim() || isSubmitting}
                    isSubmitting={isSubmitting}
                    submitLabel={submitLabel}
                  />
                </div>
              </form>
            </ModalSurface>,
            document.body,
          )
        : null}
    </>
  )
}

function restoreCssVariable(
  style: CSSStyleDeclaration,
  propertyName: string,
  previousValue: string,
): void {
  if (previousValue) {
    style.setProperty(propertyName, previousValue)
    return
  }

  style.removeProperty(propertyName)
}

function normalizeTaskComposerTaskType(
  taskType: TaskTypeValue | undefined,
): TaskTypeValue {
  if (taskType === 'habit') {
    return ''
  }

  return taskType ?? ''
}
