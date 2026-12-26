import {
  lazy,
  type PointerEvent,
  Suspense,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'

import { usePlannerTimeZone } from '@/features/session'
import { addDateDays, getTodayDate } from '@/shared/time/time.service'
import styles from '@/shared/ui/Snackbar/Snackbar.module.css'

import type { PlannerState } from '../model/planner.types'

const SNACKBAR_SWIPE_DISMISS_THRESHOLD = 80
const TaskNextStageDialog = lazy(() =>
  import('@/entities/task/ui').then((module) => ({
    default: module.TaskNextStageDialog,
  })),
)

export function PlannerTaskActionSnackbar({
  planner,
}: {
  planner: PlannerState
}) {
  const snackbar = planner.taskActionSnackbar

  if (!snackbar) {
    return null
  }

  return (
    <PlannerTaskActionSnackbarContent
      key={snackbar.id}
      planner={planner}
      snackbar={snackbar}
    />
  )
}

function PlannerTaskActionSnackbarContent({
  planner,
  snackbar,
}: {
  planner: PlannerState
  snackbar: NonNullable<PlannerState['taskActionSnackbar']>
}) {
  const [nextStageTaskId, setNextStageTaskId] = useState<string | null>(null)
  const [swipeOffset, setSwipeOffset] = useState(0)
  const noticeRef = useRef<HTMLDivElement>(null)
  const swipeStartRef = useRef<{
    pointerId: number
    x: number
    y: number
  } | null>(null)
  const plannerTimeZone = usePlannerTimeZone()
  const todayKey = getTodayDate(plannerTimeZone)
  const tomorrowKey = addDateDays(todayKey, 1)
  const actionTaskId = snackbar?.chainCompletionTaskId ?? null
  const nextStageTask = nextStageTaskId
    ? (planner.tasks.find((task) => task.id === nextStageTaskId) ?? null)
    : null

  // На телефоне действия переносятся на несколько строк. Оставляем последнюю
  // задачу доступной для прокрутки, пока уведомление остаётся на экране.
  useLayoutEffect(() => {
    const notice = noticeRef.current
    if (!notice) return
    const style = document.documentElement.style
    const measure = () => {
      const inset = window.innerHeight - notice.getBoundingClientRect().top
      style.setProperty('--task-notification-inset', Math.ceil(inset) + 'px')
    }
    measure()
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    observer?.observe(notice)
    window.addEventListener('resize', measure)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', measure)
      style.removeProperty('--task-notification-inset')
    }
  }, [])

  function handleSnackbarPointerDown(
    event: PointerEvent<HTMLDivElement>,
  ): void {
    if (
      event.button !== 0 ||
      (event.target instanceof Element &&
        event.target.closest('button, a, input, select, textarea'))
    ) {
      return
    }

    swipeStartRef.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
    }
    event.currentTarget.setPointerCapture?.(event.pointerId)
  }

  function handleSnackbarPointerMove(
    event: PointerEvent<HTMLDivElement>,
  ): void {
    const start = swipeStartRef.current

    if (!start || start.pointerId !== event.pointerId) {
      return
    }

    const deltaX = event.clientX - start.x
    const deltaY = event.clientY - start.y

    if (Math.abs(deltaX) > 8 && Math.abs(deltaX) > Math.abs(deltaY)) {
      setSwipeOffset(deltaX)
    }
  }

  function finishSnackbarSwipe(event: PointerEvent<HTMLDivElement>): void {
    const start = swipeStartRef.current

    if (!start || start.pointerId !== event.pointerId) {
      return
    }

    const deltaX = event.clientX - start.x
    const deltaY = event.clientY - start.y
    swipeStartRef.current = null
    event.currentTarget.releasePointerCapture?.(event.pointerId)

    if (
      Math.abs(deltaX) >= SNACKBAR_SWIPE_DISMISS_THRESHOLD &&
      Math.abs(deltaX) > Math.abs(deltaY)
    ) {
      planner.clearTaskActionSnackbar()
      return
    }

    setSwipeOffset(0)
  }

  function cancelSnackbarSwipe(event: PointerEvent<HTMLDivElement>): void {
    swipeStartRef.current = null
    event.currentTarget.releasePointerCapture?.(event.pointerId)
    setSwipeOffset(0)
  }

  const snackbarSwipeStyle =
    swipeOffset === 0
      ? undefined
      : {
          opacity: Math.max(0.35, 1 - Math.abs(swipeOffset) / 240),
          transform: `translateX(${swipeOffset}px)`,
        }

  return (
    <>
      <div
        ref={noticeRef}
        className={styles.snackbar}
        data-task-notification=""
        role="status"
        aria-live="polite"
        style={snackbarSwipeStyle}
        onPointerCancel={cancelSnackbarSwipe}
        onPointerDown={handleSnackbarPointerDown}
        onPointerMove={handleSnackbarPointerMove}
        onPointerUp={finishSnackbarSwipe}
      >
        <span>{snackbar.message}</span>
        <div className={styles.snackbarActions}>
          {actionTaskId ? (
            <button
              className={styles.snackbarButton}
              type="button"
              disabled={planner.isTaskPending(actionTaskId)}
              onClick={() => setNextStageTaskId(actionTaskId)}
            >
              Создать следующий этап
            </button>
          ) : null}
          {snackbar.chainCompletionTaskId ? (
            <button
              className={styles.snackbarButton}
              type="button"
              disabled={planner.isTaskPending(snackbar.chainCompletionTaskId)}
              onClick={() => {
                void planner.closeTaskChain(snackbar.chainCompletionTaskId!)
              }}
            >
              Завершить цепочку
            </button>
          ) : null}
          {snackbar.undo ? (
            <button
              className={styles.snackbarButton}
              type="button"
              disabled={planner.isTaskPending(snackbar.undo.taskId)}
              onClick={() => {
                void planner.undoNextTaskStage(
                  snackbar.undo!.taskId,
                  snackbar.undo!.input,
                )
              }}
            >
              Отменить
            </button>
          ) : null}
          <button
            className={styles.snackbarCloseButton}
            type="button"
            aria-label="Закрыть уведомление"
            onClick={planner.clearTaskActionSnackbar}
          >
            ×
          </button>
        </div>
      </div>

      {nextStageTask ? (
        <Suspense fallback={null}>
          <TaskNextStageDialog
            defaultTitle={nextStageTask.title}
            isPending={planner.isTaskPending(nextStageTask.id)}
            onClose={() => setNextStageTaskId(null)}
            todayKey={todayKey}
            tomorrowKey={tomorrowKey}
            onSubmit={(input) =>
              planner.createNextTaskStage(nextStageTask.id, {
                plannedDate: input.plannedDate,
                title: input.title,
              })
            }
          />
        </Suspense>
      ) : null}
    </>
  )
}
