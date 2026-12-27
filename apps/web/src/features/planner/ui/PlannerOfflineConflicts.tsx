import { cleanChecklistText, MAX_CHECKLIST_TITLE } from '@planner/contracts'
import { useEffect, useId, useState } from 'react'

import { TaskChecklistConfirmation } from '@/entities/task'
import { useBrowserOffline } from '@/shared/lib/offline-sync'
import { formatDateOnlyForLocale } from '@/shared/time/time.service'

import {
  conflictSnapshot,
  damagedChecklistFields,
  PlannerConflictChangedError,
  type PlannerConflictResolution,
  type PlannerOfflineConflictGroup,
  reviewChecklist,
  reviewCompletedStatus,
} from '../lib/offline-planner-conflicts'
import type { PlannerOfflineMutationRecord } from '../lib/offline-planner-store'
import { describeSavedMutation } from '../lib/offline-task-edits'
import type { PlannerState } from '../model/planner.types'
import styles from './PlannerOfflineConflicts.module.css'

export function PlannerOfflineConflicts({
  planner,
}: {
  planner: PlannerState
}) {
  const {
    loadOfflineConflictGroups,
    resolveOfflineConflict,
    conflictedMutationCount,
  } = planner
  const [loaded, setLoaded] = useState<{
    loader: typeof loadOfflineConflictGroups
    groups: PlannerOfflineConflictGroup[]
  } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const browserOffline = useBrowserOffline()
  const disconnected =
    browserOffline ||
    planner.isOffline ||
    !planner.readiness.canWriteProtectedData
  const [discard, setDiscard] = useState<{
    group: PlannerOfflineConflictGroup
    snapshot: ReturnType<typeof conflictSnapshot>
  } | null>(null)
  useEffect(() => {
    let active = true
    void loadOfflineConflictGroups()
      .then((groups) => {
        if (active) {
          setDiscard(null)
          setLoaded({ loader: loadOfflineConflictGroups, groups })
        }
      })
      .catch(() => {
        if (active)
          setError(
            'Не удалось прочитать сохранённые изменения. Перезапустите приложение и откройте этот список снова.',
          )
      })
    return () => {
      active = false
    }
  }, [conflictedMutationCount, loadOfflineConflictGroups, disconnected])
  const groups =
    loaded?.loader === loadOfflineConflictGroups ? loaded.groups : []

  async function resolve(
    id: string,
    action: PlannerConflictResolution | 'refresh',
  ) {
    setBusy(true)
    setError(null)
    try {
      if (action !== 'refresh') await resolveOfflineConflict(id, action)
      const next = await loadOfflineConflictGroups()
      setLoaded({ loader: loadOfflineConflictGroups, groups: next })
      setDiscard(null)
    } catch (cause) {
      setDiscard(null)
      if (cause instanceof PlannerConflictChangedError) {
        setError(cause.message)
        const groups = await loadOfflineConflictGroups().catch(() => [])
        setLoaded({ loader: loadOfflineConflictGroups, groups })
        return
      }
      setError(
        'Не удалось завершить действие. Проверьте соединение и повторите попытку.',
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <aside className={styles.panel} aria-label="Несинхронизированные изменения">
      <details
        onToggle={(event) => {
          if (!event.currentTarget.open) setDiscard(null)
        }}
      >
        <summary>
          Несинхронизированные изменения ({conflictedMutationCount})
        </summary>
        <p>
          Изменения сохранены на устройстве. Остальные задачи синхронизируются.
        </p>
        {error ? (
          <p role="alert" tabIndex={-1} ref={revealConflictError}>
            {error}
          </p>
        ) : null}
        {groups.map((group) => {
          const cause =
            group.mutations.find(
              (mutation) => mutation.conflictCode !== 'dependency_blocked',
            ) ?? group.mutations[0]!
          const versionConflict =
            cause.conflictCode?.endsWith('_version_conflict') ||
            cause.conflictActualVersion !== null
          const server = group.serverTask
          const canCompare = server && reviewChecklist(group, server, [])
          const status = server && reviewCompletedStatus(group, server)
          const isMark = cause.type === 'task.checklist.update'
          const repair = cause.conflictCode === 'invalid_checklist_text'
          const unavailable =
            busy ||
            disconnected ||
            group.mutations.some((op) => op.status !== 'conflicted')
          const confirming = discard?.group === group && !disconnected
          return (
            <section
              className={styles.group}
              key={group.id}
              aria-label={`Сохранённая группа: ${mutationLabel(cause)}`}
            >
              <h2>
                {server?.title ||
                  (isMark && cause.label?.task) ||
                  mutationLabel(cause)}
              </h2>
              {server?.recurrence && server.plannedDate && (
                <p>
                  Повтор на{' '}
                  <time dateTime={server.plannedDate}>
                    {formatDateOnlyForLocale({
                      localDate: server.plannedDate,
                      locale: 'ru-RU',
                    })}
                  </time>
                </p>
              )}
              {repair ? (
                <ChecklistRepair
                  op={cause}
                  disabled={unavailable || confirming}
                  apply={(action) => void resolve(group.id, action)}
                />
              ) : group.existingStage ? (
                <p>
                  Этап «{group.existingStage.title}» уже есть на сервере.
                  Повторите синхронизацию, чтобы сверить сохранённые изменения.
                </p>
              ) : server && status ? (
                <CompletedStatusReview
                  group={group}
                  server={server}
                  canReopen={status.statusValue === 'todo'}
                  disabled={unavailable}
                  apply={(action) => void resolve(group.id, action)}
                />
              ) : server && canCompare ? (
                <ChecklistReview
                  key={
                    server.version +
                    ':' +
                    group.mutations.map((op) => op.id).join(':') +
                    ':' +
                    (group.replacementStageIds ?? []).join(':')
                  }
                  group={group}
                  server={server}
                  disabled={unavailable || confirming}
                  apply={(action) => void resolve(group.id, action)}
                />
              ) : (
                <>
                  <p>
                    {cause.conflictCode === 'sync_server_error'
                      ? cause.lastError
                      : versionConflict
                        ? isMark && server
                          ? 'Список или задача изменились. Проверьте сохранённые пункты перед удалением из очереди.'
                          : 'Версия на сервере изменилась. Сверьте сохранённый ввод с текущей задачей.'
                        : 'Сервер отклонил изменение. Устраните причину и повторите попытку.'}
                  </p>
                  {!versionConflict &&
                  cause.conflictCode !== 'sync_server_error' &&
                  cause.lastError ? (
                    <p>
                      {cause.conflictCode === 'task_id_conflict'
                        ? 'Идентификатор задачи уже занят. Обновите данные и сверьте изменения.'
                        : cause.lastError}
                    </p>
                  ) : null}
                  {group.mutations.length === 1 && !server ? (
                    <SavedMutation mutation={cause} />
                  ) : (
                    <ol>
                      {group.mutations.map((mutation) => (
                        <li key={mutation.id}>
                          <strong>{mutationLabel(mutation)}</strong>
                          <SavedMutation mutation={mutation} />
                        </li>
                      ))}
                    </ol>
                  )}
                </>
              )}
              {status ? null : confirming ? (
                <div className={styles.statusActions}>
                  <p>
                    Удалить изменения этой группы ({discard.snapshot.length})?
                    Восстановить их из очереди будет нельзя.
                  </p>
                  <button
                    type="button"
                    disabled={unavailable}
                    onClick={() =>
                      void resolve(group.id, {
                        type: 'discard',
                        snapshot: discard.snapshot,
                      })
                    }
                  >
                    Удалить группу окончательно
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setDiscard(null)}
                  >
                    Отмена
                  </button>
                </div>
              ) : (
                <div className={styles.actions}>
                  {repair ? null : (!group.existingStage &&
                      versionConflict &&
                      (isMark ||
                        cause.type === 'task.update' ||
                        cause.type === 'task.schedule.update')) ||
                    canCompare ? (
                    <button
                      type="button"
                      disabled={unavailable}
                      onClick={() => void resolve(group.id, 'refresh')}
                    >
                      Обновить данные
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={unavailable}
                      className={
                        cause.conflictCode === 'sync_server_error'
                          ? styles.apply
                          : undefined
                      }
                      onClick={() => void resolve(group.id, 'retry')}
                    >
                      {group.mutations.length === 1
                        ? 'Повторить синхронизацию'
                        : 'Повторить группу'}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={unavailable}
                    onClick={() =>
                      setDiscard({ group, snapshot: conflictSnapshot(group) })
                    }
                  >
                    Удалить из очереди…
                  </button>
                </div>
              )}
            </section>
          )
        })}
      </details>
    </aside>
  )
}

function revealConflictError(message: HTMLParagraphElement | null) {
  if (!message) return
  message.focus({ preventScroll: true })
  message.scrollIntoView?.({ block: 'nearest' })
}

function CompletedStatusReview({
  group,
  server,
  canReopen,
  disabled,
  apply,
}: {
  group: PlannerOfflineConflictGroup
  server: NonNullable<PlannerOfflineConflictGroup['serverTask']>
  canReopen: boolean
  disabled: boolean
  apply: (action: PlannerConflictResolution) => void
}) {
  const choose = (reopen: boolean) =>
    apply({
      type: 'review-status',
      serverTask: server,
      mutationIds: group.mutations.map((op) => op.id),
      reopen,
    })
  return (
    <>
      <p>
        {canReopen
          ? 'На сервере задача завершена. На этом устройстве вы вернули её в работу.'
          : 'Задача уже завершена на сервере. Повторно завершать её не нужно.'}
      </p>
      <div className={styles.statusActions}>
        <button
          className={styles.apply}
          type="button"
          disabled={disabled}
          onClick={() => choose(false)}
        >
          {canReopen ? 'Оставить завершённой' : 'Подтвердить совпадение'}
        </button>
        {canReopen && (
          <button
            type="button"
            disabled={disabled}
            onClick={() => choose(true)}
          >
            Вернуть в работу
          </button>
        )}
      </div>
    </>
  )
}

function ChecklistRepair({
  op,
  disabled,
  apply,
}: {
  op: PlannerOfflineMutationRecord
  disabled: boolean
  apply: (action: PlannerConflictResolution) => void
}) {
  const fields = damagedChecklistFields(op)
  const [titles, setTitles] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      fields.map((field) => [field.id, cleanChecklistText(field.title)]),
    ),
  )
  const prefix = useId()
  const rows = fields.map(({ id, label }) => {
    const value = titles[id] ?? ''
    const message = !value.trim()
      ? 'Введите название.'
      : cleanChecklistText(value) !== value
        ? 'Удалите повреждённые символы.'
        : null
    return { id, label, value, message, inputId: prefix + '-' + id }
  })
  return (
    <>
      <p>
        В списке были повреждённые символы. Проверьте названия перед отправкой.
      </p>
      {rows.map(({ id, label, value, message, inputId }) => (
        <div key={id} className={styles.repair}>
          <label htmlFor={inputId}>{label}</label>
          <input
            id={inputId}
            aria-invalid={Boolean(message)}
            aria-describedby={message ? inputId + '-error' : undefined}
            required
            value={value}
            maxLength={MAX_CHECKLIST_TITLE}
            disabled={disabled}
            onChange={(event) =>
              setTitles({ ...titles, [id]: event.target.value })
            }
          />
          {message && (
            <span
              id={inputId + '-error'}
              role="alert"
              ref={revealFocusedFieldError}
            >
              {message}
            </span>
          )}
        </div>
      ))}
      <button
        className={styles.apply}
        type="button"
        disabled={disabled || !rows.length || rows.some((row) => row.message)}
        onClick={() => apply({ type: 'repair-checklist', titles })}
      >
        Сохранить и отправить
      </button>
    </>
  )
}

function revealFocusedFieldError(error: HTMLSpanElement | null) {
  if (error?.parentElement?.matches(':focus-within')) {
    error.scrollIntoView({ block: 'nearest' })
  }
}

function ChecklistReview({
  group,
  server,
  disabled,
  apply,
}: {
  group: PlannerOfflineConflictGroup
  server: NonNullable<PlannerOfflineConflictGroup['serverTask']>
  disabled: boolean
  apply: (action: PlannerConflictResolution) => void
}) {
  // Снятие уже сохранённой отметки требует явного выбора при сверке.
  const [keepServer, setKeepServer] = useState<string[]>(
    () =>
      server.checklist?.flatMap((group) =>
        group.items.filter((item) => item.checked).map((item) => item.id),
      ) ?? [],
  )
  const chainChoiceId = useId()
  const recreateId = useId()
  const [recreate, setRecreate] = useState(false)
  const replacementStageIds = group.replacementStageIds ?? []
  const mismatch = group.mutations.some(
    (op) => op.conflictCode === 'task_stage_mismatch',
  )
  const occupied =
    mismatch ||
    group.mutations.some(
      (op) =>
        op.type === 'task.next-stage' && op.conflictCode === 'task_id_conflict',
    )
  const skipLabelId = useId()
  const skipDescriptionId = useId()
  const [chosen, setChosen] = useState<string[]>([])
  const [confirming, setConfirming] = useState(false)
  const [confirmKeep, setConfirmKeep] = useState(false)
  const [approvedChain, setApprovedChain] = useState<string>()
  const review = reviewChecklist(group, server, keepServer)
  if (!review) return null
  const { rows, steps, preview, missing, finish, closed, edits } = review
  const skipped = review.skippedMarks
  const skippedNames = skipped.map((op) =>
    [op.label?.group, op.label?.item || 'Пункт без названия']
      .filter(Boolean)
      .join(' — '),
  )
  const needsSkipConfirmation = skipped.some(
    (mark) => !chosen.includes(mark.id),
  )
  const needsChainConfirmation = review.attachToChainId !== approvedChain
  const needsRecreation = replacementStageIds.length > 0 && !recreate
  const needsChoice =
    needsRecreation ||
    needsSkipConfirmation ||
    needsChainConfirmation ||
    edits.some((edit) => !chosen.includes(edit.key))
  const stage = review.stage?.input
  const stages = review.stages.map((entry) => {
    const changes = review.dependent.filter(
      (op) => 'taskId' in op && op.taskId === entry.nextTaskId,
    )
    let title = entry.input.title || server.title
    let date = entry.input.plannedDate
    let note = entry.input.note
    for (const op of changes) {
      if (op.type === 'task.update') {
        title = op.input.title || title
        date = op.input.plannedDate
        note = op.input.note
      } else if (op.type === 'task.schedule.update')
        date = op.schedule.plannedDate
    }
    return { id: entry.nextTaskId, title, date, note, changes }
  })
  const multiple = stages.length > 1
  const createLabel = multiple ? 'создать этапы' : 'создать этап'
  const serverRows = (server.checklist ?? []).flatMap((g) =>
    g.items.map((item) => ({ ...item, group: g.title })),
  )
  const differences = rows.filter(
    (row) => row.mark && row.mark.checked !== row.checked,
  )
  const submit = (reopen?: boolean) =>
    apply({
      type: 'review-checklist',
      ...(reopen !== undefined ? { reopen } : {}),
      serverTask: server,
      keepServer,
      ...(approvedChain ? { attachToChainId: approvedChain } : {}),
      ...(stage ? { recreateStageIds: replacementStageIds } : {}),
      confirmedSkippedIds: skipped
        .filter((mark) => chosen.includes(mark.id))
        .map((mark) => mark.id),
      mutationIds: group.mutations.map((op) => op.id),
    })
  return (
    <>
      {closed && (
        <p>
          {replacementStageIds.length
            ? 'Задача уже завершена.'
            : 'На другом устройстве задачу уже завершили.'}{' '}
          {multiple
            ? 'Этапы можно создать отдельно. '
            : stage
              ? 'Этап можно создать отдельно. '
              : ''}
          {differences.length
            ? 'Чтобы изменить отметки, верните задачу в работу.'
            : ''}
        </p>
      )}
      {review.alreadyReturned && !review.returned && (
        <p>Задача уже возвращена в работу на другом устройстве.</p>
      )}
      {review.returned && (
        <p>
          Вы вернули задачу в работу. Она останется открытой, новый повтор не
          появится.
          {multiple
            ? ' Этапы будут созданы отдельно.'
            : stage
              ? ' Следующий этап будет создан отдельно.'
              : ''}
        </p>
      )}
      {!edits.length && rows.length > 0 && (
        <p>
          {differences.length
            ? 'Выберите, какие изменения применить. Остальные отметки останутся как на сервере.'
            : skipped.length
              ? 'Остальные отметки уже совпадают с сервером.'
              : 'Ваши отметки уже совпадают с сервером.'}
        </p>
      )}
      {edits.length > 0 && (
        <p>
          Выберите, какие данные оставить{closed ? ' при возврате задачи' : ''}.{' '}
          {differences.length ? 'Проверьте отметки в списке ниже.' : ''}
        </p>
      )}
      {edits.map(({ key, label, local, remote, proposedList }) => (
        <fieldset
          className={styles.edit}
          key={key}
          disabled={disabled || confirmKeep}
        >
          <legend>{label}</legend>
          {[false, true].map((onServer) => (
            <label key={String(onServer)} className={styles.choice}>
              <input
                type="radio"
                name={group.id + key}
                checked={
                  chosen.includes(key) && keepServer.includes(key) === onServer
                }
                onChange={() => {
                  setChosen((previous) =>
                    previous.includes(key) ? previous : [...previous, key],
                  )
                  setKeepServer((previous) =>
                    onServer
                      ? [...previous, key]
                      : previous.filter((id) => id !== key),
                  )
                }}
              />
              <span>
                <small>
                  {onServer
                    ? key.startsWith('stage:')
                      ? 'Не менять после создания этапа'
                      : key.startsWith('after:')
                        ? 'Не менять после завершения'
                        : 'На сервере'
                    : key.endsWith(':checklist')
                      ? 'Предлагаемый список'
                      : 'На устройстве'}
                </small>
                {onServer ? remote : local}
              </span>
            </label>
          ))}
          {proposedList && (
            <details className={styles.server}>
              <summary>Предлагаемый список целиком</summary>
              <p className={styles.payload}>{proposedList}</p>
            </details>
          )}
        </fieldset>
      ))}
      {skipped.length > 0 && (
        <label className={styles.choice}>
          <input
            type="checkbox"
            aria-labelledby={skipLabelId}
            aria-describedby={skipDescriptionId}
            checked={!needsSkipConfirmation}
            disabled={disabled || confirmKeep}
            onChange={(event) => {
              const checked = event.currentTarget.checked
              const ids = skipped.map((mark) => mark.id)
              setChosen((previous) => [
                ...previous.filter((key) => !ids.includes(key)),
                ...(checked ? ids : []),
              ])
            }}
          />
          <span role="status">
            <span id={skipLabelId}>
              Пропустить {skipped.length === 1 ? 'пункт' : 'пункты'} «
              {skippedNames.join('», «')}»
            </span>
            <small id={skipDescriptionId}>
              {skipped.length === 1
                ? 'В выбранном списке его нет. Изменение отметки не сохранится.'
                : 'В выбранном списке их нет. Изменения отметок не сохранятся.'}
            </small>
          </span>
        </label>
      )}
      {differences.map((row) => {
        const name = [row.group, row.title].filter(Boolean).join(' — ')
        const local = row.mark?.label
        const previous =
          local && [local.group, local.item].filter(Boolean).join(' — ')
        return (
          <label className={styles.choice} key={row.id}>
            <input
              type="checkbox"
              checked={!keepServer.includes(row.id)}
              disabled={disabled || confirmKeep}
              onChange={(event) =>
                setKeepServer(
                  event.target.checked
                    ? keepServer.filter((id) => id !== row.id)
                    : [...keepServer, row.id],
                )
              }
            />
            <span>
              <strong>{name}</strong>
              {previous && previous !== name && (
                <small>Раньше — {previous}</small>
              )}
              <small>
                На сервере {row.checked ? 'отмечено' : 'без отметки'}
              </small>
              {row.checked ? 'Снять отметку' : 'Отметить выполненным'}
            </span>
          </label>
        )
      })}
      {serverRows.length > 0 && (
        <details className={styles.server}>
          <summary>
            Все пункты на сервере{' '}
            <span>
              ({serverRows.filter((row) => row.checked).length} из{' '}
              {serverRows.length})
            </span>
          </summary>
          <ul>
            {serverRows.map((row) => (
              <li key={row.id}>
                {[row.group, row.title].filter(Boolean).join(' — ')} ·{' '}
                {row.checked ? 'отмечено' : 'без отметки'}
              </li>
            ))}
          </ul>
        </details>
      )}
      {stages.map(({ id, title, date, note, changes }, index) => (
        <div key={id} className={styles.stage}>
          {replacementStageIds.includes(id)
            ? occupied
              ? mismatch
                ? 'Не удалось подтвердить связь с этапом на сервере'
                : 'Прежний идентификатор этапа занят'
              : 'Этап удалён на сервере'
            : multiple
              ? 'Следующий этап ' + (index + 1) + ' из ' + stages.length
              : 'Следующий этап'}
          <strong>{title}</strong>
          {date
            ? formatDateOnlyForLocale({ localDate: date, locale: 'ru-RU' })
            : 'Без даты'}
          {note && <p>{note}</p>}
          {changes.length > 0 && (
            <div>
              Изменения без сети
              <ul>
                {changes.map((op) => (
                  <li key={op.id}>{stageChangeLabel(op)}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      ))}
      {replacementStageIds.length > 0 && (
        <label className={styles.choice} htmlFor={recreateId}>
          <input
            id={recreateId}
            type="checkbox"
            aria-labelledby={recreateId + '-name'}
            aria-describedby={recreateId + '-help'}
            checked={recreate}
            disabled={disabled || confirmKeep}
            onChange={(event) => setRecreate(event.currentTarget.checked)}
          />
          <span>
            <strong id={recreateId + '-name'}>
              {occupied
                ? 'Создать замену и перенести правки'
                : replacementStageIds.length > 1
                  ? 'Создать новые этапы взамен удалённых'
                  : 'Создать новый этап взамен удалённого'}
            </strong>
            <small id={recreateId + '-help'}>
              {occupied
                ? 'Перенесём правки в новый этап. Задача на сервере останется без изменений.'
                : 'Перенесём ваши правки. Если этап больше не нужен, удалите изменения из очереди.'}
            </small>
          </span>
        </label>
      )}
      {review.attachToChainId && (
        <label className={styles.choice} htmlFor={chainChoiceId}>
          <input
            id={chainChoiceId}
            aria-labelledby={chainChoiceId + '-name'}
            aria-describedby={chainChoiceId + '-help'}
            type="checkbox"
            checked={!needsChainConfirmation}
            onChange={(event) =>
              setApprovedChain(
                event.currentTarget.checked
                  ? review.attachToChainId
                  : undefined,
              )
            }
            disabled={disabled || confirmKeep}
          />
          <span>
            <strong id={chainChoiceId + '-name'}>
              Добавить {multiple ? 'этапы' : 'этап'} в эту цепочку
            </strong>
            <small id={chainChoiceId + '-help'}>
              На другом устройстве уже создали этап этой задачи. Он сохранится.
            </small>
          </span>
        </label>
      )}
      {finish && (
        <p>
          {multiple
            ? 'Этапы появятся после подтверждения.'
            : stage
              ? 'Этап появится после подтверждения.'
              : 'Вы завершили задачу без сети.'}{' '}
          {missing.length
            ? 'Проверьте пропущенные пункты.'
            : preview.checklist.length
              ? 'Все пункты отмечены.'
              : 'Подтвердите завершение.'}
        </p>
      )}
      {closed ? (
        <div className={styles.statusActions}>
          {confirmKeep ? (
            <>
              <p role="status">
                Задача останется завершённой. Сохранённые на устройстве{' '}
                {edits.length ? 'изменения' : 'отметки'} будут удалены из
                очереди.
              </p>
              <button
                type="button"
                className={styles.apply}
                disabled={disabled}
                onClick={() => submit(false)}
              >
                {stage
                  ? 'Оставить как есть и ' + createLabel
                  : edits.length
                    ? 'Оставить данные сервера'
                    : 'Оставить отметки сервера'}
              </button>
              <button
                type="button"
                disabled={disabled}
                onClick={() => setConfirmKeep(false)}
              >
                Назад к сверке
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className={styles.apply}
                disabled={
                  disabled ||
                  needsSkipConfirmation ||
                  needsChainConfirmation ||
                  needsRecreation
                }
                onClick={() =>
                  differences.length || edits.length
                    ? setConfirmKeep(true)
                    : submit(false)
                }
              >
                {stage
                  ? multiple
                    ? 'Создать этапы без возврата'
                    : 'Создать этап без возврата'
                  : 'Оставить завершённой'}
              </button>
              <button
                type="button"
                disabled={disabled || needsChoice}
                onClick={() => submit(true)}
              >
                {stage
                  ? 'Вернуть, применить выбранное и ' + createLabel
                  : 'Вернуть и применить выбранное'}
              </button>
            </>
          )}
        </div>
      ) : (
        <button
          type="button"
          className={styles.apply}
          disabled={disabled || needsChoice}
          onClick={() =>
            finish && missing.length ? setConfirming(true) : submit()
          }
        >
          {stage && !finish
            ? 'Применить и ' + createLabel
            : stage
              ? missing.length
                ? 'Проверить и ' + createLabel
                : 'Завершить и ' + createLabel
              : finish
                ? missing.length
                  ? 'Проверить и завершить'
                  : 'Применить и завершить'
                : steps.length
                  ? 'Применить выбранное'
                  : differences.length || edits.length || skipped.length
                    ? 'Оставить данные сервера'
                    : 'Подтвердить совпадение'}
        </button>
      )}
      {confirming && (
        <TaskChecklistConfirmation
          task={preview}
          {...(stage
            ? { stageTitle: stages.map((entry) => entry.title).join(', ') }
            : {})}
          resolve={(ok) => {
            setConfirming(false)
            if (ok && !disabled) submit()
          }}
        />
      )}
    </>
  )
}

function stageChangeLabel(op: PlannerOfflineMutationRecord) {
  if (op.type === 'task.status.update') {
    if (op.statusValue === 'done') return 'Завершить этап'
    if (op.statusValue === 'todo') return 'Вернуть этап в работу'
    if (op.statusValue === 'archived') return 'Перенести этап в архив'
  }
  if (op.type === 'task.update') return 'Сохранить правки этапа'
  if (op.type === 'task.delete') return 'Удалить этап'
  if (op.type === 'task.checklist.update' && op.label)
    return (
      (op.checked ? 'Отметить пункт «' : 'Снять отметку с пункта «') +
      op.label.item +
      '»'
    )
  return mutationLabel(op)
}

function mutationLabel(mutation: PlannerOfflineMutationRecord): string {
  const actions: Record<PlannerOfflineMutationRecord['type'], string> = {
    'lifeSphere.create': 'Создание сферы',
    'lifeSphere.update': 'Изменение сферы',
    'task.create': 'Создание задачи',
    'task.update': 'Изменение задачи',
    'task.next-stage': 'Следующий этап',
    'task.checklist.update': 'Отметка пункта списка',
    'task.status.update': 'Изменение статуса',
    'task.schedule.update': 'Изменение расписания',
    'task.delete': 'Удаление задачи',
  }
  const title =
    'input' in mutation
      ? 'title' in mutation.input
        ? mutation.input.title
        : 'name' in mutation.input
          ? mutation.input.name
          : ''
      : ''
  return `${actions[mutation.type]}${title ? `: ${title}` : ''}`
}

function SavedMutation({
  mutation,
}: {
  mutation: PlannerOfflineMutationRecord
}) {
  const text = describeSavedMutation(mutation)
  const [notice, setNotice] = useState('')
  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      setNotice('Скопировано')
    } catch {
      setNotice('Не удалось скопировать. Выделите текст и скопируйте вручную.')
    }
  }
  return (
    <details className={styles.server} onToggle={() => setNotice('')}>
      <summary>Сохранённые данные</summary>
      <p className={styles.payload}>{text}</p>
      <button type="button" onClick={() => void copy()}>
        Скопировать
      </button>
      {notice && <p role="status">{notice}</p>}
    </details>
  )
}
