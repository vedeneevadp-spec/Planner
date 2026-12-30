import type {
  WorkspaceGroupRole,
  WorkspaceRole,
  WorkspaceUserRecord,
} from '@planner/contracts'
import {
  memo,
  type MouseEvent,
  type ReactNode,
  startTransition,
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'

import type { Sphere } from '@/entities/sphere'
import type { Task, TaskStatus, TaskUpdateInput } from '@/entities/task'
import { cx } from '@/shared/lib/classnames'
import type { UploadedIconAsset } from '@/shared/ui/Icon'

import { TaskCard } from './TaskCard'
import styles from './TaskSection.module.css'
import { useTaskCardSizes } from './useTaskCardSizes'

type TaskCardVariant = 'card' | 'compact'

const SectionTaskCard = memo(TaskCard)

export interface TaskSectionProps {
  title: string
  tasks: Task[]
  allTasks?: Task[] | undefined
  currentActorUserId?: string | undefined
  isSharedWorkspace?: boolean | undefined
  sharedWorkspaceGroupRole?: WorkspaceGroupRole | null | undefined
  sharedWorkspaceRole?: WorkspaceRole | undefined
  spheres?: Sphere[] | undefined
  uploadedIcons?: UploadedIconAsset[] | undefined
  workspaceUsers?: WorkspaceUserRecord[] | undefined
  emptyMessage: string
  defaultCollapsed?: boolean | undefined
  deferExpansion?: boolean
  extraItemCount?: number | undefined
  extraItems?: ReactNode | undefined
  taskCardVariant?: TaskCardVariant | undefined
  todayKey: string
  tomorrowKey: string
  tone?: 'default' | 'warning' | 'success'
  isTaskPending?: ((taskId: string) => boolean) | undefined
  openTaskId?: string | null | undefined
  onCreateNextStage?:
    | ((
        taskId: string,
        input: {
          completeCurrent: boolean
          onReturnToChecklist?: () => void
          plannedDate?: string | null | undefined
          title: string
        },
      ) => Promise<unknown> | undefined)
    | undefined
  onCopyToPersonal?: ((taskId: string) => void) | undefined
  onDetachFromChain?: ((taskId: string) => void) | undefined
  onMoveToPersonal?: ((taskId: string) => void) | undefined
  onSetStatus: (taskId: string, status: TaskStatus) => void
  onSetPlannedDate: (taskId: string, plannedDate: string | null) => void
  onUpdate: (taskId: string, input: TaskUpdateInput) => Promise<boolean>
  onRemove: (taskId: string) => void
}

export function TaskSection({
  title,
  tasks,
  allTasks = tasks,
  currentActorUserId,
  isSharedWorkspace = false,
  sharedWorkspaceGroupRole,
  sharedWorkspaceRole,
  spheres,
  uploadedIcons,
  workspaceUsers,
  emptyMessage,
  defaultCollapsed = false,
  deferExpansion = false,
  extraItemCount = 0,
  extraItems,
  taskCardVariant = 'card',
  todayKey,
  tomorrowKey,
  tone = 'default',
  isTaskPending,
  openTaskId,
  ...actions
}: TaskSectionProps) {
  // Keep the callbacks stable across planner updates, but always run the
  // handlers from the last committed render (including workspace changes).
  const latest = useRef(actions)
  useLayoutEffect(() => {
    latest.current = actions
  })
  const handlers = useMemo<typeof actions>(
    () => ({
      onCreateNextStage: (...args) =>
        latest.current.onCreateNextStage?.(...args),
      onCopyToPersonal: (id) => latest.current.onCopyToPersonal?.(id),
      onDetachFromChain: (id) => latest.current.onDetachFromChain?.(id),
      onMoveToPersonal: (id) => latest.current.onMoveToPersonal?.(id),
      onSetStatus: (...args) => latest.current.onSetStatus(...args),
      onSetPlannedDate: (...args) => latest.current.onSetPlannedDate(...args),
      onUpdate: (...args) => latest.current.onUpdate(...args),
      onRemove: (id) => latest.current.onRemove(id),
    }),
    [],
  )
  const containsOpenTask = Boolean(
    openTaskId && tasks.some((task) => task.id === openTaskId),
  )
  const [isCollapsed, setIsCollapsed] = useState(
    defaultCollapsed && !containsOpenTask,
  )
  // A second click can cancel an expansion before the cards are mounted.
  const requestedCollapsed = useRef(isCollapsed)
  function toggleSection(event: MouseEvent<HTMLButtonElement>) {
    const collapse = !requestedCollapsed.current
    requestedCollapsed.current = collapse
    // Keyboard clicks have detail 0. Mount the first task before the next Tab.
    if (!collapse && deferExpansion && event.detail > 0) {
      startTransition(() => setIsCollapsed(false))
    } else {
      setIsCollapsed(collapse)
    }
  }
  const [openActionMenuTaskId, setOpenActionMenuTaskId] = useState<
    string | null
  >(null)
  const contentId = useId()
  const headingId = useId()
  const itemCount = tasks.length + extraItemCount
  const isCompactList = taskCardVariant === 'compact'
  const sphereForTask = useMemo(() => {
    const byId = new Map(spheres?.map((sphere) => [sphere.id, sphere]))
    return (task: Task) =>
      task.projectId ? byId.get(task.projectId) : undefined
  }, [spheres])
  const stack = useTaskCardSizes(
    tasks,
    taskCardVariant,
    isCollapsed,
    isCompactList || isSharedWorkspace ? undefined : sphereForTask,
  )
  const cardActions = {
    ...handlers,
    onCreateNextStage: actions.onCreateNextStage && handlers.onCreateNextStage,
    onCopyToPersonal: actions.onCopyToPersonal && handlers.onCopyToPersonal,
    onDetachFromChain: actions.onDetachFromChain && handlers.onDetachFromChain,
    onMoveToPersonal: actions.onMoveToPersonal && handlers.onMoveToPersonal,
  }
  const handleActionMenuOpenChange = useCallback(
    (taskId: string, isOpen: boolean) => {
      setOpenActionMenuTaskId((currentTaskId) => {
        if (isOpen) {
          return taskId
        }

        return currentTaskId === taskId ? null : currentTaskId
      })
    },
    [],
  )

  return (
    <section
      className={cx(
        styles.panel,
        isCompactList && styles.compactPanel,
        openActionMenuTaskId && styles.panelMenuOpen,
      )}
    >
      <h3 className={styles.headerHeading}>
        <button
          className={styles.header}
          type="button"
          aria-expanded={!isCollapsed}
          aria-controls={contentId}
          aria-labelledby={headingId}
          onClick={toggleSection}
          onKeyDown={(event) => {
            // Finish a pending pointer expansion before the browser moves focus.
            if (isCollapsed && event.key === 'Tab' && !event.shiftKey) {
              setIsCollapsed(requestedCollapsed.current)
            }
          }}
        >
          <span className={styles.headingGroup}>
            <span id={headingId} className={styles.headingText}>
              {title}
            </span>
            <span className={styles.countChip} aria-hidden="true">
              {itemCount}
            </span>
          </span>
          <span className={styles.collapseButton} aria-hidden="true">
            <span
              className={cx(
                styles.collapseChevron,
                isCollapsed && styles.collapseChevronCollapsed,
              )}
              aria-hidden="true"
            />
          </span>
        </button>
      </h3>

      {!isCollapsed ? (
        <div id={contentId}>
          {itemCount === 0 ? (
            <p className={styles.emptyCopy}>{emptyMessage}</p>
          ) : (
            <div
              ref={stack}
              className={cx(styles.stack, isCompactList && styles.compactStack)}
            >
              {tasks.map((task) => (
                <SectionTaskCard
                  key={task.id}
                  allTasks={task.chainId ? allTasks : undefined}
                  task={task}
                  variant={taskCardVariant}
                  todayKey={todayKey}
                  tomorrowKey={tomorrowKey}
                  spheres={spheres}
                  sphere={sphereForTask(task)}
                  isPending={isTaskPending?.(task.id) ?? false}
                  isSharedWorkspace={isSharedWorkspace}
                  currentActorUserId={currentActorUserId}
                  sharedWorkspaceGroupRole={sharedWorkspaceGroupRole}
                  sharedWorkspaceRole={sharedWorkspaceRole}
                  uploadedIcons={uploadedIcons}
                  workspaceUsers={workspaceUsers}
                  tone={tone}
                  openViewer={task.id === openTaskId}
                  {...(task.id === openActionMenuTaskId
                    ? actions
                    : cardActions)}
                  onActionMenuOpenChange={handleActionMenuOpenChange}
                />
              ))}
              {extraItems}
            </div>
          )}
        </div>
      ) : null}
    </section>
  )
}
