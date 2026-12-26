import { z } from 'zod'

import { uuidV7Schema } from './uuid.js'

export const MAX_CHECKLIST_GROUPS = 30
export const MAX_CHECKLIST_ITEMS = 200
export const MAX_CHECKLIST_TITLE = 240

// In Unicode mode a valid pair is one code point. Only a lone surrogate
// or a NUL would make the JSON impossible to store in PostgreSQL jsonb.
export function cleanChecklistText(text: string) {
  return text.replace(/\p{Surrogate}/gu, '').replaceAll('\0', '')
}

const checklistTitle = z
  .string()
  .trim()
  .max(MAX_CHECKLIST_TITLE)
  .refine(
    (text) => cleanChecklistText(text) === text,
    'Проверьте символы в названии.',
  )

export const taskChecklistSchema = z
  .array(
    z.object({
      id: uuidV7Schema,
      title: checklistTitle,
      items: z
        .array(
          z.object({
            id: uuidV7Schema,
            title: checklistTitle.min(1),
            checked: z.boolean().default(false),
          }),
        )
        .min(1)
        .max(MAX_CHECKLIST_ITEMS),
    }),
  )
  .max(MAX_CHECKLIST_GROUPS)
  .refine((groups) => {
    const ids = groups.flatMap((group) => [
      group.id,
      ...group.items.map((item) => item.id),
    ])
    return (
      ids.length - groups.length <= MAX_CHECKLIST_ITEMS &&
      ids.length === new Set(ids).size
    )
  }, 'Проверьте число пунктов и уникальность идентификаторов списка.')

export const taskChecklistUpdateSchema = z.object({
  mutationId: uuidV7Schema.optional(),
  checked: z.boolean(),
  expectedVersion: z.number().int().positive(),
  itemId: uuidV7Schema,
})

export type TaskChecklist = z.infer<typeof taskChecklistSchema>
export type TaskChecklistUpdate = z.infer<typeof taskChecklistUpdateSchema>

export function uncheckedItems(checklist: TaskChecklist = []) {
  return checklist.flatMap((group) =>
    group.items
      .filter((item) => !item.checked)
      .map((item) => ({ ...item, group: group.title })),
  )
}

// При правке структуры сохраняем отметки по ID, при создании начинаем с нуля.
export function mergeChecklistProgress(
  checklist: TaskChecklist,
  current: TaskChecklist = [],
): TaskChecklist {
  const checked = new Set(
    current.flatMap((group) =>
      group.items.filter((item) => item.checked).map((item) => item.id),
    ),
  )
  return checklist.map((group) => ({
    ...group,
    items: group.items.map((item) => ({
      ...item,
      checked: checked.has(item.id),
    })),
  }))
}

export function setChecklistItem(
  checklist: TaskChecklist,
  itemId: string,
  checked: boolean,
): TaskChecklist {
  return checklist.map((group) => ({
    ...group,
    items: group.items.map((item) =>
      item.id === itemId ? { ...item, checked } : item,
    ),
  }))
}
