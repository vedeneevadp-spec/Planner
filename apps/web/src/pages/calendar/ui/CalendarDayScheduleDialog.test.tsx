import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  Task,
  TaskScheduleInput,
  TaskStatus,
  TaskUpdateInput,
} from '@/entities/task'
import { setTimeWithKeyboard } from '@/test/set-time'

import { CalendarDayScheduleDialog } from './CalendarDayScheduleDialog'

const TODAY_KEY = '2026-05-27'

vi.mock('@/entities/task/ui', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()

  return {
    ...actual,
    TaskEditDialog: ({ task }: { task: Task }) => (
      <div role="dialog" aria-label={`Редактировать ${task.title}`} />
    ),
  }
})

interface DialogMocks {
  isTaskPending: (taskId: string) => boolean
  onClose: () => void
  onRemove: (taskId: string) => void
  onSetPlannedDate: (taskId: string, plannedDate: string | null) => void
  onSetSchedule: (taskId: string, schedule: TaskScheduleInput) => void
  onSetStatus: (taskId: string, status: TaskStatus) => void
  onUpdate: (taskId: string, input: TaskUpdateInput) => Promise<boolean>
}

describe('CalendarDayScheduleDialog', () => {
  afterEach(() => {
    cleanup()
  })

  it('renders a pluralized title and closes from the dialog controls', () => {
    const mocks = createMocks()
    const { rerender } = renderDialog({
      mocks,
      tasks: [createTask({ id: 'task-1' })],
    })

    expect(
      screen.getByRole('heading', { name: 'Распределить 1 задача' }),
    ).toBeVisible()

    rerender(
      <CalendarDayScheduleDialog
        {...mocks}
        spheres={[]}
        tasks={[createTask({ id: 'task-1' }), createTask({ id: 'task-2' })]}
        todayKey={TODAY_KEY}
        uploadedIcons={[]}
      />,
    )

    expect(
      screen.getByRole('heading', { name: 'Распределить 2 задачи' }),
    ).toBeVisible()

    rerender(
      <CalendarDayScheduleDialog
        {...mocks}
        spheres={[]}
        tasks={Array.from({ length: 5 }, (_, index) =>
          createTask({ id: `task-${index}` }),
        )}
        todayKey={TODAY_KEY}
        uploadedIcons={[]}
      />,
    )

    expect(
      screen.getByRole('heading', { name: 'Распределить 5 задач' }),
    ).toBeVisible()

    rerender(
      <CalendarDayScheduleDialog
        {...mocks}
        spheres={[]}
        tasks={Array.from({ length: 11 }, (_, index) =>
          createTask({ id: `task-${index}` }),
        )}
        todayKey={TODAY_KEY}
        uploadedIcons={[]}
      />,
    )

    expect(
      screen.getByRole('heading', { name: 'Распределить 11 задач' }),
    ).toBeVisible()

    fireEvent.click(
      screen.getByRole('button', { name: 'Закрыть распределение задач' }),
    )

    expect(mocks.onClose).toHaveBeenCalledTimes(1)
  })

  it('reserves the full list height while mounting time fields in batches', () => {
    vi.useFakeTimers()
    const measure = vi
      .spyOn(HTMLFormElement.prototype, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 0, 680, 68))
    try {
      const tasks = Array.from({ length: 100 }, (_, i) =>
        createTask({ id: String(i), title: `Задача ${i + 1}` }),
      )
      const { container } = renderDialog({ tasks })
      const first = screen.getAllByLabelText('Старт')[0]
      if (!first) throw new Error('Missing first time field')
      const initial = container.querySelectorAll('form').length
      expect(initial).toBeGreaterThan(0)
      expect(initial).toBeLessThan(tasks.length)
      expect(screen.getByText('Распределить 100 задач')).toBeVisible()
      const cards = container.querySelectorAll('article')
      expect(cards).toHaveLength(tasks.length)
      const reserved = cards[50]?.querySelector(
        ':scope > div[aria-hidden="true"]',
      )
      expect(reserved).toHaveStyle({ height: '68px' })

      // Окно уже сузилось, но браузер доставляет End раньше resize.
      measure.mockReturnValue(new DOMRect(0, 0, 320, 118.5))
      const focused = document.activeElement ?? document.body
      expect(fireEvent.keyDown(focused, { key: 'End' })).toBe(true)
      expect(focused).toHaveFocus()
      expect(reserved).toHaveStyle({ height: '118.5px' })

      setTimeWithKeyboard(first, '10:05')
      // На узком экране «Сбросить» переносится на новую строку.
      measure.mockImplementation(function (this: HTMLFormElement) {
        const height = this.textContent?.includes('Сбросить') ? 216 : 165
        return new DOMRect(0, 0, 260, height)
      })
      fireEvent.resize(window)
      expect(reserved).toHaveStyle({ height: '165px' })

      first.focus()
      for (let frame = 0; frame < 10; frame++) {
        const before = container.querySelectorAll('form').length
        if (before === tasks.length) break
        act(() => {
          vi.advanceTimersToNextFrame()
        })
        const added = container.querySelectorAll('form').length - before
        expect(added).toBeGreaterThan(0)
        expect(added).toBeLessThanOrEqual(16)
      }
      expect(container.querySelectorAll('form')).toHaveLength(tasks.length)
      expect(reserved).not.toBeInTheDocument()
      expect(screen.getAllByLabelText('Старт')[0]).toBe(first)
      expect(first).toHaveFocus()
      expect(first).toHaveAttribute('aria-description', '10:05')
      expect(screen.getByText('Задача 100')).toBeVisible()
    } finally {
      measure.mockRestore()
      vi.useRealTimers()
    }
  })

  it('keeps the last form ready and prioritizes cards scrolled into view', () => {
    const tasks = Array.from({ length: 60 }, (_, i) =>
      createTask({ id: String(i), title: `Задача ${i + 1}` }),
    )
    renderDialog({ tasks })
    expect(
      screen.getAllByLabelText('Старт').at(-1)?.closest('article'),
    ).toHaveTextContent('Задача 60')
    const middle = screen.getByText('Задача 35').closest('article')
    if (!middle) throw new Error('Missing middle task')
    expect(middle.querySelector('form')).toBeNull()
    vi.spyOn(middle, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 100, 320, 200),
    )
    fireEvent.scroll(screen.getByRole('dialog'))
    expect(middle.querySelector('form')).toBeVisible()
    expect(
      screen.getByText('Задача 36').closest('article')?.querySelector('form'),
    ).toBeNull()
  })

  it('lets Shift+Tab reach the last task immediately after opening', () => {
    const tasks = Array.from({ length: 60 }, (_, i) =>
      createTask({ id: String(i), title: `Задача ${i + 1}` }),
    )
    renderDialog({ tasks })
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: 'Tab',
      shiftKey: true,
    })
    expect(document.activeElement?.closest('article')).toHaveTextContent(
      'Задача 60',
    )
  })

  it('saves and clears the task schedule', () => {
    const mocks = createMocks()
    renderDialog({ mocks })

    setTimeWithKeyboard(screen.getByLabelText('Старт'), '09:00')
    setTimeWithKeyboard(screen.getByLabelText('Финиш'), '10:30')
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }))

    expect(mocks.onSetSchedule).toHaveBeenCalledWith('task-1', {
      plannedDate: '2026-05-27',
      plannedEndTime: '10:30',
      plannedStartTime: '09:00',
    })

    fireEvent.click(screen.getByRole('button', { name: 'Сбросить' }))

    expect(mocks.onSetSchedule).toHaveBeenLastCalledWith('task-1', {
      plannedDate: '2026-05-27',
      plannedEndTime: null,
      plannedStartTime: null,
    })
  })

  it('blocks invalid time ranges', () => {
    renderDialog()

    setTimeWithKeyboard(screen.getByLabelText('Старт'), '10:00')
    setTimeWithKeyboard(screen.getByLabelText('Финиш'), '09:30')

    expect(screen.getByRole('button', { name: 'Сохранить' })).toBeDisabled()
    expect(screen.getByText('Финиш должен быть позже старта.')).toBeVisible()
  })

  it('runs task menu actions', () => {
    const mocks = createMocks()
    renderDialog({ mocks })

    fireEvent.click(screen.getByRole('button', { name: 'Действия с задачей' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Завершить' }))

    expect(mocks.onSetStatus).toHaveBeenCalledWith('task-1', 'done')

    fireEvent.click(screen.getByRole('button', { name: 'Действия с задачей' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Отложить' }))

    expect(mocks.onSetPlannedDate).toHaveBeenCalledWith('task-1', null)

    fireEvent.click(screen.getByRole('button', { name: 'Действия с задачей' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Удалить' }))

    expect(mocks.onRemove).toHaveBeenCalledWith('task-1')

    fireEvent.click(screen.getByRole('button', { name: 'Действия с задачей' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Редактировать' }))

    expect(
      screen.getByRole('dialog', { name: 'Редактировать Задача без времени' }),
    ).toBeVisible()
  })
})

function createMocks(): DialogMocks {
  return {
    isTaskPending: () => false,
    onClose: vi.fn(),
    onRemove: vi.fn(),
    onSetPlannedDate: vi.fn(),
    onSetSchedule: vi.fn(),
    onSetStatus: vi.fn(),
    onUpdate: vi.fn<DialogMocks['onUpdate']>().mockResolvedValue(true),
  }
}

function renderDialog({
  mocks = createMocks(),
  tasks = [createTask()],
}: {
  mocks?: DialogMocks
  tasks?: Task[]
} = {}) {
  return render(
    <CalendarDayScheduleDialog
      {...mocks}
      spheres={[]}
      tasks={tasks}
      todayKey={TODAY_KEY}
      uploadedIcons={[]}
    />,
  )
}

function createTask(overrides: Partial<Task> = {}): Task {
  return {
    assigneeDisplayName: null,
    assigneeUserId: null,
    authorDisplayName: null,
    authorUserId: null,
    completedAt: null,
    createdAt: '2026-05-27T08:00:00.000Z',
    dueDate: null,
    icon: '',
    id: 'task-1',
    importance: 'not_important',
    necessity: 'desired',
    note: 'Заметка',
    plannedDate: '2026-05-27',
    plannedEndTime: null,
    plannedStartTime: null,
    project: 'Проект',
    projectId: null,
    requiresConfirmation: false,
    resource: null,
    sphereId: null,
    status: 'todo',
    title: 'Задача без времени',
    urgency: 'not_urgent',
    ...overrides,
  }
}
