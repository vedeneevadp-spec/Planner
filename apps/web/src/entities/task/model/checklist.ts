import {
  cleanChecklistText,
  generateUuidV7,
  MAX_CHECKLIST_TITLE,
  type TaskChecklist,
} from '@planner/contracts'

export type ChecklistGroup = TaskChecklist[number]
export type ChecklistItem = ChecklistGroup['items'][number]

export function newChecklistItem(title = ''): ChecklistItem {
  return { id: generateUuidV7(), title, checked: false }
}

// Соединяем только соседние блоки. Порядок задаётся положением на экране,
// даже если пользователь убрал заголовки снизу вверх.
export function mergePlainGroups(groups: TaskChecklist): TaskChecklist {
  const result: TaskChecklist = []
  for (const group of groups) {
    const previous = result.at(-1)
    if (previous && !previous.title.trim() && !group.title.trim()) {
      result[result.length - 1] = {
        ...previous,
        items: [...previous.items, ...group.items],
      }
    } else {
      result.push(group)
    }
  }
  return result
}

export function cleanChecklist(groups: TaskChecklist): TaskChecklist {
  return mergePlainGroups(
    groups
      .map((group) => ({
        ...group,
        title: group.title.trim(),
        items: group.items
          .filter((item) => item.title.trim())
          .map((item) => ({ ...item, title: item.title.trim() })),
      }))
      .filter((group) => group.items.length),
  )
}

export function nextGroupTitle(groups: TaskChecklist, title = '') {
  const name = title.trim()
  const stem = name.replace(/\s*\d+$/u, '').trim() || 'Группа'
  const digits = Number(name.match(/\d+$/u)?.[0] ?? 0)
  let number = digits < 100000 ? digits : 0
  let next: string
  do {
    const suffix = ' ' + ++number
    next =
      cleanChecklistText(stem.slice(0, MAX_CHECKLIST_TITLE - suffix.length)) +
      suffix
  } while (groups.some((group) => group.title.trim() === next))
  return next
}

export function newChecklistGroup(
  groups: TaskChecklist,
  source?: ChecklistGroup,
): ChecklistGroup {
  const copies = source?.items
    .filter((item) => item.title.trim())
    .map((item) => newChecklistItem(item.title))
  return {
    id: generateUuidV7(),
    title: groups.length ? nextGroupTitle(groups, source?.title) : '',
    items: copies?.length ? copies : [newChecklistItem()],
  }
}

export function moveChecklistItem(
  groups: TaskChecklist,
  item: ChecklistItem,
  to: string,
  index?: number,
) {
  return groups.map((group) => {
    const items = group.items.filter((row) => row.id !== item.id)
    if (group.id === to) {
      if (
        items.length === 1 &&
        !items[0]?.title.trim() &&
        !group.items.includes(item)
      ) {
        items.length = 0
      }
      items.splice(index ?? items.length, 0, item)
    }
    return { ...group, items }
  })
}
