import type { AdminUserRecord } from '@planner/contracts'

import { cx } from '@/shared/lib/classnames'
import { formatDateOnlyForLocale } from '@/shared/time/time.service'
import { CheckIcon, ClockIcon, MailIcon, TrashIcon } from '@/shared/ui/Icon'

import { matchesFilter, type UserFilter } from '../lib/admin-user-filter'
import styles from './AdminPage.module.css'

type Inactivity = NonNullable<AdminUserRecord['inactivity']>
const filters: Array<{ id: UserFilter; label: string }> = [
  { id: 'all', label: 'Все' },
  { id: 'queued', label: 'К первому письму' },
  { id: 'waiting', label: 'Ждём возвращения' },
  { id: 'ready', label: 'На удаление' },
  { id: 'cancelled', label: 'Исключены' },
]

export function InactivityFilters({
  users,
  selected,
  onSelect,
  enabled,
}: {
  users: AdminUserRecord[]
  selected: UserFilter
  onSelect: (filter: UserFilter) => void
  enabled: boolean
}) {
  return (
    <div className={styles.reviewSummary}>
      <div
        role="group"
        aria-label="Фильтр пользователей"
        className={styles.reviewFilters}
      >
        {filters.map(({ id, label }) => (
          <button
            key={id}
            type="button"
            aria-pressed={selected === id}
            onClick={() => onSelect(id)}
          >
            {label}{' '}
            <strong>
              {users.filter((user) => matchesFilter(user, id)).length}
            </strong>
          </button>
        ))}
      </div>
      <p className={styles.reviewHelp}>
        {enabled ? 'Рассылка включена.' : 'Рассылка выключена.'} Первое письмо —
        после трёх месяцев без активности. На возвращение даём месяц с первого
        письма и минимум неделю с напоминания. Удаление только вручную.
      </p>
    </div>
  )
}

function dateLabel(date: string) {
  return formatDateOnlyForLocale({
    localDate: date,
    options: { day: 'numeric', month: 'short', year: 'numeric' },
  })
}

export function InactivityReview({
  state,
  name,
  onCancel,
  disabled,
}: {
  state: Inactivity
  name: string
  onCancel: () => void
  disabled: boolean
}) {
  const ready = state.stage === 'ready'
  const cancelled = state.stage === 'cancelled'
  const Icon = ready
    ? TrashIcon
    : cancelled
      ? CheckIcon
      : state.stage === 'queued'
        ? MailIcon
        : ClockIcon
  const label = {
    queued: 'В очереди на первое письмо',
    waiting: 'Отправлено первое письмо',
    reminded: 'Отправлены оба письма',
    ready: 'На удаление',
    cancelled: 'Исключён из рассылки',
  }[state.stage]
  return (
    <div className={styles.review}>
      <strong className={cx(styles.reviewBadge, ready && styles.reviewReady)}>
        <Icon size={15} />
        {label}
      </strong>
      {state.firstSentOn && (
        <span>Первое письмо — {dateLabel(state.firstSentOn)}</span>
      )}
      {state.reminderSentOn && (
        <span>Напоминание — {dateLabel(state.reminderSentOn)}</span>
      )}
      {!cancelled && state.keepThrough && (
        <span>
          {ready
            ? 'Срок истёк'
            : state.stage === 'waiting'
              ? 'Срок из первого письма —'
              : 'Последний день для входа —'}{' '}
          {dateLabel(state.keepThrough)} (МСК)
        </span>
      )}
      {state.deliveryFailed && (
        <span className={styles.reviewError}>
          Ошибка отправки. Повторная попытка возможна через сутки.
        </span>
      )}
      {!cancelled && (
        <button
          type="button"
          className={styles.reviewCancel}
          aria-label={`Оставить аккаунт ${name} и отменить рассылку`}
          disabled={disabled}
          onClick={onCancel}
        >
          Оставить аккаунт
        </button>
      )}
    </div>
  )
}
