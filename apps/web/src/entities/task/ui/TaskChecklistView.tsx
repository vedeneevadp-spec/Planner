import {
  setChecklistItem,
  type Task,
  type TaskChecklist,
} from '@planner/contracts'
import { useContext, useOptimistic, useTransition } from 'react'

import { TaskChecklistContext } from '../model/checklist-context'
import { ChecklistIcon } from './ChecklistIcon'
import styles from './TaskChecklist.module.css'

function progress(groups: TaskChecklist) {
  let total = 0
  let done = 0
  for (const { items } of groups) {
    total += items.length
    for (const item of items) if (item.checked) done++
  }
  return { total, done }
}

export function TaskChecklistBadge({ task }: { task: Task }) {
  if (!task.checklist?.length) return null
  const { done, total } = progress(task.checklist)
  return (
    <span className={styles.badge} aria-label={`Список ${done} из ${total}`}>
      <ChecklistIcon name="list" />
      {done}/{total}
    </span>
  )
}

export function TaskChecklistView({
  task,
  editable,
}: {
  task: Task
  editable: boolean
}) {
  const update = useContext(TaskChecklistContext)
  const [saving, startTransition] = useTransition()
  const [checklist, mark] = useOptimistic(
    task.checklist ?? [],
    (groups, change: { id: string; checked: boolean }) =>
      setChecklistItem(groups, change.id, change.checked),
  )
  if (!checklist.length) return null
  const { total, done } = progress(checklist)

  return (
    <section className={styles.view} aria-label="Список задачи">
      <div className={styles.heading}>
        <h3>
          <ChecklistIcon name="list" />
          Список
        </h3>
        <span aria-live="polite">
          {done} из {total}
        </span>
        <progress value={done} max={total} aria-label="Выполнено пунктов" />
      </div>
      <div className={styles.groups}>
        {checklist.map((group) => (
          <div key={group.id} className={styles.group}>
            {(group.title || checklist.length > 1) && (
              <div className={styles.groupHeader}>
                <strong>{group.title || 'Без группы'}</strong>
                <span>
                  {group.items.filter((item) => item.checked).length}/
                  {group.items.length}
                </span>
              </div>
            )}
            {group.items.map((item) => (
              <label key={item.id} className={styles.check}>
                <input
                  type="checkbox"
                  checked={item.checked}
                  disabled={
                    !update ||
                    (!editable && !saving) ||
                    task.status === 'done' ||
                    task.status === 'archived'
                  }
                  id={`task-item-${task.id}-${item.id}`}
                  aria-label={
                    group.title ? group.title + ' — ' + item.title : item.title
                  }
                  onChange={(event) => {
                    const checked = event.target.checked
                    startTransition(async () => {
                      mark({ id: item.id, checked })
                      await update?.(task.id, item.id, checked)
                    })
                  }}
                />
                <span>{item.title}</span>
              </label>
            ))}
          </div>
        ))}
      </div>
    </section>
  )
}
