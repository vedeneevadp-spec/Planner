import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { Task } from '@/entities/task'

import { TaskSection } from './TaskSection'

const rendered = vi.hoisted(() => vi.fn())

vi.mock('./TaskCard', () => ({
  TaskCard: ({
    isPending,
    onActionMenuOpenChange,
    onSetStatus,
    sphere,
    task,
  }: {
    isPending?: boolean
    onActionMenuOpenChange: (taskId: string, isOpen: boolean) => void
    onSetStatus: (taskId: string, status: 'done') => void
    sphere?: { name: string }
    task: Task
  }) => {
    rendered(task.id)
    return (
      <article data-testid={`task-${task.id}`}>
        <button type="button" onClick={() => onSetStatus(task.id, 'done')}>
          complete {task.title}
        </button>
        <span>{task.title}</span>
        <span>{sphere?.name ?? 'no-project'}</span>
        <span>{isPending ? 'pending' : 'ready'}</span>
        <button
          type="button"
          onClick={() => onActionMenuOpenChange(task.id, true)}
        >
          open {task.title}
        </button>
        <button
          type="button"
          onClick={() => onActionMenuOpenChange(task.id, false)}
        >
          close {task.title}
        </button>
      </article>
    )
  },
}))

function createTask(overrides: Partial<Task> = {}): Task {
  return {
    assigneeDisplayName: null,
    assigneeUserId: null,
    authorDisplayName: null,
    authorUserId: null,
    completedAt: null,
    createdAt: '2026-04-20T08:00:00.000Z',
    dueDate: null,
    icon: '',
    id: 'task-1',
    importance: 'not_important',
    necessity: 'desired',
    note: '',
    plannedDate: null,
    plannedEndTime: null,
    plannedStartTime: null,
    project: '',
    projectId: null,
    requiresConfirmation: false,
    resource: null,
    sphereId: null,
    status: 'todo',
    title: 'Task',
    urgency: 'not_urgent',
    ...overrides,
  }
}

function renderTaskSection(
  props: Partial<ComponentProps<typeof TaskSection>> = {},
) {
  return render(
    <TaskSection
      title="Сегодня"
      tasks={[]}
      emptyMessage="Задач нет"
      todayKey="2026-04-23"
      tomorrowKey="2026-04-24"
      onRemove={vi.fn()}
      onSetPlannedDate={vi.fn()}
      onSetStatus={vi.fn()}
      onUpdate={vi.fn(() => Promise.resolve(true))}
      {...props}
    />,
  )
}

describe('TaskSection', () => {
  afterEach(() => {
    cleanup()
    rendered.mockClear()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('only reuses measured heights for the same task and layout', () => {
    vi.useFakeTimers()
    vi.stubGlobal('innerWidth', 844)
    const portrait = { matches: true }
    const narrow = { matches: false }
    vi.stubGlobal('matchMedia', (query: string) =>
      query === '(orientation: portrait)' ? portrait : narrow,
    )
    type Measurement = Pick<ResizeObserverEntry, 'target' | 'contentRect'>
    let report: (entries: Measurement[]) => void
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: typeof report) {
          report = callback
        }
        observe = vi.fn()
        unobserve = vi.fn()
        disconnect = vi.fn()
      },
    )
    const task = createTask()
    const card = () => screen.getByTestId('task-task-1')
    type Visibility = Pick<
      IntersectionObserverEntry,
      'target' | 'isIntersecting'
    >
    let reportVisibility!: (entries: Visibility[]) => void
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: typeof reportVisibility) {
          reportVisibility = callback
        }
        observe = vi.fn()
        disconnect = vi.fn()
      },
    )
    const first = renderTaskSection({ tasks: [task] })
    function measure(width: number, height: number, beforePaint?: () => void) {
      report([
        { target: card(), contentRect: new DOMRect(0, 0, width, height) },
      ])
      beforePaint?.()
      vi.advanceTimersToNextFrame()
    }

    expect(card()).not.toHaveAttribute('data-measured')
    measure(300, 127.5, () => {
      // Rotation can happen between the measurement and the next frame.
      portrait.matches = false
    })
    expect(card()).not.toHaveAttribute('data-measured')
    reportVisibility([{ target: card(), isIntersecting: false }])
    expect(card()).toHaveAttribute('data-measured', 'portrait')
    expect(card().style.containIntrinsicBlockSize).toBe('127.5px')
    first.unmount()
    const list = renderTaskSection({
      tasks: [task],
      taskCardVariant: 'compact',
    })
    expect(card()).not.toHaveAttribute('data-measured')
    measure(300, 32)
    list.unmount()
    const tiles = renderTaskSection({ tasks: [task] })
    expect(card().style.containIntrinsicBlockSize).toBe('127.5px')
    measure(280, 127.5)
    expect(card()).not.toHaveAttribute('data-measured')
    measure(280, 160)
    expect(card().style.containIntrinsicBlockSize).toBe('160px')
    expect(card()).toHaveAttribute('data-measured', 'landscape')
    narrow.matches = true
    vi.stubGlobal('innerWidth', 530)
    measure(280, 160)
    expect(card()).toHaveAttribute('data-measured', 'landscape-narrow')
    // Only the exact previous width with an identical height is reusable.
    portrait.matches = true
    vi.stubGlobal('innerWidth', 390)
    measure(330, 160)
    expect(card()).toHaveAttribute('data-rotation-stable')
    expect(
      card().parentElement?.style.getPropertyValue('--task-return-width'),
    ).toBe('530px')
    narrow.matches = false
    portrait.matches = false
    vi.stubGlobal('innerWidth', 768)
    measure(700, 125)
    expect(card()).not.toHaveAttribute('data-rotation-stable')
    expect(card().style.containIntrinsicBlockSize).toBe('125px')
    reportVisibility([{ target: card(), isIntersecting: true }])
    expect(card()).not.toHaveAttribute('data-measured')
    tiles.unmount()
    renderTaskSection({ tasks: [{ ...task, title: 'Другой заголовок' }] })
    expect(card()).not.toHaveAttribute('data-measured')
  })

  it('only renders changed cards and uses the latest action on unchanged ones', () => {
    const first = createTask({ title: 'Первая' })
    const second = createTask({ id: 'task-2', title: 'Вторая' })
    const props = {
      title: 'Сегодня',
      emptyMessage: '',
      todayKey: '2026-04-23',
      tomorrowKey: '2026-04-24',
      onRemove: vi.fn(),
      onSetPlannedDate: vi.fn(),
      onUpdate: vi.fn(() => Promise.resolve(true)),
    }
    const { rerender } = render(
      <TaskSection {...props} tasks={[first, second]} onSetStatus={vi.fn()} />,
    )
    rendered.mockClear()
    const latest = vi.fn()
    rerender(
      <TaskSection
        {...props}
        tasks={[first, { ...second, title: 'Обновлено' }]}
        isTaskPending={(id) => id === second.id}
        onSetStatus={latest}
      />,
    )
    expect(screen.getByTestId('task-task-2')).toHaveTextContent('Обновлено')
    expect(screen.getByTestId('task-task-2')).toHaveTextContent('pending')
    fireEvent.click(screen.getByRole('button', { name: 'complete Первая' }))
    expect(latest).toHaveBeenCalledWith(first.id, 'done')
    expect(rendered.mock.calls).toEqual([[second.id]])
  })

  it('shows empty copy and collapses content', () => {
    renderTaskSection()

    expect(screen.getByText('Задач нет')).toBeInTheDocument()
    expect(screen.getByText('0')).toBeInTheDocument()

    const collapseButton = screen.getByRole('button', { name: 'Сегодня' })
    expect(collapseButton).toHaveAttribute('aria-expanded', 'true')

    fireEvent.click(collapseButton)

    expect(collapseButton).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Задач нет')).not.toBeInTheDocument()
  })

  it('toggles content by clicking the section header title', () => {
    renderTaskSection()

    const collapseButton = screen.getByRole('button', { name: 'Сегодня' })
    fireEvent.click(within(collapseButton).getByText('Сегодня'))

    expect(collapseButton).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Задач нет')).not.toBeInTheDocument()
  })

  it('can start collapsed by default', () => {
    renderTaskSection({
      defaultCollapsed: true,
      tasks: [createTask({ title: 'Разобрать архив' })],
    })

    const collapseButton = screen.getByRole('button', { name: 'Сегодня' })

    expect(collapseButton).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Разобрать архив')).not.toBeInTheDocument()

    fireEvent.click(collapseButton)

    expect(collapseButton).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('Разобрать архив')).toBeInTheDocument()
  })

  it('renders tasks with matching project and pending state', () => {
    renderTaskSection({
      isTaskPending: (taskId) => taskId === 'task-1',
      spheres: [
        {
          color: '#2f80ed',
          createdAt: '2026-04-20T08:00:00.000Z',
          deletedAt: null,
          description: '',
          icon: '🏠',
          id: 'project-1',
          isActive: true,
          isDefault: false,
          name: 'Дом',
          sortOrder: 0,
          updatedAt: '2026-04-20T08:00:00.000Z',
          userId: 'user-1',
          version: 1,
          workspaceId: 'workspace-1',
        },
      ],
      tasks: [createTask({ projectId: 'project-1', title: 'Разобрать inbox' })],
    })

    expect(screen.getByTestId('task-task-1')).toHaveTextContent(
      'Разобрать inbox',
    )
    expect(screen.getByTestId('task-task-1')).toHaveTextContent('Дом')
    expect(screen.getByTestId('task-task-1')).toHaveTextContent('pending')
    expect(screen.getByText('1')).toBeInTheDocument()
  })

  it('counts and renders extra section items', () => {
    renderTaskSection({
      extraItemCount: 1,
      extraItems: <article data-testid="extra-item">Привычка</article>,
    })

    expect(screen.getByText('1')).toBeInTheDocument()
    expect(screen.getByTestId('extra-item')).toHaveTextContent('Привычка')
    expect(screen.queryByText('Задач нет')).not.toBeInTheDocument()
  })

  it('keeps only one task action menu marked as open', () => {
    renderTaskSection({
      tasks: [
        createTask({ id: 'task-1', title: 'Первая' }),
        createTask({ id: 'task-2', title: 'Вторая' }),
      ],
    })

    fireEvent.click(screen.getByRole('button', { name: 'open Первая' }))
    fireEvent.click(screen.getByRole('button', { name: 'open Вторая' }))
    fireEvent.click(screen.getByRole('button', { name: 'close Первая' }))

    expect(screen.getByTestId('task-task-1')).toBeInTheDocument()
    expect(screen.getByTestId('task-task-2')).toBeInTheDocument()
  })
})
