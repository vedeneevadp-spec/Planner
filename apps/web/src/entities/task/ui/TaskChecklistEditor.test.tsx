import {
  MAX_CHECKLIST_ITEMS,
  type TaskChecklist,
  taskChecklistSchema,
  uncheckedItems,
} from '@planner/contracts'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it } from 'vitest'

import {
  cleanChecklist,
  newChecklistGroup,
  newChecklistItem,
} from '../model/checklist'
import { TaskChecklistEditor } from './TaskChecklistEditor'

function Editor({ initial = [] }: { initial?: TaskChecklist }) {
  const [value, setValue] = useState(initial)
  return (
    <TaskChecklistEditor value={value} onChange={setValue} disabled={false} />
  )
}

function click(name: string) {
  fireEvent.click(screen.getByRole('button', { name }))
}

afterEach(cleanup)

describe('Список задачи', () => {
  it('копирует длинное имя без разрыва эмодзи и отклоняет повреждённые строки', () => {
    const group = newChecklistGroup([])
    group.title = 'а'.repeat(237) + '🏡'
    group.items = [newChecklistItem('Свет')]
    const copy = newChecklistGroup([group], group)
    expect(copy.title).toBe('а'.repeat(237) + ' 1')
    expect(taskChecklistSchema.safeParse([group, copy]).success).toBe(true)
    const invalid = 'Газ\ud83c'
    expect(
      taskChecklistSchema.safeParse([{ ...group, title: invalid }]).success,
    ).toBe(false)
    expect(
      taskChecklistSchema.safeParse([
        { ...group, items: [newChecklistItem(invalid)] },
      ]).success,
    ).toBe(false)
  })

  it('вставляет несколько строк, убирает пустые и возвращает удалённый список', () => {
    render(<Editor />)
    click('Добавить список')
    fireEvent.paste(screen.getByLabelText('Пункт 1'), {
      clipboardData: { getData: () => ' Газ \r\n\r\n Свет ' },
    })
    expect(screen.getByLabelText('Пункт 1')).toHaveValue('Газ')
    expect(screen.getByLabelText('Пункт 2')).toHaveValue('Свет')
    click('Добавить группу')
    click('Действия с группой Группа 1')
    click('Убрать заголовок')
    expect(screen.getByLabelText('Пункт 2')).toHaveValue('Свет')
    click('Убрать список')
    const prompt = screen.getByRole('dialog', { name: 'Убрать список?' })
    expect(prompt).toHaveTextContent('2 пункта')
    expect(within(prompt).getByRole('button', { name: 'Отмена' })).toHaveFocus()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.getByLabelText('Пункт 2')).toHaveValue('Свет')
    click('Убрать список')
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', {
        name: 'Убрать список',
      }),
    )
    expect(screen.queryByLabelText('Пункт 1')).toBeNull()
    click('Вернуть')
    expect(screen.getByLabelText('Пункт 1')).toHaveValue('Газ')
  })
  it('показывает лимит рядом с добавлением и сохраняет данные при слишком большой вставке', () => {
    render(<Editor />)
    click('Добавить список')
    const field = screen.getByLabelText('Пункт 1')
    fireEvent.paste(field, {
      clipboardData: {
        getData: () =>
          Array.from(
            { length: MAX_CHECKLIST_ITEMS },
            (_, i) => 'Строка ' + (i + 1),
          ).join('\n'),
      },
    })
    expect(
      screen.getByRole('button', { name: 'Добавить пункт' }),
    ).toBeDisabled()
    expect(screen.getByText(/200 из 200 пунктов. Удалите/)).toBeVisible()
    fireEvent.paste(field, { clipboardData: { getData: () => 'Газ\nСвет' } })
    expect(screen.getByRole('alert')).toHaveTextContent(/Свободных строк — 0/)
    expect(screen.queryByText('Пункты вставлены')).not.toBeInTheDocument()
    expect(field).toHaveValue('Строка 1')
    expect(screen.getByLabelText('Пункт 200')).toHaveValue('Строка 200')
    click('Скрыть ошибку')
    click('Отменить вставку')
    expect(screen.getByRole('button', { name: 'Добавить пункт' })).toBeEnabled()
  })
  it('дублирует заполненные строки без ссылок на оригинал и прежних отметок', () => {
    const source = {
      ...newChecklistGroup([]),
      title: 'Дом 1',
      items: [
        { ...newChecklistItem('Газ'), checked: true },
        newChecklistItem('Свет'),
        newChecklistItem(),
      ],
    }
    const copy = newChecklistGroup([source], source)
    const next = newChecklistGroup([source, copy], source)
    expect(copy.title).toBe('Дом 2')
    expect(next.title).toBe('Дом 3')
    expect(copy.items.map((row) => row.title)).toEqual(['Газ', 'Свет'])
    expect(uncheckedItems([copy])).toHaveLength(2)
    expect(source.items[0]?.checked).toBe(true)
    const saved = cleanChecklist([source, copy, next])
    expect(taskChecklistSchema.safeParse(saved).success).toBe(true)
    expect(taskChecklistSchema.safeParse([...saved, ...saved]).success).toBe(
      false,
    )
  })
  it('переносит строку в свёрнутую группу и позволяет отменить удаление', () => {
    const first = {
      ...newChecklistGroup([]),
      title: 'Дом 1',
      items: [newChecklistItem('Газ')],
    }
    const second = { ...newChecklistGroup([first]), title: 'Дом 2' }
    render(<Editor initial={[first, second]} />)
    click('Свернуть Дом 2')
    click('Переместить. Дом 1, пункт 1')
    click('В «Дом 2»')
    expect(screen.getByLabelText('Дом 2, пункт 1')).toHaveValue('Газ')
    expect(screen.queryByLabelText('Дом 1, пункт 1')).toBeNull()
    click('Действия с группой Дом 2')
    click('Удалить группу')
    expect(screen.getByRole('dialog')).toHaveTextContent(
      'В группе «Дом 2» 1 пункт',
    )
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', {
        name: 'Удалить группу',
      }),
    )
    click('Вернуть')
    expect(screen.getByLabelText('Дом 2, пункт 1')).toHaveValue('Газ')
  })
  it('показывает выполненные пункты, копирует группу из меню без отметок', () => {
    const first = {
      ...newChecklistGroup([]),
      title: 'Дом 1',
      items: [
        { ...newChecklistItem('Газ'), checked: true },
        newChecklistItem('Свет'),
      ],
    }
    render(<Editor initial={[first]} />)
    click('Действия с группой Дом 1')
    click('Копировать группу')
    expect(screen.getByLabelText('Дом 2, пункт 1')).toHaveValue('Газ')
    expect(screen.getByLabelText('Дом 2, пункт 2')).toHaveValue('Свет')
    expect(screen.getAllByRole('img', { name: /выполнено/ })).toHaveLength(1)
    expect(screen.getByLabelText('Дом 1, пункт 1')).toHaveAttribute(
      'data-checked',
    )
    expect(screen.getByLabelText('Дом 2, пункт 1')).not.toHaveAttribute(
      'data-checked',
    )
  })

  it('возвращает удалённый пункт с отметкой, сохраняя последующий ввод', () => {
    const first = {
      ...newChecklistGroup([]),
      items: [
        { ...newChecklistItem('Газ'), checked: true },
        newChecklistItem('Свет'),
      ],
    }
    render(<Editor initial={[first]} />)
    click('Удалить. Пункт 1')
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.change(screen.getByLabelText('Пункт 1'), {
      target: { value: 'Электричество' },
    })
    click('Вернуть')
    expect(screen.getByLabelText('Пункт 1')).toHaveValue('Газ')
    expect(screen.getByLabelText('Пункт 1')).toHaveAttribute('data-checked')
    expect(screen.getByLabelText('Пункт 2')).toHaveValue('Электричество')
  })

  it('сохраняет порядок при снятии заголовков в любом порядке', () => {
    const groups = ['Первый', 'Второй', 'Третий'].map((title) => ({
      ...newChecklistGroup([]),
      title,
      items: [newChecklistItem(title)],
    }))
    render(<Editor initial={groups} />)
    for (const title of ['Третий', 'Первый', 'Второй']) {
      click('Действия с группой ' + title)
      click('Убрать заголовок')
    }
    for (const [index, group] of groups.entries()) {
      expect(screen.getByLabelText('Пункт ' + (index + 1))).toHaveValue(
        group.title,
      )
    }
    expect(
      cleanChecklist(groups.map((g) => ({ ...g, title: '' })))[0]?.items,
    ).toEqual(groups.flatMap((g) => g.items))
  })
})
