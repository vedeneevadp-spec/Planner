import {
  type FormEvent,
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { flushSync } from 'react-dom'

import type { Sphere } from '@/entities/sphere'
import {
  type Task,
  type TaskScheduleInput,
  type TaskStatus,
  type TaskUpdateInput,
} from '@/entities/task'
import { TaskChecklistView, TaskEditDialog } from '@/entities/task/ui'
import { cx } from '@/shared/lib/classnames'
import { formatShortDate, formatTimeRange } from '@/shared/lib/date'
import {
  CheckIcon,
  EditIcon,
  IconMark,
  MoreIcon,
  TrashIcon,
  type UploadedIconAsset,
} from '@/shared/ui/Icon'
import { ModalSurface } from '@/shared/ui/PlannerDialog/ModalSurface'
import { TimePicker } from '@/shared/ui/TimePicker'

import styles from './CalendarPage.module.css'

interface CalendarDayScheduleDialogProps {
  canCheckItem?: ((task: Task) => boolean) | undefined
  isTaskPending: (taskId: string) => boolean
  onClose: () => void
  onRemove: (taskId: string) => void
  onSetPlannedDate: (taskId: string, plannedDate: string | null) => void
  onSetSchedule: (taskId: string, schedule: TaskScheduleInput) => void
  onSetStatus: (taskId: string, status: TaskStatus) => void
  onUpdate: (taskId: string, input: TaskUpdateInput) => Promise<boolean>
  spheres: Sphere[]
  tasks: Task[]
  todayKey: string
  uploadedIcons?: UploadedIconAsset[] | undefined
}

interface CalendarDayScheduleTaskProps extends Omit<
  CalendarDayScheduleDialogProps,
  'onClose' | 'tasks'
> {
  dateLabel: string
  deferForm: boolean
  task: Task
}

function formatTaskCount(value: number): string {
  const mod100 = value % 100

  if (mod100 >= 11 && mod100 <= 14) {
    return `${value} задач`
  }

  const mod10 = value % 10

  if (mod10 === 1) {
    return `${value} задача`
  }

  if (mod10 >= 2 && mod10 <= 4) {
    return `${value} задачи`
  }

  return `${value} задач`
}

function CalendarDayScheduleTask({
  canCheckItem,
  dateLabel,
  deferForm,
  isTaskPending,
  onRemove,
  onSetPlannedDate,
  onSetSchedule,
  onSetStatus,
  onUpdate,
  spheres,
  task,
  todayKey,
  uploadedIcons = [],
}: CalendarDayScheduleTaskProps) {
  const [isEditing, setIsEditing] = useState(false)
  const [isMenuOpen, setIsMenuOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const isPending = isTaskPending(task.id)
  const [plannedStartTime, setPlannedStartTime] = useState(
    task.plannedStartTime ?? '',
  )
  const [plannedEndTime, setPlannedEndTime] = useState(
    task.plannedEndTime ?? '',
  )
  const isInvalidRange =
    plannedStartTime !== '' &&
    plannedEndTime !== '' &&
    plannedEndTime <= plannedStartTime
  const hasScheduleDraft = plannedStartTime !== '' || plannedEndTime !== ''

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()

    onSetSchedule(task.id, {
      plannedDate: task.plannedDate,
      plannedEndTime: plannedEndTime || null,
      plannedStartTime: plannedStartTime || null,
    })
  }

  function handleClearSchedule() {
    setPlannedStartTime('')
    setPlannedEndTime('')
    onSetSchedule(task.id, {
      plannedDate: task.plannedDate,
      plannedEndTime: null,
      plannedStartTime: null,
    })
  }

  function closeMenu() {
    setIsMenuOpen(false)
  }

  function handleMenuAction(action: () => void) {
    closeMenu()
    action()
  }

  useEffect(() => {
    if (!isMenuOpen || typeof document === 'undefined') {
      return undefined
    }

    function handlePointerDown(event: PointerEvent) {
      if (
        event.target instanceof Node &&
        menuRef.current?.contains(event.target)
      ) {
        return
      }

      closeMenu()
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        closeMenu()
      }
    }

    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)

    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [isMenuOpen])

  return (
    <article
      className={cx(
        styles.taskItem,
        task.importance === 'important' && styles.taskItemImportant,
      )}
    >
      <div className={styles.taskHeader}>
        <div className={styles.taskMain}>
          <div className={styles.taskTitleRow}>
            {task.icon ? (
              <IconMark
                className={styles.taskIcon}
                value={task.icon}
                uploadedIcons={uploadedIcons}
              />
            ) : null}
            <h3>{task.title}</h3>
            {task.project ? (
              <span className={styles.projectChip}>{task.project}</span>
            ) : null}
          </div>
          {task.note ? <p>{task.note}</p> : null}
        </div>
        <div className={styles.taskHeaderActions}>
          <div className={styles.taskMenu} ref={menuRef}>
            <button
              className={styles.menuButton}
              type="button"
              disabled={isPending}
              aria-label="Действия с задачей"
              aria-haspopup="menu"
              aria-expanded={isMenuOpen}
              onClick={() => setIsMenuOpen((current) => !current)}
            >
              <MoreIcon size={18} strokeWidth={2.1} />
            </button>
            {isMenuOpen ? (
              <div className={styles.menuPanel} role="menu">
                <button
                  type="button"
                  role="menuitem"
                  disabled={isPending}
                  onClick={() =>
                    handleMenuAction(() => onSetStatus(task.id, 'done'))
                  }
                >
                  <CheckIcon size={16} />
                  <span>Завершить</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={isPending}
                  onClick={() => handleMenuAction(() => setIsEditing(true))}
                >
                  <EditIcon size={16} />
                  <span>Редактировать</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={isPending}
                  onClick={() =>
                    handleMenuAction(() => onSetPlannedDate(task.id, null))
                  }
                >
                  Отложить
                </button>
                <button
                  className={styles.menuDangerItem}
                  type="button"
                  role="menuitem"
                  disabled={isPending}
                  onClick={() => handleMenuAction(() => onRemove(task.id))}
                >
                  <TrashIcon size={16} />
                  <span>Удалить</span>
                </button>
              </div>
            ) : null}
          </div>
        </div>
      </div>

      <div className={styles.metaRow}>
        <span className={styles.metaChip}>План {dateLabel}</span>
        <span className={styles.metaChip}>
          {task.plannedStartTime
            ? formatTimeRange(task.plannedStartTime, task.plannedEndTime)
            : 'Без времени'}
        </span>
        {task.importance === 'important' ? (
          <span className={cx(styles.metaChip, styles.importantChip)}>
            Важно
          </span>
        ) : null}
      </div>

      {task.checklist?.length ? (
        <TaskChecklistView
          task={task}
          editable={!isPending && Boolean(canCheckItem?.(task))}
        />
      ) : null}
      {deferForm && !hasScheduleDraft ? (
        <div aria-hidden="true" data-schedule-placeholder />
      ) : (
        <form
          className={styles.scheduleForm}
          data-schedule-empty={!hasScheduleDraft || undefined}
          onSubmit={handleSubmit}
        >
          <TimePicker
            className={styles.field}
            label="Старт"
            value={plannedStartTime}
            disabled={isPending}
            onChange={setPlannedStartTime}
          />

          <TimePicker
            className={styles.field}
            label="Финиш"
            value={plannedEndTime}
            disabled={isPending || !plannedStartTime}
            onChange={setPlannedEndTime}
          />

          <button
            className={styles.primaryButton}
            type="submit"
            disabled={isPending || isInvalidRange}
          >
            Сохранить
          </button>
          {hasScheduleDraft ? (
            <button
              className={styles.secondaryButton}
              type="button"
              disabled={isPending}
              onClick={handleClearSchedule}
            >
              Сбросить
            </button>
          ) : null}
        </form>
      )}

      {isInvalidRange ? (
        <p className={styles.helper}>Финиш должен быть позже старта.</p>
      ) : (
        <p className={styles.helper}>
          Если оставить только старт, задача займёт час в таймлайне.
        </p>
      )}

      {isEditing ? (
        <TaskEditDialog
          task={task}
          todayKey={todayKey}
          spheres={spheres}
          uploadedIcons={uploadedIcons}
          isPending={isPending}
          onClose={() => setIsEditing(false)}
          onUpdate={onUpdate}
        />
      ) : null}
    </article>
  )
}

const ScheduleTask = memo(CalendarDayScheduleTask)
const IMMEDIATE_FORM_LIMIT = 32
// В каждой форме два поля времени. Оставляем кадру запас на их отрисовку.
const FORMS_PER_FRAME = 12
// Оба края доступны сразу, в том числе при End и переходе по Shift+Tab.
const EDGE_FORMS = 8

function useScheduleForms(tasks: Task[]) {
  const total = tasks.length
  const list = useRef<HTMLDivElement>(null)
  const [count, setCount] = useState(EDGE_FORMS)
  const [revealed, setRevealed] = useState(() => new Set<number>())
  const loading = total > IMMEDIATE_FORM_LIMIT && count + EDGE_FORMS < total

  // Заголовки и заметки переносятся по-разному. Резервируем место только
  // под одинаковые пустые формы, чтобы длина прокрутки сразу была точной.
  useLayoutEffect(() => {
    const node = list.current
    if (!loading || !node) return
    const measure = () => {
      const form = node.querySelector('form[data-schedule-empty]')
      if (!form) return
      const height = form.getBoundingClientRect().height
      const placeholders = node.querySelectorAll<HTMLElement>(
        '[data-schedule-placeholder]',
      )
      for (const placeholder of placeholders) {
        placeholder.style.height = `${height}px`
      }
    }
    // End может опередить resize. Уточняем высоту до штатной прокрутки.
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'End') measure()
    }
    measure()
    window.addEventListener('resize', measure)
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('resize', measure)
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [loading, tasks])

  useEffect(() => {
    if (!loading) return
    let frame = requestAnimationFrame(appendBatch)
    function appendBatch() {
      setCount((current) => current + FORMS_PER_FRAME)
      frame = requestAnimationFrame(appendBatch)
    }

    return () => cancelAnimationFrame(frame)
  }, [loading])

  // При резком переходе в середину не ждём очереди и не загружаем весь список.
  function revealVisibleForms() {
    const cards = list.current?.children
    if (!cards) return
    const visible: number[] = []
    for (let i = count; i < total - EDGE_FORMS; i++) {
      const rect = cards[i]?.getBoundingClientRect()
      if (!rect || rect.top >= window.innerHeight) break
      if (rect.bottom > 0 && !revealed.has(i)) visible.push(i)
    }
    if (visible.length) {
      flushSync(() => setRevealed(new Set([...revealed, ...visible])))
    }
  }

  return {
    list,
    onScroll: loading ? revealVisibleForms : undefined,
    defer: (index: number) =>
      loading &&
      index >= count &&
      index < total - EDGE_FORMS &&
      !revealed.has(index),
  }
}

export function CalendarDayScheduleDialog({
  canCheckItem,
  isTaskPending,
  onClose,
  onRemove,
  onSetPlannedDate,
  onSetSchedule,
  onSetStatus,
  onUpdate,
  spheres,
  tasks,
  todayKey,
  uploadedIcons,
}: CalendarDayScheduleDialogProps) {
  const unscheduledCount = tasks.length
  const unscheduledCountLabel = formatTaskCount(unscheduledCount)
  const { list, defer, onScroll } = useScheduleForms(tasks)
  const day = tasks[0]?.plannedDate
  const dateLabel = day ? formatShortDate(day) : 'без даты'

  return (
    <ModalSurface
      className={styles.taskOverlay}
      role="dialog"
      aria-modal="true"
      aria-labelledby="calendar-day-schedule-title"
      onScroll={onScroll}
    >
      <button
        className={styles.taskOverlayBackdrop}
        type="button"
        aria-label="Закрыть распределение задач"
        onClick={onClose}
      />
      <div className={styles.scheduleOverlayPanel}>
        <div className={styles.scheduleOverlayHeader}>
          <h2 id="calendar-day-schedule-title">
            Распределить {unscheduledCountLabel}
          </h2>
          <button
            className={styles.taskOverlayClose}
            type="button"
            aria-label="Закрыть"
            onClick={onClose}
          >
            <span aria-hidden="true">×</span>
          </button>
        </div>
        <div className={styles.taskList} ref={list}>
          {tasks.map((task, index) => (
            <ScheduleTask
              key={`${task.id}:${task.plannedStartTime ?? ''}:${task.plannedEndTime ?? ''}`}
              dateLabel={dateLabel}
              deferForm={defer(index)}
              task={task}
              todayKey={todayKey}
              spheres={spheres}
              canCheckItem={canCheckItem}
              isTaskPending={isTaskPending}
              uploadedIcons={uploadedIcons}
              onRemove={onRemove}
              onSetPlannedDate={onSetPlannedDate}
              onSetSchedule={onSetSchedule}
              onSetStatus={onSetStatus}
              onUpdate={onUpdate}
            />
          ))}
        </div>
      </div>
    </ModalSurface>
  )
}
