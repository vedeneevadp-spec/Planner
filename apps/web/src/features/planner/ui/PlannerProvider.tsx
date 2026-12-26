import { type TaskRecord, uncheckedItems } from '@planner/contracts'
import {
  lazy,
  type PropsWithChildren,
  Suspense,
  useEffect,
  useRef,
  useState,
} from 'react'

import {
  TaskChecklistConfirmation,
  TaskChecklistContext,
} from '@/entities/task'
import { AsyncLoadErrorBoundary } from '@/shared/ui/AsyncLoadErrorBoundary'
import styles from '@/shared/ui/Snackbar/Snackbar.module.css'

import { PlannerContext } from '../model/planner-context'
import { usePlannerState } from '../model/usePlannerState'

function loadTaskActionSnackbar() {
  return import('./PlannerTaskActionSnackbar').then((module) => ({
    default: module.PlannerTaskActionSnackbar,
  }))
}
const PlannerTaskActionSnackbar = lazy(loadTaskActionSnackbar)

function loadOfflineConflicts() {
  return import('./PlannerOfflineConflicts').then((module) => ({
    default: module.PlannerOfflineConflicts,
  }))
}
const PlannerOfflineConflicts = lazy(loadOfflineConflicts)

export function PlannerProvider({ children }: PropsWithChildren) {
  const [confirmation, setConfirmation] = useState<{
    task: TaskRecord
    resolve: (value: boolean) => void
  } | null>(null)
  const pending = useRef<((value: boolean) => void) | null>(null)
  const planner = usePlannerState(
    (task) =>
      new Promise<boolean>((resolve) => {
        if (pending.current) {
          resolve(false)
          return
        }
        pending.current = resolve
        setConfirmation({
          task,
          resolve: (approved) => {
            pending.current = null
            setConfirmation(null)
            resolve(approved)
            if (!approved) {
              const first = uncheckedItems(task.checklist)[0]
              if (first) {
                requestAnimationFrame(() =>
                  document
                    .getElementById(`task-item-${task.id}-${first.id}`)
                    ?.focus(),
                )
              }
            }
          },
        })
      }),
  )
  useEffect(() => () => pending.current?.(false), [])

  useEffect(() => {
    // Warm the optional UI after authentication so it is available if the
    // connection drops before the first task action. A failed chunk must never
    // unmount the planner or hide the confirmation of a saved offline command.
    const warm = () => {
      void loadTaskActionSnackbar().catch(() => undefined)
      void loadOfflineConflicts().catch(() => undefined)
    }
    warm()
    window.addEventListener('online', warm)
    return () => window.removeEventListener('online', warm)
  }, [])
  const snackbarFallback = planner.taskActionSnackbar ? (
    <div className={styles.snackbar} role="status">
      <span>{planner.taskActionSnackbar.message}</span>
      <button
        className={styles.snackbarCloseButton}
        type="button"
        aria-label="Закрыть уведомление"
        onClick={planner.clearTaskActionSnackbar}
      >
        ×
      </button>
    </div>
  ) : null
  const conflictsFallback = (
    <div role="status">
      Несинхронизированные изменения сохранены на устройстве. Для открытия
      списка восстановите соединение и перезапустите приложение.
    </div>
  )

  return (
    <PlannerContext.Provider value={planner}>
      <TaskChecklistContext.Provider value={planner.updateChecklist}>
        {children}
      </TaskChecklistContext.Provider>
      {confirmation && <TaskChecklistConfirmation {...confirmation} />}
      {planner.conflictedMutationCount > 0 ? (
        <AsyncLoadErrorBoundary fallback={conflictsFallback}>
          <Suspense fallback={conflictsFallback}>
            <PlannerOfflineConflicts planner={planner} />
          </Suspense>
        </AsyncLoadErrorBoundary>
      ) : null}
      {planner.taskActionSnackbar ? (
        <AsyncLoadErrorBoundary fallback={snackbarFallback}>
          <Suspense fallback={snackbarFallback}>
            <PlannerTaskActionSnackbar planner={planner} />
          </Suspense>
        </AsyncLoadErrorBoundary>
      ) : null}
    </PlannerContext.Provider>
  )
}
