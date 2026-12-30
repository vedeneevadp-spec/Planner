import type {
  WorkspaceGroupRole,
  WorkspaceRole,
  WorkspaceUserRecord,
} from '@planner/contracts'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import type { Sphere } from '@/entities/sphere'
import type { Task, TaskStatus, TaskUpdateInput } from '@/entities/task'
import { cx } from '@/shared/lib/classnames'
import { formatShortDate, formatTimeRange } from '@/shared/lib/date'
import {
  canRenderIconValue,
  CheckIcon,
  IconMark,
  type UploadedIconAsset,
} from '@/shared/ui/Icon'
import { ModalSurface } from '@/shared/ui/PlannerDialog/ModalSurface'

import { getTaskResource } from '../model/resource'
import { getRoutineTaskFrequencyLabel } from '../model/routine-task'
import { resolveTaskCardActionPolicy } from '../model/task-card-policy'
import {
  DEFAULT_TASK_NECESSITY,
  getTaskNecessityLabel,
  getTaskTypeValue,
} from '../model/task-meta'
import { getTaskRecurrenceLabel } from '../model/task-recurrence'
import styles from './TaskCard.module.css'
import { TaskChecklistBadge, TaskChecklistView } from './TaskChecklistView'
import { TaskEditDialog } from './TaskEditDialog'
import { TaskResourceMeter } from './TaskMetaPickers'
import { TaskNextStageDialog } from './TaskNextStageDialog'

const LEGACY_EMPTY_PROJECT_TITLES = new Set([
  'Без сферы',
  'Без проекта',
  'No sphere',
  'No project',
])

function getTaskReminderLabel(
  task: Task,
  isSharedWorkspace: boolean,
): string | null {
  if (
    isSharedWorkspace ||
    !task.plannedDate ||
    !task.plannedStartTime ||
    !task.remindBeforeStart
  ) {
    return null
  }

  const offsets =
    task.reminderOffsets && task.reminderOffsets.length > 0
      ? task.reminderOffsets
      : [15]

  return `Напомнить: ${offsets.map(formatReminderOffset).join(', ')}`
}

function formatReminderOffset(offset: number): string {
  return offset === 60 ? '1 час' : `${offset} мин`
}

function sortChainTasks(tasks: Task[]): Task[] {
  return [...tasks].sort((left, right) => {
    const leftIndex = left.stageIndex ?? Number.MAX_SAFE_INTEGER
    const rightIndex = right.stageIndex ?? Number.MAX_SAFE_INTEGER

    if (leftIndex !== rightIndex) {
      return leftIndex - rightIndex
    }

    if (left.createdAt === right.createdAt) {
      return left.id.localeCompare(right.id)
    }

    return left.createdAt < right.createdAt ? -1 : 1
  })
}

function getTaskStageLabel(task: Task, chainTasks: Task[]): string | null {
  if (!task.chainId || !task.stageIndex) {
    return null
  }

  // В ранее сохранённых цепочках встречаются пропуски и одинаковые номера.
  const position = chainTasks.findIndex((candidate) => candidate.id === task.id)
  return chainTasks.length > 1 && position >= 0
    ? `${position + 1}/${chainTasks.length}`
    : `Этап ${task.stageIndex}`
}

function getTaskStatusLabel(status: TaskStatus): string {
  switch (status) {
    case 'archived':
      return 'Архив'
    case 'done':
      return 'Выполнено'
    case 'in_progress':
      return 'В работе'
    case 'ready_for_review':
      return 'На проверке'
    case 'todo':
      return 'Запланировано'
  }
}

type StageDraft = { title: string; plannedDate: string | null }

interface TaskCardProps {
  allTasks?: Task[] | undefined
  currentActorUserId?: string | undefined
  isSharedWorkspace?: boolean | undefined
  sharedWorkspaceGroupRole?: WorkspaceGroupRole | null | undefined
  sharedWorkspaceRole?: WorkspaceRole | undefined
  workspaceUsers?: WorkspaceUserRecord[] | undefined
  task: Task
  sphere?: Sphere | undefined
  spheres?: Sphere[] | undefined
  todayKey: string
  tomorrowKey: string
  variant?: 'card' | 'compact' | 'detail' | undefined
  tone?: 'default' | 'warning' | 'success'
  isPending?: boolean | undefined
  openViewer?: boolean | undefined
  stageDraft?: {
    value: StageDraft | null
    change: (draft: StageDraft | null) => void
  }
  uploadedIcons?: UploadedIconAsset[] | undefined
  onCreateNextStage?:
    | ((
        taskId: string,
        input: {
          completeCurrent: boolean
          onReturnToChecklist?: () => void
          plannedDate?: string | null | undefined
          title: string
        },
      ) => Promise<unknown> | undefined)
    | undefined
  onCopyToPersonal?: ((taskId: string) => void) | undefined
  onDetachFromChain?: ((taskId: string) => void) | undefined
  onMoveToPersonal?: ((taskId: string) => void) | undefined
  onSetStatus: (taskId: string, status: TaskStatus) => void
  onSetPlannedDate: (taskId: string, plannedDate: string | null) => void
  onUpdate: (taskId: string, input: TaskUpdateInput) => Promise<boolean>
  onRemove: (taskId: string) => void
  onActionMenuOpenChange?:
    ((taskId: string, isOpen: boolean) => void) | undefined
}

export function TaskCard({
  allTasks = [],
  currentActorUserId,
  isSharedWorkspace = false,
  sharedWorkspaceGroupRole,
  sharedWorkspaceRole,
  workspaceUsers = [],
  task,
  sphere,
  spheres = [],
  todayKey,
  tomorrowKey,
  variant = 'card',
  tone = 'default',
  isPending = false,
  openViewer = false,
  stageDraft,
  uploadedIcons = [],
  onCreateNextStage,
  onCopyToPersonal,
  onDetachFromChain,
  onMoveToPersonal,
  onSetStatus,
  onSetPlannedDate,
  onUpdate,
  onRemove,
  onActionMenuOpenChange,
}: TaskCardProps) {
  const [isEditing, setIsEditing] = useState(false)
  const [isViewing, setIsViewing] = useState(openViewer)
  const [localDraft, setLocalDraft] = useState<StageDraft | null>(null)
  const draft = stageDraft?.value ?? localDraft
  const setDraft = stageDraft?.change ?? setLocalDraft
  const [isActionMenuOpen, setIsActionMenuOpen] = useState(false)
  const [nextStageRequest, setNextStageRequest] = useState<{
    completeCurrent: boolean
  } | null>(null)
  const actionMenuRef = useRef<HTMLDivElement | null>(null)
  const realignMenu = useRef<(() => void) | null>(null)
  const isCompactView = variant === 'compact'
  const isDetailView = variant === 'detail'
  const checklistReady = Boolean(
    task.checklist?.length &&
    task.checklist.every((group) => group.items.every((item) => item.checked)),
  )
  const rawProjectTitle = sphere?.name ?? task.project
  const projectTitle = rawProjectTitle.trim()
  const hasProject =
    !isSharedWorkspace &&
    Boolean(projectTitle) &&
    !LEGACY_EMPTY_PROJECT_TITLES.has(projectTitle)
  const taskType = getTaskTypeValue(task)
  const taskResource = getTaskResource(task)
  const reminderLabel = getTaskReminderLabel(task, isSharedWorkspace)
  const chainTasks = useMemo(
    () =>
      task.chainId
        ? sortChainTasks(
            allTasks.filter((candidate) => candidate.chainId === task.chainId),
          )
        : [],
    [allTasks, task.chainId],
  )
  const stageLabel = getTaskStageLabel(task, chainTasks)
  const actionPolicy = resolveTaskCardActionPolicy({
    currentActorUserId,
    isSharedWorkspace,
    sharedWorkspaceGroupRole,
    sharedWorkspaceRole,
    task,
    todayKey,
    tomorrowKey,
  })
  const {
    canCompleteTask,
    canCopyToPersonal,
    canDeleteTask,
    canEditTask,
    canManageSchedule,
    canManageWorkStatus,
    canMoveToPersonal,
    canReopenTask,
    hasActionMenu,
    hasArchiveAction,
    hasMoveToTodayAction,
    hasMoveToTomorrowAction,
    hasPostponeAction,
    hasReviewAction,
    isActiveTask,
    isInProgress,
    isLimitedSharedAssignee,
    isReadyForReview,
  } = actionPolicy
  const hasNextStageAction = Boolean(onCreateNextStage && canEditTask)
  const hasCompleteAndNextStageAction = Boolean(
    onCreateNextStage && isActiveTask && canCompleteTask,
  )
  const hasVisibleActionMenu =
    hasActionMenu || hasNextStageAction || hasCompleteAndNextStageAction
  const scheduleDetails = [
    task.plannedStartTime
      ? formatTimeRange(task.plannedStartTime, task.plannedEndTime)
      : null,
    task.plannedDate && task.plannedDate !== todayKey
      ? formatShortDate(task.plannedDate)
      : null,
  ].filter((value): value is string => Boolean(value))
  const toneClass =
    tone === 'warning'
      ? styles.warning
      : tone === 'success'
        ? styles.success
        : undefined
  const completeTaskButton =
    isActiveTask && canCompleteTask ? (
      <button
        className={cx(
          styles.button,
          styles.iconButton,
          isCompactView && styles.compactCompleteButton,
          checklistReady && styles.checklistReady,
        )}
        type="button"
        disabled={isPending}
        aria-label={
          task.requiresConfirmation
            ? 'Подтвердить выполнение задачи'
            : 'Завершить задачу'
        }
        title={
          task.requiresConfirmation
            ? 'Подтвердить выполнение'
            : checklistReady
              ? 'Все пункты отмечены. Завершить задачу'
              : 'Завершить'
        }
        onClick={() => {
          if (!isDetailView && task.checklist?.length && !checklistReady) {
            setIsViewing(true)
          }
          onSetStatus(task.id, 'done')
        }}
      >
        <CheckIcon size={isCompactView ? 16 : 18} />
      </button>
    ) : null

  useLayoutEffect(() => {
    const anchor = actionMenuRef.current
    const menu = anchor?.querySelector<HTMLElement>('[role="menu"]')
    if (!isActionMenuOpen || !anchor || !menu) return
    // Keep the menu in the card's focus scope while escaping clipping and
    // stacking contexts. Older webviews retain the absolute-position fallback.
    const inTopLayer = typeof menu.showPopover === 'function'
    if (inTopLayer) {
      menu.popover = 'manual'
      menu.showPopover()
    }
    const notification = document.querySelector<HTMLElement>(
      '[data-task-notification]',
    )
    let anchorTop: number
    function positionMenu() {
      if (!menu || !anchor) return
      const bounds = anchor.getBoundingClientRect()
      anchorTop = bounds.top
      const notice = notification?.getBoundingClientRect()
      const gap = 6
      const top = 8
      const left = Math.max(8, bounds.right - menu.offsetWidth)
      const bottom =
        notice && notice.right > left && notice.left < bounds.right
          ? notice.top - gap
          : window.innerHeight - 8
      const above = Math.min(bounds.top - gap, bottom) - top
      const below = bottom - bounds.bottom - gap
      const up = below < menu.scrollHeight + 2 && above > below
      menu.style.maxHeight = Math.max(44, up ? above : below) + 'px'
      const y = up
        ? Math.min(bounds.top - gap, bottom) - menu.offsetHeight
        : bounds.bottom + gap
      if (inTopLayer) {
        menu.style.left = left + 'px'
        menu.style.top = y + 'px'
      } else {
        menu.style.top = y - bounds.top + 'px'
      }
    }
    positionMenu()
    // A banner or a newly synced section can push the trigger out of view
    // without resizing it. Scrolling already updates anchorTop on its own.
    realignMenu.current = () => {
      if (anchor.getBoundingClientRect().top === anchorTop) return
      anchor.scrollIntoView?.({
        block: 'nearest',
        inline: 'nearest',
        behavior: 'instant',
      })
      positionMenu()
    }
    const observer =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(positionMenu)
        : null
    observer?.observe(anchor)
    if (notification) observer?.observe(notification)
    // A top-layer menu is not clipped by the list that contains its trigger.
    const visibility =
      typeof IntersectionObserver !== 'undefined'
        ? new IntersectionObserver((entries) => {
            if (entries.at(-1)?.isIntersecting === false) {
              setIsActionMenuOpen(false)
            }
          })
        : null
    visibility?.observe(anchor)
    window.addEventListener('resize', positionMenu)
    window.addEventListener('scroll', positionMenu, true)
    return () => {
      realignMenu.current = null
      observer?.disconnect()
      visibility?.disconnect()
      window.removeEventListener('resize', positionMenu)
      window.removeEventListener('scroll', positionMenu, true)
      menu.hidePopover?.()
    }
  }, [isActionMenuOpen])

  useLayoutEffect(() => {
    realignMenu.current?.()
  })

  useEffect(() => {
    if (!isActionMenuOpen) {
      return
    }

    function handlePointerDown(event: MouseEvent) {
      if (
        event.target instanceof Node &&
        actionMenuRef.current?.contains(event.target)
      ) {
        return
      }

      setIsActionMenuOpen(false)
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault()
        setIsActionMenuOpen(false)
        actionMenuRef.current
          ?.querySelector('button')
          ?.focus({ preventScroll: true })
      }
    }

    document.addEventListener('mousedown', handlePointerDown)
    window.addEventListener('keydown', handleKeyDown)

    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [isActionMenuOpen])

  useEffect(() => {
    onActionMenuOpenChange?.(task.id, isActionMenuOpen)

    return () => {
      if (isActionMenuOpen) {
        onActionMenuOpenChange?.(task.id, false)
      }
    }
  }, [isActionMenuOpen, onActionMenuOpenChange, task.id])

  function runMenuAction(action: () => void) {
    // Nested dialogs return focus to the trigger, not a removed menu item.
    actionMenuRef.current
      ?.querySelector('button')
      ?.focus({ preventScroll: true })
    setIsActionMenuOpen(false)
    action()
  }

  return (
    <article
      className={cx(
        styles.card,
        toneClass,
        task.importance === 'important' && styles.important,
        isInProgress && styles.inProgress,
        isActionMenuOpen && styles.cardMenuOpen,
        isCompactView && styles.compactCard,
        isDetailView && styles.detailCard,
      )}
    >
      {!isDetailView ? (
        <button
          className={styles.openCardButton}
          type="button"
          aria-label={`Открыть карточку задачи ${task.title}`}
          onClick={() => setIsViewing(true)}
        />
      ) : null}

      <div
        key={variant}
        className={cx(styles.main, isCompactView && styles.compactMain)}
      >
        {isCompactView ? (
          <div className={styles.compactRow}>
            <h4 className={styles.compactTitle}>{task.title}</h4>
            <TaskChecklistBadge task={task} />
            {completeTaskButton ? (
              <div className={styles.quickActions}>{completeTaskButton}</div>
            ) : null}
          </div>
        ) : (
          <>
            <div className={styles.cardHeader}>
              <div className={styles.titleRow}>
                {canRenderIconValue(task.icon, uploadedIcons) ? (
                  <IconMark
                    className={styles.taskIcon}
                    value={task.icon}
                    uploadedIcons={uploadedIcons}
                  />
                ) : null}
                <h4>{task.title}</h4>
              </div>

              <div className={styles.quickActions}>
                {completeTaskButton}

                {hasVisibleActionMenu ? (
                  <div ref={actionMenuRef} className={styles.actionMenuWrap}>
                    <button
                      className={cx(styles.button, styles.iconButton)}
                      type="button"
                      aria-expanded={isActionMenuOpen}
                      aria-haspopup="menu"
                      aria-label={`Действия с задачей ${task.title}`}
                      title="Действия"
                      onClick={() => setIsActionMenuOpen((value) => !value)}
                    >
                      <MoreHorizontalIcon />
                    </button>

                    {isActionMenuOpen ? (
                      <div
                        className={styles.actionMenu}
                        role="menu"
                        aria-label={`Действия с задачей ${task.title}`}
                      >
                        {isActiveTask && canManageSchedule ? (
                          <>
                            {hasMoveToTodayAction ? (
                              <button
                                className={styles.menuItem}
                                type="button"
                                role="menuitem"
                                disabled={isPending}
                                onClick={() =>
                                  runMenuAction(() =>
                                    onSetPlannedDate(task.id, todayKey),
                                  )
                                }
                              >
                                На сегодня
                              </button>
                            ) : null}
                            {hasMoveToTomorrowAction ? (
                              <button
                                className={styles.menuItem}
                                type="button"
                                role="menuitem"
                                disabled={isPending}
                                onClick={() =>
                                  runMenuAction(() =>
                                    onSetPlannedDate(task.id, tomorrowKey),
                                  )
                                }
                              >
                                На завтра
                              </button>
                            ) : null}
                            {hasPostponeAction ? (
                              <button
                                className={styles.menuItem}
                                type="button"
                                role="menuitem"
                                disabled={isPending}
                                onClick={() =>
                                  runMenuAction(() =>
                                    onSetPlannedDate(task.id, null),
                                  )
                                }
                              >
                                Отложить
                              </button>
                            ) : null}
                          </>
                        ) : null}

                        {isActiveTask && canManageWorkStatus ? (
                          <button
                            className={cx(
                              styles.menuItem,
                              isInProgress && styles.menuItemActive,
                            )}
                            type="button"
                            role="menuitem"
                            disabled={
                              isPending ||
                              (isLimitedSharedAssignee && isInProgress)
                            }
                            aria-pressed={isInProgress}
                            onClick={() =>
                              runMenuAction(() =>
                                onSetStatus(
                                  task.id,
                                  isLimitedSharedAssignee
                                    ? 'in_progress'
                                    : isInProgress
                                      ? 'todo'
                                      : 'in_progress',
                                ),
                              )
                            }
                          >
                            В работе
                          </button>
                        ) : null}

                        {hasReviewAction ? (
                          <button
                            className={cx(
                              styles.menuItem,
                              isReadyForReview && styles.menuItemActive,
                            )}
                            type="button"
                            role="menuitem"
                            disabled={isPending}
                            aria-pressed={isReadyForReview}
                            onClick={() =>
                              runMenuAction(() =>
                                onSetStatus(
                                  task.id,
                                  isReadyForReview
                                    ? 'in_progress'
                                    : 'ready_for_review',
                                ),
                              )
                            }
                          >
                            На проверку
                          </button>
                        ) : null}

                        {hasArchiveAction ? (
                          <button
                            className={styles.menuItem}
                            type="button"
                            role="menuitem"
                            disabled={isPending}
                            onClick={() =>
                              runMenuAction(() =>
                                onSetStatus(task.id, 'archived'),
                              )
                            }
                          >
                            В архив
                          </button>
                        ) : null}

                        {onCreateNextStage && canEditTask ? (
                          <button
                            className={styles.menuItem}
                            type="button"
                            role="menuitem"
                            disabled={isPending}
                            onClick={() =>
                              runMenuAction(() =>
                                setNextStageRequest({ completeCurrent: false }),
                              )
                            }
                          >
                            Создать следующий этап
                          </button>
                        ) : null}

                        {onCreateNextStage &&
                        isActiveTask &&
                        canCompleteTask ? (
                          <button
                            className={styles.menuItem}
                            type="button"
                            role="menuitem"
                            disabled={isPending}
                            onClick={() =>
                              runMenuAction(() =>
                                setNextStageRequest({ completeCurrent: true }),
                              )
                            }
                          >
                            Завершить и создать следующий этап
                          </button>
                        ) : null}

                        {!isActiveTask && canReopenTask ? (
                          <button
                            className={styles.menuItem}
                            type="button"
                            role="menuitem"
                            disabled={isPending}
                            onClick={() =>
                              runMenuAction(() => onSetStatus(task.id, 'todo'))
                            }
                          >
                            Вернуть
                          </button>
                        ) : null}

                        {canEditTask ? (
                          <button
                            className={styles.menuItem}
                            type="button"
                            role="menuitem"
                            disabled={isPending}
                            onClick={() =>
                              runMenuAction(() => {
                                setIsEditing(true)
                              })
                            }
                          >
                            Редактировать
                          </button>
                        ) : null}

                        {canCopyToPersonal && onCopyToPersonal ? (
                          <button
                            className={styles.menuItem}
                            type="button"
                            role="menuitem"
                            disabled={isPending}
                            onClick={() =>
                              runMenuAction(() => onCopyToPersonal(task.id))
                            }
                          >
                            Скопировать в личное
                          </button>
                        ) : null}

                        {canMoveToPersonal && onMoveToPersonal ? (
                          <button
                            className={styles.menuItem}
                            type="button"
                            role="menuitem"
                            disabled={isPending}
                            onClick={() =>
                              runMenuAction(() => onMoveToPersonal(task.id))
                            }
                          >
                            Перенести в личное
                          </button>
                        ) : null}

                        {canDeleteTask ? (
                          <button
                            className={cx(
                              styles.menuItem,
                              styles.menuItemDanger,
                            )}
                            type="button"
                            role="menuitem"
                            disabled={isPending}
                            onClick={() =>
                              runMenuAction(() => onRemove(task.id))
                            }
                          >
                            Удалить
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>

            {task.note ? <p className={styles.note}>{task.note}</p> : null}

            {hasProject || scheduleDetails.length > 0 ? (
              <div className={styles.detailRow}>
                {hasProject ? (
                  <span className={styles.projectBadge}>
                    {sphere ? (
                      <span
                        className={styles.projectIcon}
                        style={{ backgroundColor: sphere.color }}
                        aria-hidden="true"
                      >
                        {canRenderIconValue(sphere.icon, uploadedIcons) ? (
                          <IconMark
                            value={sphere.icon}
                            uploadedIcons={uploadedIcons}
                          />
                        ) : null}
                      </span>
                    ) : null}
                    <span>{projectTitle}</span>
                  </span>
                ) : null}
                {scheduleDetails.length > 0 ? (
                  <span className={styles.detailText}>
                    {scheduleDetails.join(' • ')}
                  </span>
                ) : null}
              </div>
            ) : null}

            <div className={styles.meta}>
              {!isDetailView && <TaskChecklistBadge task={task} />}
              {task.necessity !== DEFAULT_TASK_NECESSITY || isDetailView ? (
                <span
                  className={cx(
                    styles.metaChip,
                    styles.necessityChip,
                    task.necessity === 'required' &&
                      styles.necessityChipRequired,
                    task.necessity === 'optional' &&
                      styles.necessityChipOptional,
                  )}
                >
                  {getTaskNecessityLabel(task.necessity)}
                </span>
              ) : null}
              {task.importance === 'important' ? (
                <span className={cx(styles.metaChip, styles.markerChipStrong)}>
                  Важное
                </span>
              ) : null}
              {taskType === 'routine' ? (
                <span className={styles.metaChip}>Рутина</span>
              ) : null}
              {task.routine ? (
                <span className={styles.metaChip}>
                  {getRoutineTaskFrequencyLabel(task.routine)}
                </span>
              ) : null}
              {task.recurrence && taskType !== 'routine' ? (
                <span className={styles.metaChip}>
                  Повтор: {getTaskRecurrenceLabel(task.recurrence)}
                </span>
              ) : null}
              {taskResource !== 0 ? (
                <span className={cx(styles.metaChip, styles.resourceChip)}>
                  <TaskResourceMeter
                    className={styles.cardResourceMeter}
                    value={taskResource}
                  />
                </span>
              ) : null}
              {isSharedWorkspace && task.authorDisplayName ? (
                <span className={styles.metaChip}>
                  Автор: {task.authorDisplayName}
                </span>
              ) : null}
              {isSharedWorkspace && task.assigneeDisplayName ? (
                <span className={styles.metaChip}>
                  Исполнитель: {task.assigneeDisplayName}
                </span>
              ) : null}
              {!isSharedWorkspace && task.sourceWorkspace ? (
                <span
                  className={cx(styles.metaChip, styles.sourceWorkspaceChip)}
                >
                  Из: {task.sourceWorkspace.name}
                </span>
              ) : null}
              {reminderLabel ? (
                <span className={styles.metaChip}>{reminderLabel}</span>
              ) : null}
              {isSharedWorkspace && task.requiresConfirmation ? (
                <span className={cx(styles.metaChip, styles.confirmationChip)}>
                  Требуется подтверждение
                </span>
              ) : null}
              {isReadyForReview ? (
                <span className={cx(styles.metaChip, styles.reviewChip)}>
                  Готово к проверке
                </span>
              ) : null}
              {stageLabel ? (
                <span className={cx(styles.metaChip, styles.chainChip)}>
                  {stageLabel}
                </span>
              ) : null}
            </div>

            {isDetailView && (
              <TaskChecklistView
                task={task}
                editable={isActiveTask && canManageWorkStatus && !isPending}
              />
            )}
            {isDetailView && draft && hasCompleteAndNextStageAction && (
              <button
                type="button"
                className={cx(styles.button, styles.resumeStage)}
                disabled={isPending}
                onClick={() => setNextStageRequest({ completeCurrent: true })}
              >
                Продолжить создание этапа «{draft.title}»
              </button>
            )}
            {isDetailView && chainTasks.length > 0 ? (
              <section className={styles.chainSection}>
                <div className={styles.chainSectionHeader}>
                  <h5>Этапы</h5>
                  <span>{chainTasks.length}</span>
                </div>
                <ol className={styles.chainList}>
                  {chainTasks.map((chainTask, index) => (
                    <li
                      key={chainTask.id}
                      className={cx(
                        styles.chainItem,
                        chainTask.id === task.id && styles.chainItemCurrent,
                      )}
                    >
                      <span className={styles.chainIndex}>{index + 1}</span>
                      <span className={styles.chainBody}>
                        <span className={styles.chainTitle}>
                          {chainTask.title}
                        </span>
                        <span className={styles.chainMeta}>
                          {getTaskStatusLabel(chainTask.status)}
                        </span>
                      </span>
                    </li>
                  ))}
                </ol>
              </section>
            ) : null}
          </>
        )}
      </div>

      {isEditing ? (
        <TaskEditDialog
          currentActorUserId={currentActorUserId}
          isSharedWorkspace={isSharedWorkspace}
          task={task}
          todayKey={todayKey}
          spheres={spheres}
          uploadedIcons={uploadedIcons}
          isPending={isPending}
          onClose={() => setIsEditing(false)}
          onUpdate={onUpdate}
          workspaceUsers={workspaceUsers}
        />
      ) : null}

      {nextStageRequest ? (
        <TaskNextStageDialog
          completeCurrent={nextStageRequest.completeCurrent}
          recurring={task.recurrence?.isActive ?? Boolean(task.routine)}
          defaultTitle={
            nextStageRequest.completeCurrent && draft ? draft.title : task.title
          }
          defaultPlannedDate={
            nextStageRequest.completeCurrent ? (draft?.plannedDate ?? '') : ''
          }
          isPending={isPending}
          onClose={() => {
            if (nextStageRequest.completeCurrent) setDraft(null)
            setNextStageRequest(null)
          }}
          todayKey={todayKey}
          tomorrowKey={tomorrowKey}
          onSubmit={(input) =>
            onCreateNextStage?.(task.id, {
              completeCurrent: nextStageRequest.completeCurrent,
              plannedDate: input.plannedDate,
              title: input.title,
              ...(nextStageRequest.completeCurrent && {
                onReturnToChecklist: () => {
                  setDraft(input)
                  setNextStageRequest(null)
                  if (!isDetailView) setIsViewing(true)
                },
              }),
            })
          }
        />
      ) : null}

      {isViewing && typeof document !== 'undefined'
        ? createPortal(
            <ModalSurface
              className={styles.viewerOverlay}
              role="dialog"
              aria-modal="true"
              aria-label="Карточка задачи"
              onKeyDown={(event) => {
                // React also bubbles key events from the editor and stage portals.
                if (
                  event.key === 'Escape' &&
                  !event.defaultPrevented &&
                  event.target instanceof Node &&
                  event.currentTarget.contains(event.target) &&
                  !event.currentTarget.querySelector('[role="menu"]')
                ) {
                  event.preventDefault()
                  event.stopPropagation()
                  setIsViewing(false)
                }
              }}
            >
              <button
                className={styles.viewerBackdrop}
                type="button"
                aria-label="Закрыть карточку задачи"
                onClick={() => setIsViewing(false)}
              />
              <div className={styles.viewerPanel}>
                <div className={styles.viewerHeader}>
                  <button
                    className={styles.closeButton}
                    type="button"
                    aria-label="Закрыть"
                    onClick={() => setIsViewing(false)}
                  >
                    <span aria-hidden="true">×</span>
                  </button>
                </div>
                <TaskCard
                  allTasks={allTasks}
                  currentActorUserId={currentActorUserId}
                  isSharedWorkspace={isSharedWorkspace}
                  sharedWorkspaceGroupRole={sharedWorkspaceGroupRole}
                  sharedWorkspaceRole={sharedWorkspaceRole}
                  workspaceUsers={workspaceUsers}
                  task={task}
                  sphere={sphere}
                  spheres={spheres}
                  todayKey={todayKey}
                  tomorrowKey={tomorrowKey}
                  variant="detail"
                  stageDraft={{ value: draft, change: setDraft }}
                  tone={tone}
                  isPending={isPending}
                  uploadedIcons={uploadedIcons}
                  onCreateNextStage={onCreateNextStage}
                  onCopyToPersonal={onCopyToPersonal}
                  onDetachFromChain={onDetachFromChain}
                  onMoveToPersonal={onMoveToPersonal}
                  onSetStatus={onSetStatus}
                  onSetPlannedDate={onSetPlannedDate}
                  onUpdate={onUpdate}
                  onRemove={(taskId) => {
                    setIsViewing(false)
                    onRemove(taskId)
                  }}
                />
              </div>
            </ModalSurface>,
            document.body,
          )
        : null}
    </article>
  )
}

function MoreHorizontalIcon() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <circle cx="6" cy="12" r="1.85" fill="currentColor" />
      <circle cx="12" cy="12" r="1.85" fill="currentColor" />
      <circle cx="18" cy="12" r="1.85" fill="currentColor" />
    </svg>
  )
}
