import { Capacitor } from '@capacitor/core'
import type { FeedbackInput } from '@planner/contracts'
import { type FormEvent, useLayoutEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'

import { feedbackApi, FeedbackError, feedbackTopics } from '@/features/feedback'
import {
  type SessionFeatureApiConfig,
  useSessionFeatureReadiness,
} from '@/features/session'
import { plannerApiConfig } from '@/shared/config/planner-api'
import { cx } from '@/shared/lib/classnames'
import { feedbackScreen } from '@/shared/lib/feedback-screen'
import { useBrowserOffline } from '@/shared/lib/offline-sync'
import { CheckIcon, ChevronLeftIcon } from '@/shared/ui/Icon'
import pageStyles from '@/shared/ui/Page'

import {
  clearSubmittedDraft,
  emptyDraft,
  readDraft,
  saveDraft,
} from './feedback-draft'
import form from './FeedbackPage.module.css'
import styles from './MorePage.module.css'

const prompts = {
  error: [
    'Что случилось?',
    'Например, после синхронизации исчезла отметка в списке',
  ],
  idea: [
    'Что можно улучшить?',
    'Было бы удобно копировать список в другую задачу',
  ],
  question: ['С чем помочь?', 'Как поменять день ежемесячного повтора?'],
} as const

export function FeedbackPage() {
  const location = useLocation()
  const navigate = useNavigate()
  const { session, apiConfig } = useSessionFeatureReadiness()
  const actor = session?.actorUserId
  function back() {
    if (location.state === 'from-more') void navigate(-1)
    else void navigate('/more', { replace: true })
  }
  return (
    <section
      className={cx(pageStyles.page, styles.morePage, styles.singleGroup)}
      aria-labelledby="feedback-title"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.preventDefault()
          back()
        }
      }}
    >
      <header className={styles.appearanceHeader}>
        <button type="button" className={styles.backLink} onClick={back}>
          <ChevronLeftIcon size={17} />
          Ещё
        </button>
        <h1 id="feedback-title">Обратная связь</h1>
      </header>
      {actor ? (
        <FeedbackForm key={actor} actor={actor} config={apiConfig} />
      ) : (
        <p role="status">Загружаем профиль…</p>
      )}
    </section>
  )
}

function FeedbackForm({
  actor,
  config,
}: {
  actor: string
  config: SessionFeatureApiConfig | null
}) {
  const key =
    'planner.feedback.draft:' + plannerApiConfig.apiBaseUrl + ':' + actor
  const [initial] = useState(() => readDraft(key))
  const [draft, setDraft] = useState(initial.draft)
  const attempts = useRef(initial.attempts ?? [])
  const draftId = useRef(initial.draftId)
  const [tabOnly, setTabOnly] = useState(initial.tabOnly)
  const [failure, setFailure] = useState('')
  const [storageError, setStorageError] = useState(false)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<number | 'draft' | null>(null)
  const offline = useBrowserOffline()
  const field = useRef<HTMLTextAreaElement>(null)
  const first = useRef<HTMLButtonElement>(null)
  const again = useRef<HTMLButtonElement>(null)
  const continueEditing = useRef(false)
  const { category, message } = draft
  const [label, placeholder] = prompts[category]
  const invalid = !message.trim() && !!failure
  const diagnostics = draft.diagnostics ?? {
    version: __PLANNER_VERSION__,
    platform: platform(),
    screen: feedbackScreen(actor),
  }

  useLayoutEffect(() => {
    const target = result
      ? again.current
      : continueEditing.current
        ? field.current
        : first.current
    target?.focus({ preventScroll: true })
    target?.closest('section')?.scrollIntoView?.({ block: 'start' })
  }, [result])

  function persist(value: FeedbackInput, submitting = false) {
    const saved = saveDraft(key, value, draft, attempts.current, {
      draftId: draftId.current,
      submitting,
      storageError,
    })
    attempts.current = saved.attempts
    setDraft(saved.draft)
    setStorageError(saved.location === 'unavailable')
    setTabOnly(saved.location === 'tab')
    return saved
  }

  function change(next: FeedbackInput) {
    setFailure('')
    persist(next)
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    if (!message.trim()) {
      setFailure('Введите сообщение.')
      field.current?.focus()
      return
    }
    setFailure('')
    if (offline) {
      if (persist(draft).location !== 'unavailable') setResult('draft')
      return
    }
    if (!config) {
      setFailure(
        'Соединение с аккаунтом восстанавливается. Попробуйте ещё раз.',
      )
      return
    }
    setBusy(true)
    try {
      const outgoing = persist(draft, true).draft
      const receipt = await feedbackApi(config).submit(outgoing)
      attempts.current = []
      clearSubmittedDraft(key, outgoing.mutationId)
      setStorageError(false)
      setTabOnly(false)
      setResult(receipt.number)
    } catch (error) {
      setFailure(
        error instanceof FeedbackError && error.status === 429
          ? 'Слишком много обращений. Повторите через минуту.'
          : 'Не удалось подтвердить отправку. Проверьте соединение и попробуйте ещё раз.',
      )
    } finally {
      setBusy(false)
    }
  }

  if (result)
    return (
      <div className={form.outcome}>
        <div role="status">
          <CheckIcon size={36} />
          <h2>
            {result === 'draft' ? 'Черновик сохранён' : 'Спасибо за сообщение!'}
          </h2>
          <p className={form.summary}>
            {feedbackTopics[category]} · {message.trim()}
          </p>
          {result === 'draft' && tabOnly && (
            <p>
              В другой вкладке есть изменения. Этот текст сохранён до закрытия
              текущей вкладки.
            </p>
          )}
          <p>
            {result === 'draft'
              ? offline
                ? 'Вернитесь к сообщению, когда появится сеть.'
                : 'Сеть появилась. Откройте черновик, чтобы проверить и отправить его.'
              : 'Обращение №' + result + ' принято.'}
          </p>
        </div>
        <button
          className={form.submit}
          type="button"
          ref={again}
          onClick={() => {
            if (result !== 'draft') {
              const fresh = emptyDraft()
              draftId.current = fresh.mutationId
              setDraft(fresh)
            }
            continueEditing.current = true
            setResult(null)
          }}
        >
          {result === 'draft'
            ? offline
              ? 'Продолжить редактирование'
              : 'Открыть черновик'
            : 'Написать ещё'}
        </button>
      </div>
    )

  return (
    <form
      className={form.form}
      onSubmit={(event) => void submit(event)}
      aria-busy={busy}
    >
      <div className={form.topics} role="group" aria-label="Тема обращения">
        {(['error', 'idea', 'question'] as const).map((type) => (
          <button
            key={type}
            ref={category === type ? first : undefined}
            type="button"
            disabled={busy}
            aria-pressed={type === category}
            onClick={() => {
              if (type !== category)
                change({ ...draft, category: type, diagnostics: undefined })
            }}
          >
            {feedbackTopics[type]}
          </button>
        ))}
      </div>
      <div className={form.field}>
        <label htmlFor="feedback-message">{label}</label>
        <textarea
          id="feedback-message"
          ref={field}
          value={message}
          maxLength={2000}
          rows={5}
          placeholder={placeholder}
          readOnly={busy}
          aria-invalid={invalid}
          aria-describedby={invalid ? 'feedback-error' : 'feedback-counter'}
          onChange={(e) => change({ ...draft, message: e.target.value })}
        />
        <div className={form.meta}>
          {failure ? (
            <span id="feedback-error" role="alert">
              {failure}
            </span>
          ) : null}
          <span id="feedback-counter">{message.length} / 2000</span>
        </div>
      </div>
      {category === 'error' ? (
        <label className={form.check}>
          <input
            type="checkbox"
            disabled={busy}
            checked={!!draft.diagnostics}
            onChange={(e) =>
              change({
                ...draft,
                diagnostics: e.target.checked ? diagnostics : undefined,
              })
            }
          />
          <span>
            Приложить технические данные
            <small>
              Версия {diagnostics.version} · {diagnostics.platform} · Экран «
              {diagnostics.screen}»
            </small>
          </span>
        </label>
      ) : null}
      {tabOnly && (
        <small role="status">
          В другой вкладке есть изменения. Этот текст хранится отдельно до
          закрытия текущей вкладки.
        </small>
      )}
      {storageError ? (
        <span role="alert">
          Не удалось сохранить черновик на устройстве. Скопируйте текст перед
          выходом.
        </span>
      ) : null}
      <div className={form.actions}>
        <small role="status">
          {offline
            ? 'Сейчас нет сети. Отправить можно будет после подключения.'
            : 'Если команда ответит, письмо придёт на почту из профиля.'}
        </small>
        <button className={form.submit} disabled={busy} type="submit">
          {busy ? 'Отправляем…' : offline ? 'Сохранить черновик' : 'Отправить'}
        </button>
      </div>
    </form>
  )
}
function platform() {
  const name = Capacitor.getPlatform()
  return name === 'android' ? 'Android' : name === 'ios' ? 'iOS' : 'Веб'
}
