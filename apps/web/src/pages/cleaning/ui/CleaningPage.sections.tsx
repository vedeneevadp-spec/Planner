import {
  type CleaningFrequencyType,
  type CleaningListResponse,
  type CleaningPriority,
  type CleaningTaskRecord,
  type CleaningTaskScope,
  type CleaningTaskStateRecord,
  type CleaningTaskUpdateInput,
  type CleaningTaskWithState,
  type CleaningZoneRecord,
  type CleaningZoneUpdateInput,
} from '@planner/contracts'
import { type FormEvent, type ReactNode, useState } from 'react'

import { previewCleaningTaskDueDate } from '@/features/cleaning'
import { cx } from '@/shared/lib/classnames'
import { formatShortDate } from '@/shared/lib/date'
import {
  CheckIcon,
  ChevronRightIcon,
  CloseIcon,
  EditIcon,
  TrashIcon,
} from '@/shared/ui/Icon'
import { SelectPicker } from '@/shared/ui/SelectPicker'

import {
  formatCleaningDueDate,
  formatFrequency,
  formatPostponeCount,
  getFrequencyUnitOptions,
  getHistoryActionLabel,
  getWeekdayLabel,
  getWeekdayShortLabel,
  PRIORITY_LABELS,
  type WeekdayOption,
} from './CleaningPage.model'
import styles from './CleaningPage.module.css'

interface TaskListProps {
  isBusy: boolean
  items: CleaningTaskWithState[]
  showZone?: boolean
  onComplete: (taskId: string) => void
  onPostpone?: (taskId: string) => void
  onSkip?: (taskId: string) => void
}

export function TaskSection(
  props: TaskListProps & {
    emptyMessage?: string
    emptyAction?: ReactNode
    onPostpone: (taskId: string) => void
    onSkip: (taskId: string) => void
    title: string
  },
) {
  return (
    <section className={styles.taskSection} id="cleaning-tasks">
      <div className={styles.panelHeader}>
        <h3>{props.title}</h3>
        <span className={styles.badge}>{props.items.length}</span>
      </div>

      <TaskSectionContent {...props} />
    </section>
  )
}

export function CollapsibleTaskSection(
  props: TaskListProps & {
    emptyMessage?: string
    title: string
  },
) {
  return (
    <details className={cx(styles.taskSection, styles.collapsibleTaskSection)}>
      <summary className={styles.collapsibleTaskSummary}>
        <span className={styles.collapsibleTaskTitle}>
          <ChevronRightIcon
            className={styles.collapsibleTaskChevron}
            size={17}
            strokeWidth={2}
          />
          <span>{props.title}</span>
        </span>
        <span className={styles.badge}>{props.items.length}</span>
      </summary>

      <TaskSectionContent {...props} showZone />
    </details>
  )
}

function TaskSectionContent(
  props: TaskListProps & {
    emptyMessage?: string
    emptyAction?: ReactNode
  },
) {
  if (props.items.length === 0) {
    return (
      <div className={styles.taskSectionEmpty}>
        <p className={styles.emptyCopy}>
          {props.emptyMessage ?? 'Здесь пока нет задач.'}
        </p>
        {props.emptyAction}
      </div>
    )
  }

  const hasSecondaryActions = Boolean(props.onPostpone || props.onSkip)
  const usesCompactHeader = Boolean(props.showZone && !hasSecondaryActions)

  return (
    <div className={styles.taskGrid}>
      {props.items.map((item) => (
        <article key={item.task.id} className={styles.taskCard}>
          {usesCompactHeader ? (
            <div className={styles.postponedTaskTopRow}>
              <p className={styles.taskZoneLabel}>
                {item.zone?.title ?? 'Без зоны'}
              </p>
              <div className={styles.postponedTaskMeta}>
                <span
                  className={cx(
                    styles.priorityBadge,
                    item.task.priority === 'high' && styles.priorityHigh,
                  )}
                >
                  {PRIORITY_LABELS[item.task.priority]}
                </span>
                {item.task.estimatedMinutes ? (
                  <span className={styles.durationBadge}>
                    {item.task.estimatedMinutes} мин
                  </span>
                ) : null}
              </div>
              <CompleteTaskButton
                compact
                isBusy={props.isBusy}
                taskId={item.task.id}
                taskTitle={item.task.title}
                onComplete={props.onComplete}
              />
            </div>
          ) : null}
          <div className={styles.taskCardHeader}>
            <div>
              {props.showZone && !usesCompactHeader ? (
                <p className={styles.taskZoneLabel}>
                  {item.zone?.title ?? 'Без зоны'}
                </p>
              ) : null}
              <h4>{item.task.title}</h4>
            </div>
            {!usesCompactHeader ? (
              <div className={styles.taskCardHeaderActions}>
                <span
                  className={cx(
                    styles.priorityBadge,
                    item.task.priority === 'high' && styles.priorityHigh,
                  )}
                >
                  {PRIORITY_LABELS[item.task.priority]}
                </span>
              </div>
            ) : null}
          </div>

          {!usesCompactHeader && item.task.estimatedMinutes ? (
            <div className={styles.metaLine}>
              <span>{item.task.estimatedMinutes} мин</span>
            </div>
          ) : null}

          <div className={styles.taskStateLine}>
            {item.state.postponeCount > 0 ? (
              <span>
                Отложено: {formatPostponeCount(item.state.postponeCount)}
              </span>
            ) : null}
            <span>
              Последнее:{' '}
              {item.state.lastCompletedAt
                ? formatShortDate(item.state.lastCompletedAt.slice(0, 10))
                : 'нет'}
            </span>
            <span>
              Следующее:{' '}
              {item.state.nextDueAt
                ? formatShortDate(item.state.nextDueAt)
                : 'сейчас'}
            </span>
          </div>

          {hasSecondaryActions ? (
            <div className={styles.actionRow}>
              <CompleteTaskButton
                isBusy={props.isBusy}
                taskId={item.task.id}
                taskTitle={item.task.title}
                onComplete={props.onComplete}
              />
              {props.onPostpone ? (
                <button
                  className={styles.softButton}
                  type="button"
                  disabled={props.isBusy}
                  onClick={() => {
                    props.onPostpone?.(item.task.id)
                  }}
                >
                  <EditIcon size={16} strokeWidth={2.1} />
                  <span>Отложить</span>
                </button>
              ) : null}
              {props.onSkip ? (
                <button
                  className={styles.softButton}
                  type="button"
                  disabled={props.isBusy}
                  onClick={() => {
                    props.onSkip?.(item.task.id)
                  }}
                >
                  <CloseIcon size={16} strokeWidth={2.1} />
                  <span>Пропустить</span>
                </button>
              ) : null}
            </div>
          ) : null}
        </article>
      ))}
    </div>
  )
}

function CompleteTaskButton(props: {
  compact?: boolean
  isBusy: boolean
  taskId: string
  taskTitle: string
  onComplete: (taskId: string) => void
}) {
  return (
    <button
      className={cx(
        styles.doneButton,
        props.compact && styles.inlineDoneButton,
      )}
      type="button"
      disabled={props.isBusy}
      aria-label={`Отметить «${props.taskTitle}» выполненной`}
      onClick={() => {
        props.onComplete(props.taskId)
      }}
    >
      <CheckIcon size={16} strokeWidth={2.15} />
      <span className={styles.doneButtonLabel}>Сделано</span>
    </button>
  )
}

export function ZonePicker(props: {
  disabled: boolean
  isGeneralSelected?: boolean | undefined
  selectedZone: CleaningZoneRecord | null
  zones: CleaningZoneRecord[]
  onSelectGeneral?: (() => void) | undefined
  onSelect: (zoneId: string) => void
}) {
  const [isOpen, setIsOpen] = useState(false)
  const selectedZone = props.isGeneralSelected
    ? null
    : (props.selectedZone ?? props.zones[0] ?? null)
  const hasOptions = props.zones.length > 0 || Boolean(props.onSelectGeneral)

  return (
    <div
      className={styles.zonePicker}
      onBlur={(event) => {
        const nextTarget = event.relatedTarget

        if (
          !(nextTarget instanceof Node) ||
          !event.currentTarget.contains(nextTarget)
        ) {
          setIsOpen(false)
        }
      }}
    >
      <button
        className={styles.zoneSelectButton}
        type="button"
        disabled={props.disabled || !hasOptions}
        aria-expanded={isOpen}
        aria-haspopup="listbox"
        onClick={() => {
          setIsOpen((current) => !current)
        }}
      >
        {props.isGeneralSelected ? (
          <>
            <span className={styles.zoneSelectDay}>*</span>
            <span className={styles.zoneSelectText}>
              <strong>Прочая уборка</strong>
              <small>без зоны и дня недели</small>
            </span>
          </>
        ) : selectedZone ? (
          <>
            <span className={styles.zoneSelectDay}>
              {getWeekdayShortLabel(selectedZone.dayOfWeek)}
            </span>
            <span className={styles.zoneSelectText}>
              <strong>{selectedZone.title}</strong>
              <small>
                {getWeekdayLabel(selectedZone.dayOfWeek)} ·{' '}
                {selectedZone.isActive ? 'активна' : 'выключена'}
              </small>
            </span>
          </>
        ) : (
          <span className={styles.zoneSelectText}>
            <strong>Выберите зону</strong>
          </span>
        )}
        <span className={styles.zoneSelectChevron} aria-hidden="true">
          ⌄
        </span>
      </button>

      {isOpen ? (
        <div className={styles.zoneSelectMenu} role="listbox" tabIndex={-1}>
          {props.zones.map((zone) => (
            <button
              key={zone.id}
              className={cx(
                styles.zoneSelectOption,
                selectedZone?.id === zone.id && styles.zoneSelectOptionActive,
              )}
              type="button"
              role="option"
              aria-selected={selectedZone?.id === zone.id}
              onClick={() => {
                setIsOpen(false)
                props.onSelect(zone.id)
              }}
            >
              <span>{getWeekdayShortLabel(zone.dayOfWeek)}</span>
              <strong>{zone.title}</strong>
              <small>{zone.isActive ? 'активна' : 'выключена'}</small>
            </button>
          ))}
          {props.onSelectGeneral ? (
            <button
              className={cx(
                styles.zoneSelectOption,
                props.isGeneralSelected && styles.zoneSelectOptionActive,
              )}
              type="button"
              role="option"
              aria-selected={props.isGeneralSelected ?? false}
              onClick={() => {
                setIsOpen(false)
                props.onSelectGeneral?.()
              }}
            >
              <span>*</span>
              <strong>Прочая уборка</strong>
              <small>без зоны</small>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

export function ZoneSettings(props: {
  availableWeekdays: WeekdayOption[]
  disabled: boolean
  removed?: boolean
  zone: CleaningZoneRecord
  onRemove: () => void
  onSave: (input: CleaningZoneUpdateInput) => void
  onUpdate: (input: CleaningZoneUpdateInput) => void
}) {
  const locked = props.disabled || !!props.removed
  const [title, setTitle] = useState(props.zone.title)
  const [original] = useState(props.zone)
  // Activity can change independently while editing these fields.
  const expectedVersion =
    original.title === props.zone.title &&
    original.description === props.zone.description &&
    original.dayOfWeek === props.zone.dayOfWeek
      ? props.zone.version
      : original.version
  const [description, setDescription] = useState(props.zone.description)
  const [dayOfWeek, setDayOfWeek] = useState(props.zone.dayOfWeek)
  const dayTaken =
    dayOfWeek !== props.zone.dayOfWeek &&
    !props.availableWeekdays.some((day) => day.value === dayOfWeek)

  return (
    <form
      className={styles.zoneSettings}
      onSubmit={(event) => {
        event.preventDefault()
        if (locked || dayTaken) return
        props.onSave({
          dayOfWeek,
          description: description.trim(),
          expectedVersion,
          title: title.trim(),
        })
      }}
    >
      <input
        type="text"
        value={title}
        maxLength={80}
        readOnly={props.removed}
        disabled={props.disabled}
        onChange={(event) => {
          setTitle(event.target.value)
        }}
      />
      <SelectPicker
        value={String(dayOfWeek)}
        placeholder={getWeekdayLabel(dayOfWeek)}
        disabled={locked}
        ariaLabel="День зоны"
        options={props.availableWeekdays.map((day) => ({
          label: day.label,
          value: String(day.value),
        }))}
        onChange={(nextValue) => {
          setDayOfWeek(Number(nextValue))
        }}
      />
      <input
        type="text"
        value={description}
        maxLength={600}
        readOnly={props.removed}
        disabled={props.disabled}
        onChange={(event) => {
          setDescription(event.target.value)
        }}
      />
      {props.removed ? (
        <p role="alert" className={styles.emptyCopy}>
          Зона удалена. Скопируйте нужный текст перед закрытием.
        </p>
      ) : dayTaken ? (
        <p role="alert" className={styles.emptyCopy}>
          Этот день уже занят. Выберите другой день.
        </p>
      ) : (
        <p className={styles.emptyCopy}>
          При смене дня ближайшие сроки пересчитаются по частоте задач. Явные
          переносы сохранятся до выполнения или пропуска.
        </p>
      )}
      <div className={styles.zoneSettingsActions}>
        <button
          className={styles.iconButton}
          type="submit"
          disabled={locked || dayTaken}
          aria-label="Сохранить зону"
        >
          <CheckIcon size={17} strokeWidth={2.15} />
        </button>
        <ActiveSwitch
          checked={props.zone.isActive}
          disabled={locked}
          label={props.zone.isActive ? 'Выключить зону' : 'Включить зону'}
          onClick={() => {
            props.onUpdate({ isActive: !props.zone.isActive })
          }}
        />
        <button
          className={styles.iconButtonDanger}
          type="button"
          disabled={locked}
          aria-label="Удалить зону"
          onClick={props.onRemove}
        >
          <TrashIcon size={17} strokeWidth={2.1} />
        </button>
      </div>
    </form>
  )
}

export function ZoneTaskRow(props: {
  disabled: boolean
  removed: boolean
  isEditing: boolean
  onEditChange: (editing: boolean) => void
  history: CleaningListResponse['history']
  state: CleaningTaskStateRecord | undefined
  task: CleaningTaskRecord
  zones: CleaningZoneRecord[]
  onRemove: () => void
  onUpdate: (input: CleaningTaskUpdateInput) => Promise<unknown> | void
}) {
  const locked = props.disabled || props.removed
  const { isEditing, onEditChange } = props

  return (
    <div className={styles.zoneTaskRow}>
      <div className={styles.zoneTaskMain}>
        <strong>{props.task.title}</strong>
        <span>
          {props.state?.postponeCount
            ? `Отложено ${formatPostponeCount(props.state.postponeCount)}`
            : 'в цикле'}{' '}
          · {formatFrequency(props.task)}
        </span>
        {props.state?.nextDueAt ? (
          <span className={styles.zoneTaskDueDate}>
            Следующий срок: {formatCleaningDueDate(props.state.nextDueAt)}
          </span>
        ) : null}
      </div>
      <div className={cx(styles.zoneTaskField, styles.zoneTaskPriorityField)}>
        <span className={styles.fieldLabel}>Приоритет</span>
        <SelectPicker
          className={styles.zoneTaskPriority}
          value={props.task.priority}
          disabled={locked}
          ariaLabel="Приоритет задачи"
          options={Object.entries(PRIORITY_LABELS).map(([value, label]) => ({
            label,
            value,
          }))}
          onChange={(nextValue) => {
            void props.onUpdate({ priority: nextValue as CleaningPriority })
          }}
        />
      </div>
      <label className={cx(styles.zoneTaskField, styles.zoneTaskMinutesField)}>
        <span className={styles.fieldLabel}>Мин</span>
        <input
          className={styles.zoneTaskMinutes}
          type="number"
          min={1}
          value={props.task.estimatedMinutes ?? ''}
          placeholder="мин"
          disabled={locked}
          aria-label="Длительность задачи"
          onChange={(event) => {
            void props.onUpdate({
              estimatedMinutes: event.target.value
                ? Number(event.target.value)
                : null,
            })
          }}
        />
      </label>
      <div className={styles.zoneTaskActions}>
        <button
          className={cx(
            styles.iconButton,
            isEditing && styles.iconButtonActive,
          )}
          type="button"
          disabled={props.disabled}
          aria-label={
            isEditing
              ? `Скрыть редактирование задачи «${props.task.title}»`
              : `Редактировать задачу «${props.task.title}»`
          }
          aria-expanded={isEditing}
          onClick={() => onEditChange(!isEditing)}
        >
          <EditIcon size={17} strokeWidth={2.1} />
        </button>
        <ActiveSwitch
          className={styles.zoneTaskSwitch}
          checked={props.task.isActive}
          disabled={locked}
          label={props.task.isActive ? 'Выключить задачу' : 'Включить задачу'}
          onClick={() => {
            void props.onUpdate({ isActive: !props.task.isActive })
          }}
        />
        <button
          className={cx(styles.iconButtonDanger, styles.zoneTaskDelete)}
          type="button"
          disabled={locked}
          aria-label={`Удалить ${props.task.title}`}
          onClick={props.onRemove}
        >
          <TrashIcon size={17} strokeWidth={2.1} />
        </button>
      </div>
      {isEditing ? (
        <ZoneTaskEditor
          disabled={props.disabled}
          removed={props.removed}
          history={props.history}
          state={props.state}
          task={props.task}
          zones={props.zones}
          onCancel={() => onEditChange(false)}
          onSave={async (input) => {
            await props.onUpdate(input)
            onEditChange(false)
          }}
        />
      ) : null}
    </div>
  )
}

function ZoneTaskEditor(props: {
  disabled: boolean
  removed: boolean
  history: CleaningListResponse['history']
  state: CleaningTaskStateRecord | undefined
  task: CleaningTaskRecord
  zones: CleaningZoneRecord[]
  onCancel: () => void
  onSave: (input: CleaningTaskUpdateInput) => Promise<void> | void
}) {
  const locked = props.disabled || props.removed
  const [title, setTitle] = useState(props.task.title)
  const [original] = useState(props.task)
  const [placement, setPlacement] = useState<{
    scope: CleaningTaskScope
    zoneId: string
  }>()
  const expectedVersion =
    original.title === props.task.title &&
    original.frequencyType === props.task.frequencyType &&
    getEditableFrequencyInterval(original) ===
      getEditableFrequencyInterval(props.task) &&
    (!placement ||
      (original.scope === props.task.scope &&
        original.zoneId === props.task.zoneId))
      ? props.task.version
      : original.version
  const [frequencyType, setFrequencyType] = useState<CleaningFrequencyType>(
    props.task.frequencyType,
  )
  const [frequencyInterval, setFrequencyInterval] = useState(() =>
    getEditableFrequencyInterval(props.task),
  )
  const scope = placement?.scope ?? props.task.scope
  const zoneId =
    placement?.zoneId ?? props.task.zoneId ?? props.zones[0]?.id ?? ''
  const frequencyUnitOptions = getFrequencyUnitOptions(frequencyInterval)
  const selectedZone = props.zones.find((zone) => zone.id === zoneId) ?? null
  const interval = Math.max(1, Number(frequencyInterval) || 1)
  const previewDate = previewCleaningTaskDueDate(
    {
      ...props.task,
      scope,
      zoneId: scope === 'general' ? null : zoneId,
      frequencyType,
      frequencyInterval: interval,
      customIntervalDays: frequencyType === 'custom' ? interval : null,
    },
    scope === 'zone' ? selectedZone : null,
    props.state,
    props.history,
  )
  const missingZone = scope === 'zone' && !selectedZone
  const canSaveTask = !locked && !missingZone && title.trim().length > 0

  async function handleSaveTask(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()

    if (!canSaveTask) return

    const normalizedInterval = Math.max(1, Number(frequencyInterval) || 1)

    try {
      await props.onSave({
        customIntervalDays:
          frequencyType === 'custom' ? normalizedInterval : null,
        expectedVersion,
        frequencyInterval: normalizedInterval,
        frequencyType,
        scope,
        title: title.trim(),
        zoneId: scope === 'general' ? null : zoneId,
      })
    } catch {
      // mutation state renders the error
    }
  }

  return (
    <form
      className={styles.zoneTaskEditor}
      onSubmit={(event) => {
        void handleSaveTask(event)
      }}
    >
      <label className={cx(styles.taskFormField, styles.zoneTaskTitleEditor)}>
        <span className={styles.fieldLabel}>Название</span>
        <input
          type="text"
          value={title}
          maxLength={140}
          readOnly={props.removed}
          disabled={props.disabled}
          aria-label="Название задачи"
          onChange={(event) => {
            setTitle(event.target.value)
          }}
        />
      </label>
      <fieldset className={cx(styles.taskFormField, styles.repeatField)}>
        <legend className={styles.fieldLabel}>Повторять</legend>
        <div className={styles.repeatControl}>
          <span className={styles.repeatPrefix}>раз в</span>
          <input
            type="number"
            min={1}
            value={frequencyInterval}
            disabled={locked}
            aria-label="Интервал повторения уборки"
            onChange={(event) => {
              setFrequencyInterval(event.target.value)
            }}
          />
          <SelectPicker
            className={styles.repeatUnitPicker}
            value={frequencyType}
            disabled={locked}
            ariaLabel="Единица повторения уборки"
            options={frequencyUnitOptions}
            onChange={(nextValue) => {
              setFrequencyType(nextValue)
            }}
          />
        </div>
      </fieldset>
      <div className={styles.taskFormField}>
        <span className={styles.fieldLabel}>Размещение</span>
        <SelectPicker
          value={scope}
          disabled={locked}
          ariaLabel="Размещение задачи"
          options={[
            { label: 'Зона', value: 'zone' },
            { label: 'Прочая уборка', value: 'general' },
          ]}
          onChange={(scope) => setPlacement({ scope, zoneId })}
        />
      </div>
      {scope === 'zone' ? (
        <div className={styles.taskFormField}>
          <span className={styles.fieldLabel}>Зона</span>
          <SelectPicker
            value={zoneId}
            disabled={locked || props.zones.length === 0}
            ariaLabel="Зона задачи"
            placeholder="Выберите зону"
            options={props.zones.map((zone) => ({
              label: zone.title,
              value: zone.id,
            }))}
            onChange={(zoneId) => setPlacement({ scope, zoneId })}
          />
        </div>
      ) : null}
      {props.removed ? (
        <p role="alert" className={styles.emptyCopy}>
          Задача удалена. Скопируйте нужный текст перед закрытием.
        </p>
      ) : missingZone ? (
        <p role="alert" className={styles.emptyCopy}>
          Зона недоступна. Выберите другую зону или «Прочая уборка».
        </p>
      ) : (
        <p className={styles.emptyCopy}>
          {scope === 'zone'
            ? 'Интервал — минимум между уборками. После него выбирается ближайший день зоны. '
            : ''}
          {previewDate
            ? `Следующий срок: ${formatCleaningDueDate(previewDate)}. `
            : 'Первое выполнение — в ближайший день уборки. '}
          Явный перенос сохраняется до выполнения или пропуска.
        </p>
      )}
      <div className={styles.zoneTaskEditorActions}>
        <button
          className={styles.iconButton}
          type="submit"
          disabled={!canSaveTask}
          aria-label="Сохранить задачу"
        >
          <CheckIcon size={17} strokeWidth={2.15} />
        </button>
        <button
          className={styles.iconButton}
          type="button"
          disabled={props.disabled}
          aria-label="Отменить редактирование задачи"
          onClick={props.onCancel}
        >
          <CloseIcon size={17} strokeWidth={2.1} />
        </button>
      </div>
    </form>
  )
}

export function ZoneStats(props: {
  history: Array<{
    action: string
    date: string
    taskId: string
    zoneId: string | null
  }>
  statesByTaskId: Map<string, CleaningTaskStateRecord>
  tasks: CleaningTaskRecord[]
  zone: CleaningZoneRecord
  isMobileHidden?: boolean | undefined
}) {
  const zoneHistory = props.history.filter(
    (item) => item.zoneId === props.zone.id,
  )
  const completed = zoneHistory.filter((item) => item.action === 'completed')
  const postponed = zoneHistory.filter((item) => item.action === 'postponed')
  const lastCompleted = completed[0]?.date ?? null
  const totalActions = zoneHistory.filter((item) =>
    ['completed', 'postponed', 'skipped'].includes(item.action),
  ).length
  const completionRate =
    totalActions === 0 ? 0 : Math.round((completed.length / totalActions) * 100)
  const mostPostponedTask = props.tasks
    .map((task) => ({
      count: props.statesByTaskId.get(task.id)?.postponeCount ?? 0,
      title: task.title,
    }))
    .sort((left, right) => right.count - left.count)[0]

  return (
    <div
      className={cx(
        styles.zoneStats,
        props.isMobileHidden && styles.zoneStatsMobileHidden,
      )}
    >
      <StatPill
        label="последняя"
        value={lastCompleted ? formatShortDate(lastCompleted) : 'нет'}
      />
      <StatPill label="выполнение" value={`${completionRate}%`} />
      <StatPill
        label="чаще ждёт"
        value={
          mostPostponedTask && mostPostponedTask.count > 0
            ? mostPostponedTask.title
            : 'нет'
        }
      />
      <StatPill label="переносы" value={String(postponed.length)} />
    </div>
  )
}

function getEditableFrequencyInterval(task: CleaningTaskRecord): string {
  if (task.frequencyType === 'custom') {
    return String(task.customIntervalDays ?? task.frequencyInterval)
  }

  return String(task.frequencyInterval)
}

export function HistoryList(props: {
  history: Array<{
    action: string
    date: string
    id: string
    taskId: string
  }>
  tasks: CleaningTaskRecord[]
}) {
  const taskById = new Map(props.tasks.map((task) => [task.id, task]))

  return (
    <section className={styles.historyBlock}>
      <div className={styles.panelHeader}>
        <h3>История зоны</h3>
      </div>
      {props.history.length === 0 ? (
        <p className={styles.emptyCopy}>
          История появится после первых действий.
        </p>
      ) : (
        <div className={styles.historyList}>
          {props.history.slice(0, 8).map((item) => (
            <div key={item.id} className={styles.historyItem}>
              <time>{formatShortDate(item.date)}</time>
              <span>{getHistoryActionLabel(item.action)}</span>
              <strong>{taskById.get(item.taskId)?.title ?? 'Задача'}</strong>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}

export function StatPill(props: { label: string; value: string }) {
  return (
    <div className={styles.statPill}>
      <span>{props.label}</span>
      <strong>{props.value}</strong>
    </div>
  )
}

function ActiveSwitch(props: {
  checked: boolean
  className?: string | undefined
  disabled: boolean
  label: string
  text?: string | undefined
  onClick: () => void
}) {
  return (
    <button
      className={cx(
        styles.switchToggle,
        props.checked && styles.switchToggleChecked,
        props.className,
      )}
      type="button"
      disabled={props.disabled}
      role="switch"
      aria-checked={props.checked}
      aria-label={props.label}
      onClick={props.onClick}
    >
      <span className={styles.switchTrack} aria-hidden="true">
        <span className={styles.switchThumb} />
      </span>
      {props.text ? (
        <span className={styles.switchText}>{props.text}</span>
      ) : null}
    </button>
  )
}
