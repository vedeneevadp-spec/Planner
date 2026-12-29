import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setTimeWithKeyboard } from '@/test/set-time'

const mocks = vi.hoisted(() => ({
  workspaceId: 'workspace-1',
  addTask: vi.fn(),
  createHabit: vi.fn(),
}))

vi.stubGlobal(
  'matchMedia',
  vi.fn(() => ({
    addEventListener: vi.fn(),
    matches: false,
    removeEventListener: vi.fn(),
  })),
)

vi.mock('@/features/emoji-library', () => ({
  useUploadedIconAssets: () => ({ uploadedIcons: [] }),
}))

vi.mock('@/features/habits', () => ({
  useCreateHabit: () => ({
    isPending: false,
    mutateAsync: mocks.createHabit,
  }),
}))

vi.mock('@/features/planner', () => ({
  usePlanner: () => ({
    addTask: mocks.addTask,
    spheres: [],
  }),
}))

vi.mock('@/features/session', () => ({
  usePlannerSession: () => ({
    data: {
      actorUserId: 'user-1',
      workspace: { kind: 'personal' },
      workspaceId: mocks.workspaceId,
    },
  }),
  usePlannerTimeZone: () => 'Asia/Novosibirsk',
  useWorkspaceUsers: () => ({ data: { users: [] } }),
}))

import { TaskComposer } from './TaskComposer'

describe('TaskComposer', () => {
  beforeEach(() => {
    mocks.addTask.mockReset()
    mocks.createHabit.mockReset()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it('resizes only the open composer when the viewport changes', () => {
    render(<TaskComposer initialPlannedDate={null} />)
    const property = '--task-composer-viewport-height'
    const root = document.documentElement.style
    const previous = root.getPropertyValue(property)
    fireEvent.click(screen.getByRole('button', { name: 'Новая задача' }))
    const dialog = screen.getByRole('dialog')
    dialog.style.removeProperty(property)
    fireEvent.resize(window)
    expect(root.getPropertyValue(property)).toBe(previous)
    expect(dialog.style.getPropertyValue(property)).toBe(
      `${window.visualViewport?.height ?? window.innerHeight}px`,
    )
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(root.getPropertyValue(property)).toBe(previous)
  })

  it('creates a flexible task without opening scheduling and resets to that default', async () => {
    mocks.addTask.mockResolvedValue(true)
    render(<TaskComposer initialPlannedDate={null} />)

    fireEvent.click(screen.getByRole('button', { name: 'Новая задача' }))
    expect(screen.getByLabelText('План')).not.toBeVisible()
    expect(screen.getByLabelText('Старт')).not.toBeVisible()
    expect(
      screen.getByRole('button', { name: 'Указать дату' }),
    ).toHaveAttribute('aria-expanded', 'false')
    fireEvent.change(screen.getByRole('textbox', { name: 'Задача' }), {
      target: { value: 'Разобрать документы' },
    })
    fireEvent.click(
      screen.getAllByRole('button', { name: 'Добавить задачу' }).at(-1)!,
    )

    await waitFor(() =>
      expect(mocks.addTask).toHaveBeenCalledWith(
        expect.objectContaining({
          plannedDate: null,
          plannedStartTime: null,
          plannedEndTime: null,
          reminderOffsets: [],
          title: 'Разобрать документы',
        }),
      ),
    )
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click(screen.getByRole('button', { name: 'Новая задача' }))
    expect(screen.getByLabelText('План')).not.toBeVisible()
  })

  it.each([
    ['Сегодня', '2026-12-31'],
    ['Завтра', '2027-01-01'],
  ])(
    'saves the date selected with %s in the planner time zone',
    async (label, plannedDate) => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime('2026-12-30T16:55:00Z')
      mocks.addTask.mockResolvedValue(true)
      render(<TaskComposer initialPlannedDate={null} />)
      fireEvent.click(screen.getByRole('button', { name: 'Новая задача' }))
      fireEvent.change(screen.getByRole('textbox', { name: 'Задача' }), {
        target: { value: 'Проверить документы' },
      })

      // Midnight in the planner time zone passed while the composer was open.
      vi.setSystemTime('2026-12-30T17:30:00Z')
      const shortcut = screen.getByRole('button', { name: label })
      fireEvent.click(shortcut)
      expect(shortcut).toHaveAttribute('aria-pressed', 'true')
      expect(screen.getByLabelText('План')).toBeVisible()
      expect(screen.getByLabelText('План')).toHaveValue(plannedDate)
      expect(mocks.addTask).not.toHaveBeenCalled()

      setTimeWithKeyboard(screen.getByLabelText('Старт'), '00:15')
      fireEvent.click(
        screen.getAllByRole('button', { name: 'Добавить задачу' }).at(-1)!,
      )
      await waitFor(() =>
        expect(mocks.addTask).toHaveBeenCalledWith(
          expect.objectContaining({
            plannedDate,
            plannedStartTime: '00:15',
            reminderOffsets: [15],
          }),
        ),
      )
    },
  )

  it('removes a chosen schedule without losing importance, recurrence, resource or note', async () => {
    mocks.addTask.mockResolvedValue(true)
    render(<TaskComposer initialPlannedDate={null} />)
    fireEvent.click(screen.getByRole('button', { name: 'Новая задача' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Задача' }), {
      target: { value: 'Проверять документы' },
    })
    fireEvent.change(screen.getByRole('textbox', { name: 'Заметка' }), {
      target: { value: 'Паспорта и страховки' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Пометить как важное' }))
    fireEvent.click(screen.getByRole('button', { name: 'По возможности' }))
    fireEvent.click(screen.getByRole('button', { name: 'Расход 2' }))
    fireEvent.click(screen.getByLabelText('Повторять задачу'))
    expect(screen.getByLabelText('План')).not.toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: 'Указать дату' }))
    fireEvent.change(screen.getByLabelText('План'), {
      target: { value: '2026-11-06' },
    })
    setTimeWithKeyboard(screen.getByLabelText('Старт'), '18:00')
    expect(screen.getByText('Напомнить')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Оставить без даты' }))
    expect(screen.getByLabelText('План')).not.toBeVisible()
    expect(screen.queryByText('Напомнить')).toBeNull()
    expect(screen.getByLabelText('Повторять задачу')).toBeChecked()

    fireEvent.click(
      screen.getAllByRole('button', { name: 'Добавить задачу' }).at(-1)!,
    )
    await waitFor(() =>
      expect(mocks.addTask).toHaveBeenCalledWith(
        expect.objectContaining({
          plannedDate: null,
          plannedStartTime: null,
          plannedEndTime: null,
          reminderOffsets: [],
          importance: 'important',
          necessity: 'optional',
          resource: -2,
          note: 'Паспорта и страховки',
        }),
      ),
    )
    expect(mocks.addTask.mock.calls[0]?.[0]).toMatchObject({
      recurrence: { isActive: true },
    })
  })

  it('respects an explicitly undated draft even in a dated context', () => {
    render(
      <TaskComposer
        initialPlannedDate="2026-11-04"
        openDraft={{ requestId: 'flexible', plannedDate: null }}
      />,
    )

    expect(screen.getByLabelText('План')).toHaveValue('')
    expect(screen.getByLabelText('План')).not.toBeVisible()
  })

  it('previews an imported event and saves its exact interval only after confirmation', async () => {
    mocks.addTask.mockResolvedValue(true)
    const onClose = vi.fn()
    render(
      <TaskComposer
        hideOpenButton
        initialPlannedDate={null}
        onClose={onClose}
        openDraft={{
          requestId: 'external-event',
          title: 'Встреча',
          note: 'Место: Переговорная',
          plannedDate: '2026-11-05',
          plannedStartTime: '18:40',
          plannedEndTime: '19:30',
          preservePlannedDate: true,
        }}
      />,
    )
    expect(screen.getByLabelText('План')).toHaveValue('2026-11-05')
    expect(screen.getByLabelText('Старт')).toHaveTextContent('18:40')
    for (const field of screen.getAllByLabelText('Финиш')) {
      expect(field).toHaveTextContent('19:30')
    }
    expect(mocks.addTask).not.toHaveBeenCalled()
    fireEvent.click(
      screen.getAllByRole('button', { name: 'Добавить задачу' }).at(-1)!,
    )
    await waitFor(() =>
      expect(mocks.addTask).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Встреча',
          note: 'Место: Переговорная',
          plannedDate: '2026-11-05',
          plannedStartTime: '18:40',
          plannedEndTime: '19:30',
        }),
      ),
    )
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it.each(['Escape', 'фон', 'Закрыть', 'Отмена'])(
    'повторное открытие через верхнюю кнопку после действия «%s»',
    (action) => {
      const open = (requestId: string) => (
        <TaskComposer
          initialPlannedDate={null}
          openDraft={{ requestId, resumeExisting: true }}
        />
      )
      const { rerender } = render(open('first'))
      fireEvent.change(screen.getByRole('textbox', { name: 'Задача' }), {
        target: { value: 'Показания' },
      })
      fireEvent.click(screen.getByRole('button', { name: 'Добавить список' }))
      fireEvent.change(screen.getByLabelText('Пункт 1'), {
        target: { value: 'Газ' },
      })
      if (action === 'Escape') fireEvent.keyDown(window, { key: 'Escape' })
      else
        fireEvent.click(
          screen.getByRole('button', {
            name: action === 'фон' ? 'Закрыть окно создания задачи' : action,
          }),
        )
      expect(screen.queryByRole('dialog')).toBeNull()
      rerender(open('second'))
      expect(screen.getByRole('textbox', { name: 'Задача' })).toHaveValue(
        action === 'Отмена' ? '' : 'Показания',
      )
      if (action === 'Отмена')
        expect(screen.queryByLabelText('Пункт 1')).toBeNull()
      else expect(screen.getByLabelText('Пункт 1')).toHaveValue('Газ')
      expect(mocks.addTask).not.toHaveBeenCalled()
    },
  )

  it('не открывает личный черновик в другом пространстве', () => {
    const form = (requestId: string) => (
      <TaskComposer
        initialPlannedDate={null}
        openDraft={{ requestId, resumeExisting: true }}
      />
    )
    const { rerender } = render(form('personal'))
    fireEvent.change(screen.getByRole('textbox', { name: 'Задача' }), {
      target: { value: 'Личный черновик' },
    })
    fireEvent.keyDown(window, { key: 'Escape' })
    try {
      mocks.workspaceId = 'workspace-2'
      rerender(form('other'))
      expect(screen.getByRole('textbox', { name: 'Задача' })).toHaveValue('')
    } finally {
      mocks.workspaceId = 'workspace-1'
    }
  })

  it('dismisses an imported draft with Escape without creating a task', () => {
    const onClose = vi.fn()
    render(
      <TaskComposer
        hideOpenButton
        initialPlannedDate={null}
        onClose={onClose}
        openDraft={{ requestId: 'external-cancel', title: 'Встреча' }}
      />,
    )
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(mocks.addTask).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('prefills a calendar draft and preserves its date even when the selected hour has passed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-10-08T08:00:00Z'))
    mocks.addTask.mockResolvedValue(true)
    const { rerender } = render(
      <TaskComposer
        initialPlannedDate="2026-10-08"
        openDraft={{
          requestId: 'calendar-slot-1',
          plannedDate: '2026-10-08',
          plannedStartTime: '09:00',
          preservePlannedDate: true,
        }}
      />,
    )

    expect(screen.getByLabelText('План')).toHaveValue('2026-10-08')
    expect(screen.getByLabelText('Старт')).toHaveTextContent('09:00')
    fireEvent.change(screen.getByRole('textbox', { name: 'Задача' }), {
      target: { value: 'Задача из календаря' },
    })
    // The calendar consumes its URL trigger before the user submits the form.
    rerender(<TaskComposer initialPlannedDate="2026-10-08" openDraft={null} />)
    fireEvent.click(
      screen.getAllByRole('button', { name: 'Добавить задачу' }).at(-1)!,
    )

    await waitFor(() =>
      expect(mocks.addTask).toHaveBeenCalledWith(
        expect.objectContaining({
          plannedDate: '2026-10-08',
          plannedStartTime: '09:00',
          reminderOffsets: [15],
        }),
      ),
    )
    await waitFor(() =>
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument(),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Новая задача' }))
    expect(screen.getByLabelText('План')).toHaveValue('2026-10-08')
    expect(screen.getByLabelText('Старт')).toHaveTextContent('––:––')
    fireEvent.click(screen.getByRole('button', { name: 'Закрыть' }))

    rerender(
      <TaskComposer
        initialPlannedDate="2026-10-08"
        openDraft={{
          requestId: 'calendar-slot-2',
          plannedDate: '2026-10-11',
          plannedStartTime: '23:00',
          preservePlannedDate: true,
        }}
      />,
    )
    expect(screen.getByLabelText('План')).toHaveValue('2026-10-11')
    expect(screen.getByLabelText('Старт')).toHaveTextContent('23:00')
    expect(screen.getByRole('textbox', { name: 'Задача' })).toHaveValue('')
  })

  it('locks a slow task submission synchronously and closes after local acceptance', async () => {
    const deferred = createDeferred<boolean>()
    const callbackDeferred = createDeferred<void>()
    const onTaskCreated = vi.fn(() => callbackDeferred.promise)
    mocks.addTask.mockReturnValue(deferred.promise)

    render(
      <TaskComposer
        initialPlannedDate="2026-08-10"
        onTaskCreated={onTaskCreated}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Новая задача' }))
    const dialog = screen.getByRole('dialog', { name: 'Новая задача' })
    fireEvent.change(screen.getByRole('textbox', { name: 'Задача' }), {
      target: { value: 'Одна задача' },
    })

    const form = dialog.querySelector('form')
    expect(form).not.toBeNull()

    act(() => {
      form!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      )
      form!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      )
    })

    expect(mocks.addTask).toHaveBeenCalledTimes(1)
    expect(dialog).toHaveAttribute('aria-busy', 'true')
    expect(
      screen.getAllByRole('button', { name: 'Сохраняем…' }),
    ).not.toHaveLength(0)
    expect(screen.getByRole('button', { name: 'Закрыть' })).toBeDisabled()

    await act(async () => {
      deferred.resolve(true)
      await deferred.promise
    })

    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: 'Новая задача' }),
      ).not.toBeInTheDocument()
    })
    expect(onTaskCreated).toHaveBeenCalledTimes(1)

    await act(async () => {
      callbackDeferred.resolve()
      await callbackDeferred.promise
    })
  })

  it('unlocks the form when local task acceptance fails', async () => {
    mocks.addTask.mockResolvedValue(false)

    render(<TaskComposer initialPlannedDate={null} />)

    fireEvent.click(screen.getByRole('button', { name: 'Новая задача' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Задача' }), {
      target: { value: 'Повторяемая задача' },
    })
    fireEvent.click(
      screen.getAllByRole('button', { name: 'Добавить задачу' }).at(-1)!,
    )

    await waitFor(() => {
      expect(
        screen.getByRole('dialog', { name: 'Новая задача' }),
      ).not.toHaveAttribute('aria-busy')
    })
    expect(
      screen.getAllByRole('button', { name: 'Добавить задачу' }).at(-1),
    ).toBeEnabled()
  })
})

function createDeferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((nextResolve) => {
    resolve = nextResolve
  })

  return { promise, resolve }
}
