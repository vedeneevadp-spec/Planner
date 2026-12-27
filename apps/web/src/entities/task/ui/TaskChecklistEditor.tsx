import {
  MAX_CHECKLIST_GROUPS,
  MAX_CHECKLIST_ITEMS,
  MAX_CHECKLIST_TITLE,
  type TaskChecklist,
} from '@planner/contracts'
import {
  type ClipboardEvent,
  type DragEvent,
  Fragment,
  type Ref,
  useImperativeHandle,
  useRef,
  useState,
} from 'react'

import {
  type ChecklistGroup,
  type ChecklistItem,
  mergePlainGroups,
  moveChecklistItem,
  newChecklistGroup,
  newChecklistItem,
  nextGroupTitle,
} from '../model/checklist'
import { ChecklistIcon } from './ChecklistIcon'
import styles from './TaskChecklist.module.css'
import { ChecklistPrompt } from './TaskChecklistConfirmation'

export interface ChecklistEditorHandle {
  validate: () => boolean
}

interface EditorProps {
  value: TaskChecklist
  onChange: (groups: TaskChecklist) => void
  disabled: boolean
  ref?: Ref<ChecklistEditorHandle>
  className?: string | undefined
}

type Removal = { group?: ChecklistGroup; count: number }
type RemovedItem = { groupId: string; row: ChecklistItem; index: number }

function filledCount(group: ChecklistGroup) {
  return group.items.filter((row) => row.title.trim()).length
}

const plural = new Intl.PluralRules('ru')
function countLabel(count: number) {
  switch (plural.select(count)) {
    case 'one':
      return count + ' пункт'
    case 'few':
      return count + ' пункта'
    default:
      return count + ' пунктов'
  }
}

function nameOf(group: ChecklistGroup) {
  return group.title.trim() || 'Без группы'
}

export function TaskChecklistEditor({
  value: groups,
  onChange,
  disabled,
  ref,
  className = '',
}: EditorProps) {
  const panel = useRef<HTMLFieldSetElement>(null)
  const drag = useRef<ChecklistItem | null>(null)
  const [tools, setTools] = useState('')
  const [collapsed, setCollapsed] = useState<string[]>([])
  const [editingTitle, setEditingTitle] = useState('')
  const [removal, setRemoval] = useState<Removal | null>(null)
  const [undo, setUndo] = useState<{
    label: string
    value: TaskChecklist
    removed?: RemovedItem
  } | null>(null)
  const [error, setError] = useState('')
  const count = groups.reduce((sum, group) => sum + filledCount(group), 0)
  const slots = groups.reduce((sum, group) => sum + group.items.length, 0)
  const full = slots >= MAX_CHECKLIST_ITEMS
  const groupsFull = groups.length >= MAX_CHECKLIST_GROUPS
  const hintId = (id: string) => 'checklist-hint-' + id

  useImperativeHandle(ref, () => ({
    validate() {
      const empty = groups.find(
        (group) => group.title.trim() && !filledCount(group),
      )
      if (!empty) return true
      expand(empty.id)
      if (!empty.items.length) insert(empty, 0)
      else focus(empty.items[0]?.id)
      return false
    },
  }))

  function focus(id: string | undefined) {
    if (!id) return
    requestAnimationFrame(() => {
      const field = panel.current?.querySelector<HTMLInputElement>(
        '[data-field="' + id + '"]',
      )
      field?.focus()
      field?.select()
    })
  }

  function change(
    next: TaskChecklist,
    focusId?: string,
    undoAction?: string | RemovedItem,
  ) {
    if (
      next.length > MAX_CHECKLIST_GROUPS ||
      next.reduce((sum, g) => sum + g.items.length, 0) > MAX_CHECKLIST_ITEMS
    ) {
      setTools('')
      setError(
        next.length > MAX_CHECKLIST_GROUPS
          ? `В списке уже ${MAX_CHECKLIST_GROUPS} групп. Удалите одну, чтобы добавить новую.`
          : `В списке может быть до ${MAX_CHECKLIST_ITEMS} пунктов. Свободных строк — ${MAX_CHECKLIST_ITEMS - slots}.`,
      )
      return
    }
    setError('')
    if (typeof undoAction === 'string') {
      setUndo({ label: undoAction, value: groups })
    } else if (undoAction) {
      setUndo({ label: 'Пункт удалён', value: groups, removed: undoAction })
    } else {
      setUndo(null)
    }
    setTools('')
    onChange(next)
    focus(focusId)
  }

  function replace(
    group: ChecklistGroup,
    patch: Partial<ChecklistGroup>,
    focusId?: string,
    undoAction?: string | RemovedItem,
  ) {
    change(
      groups.map((g) => (g.id === group.id ? { ...g, ...patch } : g)),
      focusId,
      undoAction,
    )
  }

  function edit(group: ChecklistGroup, patch: Partial<ChecklistGroup>) {
    setError('')
    setTools('')
    // Возврат одной удалённой строки не должен откатывать дальнейший ввод.
    setUndo((current) => (current?.removed ? current : null))
    onChange(groups.map((g) => (g === group ? { ...g, ...patch } : g)))
  }

  function restore() {
    if (!undo) return
    const { removed } = undo
    if (!removed) {
      change(undo.value)
      return
    }
    const group = groups.find((g) => g.id === removed.groupId)
    if (!group) return
    const items = [...group.items]
    items.splice(removed.index, 0, removed.row)
    expand(group.id)
    replace(group, { items }, removed.row.id)
  }

  function remove(group?: ChecklistGroup) {
    if (disabled) return
    if (group)
      change(
        groups.filter((g) => g !== group),
        undefined,
        'Группа удалена',
      )
    else change([], undefined, 'Список убран')
  }

  function requestRemoval(group?: ChecklistGroup) {
    const total = group ? filledCount(group) : count
    if (!total) remove(group)
    else setRemoval(group ? { group, count: total } : { count: total })
  }

  function expand(id: string) {
    setCollapsed((current) => current.filter((key) => key !== id))
  }

  function addGroup(source?: ChecklistGroup) {
    const first = groups[0]
    if (!source && first && groups.length === 1 && !first.title.trim()) {
      expand(first.id)
      replace(
        first,
        {
          title: nextGroupTitle(groups),
          items: first.items.length ? first.items : [newChecklistItem()],
        },
        first.id,
      )
      return
    }
    const group = newChecklistGroup(groups, source)
    change([...groups, group], groups.length ? group.id : group.items[0]?.id)
  }

  function removeTitle(group: ChecklistGroup) {
    setEditingTitle('')
    const next = mergePlainGroups(
      groups.map((g) => (g === group ? { ...g, title: '' } : g)),
    )
    setCollapsed((ids) =>
      ids.filter((id) => next.some((g) => g.id === id && g.title.trim())),
    )
    change(next, undefined, 'Заголовок убран')
  }

  function insert(group: ChecklistGroup, index: number) {
    const item = newChecklistItem()
    const items = [...group.items]
    items.splice(index, 0, item)
    replace(group, { items }, item.id)
  }

  function paste(
    event: ClipboardEvent<HTMLInputElement>,
    group: ChecklistGroup,
    index: number,
  ) {
    const text = event.clipboardData.getData('text')
    if (!/[\n\r]/u.test(text)) return
    event.preventDefault()
    const field = event.currentTarget
    const lines = (
      field.value.slice(0, field.selectionStart ?? 0) +
      text.trim() +
      field.value.slice(field.selectionEnd ?? 0)
    )
      .split(/[\n\r]+/u)
      .map((line) => line.trim())
      .filter(Boolean)
    const current = group.items[index]
    if (!current || !lines.length) return
    if (lines.some((line) => line.length > MAX_CHECKLIST_TITLE)) {
      setError(`Сократите каждый пункт до ${MAX_CHECKLIST_TITLE} символов.`)
      return
    }
    const rows = lines.map((title, i) =>
      i ? newChecklistItem(title) : { ...current, title },
    )
    const items = [...group.items]
    items.splice(index, 1, ...rows)
    replace(group, { items }, rows.at(-1)?.id, 'Пункты вставлены')
  }

  function move(
    item: ChecklistItem,
    target?: ChecklistGroup,
    position?: number,
  ) {
    const group = target ?? newChecklistGroup(groups)
    const next = target ? groups : [...groups, group]
    expand(group.id)
    change(
      moveChecklistItem(next, item, group.id, position),
      target ? item.id : group.id,
    )
  }

  function dropTarget(group: ChecklistGroup, index?: number) {
    return {
      onDragOver(event: DragEvent) {
        if (drag.current) event.preventDefault()
      },
      onDrop(event: DragEvent) {
        if (!drag.current) return
        event.preventDefault()
        event.stopPropagation()
        move(drag.current, group, index)
        drag.current = null
      },
    }
  }

  function toggleTools(id: string) {
    setTools((current) => (current === id ? '' : id))
  }

  return (
    <fieldset
      ref={panel}
      disabled={disabled}
      className={styles.editor + ' ' + className}
      data-empty={!groups.length || undefined}
      aria-label="Список задачи"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && tools) {
          event.stopPropagation()
          setTools('')
        }
      }}
    >
      {!groups.length ? (
        <button
          type="button"
          className={styles.link}
          onClick={() => addGroup()}
        >
          <ChecklistIcon name="list" />
          Добавить список
        </button>
      ) : (
        <>
          <div className={styles.heading}>
            <h3>
              <ChecklistIcon name="list" />
              Список{' '}
              <span className={styles.count} aria-live="polite">
                <span>{countLabel(count)}</span>
                <b aria-hidden="true">{count}</b>
              </span>
            </h3>
            <button
              type="button"
              className={styles.addGroup}
              disabled={
                groupsFull ||
                (full &&
                  (groups.length > 1 || Boolean(groups[0]?.title.trim())))
              }
              onClick={() => addGroup()}
            >
              <ChecklistIcon name="plus" />
              <span>Добавить группу</span>
            </button>
            <button
              type="button"
              aria-label="Убрать список"
              title="Убрать список"
              onClick={() => requestRemoval()}
            >
              <ChecklistIcon name="trash" />
            </button>
          </div>
          {(groupsFull || full) && (
            <p className={styles.limit} role="status">
              {groupsFull &&
                `${MAX_CHECKLIST_GROUPS} из ${MAX_CHECKLIST_GROUPS} групп. `}
              {full && `${slots} из ${MAX_CHECKLIST_ITEMS} пунктов. `}
              Чтобы добавить ещё, освободите место.
            </p>
          )}
          <div className={styles.groups}>
            {groups.map((group, g) => {
              const grouped =
                groups.length > 1 ||
                Boolean(group.title) ||
                editingTitle === group.id
              const folded = grouped && collapsed.includes(group.id)
              const name = nameOf(group)
              const empty = Boolean(group.title.trim()) && !filledCount(group)
              return (
                <div
                  key={group.id}
                  className={styles.group}
                  {...dropTarget(group)}
                >
                  {grouped && (
                    <>
                      <div className={styles.groupHeader}>
                        <button
                          type="button"
                          aria-label={
                            (folded ? 'Раскрыть ' : 'Свернуть ') + name
                          }
                          aria-expanded={!folded}
                          onClick={() =>
                            folded
                              ? expand(group.id)
                              : setCollapsed([...collapsed, group.id])
                          }
                        >
                          <ChecklistIcon name="down" />
                        </button>
                        <input
                          data-field={group.id}
                          aria-label={'Название группы ' + (g + 1)}
                          value={group.title}
                          maxLength={MAX_CHECKLIST_TITLE}
                          placeholder="Без группы"
                          onChange={(event) => {
                            setEditingTitle(group.id)
                            edit(group, { title: event.target.value })
                          }}
                          onKeyDown={(event) => {
                            if (
                              event.key !== 'Enter' ||
                              event.nativeEvent.isComposing
                            )
                              return
                            event.preventDefault()
                            expand(group.id)
                            if (group.items.length) focus(group.items[0]?.id)
                            else insert(group, 0)
                          }}
                        />
                        <button
                          type="button"
                          title="Дублировать группу"
                          aria-label={'Дублировать группу ' + name}
                          onClick={() => addGroup(group)}
                        >
                          <ChecklistIcon name="copy" />
                        </button>
                        <button
                          type="button"
                          title="Действия с группой"
                          aria-label={'Действия с группой ' + name}
                          aria-expanded={tools === group.id}
                          onClick={() => toggleTools(group.id)}
                        >
                          <ChecklistIcon name="dots" />
                        </button>
                      </div>
                      {tools === group.id && (
                        <div className={styles.tools}>
                          <button type="button" onClick={() => addGroup(group)}>
                            <ChecklistIcon name="copy" />
                            Копировать группу
                          </button>
                          {group.title && (
                            <button
                              type="button"
                              onClick={() => removeTitle(group)}
                            >
                              Убрать заголовок
                            </button>
                          )}
                          <button
                            className={styles.danger}
                            type="button"
                            onClick={() => requestRemoval(group)}
                          >
                            Удалить группу
                          </button>
                        </div>
                      )}
                    </>
                  )}
                  {empty && (
                    <p className={styles.emptyHint} id={hintId(group.id)}>
                      Чтобы сохранить группу, добавьте хотя бы один пункт.
                    </p>
                  )}
                  {!folded && (
                    <>
                      {group.items.map((row, i) => {
                        const label =
                          (grouped ? name + ', пункт ' : 'Пункт ') + (i + 1)
                        return (
                          <Fragment key={row.id}>
                            <div
                              className={styles.row}
                              {...dropTarget(group, i)}
                            >
                              <button
                                type="button"
                                title="Переместить"
                                aria-label={'Переместить. ' + label}
                                aria-expanded={tools === row.id}
                                draggable
                                onDragStart={(event) => {
                                  drag.current = row
                                  event.dataTransfer.setData(
                                    'text/plain',
                                    row.title,
                                  )
                                }}
                                onDragEnd={() => {
                                  drag.current = null
                                }}
                                onClick={() => toggleTools(row.id)}
                              >
                                <ChecklistIcon name="grip" />
                              </button>
                              <input
                                data-field={row.id}
                                aria-label={label}
                                aria-describedby={
                                  empty ? hintId(group.id) : undefined
                                }
                                data-checked={row.checked || undefined}
                                placeholder="Название пункта"
                                maxLength={MAX_CHECKLIST_TITLE}
                                value={row.title}
                                onPaste={(event) => paste(event, group, i)}
                                onChange={(event) =>
                                  edit(group, {
                                    items: group.items.map((item) =>
                                      item === row
                                        ? { ...row, title: event.target.value }
                                        : item,
                                    ),
                                  })
                                }
                                onKeyDown={(event) => {
                                  if (
                                    event.key !== 'Enter' ||
                                    event.nativeEvent.isComposing
                                  )
                                    return
                                  event.preventDefault()
                                  insert(group, i + 1)
                                }}
                              />
                              {row.checked && (
                                <span
                                  className={styles.checkedMark}
                                  role="img"
                                  aria-label={label + ' — выполнено'}
                                  title="Выполнено"
                                >
                                  <ChecklistIcon name="check" />
                                </span>
                              )}
                              <button
                                type="button"
                                title="Удалить пункт"
                                aria-label={'Удалить. ' + label}
                                onClick={() =>
                                  replace(
                                    group,
                                    {
                                      items: group.items.filter(
                                        (item) => item !== row,
                                      ),
                                    },
                                    undefined,
                                    { groupId: group.id, row, index: i },
                                  )
                                }
                              >
                                <ChecklistIcon name="close" />
                              </button>
                            </div>
                            {tools === row.id && (
                              <div className={styles.tools}>
                                <button
                                  type="button"
                                  disabled={!i}
                                  onClick={() => move(row, group, i - 1)}
                                >
                                  ↑ Выше
                                </button>
                                <button
                                  type="button"
                                  disabled={i === group.items.length - 1}
                                  onClick={() => move(row, group, i + 1)}
                                >
                                  ↓ Ниже
                                </button>
                                {groups
                                  .filter((g) => g !== group)
                                  .map((target) => (
                                    <button
                                      key={target.id}
                                      type="button"
                                      onClick={() => move(row, target)}
                                    >
                                      В «{nameOf(target)}»
                                    </button>
                                  ))}
                                <button type="button" onClick={() => move(row)}>
                                  В новую группу
                                </button>
                              </div>
                            )}
                          </Fragment>
                        )
                      })}
                      <button
                        type="button"
                        className={styles.link}
                        aria-label={
                          grouped
                            ? 'Добавить пункт в ' + name
                            : 'Добавить пункт'
                        }
                        disabled={full}
                        onClick={() => insert(group, group.items.length)}
                      >
                        <ChecklistIcon name="plus" />
                        Добавить пункт
                      </button>
                      {full && (
                        <p className={styles.limit}>
                          {slots} из {MAX_CHECKLIST_ITEMS} пунктов. Удалите
                          ненужную строку, чтобы добавить новую.
                        </p>
                      )}
                    </>
                  )}
                </div>
              )
            })}
          </div>
        </>
      )}
      {undo && !error && (
        <div className={styles.undo}>
          <span role="status">
            {full && undo.label === 'Пункты вставлены'
              ? `${slots} из ${MAX_CHECKLIST_ITEMS} пунктов`
              : undo.label}
          </span>
          <button type="button" className={styles.link} onClick={restore}>
            {full && undo.label === 'Пункты вставлены'
              ? 'Отменить вставку'
              : 'Вернуть'}
          </button>
          <button
            type="button"
            aria-label="Скрыть сообщение"
            onClick={() => setUndo(null)}
          >
            <ChecklistIcon name="close" />
          </button>
        </div>
      )}
      {error && (
        <div className={styles.undo}>
          <span role="alert" className={styles.danger}>
            {error}
          </span>
          <button
            type="button"
            aria-label="Скрыть ошибку"
            onClick={() => setError('')}
          >
            <ChecklistIcon name="close" />
          </button>
        </div>
      )}
      {removal && (
        <ChecklistPrompt
          title={removal.group ? 'Удалить группу?' : 'Убрать список?'}
          cancel="Отмена"
          confirm={removal.group ? 'Удалить группу' : 'Убрать список'}
          destructive
          resolve={(confirmed) => {
            setRemoval(null)
            if (confirmed) remove(removal.group)
          }}
        >
          {removal.group ? (
            <>
              В группе «{nameOf(removal.group)}» {countLabel(removal.count)}.
              Удалятся все пункты и отметки этой группы.
            </>
          ) : (
            <>
              В списке {countLabel(removal.count)}. Все пункты и отметки будут
              удалены.
            </>
          )}
        </ChecklistPrompt>
      )}
    </fieldset>
  )
}
