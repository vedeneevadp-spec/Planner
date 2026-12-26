import {
  mergeChecklistProgress,
  type TaskChecklist,
  taskChecklistSchema,
  type TaskRecord,
  type TaskUpdateInput,
  taskUpdateInputSchema,
} from '@planner/contracts'

import {
  getRoutineTaskFrequencyLabel,
  getTaskNecessityLabel,
  getTaskRecurrenceLabel,
} from '@/entities/task'
import { formatDateOnlyForLocale } from '@/shared/time/time.service'

import type { PlannerOfflineMutationRecord } from './offline-planner-schema'

// Related fields must move together. In particular a time without its zone
// or a project name without its ID is not a valid partial edit.
const fields = [
  ['Название', 'title'],
  ['Заметка', 'note'],
  [
    'Дата и время',
    'plannedDate',
    'plannedStartTime',
    'plannedEndTime',
    'reminderTimeZone',
    'remindBeforeStart',
    'reminderOffsets',
  ],
  ['Срок', 'dueDate'],
  ['Значок', 'icon'],
  ['Сфера', 'projectId', 'project', 'sphereId'],
  ['Ресурс', 'resource'],
  ['Важность', 'importance'],
  ['Необходимость', 'necessity'],
  ['Срочность', 'urgency'],
  ['Повтор', 'recurrence', 'routine'],
  ['Исполнитель', 'assigneeUserId'],
  ['Подтверждение выполнения', 'requiresConfirmation'],
] as const satisfies readonly (readonly [
  string,
  ...(keyof TaskUpdateInput)[],
])[]

function details(task: TaskRecord) {
  return taskUpdateInputSchema.safeParse({
    ...task,
    checklist: undefined,
    reminderTimeZone:
      task.schedule?.kind === 'fixed_zone_datetime'
        ? task.schedule.timeZone
        : undefined,
  })
}

function values(input: TaskUpdateInput, keys: (keyof TaskUpdateInput)[]) {
  return keys.map((key) => {
    if (key === 'remindBeforeStart') return !!input.remindBeforeStart
    if (key === 'reminderOffsets') return input.reminderOffsets ?? []
    if (key === 'icon') return input.icon ?? ''
    if (key === 'recurrence' && input.recurrence) {
      const r = input.recurrence
      return [
        r.seriesId,
        r.frequency,
        r.interval,
        r.daysOfWeek,
        r.startDate,
        r.endDate,
        r.isActive,
      ]
    }
    return input[key] ?? null
  })
}

// Store only the changed field names with a queued full-form write. Otherwise
// old, untouched fields are indistinguishable from deliberate offline edits.
export function changedTaskFields(task: TaskRecord, input: TaskUpdateInput) {
  const base = details(task)
  if (!base.success) return undefined
  const changes: string[] = []
  for (const [, ...keys] of fields) {
    if (
      JSON.stringify(values(base.data, keys)) !==
      JSON.stringify(values(input, keys))
    )
      changes.push(keys[0])
  }
  if (
    input.checklist &&
    JSON.stringify(mergeChecklistProgress(input.checklist)) !==
      JSON.stringify(mergeChecklistProgress(task.checklist ?? []))
  )
    changes.push('checklist')
  return changes
}

function formatDate(value: string | null) {
  return value
    ? formatDateOnlyForLocale({ localDate: value, locale: 'ru-RU' })
    : 'Без даты'
}

function describe(input: TaskUpdateInput, keys: (keyof TaskUpdateInput)[]) {
  switch (keys[0]) {
    case 'plannedDate':
      return [
        formatDate(input.plannedDate),
        [input.plannedStartTime, input.plannedEndTime]
          .filter(Boolean)
          .join('–'),
        input.reminderTimeZone,
        input.reminderOffsets?.length
          ? 'за ' + input.reminderOffsets.join(', ') + ' мин'
          : '',
      ]
        .filter(Boolean)
        .join(' · ')
    case 'dueDate':
      return formatDate(input.dueDate)
    case 'projectId':
      return input.project || 'Без сферы'
    case 'requiresConfirmation':
      return input.requiresConfirmation ? 'Да' : 'Нет'
    case 'urgency':
      return input.urgency === 'urgent' ? 'Срочно' : 'Не срочно'
    case 'importance':
      return input.importance === 'important' ? 'Важно' : 'Не важно'
    case 'necessity':
      return getTaskNecessityLabel(input.necessity ?? 'desired')
    case 'recurrence': {
      const r = input.recurrence
      if (r)
        return [
          r.isActive ? getTaskRecurrenceLabel(r) : 'Приостановлен',
          formatDate(r.startDate),
          r.endDate ? 'до ' + formatDate(r.endDate) : null,
        ]
          .filter(Boolean)
          .join(' · ')
      return input.routine
        ? getRoutineTaskFrequencyLabel(input.routine)
        : 'Без повтора'
    }
    default:
      return (
        values(input, keys)
          .filter((v) => v !== null)
          .map((v) => (typeof v === 'object' ? JSON.stringify(v) : String(v)))
          .join(' · ') || 'Нет'
      )
  }
}

function listChanges(from: TaskChecklist, to: TaskChecklist) {
  function index(groups: TaskChecklist) {
    return new Map(
      groups.flatMap((group) =>
        group.items.map(
          (item) =>
            [
              item.id,
              {
                label: [group.title, item.title].filter(Boolean).join(' — '),
                checked: item.checked,
              },
            ] as const,
        ),
      ),
    )
  }
  const previous = index(from)
  const next = index(to)
  const lines: string[] = []
  for (const [id, item] of previous) {
    const updated = next.get(id)
    if (!updated)
      lines.push(
        (item.checked ? 'Убрать отмеченный пункт «' : 'Убрать «') +
          item.label +
          '»',
      )
    else if (updated.label !== item.label)
      lines.push(item.label + ' → ' + updated.label)
  }
  for (const [id, item] of next) {
    if (!previous.has(id)) lines.push('Добавить «' + item.label + '»')
  }
  if (!lines.length) lines.push('Изменить порядок или группировку пунктов')
  return lines.join('\n')
}

function listDescription(groups: TaskChecklist, showProgress = false) {
  return (
    groups
      .map((group) => {
        const items = group.items.map(({ checked, title }) => {
          const mark = checked ? ' — отмечено' : ' — без отметки'
          return '• ' + title + (showProgress ? mark : '')
        })
        return [group.title, ...items].filter(Boolean).join('\n')
      })
      .join('\n\n') || 'Без списка'
  )
}

export function describeSavedMutation(op: PlannerOfflineMutationRecord) {
  switch (op.type) {
    case 'task.create':
    case 'task.update': {
      const input = op.input
      const changed = op.type === 'task.update' ? op.editedFields : undefined
      const lines = fields.flatMap(([label, ...keys]) => {
        if (changed && !changed.includes(keys[0])) return []
        if (
          !changed &&
          !keys.some((key) => input[key] != null && input[key] !== '')
        )
          return []
        if (
          op.type === 'task.create' &&
          (input[keys[0]] === false ||
            input[keys[0]] === 0 ||
            (keys[0] === 'urgency' && input.urgency === 'not_urgent') ||
            (keys[0] === 'importance' && input.importance === 'not_important'))
        )
          return []
        const value =
          keys[0] === 'assigneeUserId'
            ? input.assigneeUserId
              ? 'Назначен'
              : 'Не назначен'
            : describe(input, keys)
        return [label + ' — ' + value]
      })
      if (input.checklist && (!changed || changed.includes('checklist')))
        lines.push(
          (lines.length ? '\n' : '') + listDescription(input.checklist, true),
        )
      return lines.join('\n') || input.title
    }
    case 'task.next-stage':
      return [
        op.input.title,
        formatDate(op.input.plannedDate),
        op.input.note,
        op.input.completeCurrent && 'Завершить текущую задачу',
      ]
        .filter(Boolean)
        .join('\n')
    case 'task.schedule.update':
      return [
        formatDate(op.schedule.plannedDate),
        [op.schedule.plannedStartTime, op.schedule.plannedEndTime]
          .filter(Boolean)
          .join('–'),
      ]
        .filter(Boolean)
        .join(' · ')
    case 'task.checklist.update':
      return [
        op.label?.task,
        op.label?.group,
        op.label?.item || 'Пункт списка',
        op.checked ? 'Отметить' : 'Снять отметку',
      ]
        .filter(Boolean)
        .join(' — ')
    case 'task.status.update':
      return {
        todo: 'Вернуть в работу',
        in_progress: 'В работе',
        ready_for_review: 'На проверке',
        done: 'Завершить задачу',
        archived: 'Перенести в архив',
      }[op.statusValue]
    case 'task.delete':
      return 'Удалить задачу'
    case 'lifeSphere.create':
    case 'lifeSphere.update':
      return [
        op.input.name,
        op.input.description,
        op.input.icon,
        op.input.color,
        'isActive' in op.input &&
          (op.input.isActive ? 'Включить сферу' : 'Выключить сферу'),
        'sortOrder' in op.input && 'Позиция — ' + op.input.sortOrder,
      ]
        .filter(Boolean)
        .join('\n')
  }
}

// Идентификаторы сохраняются при переносах и правках. Предлагаем вариант
// с локальным порядком и правками, сохраняя новые серверные пункты и названия.
// Для старой очереди без снимка можно только явно выбрать одну из версий.
function proposedChecklist(
  local: TaskChecklist,
  base: TaskChecklist | undefined,
  remote: TaskChecklist,
) {
  if (!base) return mergeChecklistProgress(local, remote)
  const previous = new Map(
    base
      .flatMap((group) => [group, ...group.items])
      .map((row) => [row.id, row.title]),
  )
  const current = new Map(
    remote
      .flatMap((group) => [group, ...group.items])
      .map((row) => [row.id, row.title]),
  )
  const title = (row: { id: string; title: string }) =>
    previous.get(row.id) === row.title
      ? (current.get(row.id) ?? row.title)
      : row.title
  const result = local.map((group) => ({
    ...group,
    title: title(group),
    items: group.items.map((item) => ({ ...item, title: title(item) })),
  }))
  const seen = new Set(
    local.flatMap((group) => group.items.map((item) => item.id)),
  )
  for (const remoteGroup of remote) {
    const additions = remoteGroup.items.filter(
      (item) => !previous.has(item.id) && !seen.has(item.id),
    )
    if (!additions.length) continue
    const existing = result.find((group) => group.id === remoteGroup.id)
    if (existing) existing.items.push(...additions)
    else result.push({ ...remoteGroup, items: additions })
  }
  // Если обе структуры вместе превышают лимит, остаётся явный выбор одной из них.
  return mergeChecklistProgress(
    taskChecklistSchema.safeParse(result).success ? result : local,
    remote,
  )
}

export function reviewTaskEdits(
  ops: PlannerOfflineMutationRecord[],
  server: TaskRecord,
  keepServer: string[],
  context?: {
    before: TaskUpdateInput | undefined
    prefix: string
    suffix: string
  },
) {
  const updates = ops.filter(
    (op) => op.type === 'task.update' || op.type === 'task.schedule.update',
  )
  const choices: {
    key: string
    label: string
    local: string
    remote: string
    proposedList?: string
  }[] = []
  const first = updates[0]
  if (!first) return { choices }
  const parsed = details(server)
  if (!parsed.success) return null
  const current = context?.before ?? parsed.data
  const local = { ...current }
  const prefix = context?.prefix ?? 'edit:'
  const suffix = context?.suffix ?? ''
  let structure: TaskChecklist | undefined
  let baseChecklist: TaskChecklist | undefined
  for (const op of updates) {
    if (op.type === 'task.schedule.update') {
      Object.assign(local, op.schedule)
      continue
    }
    if (
      op.input.checklist &&
      (!op.editedFields || op.editedFields.includes('checklist'))
    ) {
      if (!structure) baseChecklist = op.baseChecklist
      structure = op.input.checklist
    }
    for (const [, ...keys] of fields) {
      if (op.editedFields && !op.editedFields.includes(keys[0])) continue
      for (const key of keys) Object.assign(local, { [key]: op.input[key] })
    }
  }
  const input: TaskUpdateInput = { ...current, checklist: undefined }
  const selected: string[] = []
  const remote = server.checklist ?? []
  if (structure) {
    const proposal = proposedChecklist(structure, baseChecklist, remote)
    if (
      JSON.stringify(mergeChecklistProgress(proposal)) !==
      JSON.stringify(mergeChecklistProgress(remote))
    ) {
      const key = prefix + 'checklist'
      choices.push({
        key,
        label: 'Состав списка' + suffix,
        local: listChanges(remote, proposal),
        remote: remote.length
          ? 'Оставить состав списка без изменений'
          : 'Оставить задачу без списка',
        proposedList: listDescription(proposal),
      })
      if (!keepServer.includes(key)) {
        input.checklist = proposal
        selected.push('checklist')
      }
    }
  }
  for (const [label, ...keys] of fields) {
    if (
      JSON.stringify(values(current, keys)) ===
      JSON.stringify(values(local, keys))
    )
      continue
    const key = prefix + keys[0]
    choices.push({
      key,
      label: label + suffix,
      local: describe(local, keys),
      remote: describe(current, keys),
    })
    if (keepServer.includes(key)) continue
    selected.push(keys[0])
    for (const field of keys) Object.assign(input, { [field]: local[field] })
  }
  if (!selected.length) return { choices }
  const step: PlannerOfflineMutationRecord = {
    ...first,
    type: 'task.update',
    editedFields: selected,
    baseChecklist: input.checklist ? remote : undefined,
    input,
  }
  return { choices, step }
}
