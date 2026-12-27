import { type TaskRecord, uncheckedItems } from '@planner/contracts'
import { type ReactNode, useEffect, useId } from 'react'
import { createPortal } from 'react-dom'

import { ModalSurface } from '@/shared/ui/PlannerDialog/ModalSurface'

import card from './TaskCard.module.css'
import styles from './TaskChecklist.module.css'

export function TaskChecklistConfirmation({
  task,
  resolve,
  stageTitle,
}: {
  stageTitle?: string
  task: TaskRecord
  resolve: (confirmed: boolean) => void
}) {
  const missing = uncheckedItems(task.checklist)
  return (
    <ChecklistPrompt
      title="Остались неотмеченные пункты"
      cancel="Вернуться к списку"
      confirm={stageTitle ? 'Завершить и создать этап' : 'Всё равно завершить'}
      resolve={resolve}
    >
      <strong>{task.title}</strong>
      <ul>
        {missing.map((item) => (
          <li key={item.id}>
            {item.group && item.group + ' — '}
            {item.title}
          </li>
        ))}
      </ul>
      {stageTitle
        ? 'Завершить задачу с пропусками и создать этап «' + stageTitle + '»?'
        : 'Завершить задачу с этими пропусками?'}
    </ChecklistPrompt>
  )
}

export function ChecklistPrompt({
  title,
  cancel,
  confirm,
  destructive = false,
  resolve,
  children,
}: {
  title: string
  cancel: string
  confirm: string
  destructive?: boolean
  resolve: (confirmed: boolean) => void
  children: ReactNode
}) {
  const titleId = useId()
  const contentId = useId()
  useEffect(() => {
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        resolve(false)
      }
    }
    window.addEventListener('keydown', handleEscape, true)
    return () => window.removeEventListener('keydown', handleEscape, true)
  }, [resolve])

  return createPortal(
    <ModalSurface
      className={card.nextStageOverlay + ' ' + styles.overlay}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={contentId}
    >
      <button
        className={card.nextStageBackdrop}
        type="button"
        tabIndex={-1}
        aria-label="Закрыть"
        onClick={() => resolve(false)}
      />
      <div className={card.nextStagePanel}>
        <div className={card.nextStageHeader}>
          <h3 id={titleId}>{title}</h3>
        </div>
        <div className={styles.warning} id={contentId}>
          {children}
        </div>
        <div className={styles.promptActions}>
          <button
            type="button"
            className={card.primaryButton}
            onClick={() => resolve(false)}
          >
            {cancel}
          </button>
          <button
            type="button"
            className={card.secondaryButton}
            data-destructive={destructive || undefined}
            onClick={() => resolve(true)}
          >
            {confirm}
          </button>
        </div>
      </div>
    </ModalSurface>,
    document.body,
  )
}
