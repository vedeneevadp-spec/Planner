import {
  type ReactNode,
  useDeferredValue,
  useEffect,
  useMemo,
  useState,
} from 'react'
import { useSearchParams } from 'react-router'

import { useUploadedIconAssets } from '@/features/emoji-library'
import { usePlanner } from '@/features/planner'
import {
  getSelfCareErrorMessage,
  useReleaseOverdueSelfCare,
  useSelfCareDashboard,
} from '@/features/self-care'
import {
  usePlannerSession,
  usePlannerTimeZone,
  useUpdateUserPreferences,
} from '@/features/session'
import { useTodayTaskView } from '@/shared/lib/today-task-view'
import {
  useWinterCatSettings,
  useWinterGreeting,
} from '@/shared/lib/winter-cat'
import { addDateDays, getTodayDate } from '@/shared/time/time.service'

import type { EnergyMode } from '../lib/resource-plan'
import {
  buildTodaySelfCareModel,
  getSelfCareTaskKey,
} from '../lib/today-self-care'
import { buildTodayTaskModel } from '../lib/today-task-model'
import { useTodayClosedTaskPagination } from '../model/useTodayClosedTaskPagination'
import { useTodayRoutineSummary } from '../model/useTodayRoutineSummary'
import { ResourcePlanWithReschedule } from './ResourcePlanWithReschedule'
import { SelfCareTodayTaskCard } from './SelfCareTodayTaskCard'
import { TodayClosedTaskPagination } from './TodayClosedTaskPagination'
import { TodayMissedCareRow } from './TodayMissedCareRow'
import { TodayPageLayout } from './TodayPageLayout'
import { TodayRoutineStatus } from './TodayRoutineStatus'
import { TodayRoutineSummaryCards } from './TodayRoutineSummaryCards'
import { TodayTaskSections } from './TodayTaskSections'
import { TodayWinterCat } from './TodayWinterCat'
import { WinterGarland } from './WinterGarland'

export function PersonalTodayPage({
  emptyState,
  isTaskDataComplete,
  openTaskId,
  status,
}: {
  emptyState?: ReactNode
  isTaskDataComplete: boolean
  openTaskId?: string | null | undefined
  status?: ReactNode
}) {
  const sessionQuery = usePlannerSession()
  const [searchParams] = useSearchParams()
  const updateUserPreferencesMutation = useUpdateUserPreferences()
  const releaseOverdueSelfCare = useReleaseOverdueSelfCare()
  const {
    tasks,
    createNextTaskStage,
    copyTaskToPersonal,
    detachTaskFromChain,
    spheres,
    isTaskPending,
    moveTaskToPersonal,
    readiness,
    removeTask,
    setTaskPlannedDate,
    setTaskStatus,
    taskReadModelCoverage,
    updateTask,
  } = usePlanner()
  const { uploadedIcons } = useUploadedIconAssets()
  const energyMode = sessionQuery.data?.userPreferences.energyMode ?? 'normal'
  const plannerTimeZone = usePlannerTimeZone()
  const todayKey = getTodayDate(plannerTimeZone)
  const tomorrowKey = addDateDays(todayKey, 1)
  const selfCareDashboardEnabled =
    sessionQuery.data?.workspace.kind === 'personal'
  const selfCareDashboardQuery = useSelfCareDashboard(todayKey, {
    enabled: selfCareDashboardEnabled,
  })
  const tomorrowSelfCareDashboardQuery = useSelfCareDashboard(tomorrowKey, {
    enabled: selfCareDashboardEnabled,
  })
  const taskView = useDeferredValue(useTodayTaskView(searchParams))
  const winter = useWinterCatSettings()
  const greeting = useWinterGreeting(todayKey, plannerTimeZone, winter.visible)
  const [completion, setCompletion] = useState<{
    taskId: string
    day: string
    cheerIndex: number
  } | null>(null)
  const todayCompletion = completion?.day === todayKey ? completion : null
  const taskCardVariant = taskView === 'list' ? 'compact' : 'card'
  const routineSummary = useTodayRoutineSummary(todayKey)
  const closedTaskPagination = useTodayClosedTaskPagination({
    initialCursor: taskReadModelCoverage?.historyNextCursor ?? null,
    initialReturnedCount:
      taskReadModelCoverage?.sources.history.returnedCount ?? 0,
    plannerTimeZone,
    tasks,
    totalCount: taskReadModelCoverage?.sources.history.totalCount ?? 0,
  })
  const taskModel = useMemo(
    () =>
      buildTodayTaskModel({
        plannerTimeZone,
        tasks: closedTaskPagination.tasks,
        todayKey,
        tomorrowKey,
      }),
    [closedTaskPagination.tasks, plannerTimeZone, todayKey, tomorrowKey],
  )
  // The optimistic write and the refreshed task history may arrive separately.
  const missingCompletion =
    todayCompletion &&
    !taskModel.doneTodayTasks.some((task) => task.id === todayCompletion.taskId)
      ? todayCompletion
      : null
  useEffect(() => {
    if (!missingCompletion) return
    const timer = window.setTimeout(() => {
      setCompletion((current) =>
        current === missingCompletion ? null : current,
      )
    }, 8000)
    return () => window.clearTimeout(timer)
  }, [missingCompletion])
  const selfCareModel = useMemo(
    () =>
      buildTodaySelfCareModel({
        todayDashboard: selfCareDashboardQuery.data,
        tomorrowDashboard: tomorrowSelfCareDashboardQuery.data,
      }),
    [selfCareDashboardQuery.data, tomorrowSelfCareDashboardQuery.data],
  )
  const showSelfCareSourceStatus =
    selfCareDashboardEnabled &&
    (selfCareDashboardQuery.data?.settings.showSelfCareInMainTasks ??
      tomorrowSelfCareDashboardQuery.data?.settings.showSelfCareInMainTasks ??
      true)
  const selfCareRoutineTaskCards = selfCareModel.routineEntries.map((entry) => (
    <SelfCareTodayTaskCard
      key={getSelfCareTaskKey(entry)}
      entry={entry}
      plannerTimeZone={plannerTimeZone}
      uploadedIcons={uploadedIcons}
      variant={taskCardVariant}
    />
  ))
  const missedCareRow =
    selfCareModel.overdueGroups.length > 0 ? (
      <TodayMissedCareRow
        key="missed-care"
        errorMessage={
          releaseOverdueSelfCare.error
            ? getSelfCareErrorMessage(releaseOverdueSelfCare.error)
            : null
        }
        groups={selfCareModel.overdueGroups}
        isReleasing={releaseOverdueSelfCare.isPending}
        onRelease={() => {
          releaseOverdueSelfCare.mutate({
            beforeDate: todayKey,
            itemIds: selfCareModel.overdueGroups
              .map((group) => group.entry.item.id)
              .slice(0, 200),
          })
        }}
      />
    ) : null
  const selfCareTomorrowTaskCards = selfCareModel.tomorrowEntries.map(
    (entry) => (
      <SelfCareTodayTaskCard
        key={`tomorrow-${getSelfCareTaskKey(entry)}`}
        entry={entry}
        plannerTimeZone={plannerTimeZone}
        uploadedIcons={uploadedIcons}
        variant={taskCardVariant}
      />
    ),
  )

  function selectEnergyMode(nextEnergyMode: EnergyMode) {
    if (
      sessionQuery.data &&
      nextEnergyMode !== sessionQuery.data.userPreferences.energyMode
    ) {
      updateUserPreferencesMutation.mutate({
        energyMode: nextEnergyMode,
      })
    }
  }

  const page = (
    <TodayPageLayout
      status={
        <TodayRoutineStatus
          additionalSources={
            showSelfCareSourceStatus
              ? [
                  {
                    label: 'Забота на сегодня',
                    query: {
                      ...selfCareDashboardQuery,
                      readiness,
                      retrySession: sessionQuery.refetch,
                    },
                  },
                  {
                    label: 'Забота на завтра',
                    query: {
                      ...tomorrowSelfCareDashboardQuery,
                      readiness,
                      retrySession: sessionQuery.refetch,
                    },
                  },
                ]
              : []
          }
          status={status}
          summary={routineSummary}
        />
      }
    >
      {greeting ? (
        <TodayWinterCat
          key={`${todayKey}:${todayCompletion?.taskId ?? 'hello'}`}
          greeting={greeting}
          animated={winter.animated}
          purr={winter.purr}
          doneCount={taskModel.doneTodayTasks.length}
          cheerIndex={todayCompletion?.cheerIndex}
        />
      ) : null}
      <ResourcePlanWithReschedule
        energyMode={energyMode}
        isTaskDataComplete={isTaskDataComplete}
        isTaskPending={isTaskPending}
        tasks={taskModel.resourceTasks}
        onEnergyModeChange={selectEnergyMode}
      />
      <TodayTaskSections
        emptyState={emptyState}
        actions={{
          copyTaskToPersonal,
          createNextTaskStage,
          detachTaskFromChain,
          isTaskPending,
          moveTaskToPersonal,
          removeTask,
          setTaskPlannedDate,
          async setTaskStatus(id, nextStatus) {
            const saved = await setTaskStatus(id, nextStatus)
            if (saved && greeting) {
              if (nextStatus === 'done') {
                setCompletion({
                  taskId: id,
                  day: todayKey,
                  cheerIndex: taskModel.doneTodayTasks.length,
                })
              } else {
                setCompletion((current) =>
                  current?.taskId === id ? null : current,
                )
              }
            }
            return saved
          },
          updateTask,
        }}
        closedTaskPagination={
          <TodayClosedTaskPagination
            errorMessage={closedTaskPagination.errorMessage}
            hasMore={closedTaskPagination.hasMore}
            isLoading={closedTaskPagination.isLoading}
            loadedCount={closedTaskPagination.loadedCount}
            totalCount={closedTaskPagination.totalCount}
            onLoadMore={() => {
              void closedTaskPagination.loadMore()
            }}
          />
        }
        extras={{
          overdue: {
            // The missed-care row is one entry, however many habits it holds.
            itemCount: missedCareRow ? 1 : 0,
            items: missedCareRow,
          },
          routine: {
            itemCount:
              routineSummary.itemCount + selfCareRoutineTaskCards.length,
            items: (
              <>
                <TodayRoutineSummaryCards
                  {...routineSummary}
                  variant={taskCardVariant}
                />
                {selfCareRoutineTaskCards}
              </>
            ),
          },
          tomorrow: {
            itemCount: selfCareTomorrowTaskCards.length,
            items: selfCareTomorrowTaskCards,
          },
        }}
        model={taskModel}
        openTaskId={openTaskId}
        spheres={spheres}
        taskView={taskView}
        tasks={closedTaskPagination.tasks}
        todayKey={todayKey}
        tomorrowKey={tomorrowKey}
        uploadedIcons={uploadedIcons}
        workspace={{ kind: 'personal' }}
      />
    </TodayPageLayout>
  )

  // Keep the fixed side control outside the page's animated transform.
  return (
    <>
      {greeting ? (
        <WinterGarland
          animated={winter.animated}
          lit={winter.sideLights}
          onToggle={() => winter.toggle('sideLights')}
        />
      ) : null}
      {page}
    </>
  )
}
