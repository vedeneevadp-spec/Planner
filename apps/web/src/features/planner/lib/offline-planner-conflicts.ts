import {
  cleanChecklistText,
  generateUuidV7,
  getCurrentInstantMs,
  setChecklistItem,
  type TaskChecklist,
  taskChecklistSchema,
  type TaskRecord,
  taskRecordSchema,
  toIsoUtc,
  uncheckedItems,
} from '@planner/contracts'
import type { Table } from 'dexie'

import { isActiveTaskStatus } from '@/entities/task'
import { getInstantMs } from '@/shared/time/time.service'

import type { PlannerOfflineMutationRecord } from './offline-planner-store'
import { reviewTaskEdits } from './offline-task-edits'
import { type PlannerApiClient, PlannerApiError } from './planner-api'

export interface PlannerOfflineConflictGroup {
  id: string
  mutations: PlannerOfflineMutationRecord[]
  serverTask?: TaskRecord
  existingStage?: TaskRecord
  replacementStageIds?: string[]
}

export type PlannerConflictResolution =
  | 'retry'
  | { type: 'discard'; snapshot: ReturnType<typeof conflictSnapshot> }
  | { type: 'repair-checklist'; titles: Record<string, string> }
  | {
      type: 'review-status'
      serverTask: TaskRecord
      mutationIds: string[]
      reopen: boolean
    }
  | {
      type: 'review-checklist'
      serverTask: TaskRecord
      mutationIds: string[]
      keepServer: string[]
      confirmedSkippedIds?: string[]
      recreateStageIds?: string[]
      attachToChainId?: string
      reopen?: boolean
    }

export class PlannerConflictChangedError extends Error {
  constructor(
    message = 'Группа изменилась. Проверьте обновлённые данные перед удалением.',
  ) {
    super(message)
  }
}

// Удалённый этап всё ещё занимает ID. Обычный 404 для ещё не созданного
// этапа позволяет повторить исходную команду с тем же ID.
export async function lookupStage(api: PlannerApiClient, id: string) {
  try {
    return await api.getTask(id)
  } catch (error) {
    if (!(error instanceof PlannerApiError && error.code === 'task_not_found'))
      throw error
    const details = error.details
    return details &&
      typeof details === 'object' &&
      (('deletedStage' in details && details.deletedStage === true) ||
        ('deletedTask' in details && details.deletedTask === true))
      ? ('deleted' as const)
      : null
  }
}

export async function isSavedStage(
  api: PlannerApiClient,
  op: Extract<PlannerOfflineMutationRecord, { type: 'task.next-stage' }>,
  parent: TaskRecord,
  child: TaskRecord,
) {
  if (
    parent.id !== op.taskId ||
    child.id !== op.nextTaskId ||
    parent.workspaceId !== op.workspaceId ||
    child.workspaceId !== op.workspaceId ||
    parent.deletedAt ||
    child.deletedAt ||
    parent.version <= op.expectedVersion
  )
    return false

  if (child.previousTaskId || child.chainId)
    return (
      child.previousTaskId === parent.id &&
      !!parent.chainId &&
      child.chainId === parent.chainId &&
      (!op.input.chainId || parent.chainId === op.input.chainId) &&
      (child.stageIndex ?? 0) > (parent.stageIndex ?? 1)
    )

  // После отвязки связь осталась только в событии создания. Совпадения ID
  // недостаточно. Версии последующих правок не меняем, их сверит сервер.
  if (child.version <= 1) return false
  const {
    events: [created],
  } = await api.listTaskEvents({ taskId: child.id, limit: 1 })
  if (
    created?.eventType !== 'task.created' ||
    created.payload.origin !== 'next_stage' ||
    created.actorUserId !== op.actorUserId ||
    created.workspaceId !== op.workspaceId ||
    created.taskId !== child.id
  )
    return false
  const original = taskRecordSchema.safeParse(created.payload.task)
  return (
    original.success &&
    original.data.id === child.id &&
    original.data.workspaceId === op.workspaceId &&
    original.data.previousTaskId === parent.id &&
    !!original.data.chainId &&
    original.data.chainId === (op.input.chainId ?? parent.chainId)
  )
}

// Ранее сохранённый ответ 409 остаётся значимым и с сервером, который
// ещё не отличает отвязанный и удалённый этап от свободного ID.
function needsStageReplacement(op: PlannerOfflineMutationRecord) {
  return (
    op.type === 'task.next-stage' &&
    (op.conflictCode === 'task_stage_deleted' ||
      op.conflictCode === 'task_id_conflict' ||
      op.conflictCode === 'task_stage_mismatch')
  )
}

export async function inspectStageConflicts(
  api: PlannerApiClient,
  mutations: PlannerOfflineMutationRecord[],
  server: TaskRecord,
) {
  const replacementStageIds: string[] = []
  for (const op of mutations) {
    if (
      op.type !== 'task.next-stage' ||
      (!op.attemptCount &&
        server.status !== 'done' &&
        op.input.chainId === server.chainId &&
        !needsStageReplacement(op))
    )
      continue
    const existing = await lookupStage(api, op.nextTaskId)
    if (
      existing &&
      existing !== 'deleted' &&
      (!needsStageReplacement(op) ||
        (await isSavedStage(api, op, server, existing)))
    )
      return { existingStage: existing }
    if (existing === 'deleted' || needsStageReplacement(op))
      replacementStageIds.push(op.nextTaskId)
  }
  return { serverTask: server, replacementStageIds }
}

export function conflictSnapshot(group: PlannerOfflineConflictGroup) {
  return group.mutations.map(({ id, status, updatedAt }) => ({
    id,
    status,
    updatedAt,
  }))
}

export function damagedChecklistFields(op: PlannerOfflineMutationRecord) {
  if (op.type !== 'task.create' && op.type !== 'task.update') return []
  return (op.input.checklist ?? [])
    .flatMap((group, g) => [
      { id: group.id, title: group.title, label: 'Название группы ' + (g + 1) },
      ...group.items.map((item, i) => ({
        id: item.id,
        title: item.title,
        label: 'Группа ' + (g + 1) + ', пункт ' + (i + 1),
      })),
    ])
    .filter((field) => cleanChecklistText(field.title) !== field.title)
}

type Mark = Extract<
  PlannerOfflineMutationRecord,
  { type: 'task.checklist.update' }
>

// A status decision must not silently drop a mark, edit or follow-up stage.
export function reviewCompletedStatus(
  group: PlannerOfflineConflictGroup,
  server: TaskRecord,
) {
  const last = group.mutations.at(-1)
  if (
    server.deletedAt ||
    server.status !== 'done' ||
    last?.type !== 'task.status.update' ||
    group.mutations[0]?.conflictCode !== 'task_version_conflict' ||
    !group.mutations.every(
      (op) =>
        op.type === 'task.status.update' &&
        op.taskId === server.id &&
        op.workspaceId === server.workspaceId &&
        (op.statusValue === 'done' || op.statusValue === 'todo'),
    )
  )
    return null
  return last
}

// Edits, marks and a standalone stage do not change the completion intent.
// A different status or a second completion starts a new decision.
export function findCompletionReturns(ops: PlannerOfflineMutationRecord[]) {
  const returns = new Map<
    PlannerOfflineMutationRecord,
    Extract<PlannerOfflineMutationRecord, { type: 'task.status.update' }>
  >()
  let completion: PlannerOfflineMutationRecord | undefined
  for (const op of ops) {
    if (op.type === 'task.status.update') {
      if (op.statusValue === 'todo' && completion) returns.set(completion, op)
      completion = op.statusValue === 'done' ? op : undefined
    } else if (op.type === 'task.next-stage' && op.input.completeCurrent) {
      completion = op
    } else if (op.type === 'task.create' || op.type === 'task.delete') {
      completion = undefined
    }
  }
  return returns
}

// Only the reviewed source task can be rebased on a new server version.
export function canReviewTaskConflict(op: PlannerOfflineMutationRecord) {
  return (
    op.conflictCode === 'task_version_conflict' ||
    needsStageReplacement(op) ||
    (op.type === 'task.checklist.update' &&
      op.conflictCode === 'checklist_item_missing')
  )
}

export function reviewChecklist(
  group: PlannerOfflineConflictGroup,
  server: TaskRecord,
  keepServer: string[],
) {
  const source: PlannerOfflineMutationRecord[] = []
  const dependent: PlannerOfflineMutationRecord[] = []
  const versions = new Map<string, number>()
  const first = group.mutations[0]
  for (const op of group.mutations) {
    if (
      !('taskId' in op) ||
      op.workspaceId !== server.workspaceId ||
      op.actorUserId !== first?.actorUserId ||
      op.writeEpoch !== first?.writeEpoch
    )
      return null
    if (op.taskId === server.id) source.push(op)
    else {
      // Only replay untouched commands for a stage created by this group.
      // Keep every original ID and version so newer server changes win.
      if (
        !('expectedVersion' in op) ||
        versions.get(op.taskId) !== op.expectedVersion ||
        op.conflictCode !== 'dependency_blocked' ||
        op.attemptCount !== 0
      )
        return null
      versions.set(op.taskId, op.expectedVersion + 1)
      dependent.push(op)
    }
    if (op.type === 'task.next-stage') {
      if (op.nextTaskId === server.id || versions.has(op.nextTaskId))
        return null
      versions.set(op.nextTaskId, 1)
    }
  }
  const plan = reviewSourceChecklist(
    { ...group, mutations: source },
    server,
    keepServer,
  )
  if (!plan) return null
  if (
    plan.attachToChainId &&
    dependent.some(
      (op) =>
        op.type === 'task.next-stage' &&
        op.input.chainId !== plan.stage?.input.chainId,
    )
  )
    return null
  return { ...plan, dependent }
}

function reviewSourceChecklist(
  group: PlannerOfflineConflictGroup,
  server: TaskRecord,
  keepServer: string[],
) {
  const closed = server.status === 'done'
  if (server.deletedAt || (!closed && !isActiveTaskStatus(server.status)))
    return null
  const ops = group.mutations
  const first = ops[0]
  if (!first || !canReviewTaskConflict(first)) return null
  const stages = ops.filter((op) => op.type === 'task.next-stage')
  const stage = stages[0]
  if (stages.some((op) => op.input.chainId !== stage?.input.chainId))
    return null
  // Два устройства могли независимо начать цепочку от одной задачи.
  // Объединяем только новые этапы общего корня, после явного выбора.
  const attachToChainId =
    stage && server.chainId && server.chainId !== stage.input.chainId
      ? server.chainId
      : undefined
  if (
    attachToChainId &&
    (!stage?.input.chainId ||
      server.previousTaskId ||
      server.stageIndex !== 1 ||
      !('expectedVersion' in first) ||
      first.expectedVersion >= server.version)
  )
    return null

  const reversals = findCompletionReturns(ops)
  const cancelled = new Set([...reversals.keys(), ...reversals.values()])
  const marks = new Map<string, Mark>()
  let alreadyReturned = false
  let finish: Extract<
    PlannerOfflineMutationRecord,
    { type: 'task.status.update' | 'task.next-stage' }
  > | null = null
  for (const op of ops) {
    if (cancelled.has(op)) continue
    if (op.type === 'task.update' || op.type === 'task.schedule.update')
      continue
    if (op.type === 'task.next-stage' && !op.input.completeCurrent) continue
    if (op.type === 'task.checklist.update' && !finish) {
      marks.set(op.itemId, op)
      continue
    }
    if (op.type === 'task.status.update' && op.statusValue === 'todo') {
      if (closed) continue
      if (server.status !== 'todo' || finish) return null
      // На другом устройстве уже вернули эту задачу. Учитываем только
      // оставшиеся действия и начинаем с актуальной версии сервера.
      alreadyReturned = true
      continue
    }
    if (
      op.type === 'task.next-stage' ||
      (op.type === 'task.status.update' && op.statusValue === 'done')
    ) {
      if (closed) continue
      if (finish) return null
      finish = op
      continue
    }
    return null
  }
  const returned = !closed && !finish && cancelled.size > 0
  const hasEdits = ops.some(
    (op) => op.type === 'task.update' || op.type === 'task.schedule.update',
  )
  if (closed && !stage && !marks.size && !hasEdits) return null

  // У этапа и завершения разное влияние на данные следующего месяца.
  // Сводим правки только между такими границами. Иначе правка родителя
  // задним числом меняет унаследованные поля уже созданного этапа.
  const foldStage =
    stages.length === 1 &&
    stage &&
    cancelled.has(stage) &&
    !ops
      .slice(ops.indexOf(stage) + 1)
      .some(
        (op) => op.type === 'task.update' || op.type === 'task.schedule.update',
      )
      ? stage
      : undefined
  const boundaries = ops.filter(
    (op) =>
      op === finish || (op.type === 'task.next-stage' && op !== foldStage),
  )
  const steps: PlannerOfflineMutationRecord[] = []
  const edits: NonNullable<ReturnType<typeof reviewTaskEdits>>['choices'] = []
  const skippedMarks: Mark[] = []
  const rows: (TaskChecklist[number]['items'][number] & {
    group: string
    mark: Mark
  })[] = []
  let checklist = server.checklist ?? []
  let version = server.version + (closed ? 1 : 0)
  let preview = { ...server, checklist }
  let start = 0
  let context: Parameters<typeof reviewTaskEdits>[3]
  let time = getInstantMs(first.createdAt)
  for (const boundary of [...boundaries, undefined]) {
    const end = boundary ? ops.indexOf(boundary) : ops.length
    const segment = ops.slice(start, end)
    const changes = reviewTaskEdits(
      segment,
      { ...server, checklist },
      keepServer,
      context,
    )
    if (!changes) return null
    edits.push(...changes.choices)
    const edit = changes.step
    if (edit) {
      checklist = edit.input.checklist ?? checklist
      steps.push({
        ...edit,
        createdAt: toIsoUtc(time++),
        expectedVersion: version,
        input: { ...edit.input, expectedVersion: version++ },
      })
    }
    for (const op of segment) {
      if (op.type !== 'task.checklist.update' || marks.get(op.itemId) !== op)
        continue
      const group = checklist.find((g) =>
        g.items.some((item) => item.id === op.itemId),
      )
      const item = group?.items.find((item) => item.id === op.itemId)
      if (!group || !item) {
        // Пункт мог исчезнуть на другом устройстве или при выборе
        // состава списка. Остальные изменения можно сохранить независимо.
        skippedMarks.push(op)
        continue
      }
      rows.push({ ...item, group: group.title, mark: op })
      if (keepServer.includes(op.itemId) || item.checked === op.checked)
        continue
      checklist = setChecklistItem(checklist, op.itemId, op.checked)
      steps.push({
        ...op,
        expectedVersion: version++,
        createdAt: toIsoUtc(time++),
      })
    }
    const before = edit?.input ?? context?.before
    if (boundary === finish || (!finish && !boundary))
      preview = { ...server, title: before?.title ?? server.title, checklist }
    if (boundary && boundary === finish) {
      const confirmation = {
        expectedVersion: version,
        confirmedUncheckedIds: uncheckedItems(checklist).map((item) => item.id),
      }
      if (boundary.type === 'task.next-stage' || foldStage) {
        const original =
          boundary.type === 'task.next-stage' ? boundary : foldStage!
        const next = followUp(original, version)
        const completion =
          boundary.type === 'task.next-stage'
            ? boundary.input.completion
            : boundary.completion
        steps.push({
          ...next,
          createdAt: toIsoUtc(time++),
          input: {
            ...next.input,
            ...confirmation,
            completeCurrent: true,
            ...(completion ? { completion } : {}),
          },
        })
      } else
        steps.push({
          ...boundary,
          ...confirmation,
          createdAt: toIsoUtc(time++),
        })
      version++
      context = { before, prefix: 'after:', suffix: ' после завершения' }
    } else if (boundary?.type === 'task.next-stage') {
      steps.push({
        ...followUp(boundary, version++),
        createdAt: toIsoUtc(time++),
      })
      context = {
        before,
        prefix: 'stage:' + boundary.nextTaskId + ':',
        suffix: ' после этапа «' + (boundary.input.title || server.title) + '»',
      }
    }
    start = end + 1
  }
  if (foldStage && !finish)
    steps.push({ ...followUp(foldStage, version), createdAt: toIsoUtc(time) })
  return {
    rows,
    steps,
    finish,
    stage,
    stages,
    attachToChainId,
    alreadyReturned,
    returned,
    closed,
    skippedMarks,
    missing: uncheckedItems(preview.checklist),
    edits,
    preview,
  }
}

export function followUp(
  stage: Extract<PlannerOfflineMutationRecord, { type: 'task.next-stage' }>,
  expectedVersion: number,
) {
  const {
    completion: _completion,
    confirmedUncheckedIds: _confirmed,
    ...draft
  } = stage.input
  return {
    ...stage,
    expectedVersion,
    input: { ...draft, completeCurrent: false, expectedVersion },
  }
}

function reopenForReview(
  first: PlannerOfflineMutationRecord,
  server: TaskRecord,
): PlannerOfflineMutationRecord {
  // The queue is ordered by creation time, not insertion order. Keep the
  // return before the first mark even after a restart or clock rollback.
  return {
    id: generateUuidV7(),
    type: 'task.status.update',
    taskId: server.id,
    actorUserId: first.actorUserId,
    workspaceId: first.workspaceId,
    ...(first.writeEpoch !== undefined ? { writeEpoch: first.writeEpoch } : {}),
    createdAt: toIsoUtc(getInstantMs(first.createdAt) - 2),
    updatedAt: toIsoUtc(getCurrentInstantMs()),
    conflictActualVersion: null,
    conflictExpectedVersion: null,
    lastError: null,
    status: 'pending',
    statusValue: 'todo',
    expectedVersion: server.version,
    attemptCount: 0,
    hasCachedTaskProjection: false,
  }
}

export function getPlannerMutationTargets(
  mutation: PlannerOfflineMutationRecord,
): string[] {
  if ('sphereId' in mutation) {
    return mutation.type === 'lifeSphere.create'
      ? [`sphere:${mutation.sphereId}`, `sphere-create:${mutation.sphereId}`]
      : [`sphere:${mutation.sphereId}`]
  }
  const targets = [`task:${mutation.taskId}`]
  if (mutation.type === 'task.next-stage') {
    targets.push(`task:${mutation.nextTaskId}`)
  }
  return targets
}

export function getPlannerMutationDependencies(
  mutation: PlannerOfflineMutationRecord,
): string[] {
  const dependencies = getPlannerMutationTargets(mutation)
  if (
    (mutation.type === 'task.create' || mutation.type === 'task.update') &&
    mutation.input.sphereId
  ) {
    dependencies.push(`sphere-create:${mutation.input.sphereId}`)
  }
  return dependencies
}

// Walk in queue order: only later commands depend on an earlier refusal.
// A next-stage command joins both task identities. Tasks depend on a sphere's
// creation, not its edits; one refused task never blocks its whole sphere.
export function groupPlannerOfflineConflicts(
  mutations: PlannerOfflineMutationRecord[],
): PlannerOfflineConflictGroup[] {
  const groups: (PlannerOfflineConflictGroup & { targets: Set<string> })[] = []
  for (const mutation of mutations) {
    const dependencies = getPlannerMutationDependencies(mutation)
    const matching = groups.filter((group) =>
      dependencies.some((key) => group.targets.has(key)),
    )
    if (matching.length === 0 && mutation.status !== 'conflicted') continue
    const group = matching[0] ?? {
      id: mutation.id,
      mutations: [],
      targets: new Set<string>(),
    }
    if (matching.length === 0) groups.push(group)
    for (const joined of matching.slice(1)) {
      group.mutations.push(...joined.mutations)
      joined.targets.forEach((key) => group.targets.add(key))
      groups.splice(groups.indexOf(joined), 1)
    }
    group.mutations.push(mutation)
    getPlannerMutationTargets(mutation).forEach((key) => group.targets.add(key))
  }
  const positions = new Map(
    mutations.map((mutation, index) => [mutation.id, index]),
  )
  return groups.map(({ id, mutations: members }) => ({
    id,
    mutations: members.sort(
      (a, b) => positions.get(a.id)! - positions.get(b.id)!,
    ),
  }))
}

// Called inside the store's generation-guarded write transaction, after this
// optional module has loaded. Never await a module import inside a transaction.
export async function applyPlannerOfflineConflictResolution(
  queue: Table<PlannerOfflineMutationRecord, string>,
  workspaceId: string,
  actorUserId: string,
  mutationId: string,
  action: PlannerConflictResolution,
  compare: (
    a: PlannerOfflineMutationRecord,
    b: PlannerOfflineMutationRecord,
  ) => number,
): Promise<Map<string, string> | undefined> {
  const replacements = new Map<string, string>()
  const mutations = (
    await queue
      .where('workspaceId')
      .equals(workspaceId)
      .filter((mutation) => mutation.actorUserId === actorUserId)
      .toArray()
  ).sort(compare)
  const group = groupPlannerOfflineConflicts(mutations).find((candidate) =>
    candidate.mutations.some((mutation) => mutation.id === mutationId),
  )
  if (typeof action === 'object' && action.type === 'discard') {
    // Compare inside the same write transaction as the deletion. Another tab
    // may have appended, retried or resolved commands since the dialog opened.
    if (
      !group ||
      group.id !== mutationId ||
      group.mutations.length !== action.snapshot.length ||
      group.mutations.some((op, i) => {
        const seen = action.snapshot[i]
        return (
          op.status !== 'conflicted' ||
          !seen ||
          op.id !== seen.id ||
          op.status !== seen.status ||
          op.updatedAt !== seen.updatedAt
        )
      })
    )
      throw new PlannerConflictChangedError()
    if (typeof navigator !== 'undefined' && navigator.onLine === false)
      throw new Error('Нет сети.')
    await queue.bulkDelete(action.snapshot.map((op) => op.id))
    return
  }
  if (!group) return
  let pending = group.mutations
  if (typeof action === 'object' && action.type === 'repair-checklist') {
    const first = group.mutations[0]
    if (
      !first ||
      first.id !== mutationId ||
      first.conflictCode !== 'invalid_checklist_text' ||
      (first.type !== 'task.update' && first.type !== 'task.create')
    )
      throw new Error('Список изменился.')
    const fields = damagedChecklistFields(first)
    const title = (row: { id: string; title: string }) =>
      fields.some((field) => field.id === row.id)
        ? action.titles[row.id]
        : row.title
    const checklist = taskChecklistSchema.parse(
      first.input.checklist?.map((g) => ({
        ...g,
        title: title(g),
        items: g.items.map((i) => ({ ...i, title: title(i) })),
      })),
    )
    pending = group.mutations.map((op) =>
      op === first && (op.type === 'task.create' || op.type === 'task.update')
        ? { ...op, input: { ...op.input, checklist } }
        : op,
    )
  } else if (typeof action === 'object') {
    if (
      group.mutations.length !== action.mutationIds.length ||
      group.mutations.some(
        (op, i) =>
          op.id !== action.mutationIds[i] || op.status !== 'conflicted',
      )
    ) {
      throw new Error(
        action.type === 'review-status'
          ? 'Статус задачи изменился. Обновите данные.'
          : 'Список изменился. Сверьте отметки заново.',
      )
    }
    if (action.type === 'review-status') {
      const last = reviewCompletedStatus(group, action.serverTask)
      if (!last || (action.reopen && last.statusValue !== 'todo')) {
        throw new Error('Статус задачи изменился. Обновите данные.')
      }
      pending = action.reopen
        ? [{ ...last, expectedVersion: action.serverTask.version }]
        : []
    } else {
      const review = reviewChecklist(
        group,
        action.serverTask,
        action.keepServer,
      )
      if (!review) throw new Error('Список изменился. Сверьте отметки заново.')
      const approved = new Set(action.recreateStageIds)
      for (const op of group.mutations) {
        if (op.type !== 'task.next-stage') continue
        if (approved.delete(op.nextTaskId)) {
          replacements.set(op.nextTaskId, generateUuidV7())
        } else if (needsStageReplacement(op)) {
          throw new Error('Подтвердите создание нового этапа.')
        }
      }
      if (approved.size)
        throw new PlannerConflictChangedError(
          'Состав этапов изменился. Сверьте их заново.',
        )
      if (review.attachToChainId !== action.attachToChainId)
        throw new Error('Подтвердите добавление этапов в существующую цепочку.')
      if (
        review.skippedMarks.some(
          (mark) => !action.confirmedSkippedIds?.includes(mark.id),
        )
      )
        throw new Error('Подтвердите пропуск отсутствующих пунктов.')
      for (const step of review.steps) {
        if (step.type === 'task.update')
          step.input.mutationId = generateUuidV7()
      }
      if (review.closed) {
        if (action.reopen === undefined)
          throw new Error('Выберите, вернуть ли задачу в работу.')
        pending = action.reopen
          ? [
              reopenForReview(group.mutations[0]!, action.serverTask),
              ...review.steps,
            ]
          : review.stages.map((stage, index) =>
              followUp(stage, action.serverTask.version + index),
            )
      } else {
        pending = review.steps
      }
      // Review may move the stage behind a later mark or a new finish. The
      // stage must be persisted first even if the app restarts before drain.
      const last = pending.at(-1)
      if (
        review.dependent.length &&
        !pending.some((op) => op.type === 'task.next-stage')
      )
        throw new Error('Этап изменился. Обновите данные.')
      if (last && review.dependent.length) {
        let after = getInstantMs(last.createdAt)
        for (const op of review.dependent) {
          after = Math.max(after + 1, getInstantMs(op.createdAt))
          pending.push({ ...op, createdAt: toIsoUtc(after) })
        }
      }
      const chainId = review.attachToChainId
      if (chainId) {
        // Переносим также этапы, созданные от ещё не отправленных этапов.
        // Их ID, версии и все связанные правки остаются прежними.
        pending = pending.map((op) =>
          op.type === 'task.next-stage'
            ? { ...op, input: { ...op.input, chainId } }
            : op,
        )
      }
    }
    if (replacements.size) {
      pending = pending.map((op) => {
        if (!('taskId' in op)) return op
        const taskId = replacements.get(op.taskId) ?? op.taskId
        if (op.type !== 'task.next-stage') return { ...op, taskId }
        const nextTaskId = replacements.get(op.nextTaskId)
        return nextTaskId
          ? {
              ...op,
              taskId,
              nextTaskId,
              attemptCount: 0,
              input: { ...op.input, nextTaskId },
            }
          : { ...op, taskId }
      })
    }
    // Replace exactly the reviewed commands in the same IndexedDB transaction.
    await queue.bulkDelete(action.mutationIds)
  }
  await queue.bulkPut(
    pending.map((mutation) => ({
      ...mutation,
      conflictActualVersion: null,
      conflictExpectedVersion: null,
      conflictCode: null,
      lastError: null,
      status: 'pending' as const,
      updatedAt: toIsoUtc(getCurrentInstantMs()),
    })),
  )
  return replacements
}
