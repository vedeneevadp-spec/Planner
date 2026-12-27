import { type FeedbackRecord } from '@planner/contracts'
import {
  useInfiniteQuery,
  useIsMutating,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query'
import {
  type FormEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'

import { feedbackApi, FeedbackError, feedbackTopics } from '@/features/feedback'
import {
  readReplyDraft,
  writeReplyDraft,
} from '@/features/feedback/offline-storage'
import {
  type SessionFeatureApiConfig,
  useSessionFeatureReadiness,
} from '@/features/session'
import {
  formatDateOnlyForLocale,
  getDateKeyInTimeZone,
  getDeviceTimeZone,
  getTimeInTimeZone,
} from '@/shared/time/time.service'

import styles from './AdminPage.module.css'

type ReplyState = {
  draft?: string
  failure?: { message: string; attemptId: string | undefined } | null
}

export function FeedbackInbox({
  owner,
  active,
}: {
  owner: string
  active: boolean
}) {
  // При смене раздела список размонтируется, а отправка может ещё идти.
  const [replies, setReplies] = useState<Record<number, ReplyState>>({})
  const updateReply = useCallback((number: number, patch: ReplyState) => {
    setReplies((prev) => ({
      ...prev,
      [number]: { ...prev[number], ...patch },
    }))
  }, [])
  return active ? (
    <FeedbackList owner={owner} replies={replies} updateReply={updateReply} />
  ) : null
}

function FeedbackList({
  owner,
  replies,
  updateReply,
}: {
  owner: string
  replies: Record<number, ReplyState>
  updateReply: (number: number, patch: ReplyState) => void
}) {
  const { session, apiConfig } = useSessionFeatureReadiness()
  const query = useInfiniteQuery({
    queryKey: ['admin-feedback', session?.actorUserId],
    initialPageParam: undefined as number | undefined,
    enabled: !!apiConfig && session?.appRole === 'owner',
    queryFn: ({ pageParam, signal }) => {
      if (!apiConfig) throw new Error('Нет подключения к аккаунту')
      return feedbackApi(apiConfig).list(signal, pageParam)
    },
    getNextPageParam: (page) => page.nextCursor,
    gcTime: 0,
    retry: false,
  })
  const entries = query.data?.pages.flatMap((page) => page.items)
  const canReply = query.data?.pages[0]?.canReply
  return (
    <section className={styles.section} aria-label="Обращения">
      <div className={styles.inboxHeader}>
        <h3>Обращения</h3>
        <button
          className={styles.secondaryButton}
          type="button"
          disabled={query.isFetching || !apiConfig}
          onClick={() => void query.refetch()}
        >
          Обновить
        </button>
      </div>
      {query.isError || !apiConfig ? (
        <p role="alert">
          Не удалось загрузить обращения. Проверьте подключение.
        </p>
      ) : query.isPending ? (
        <p role="status">Загружаем обращения…</p>
      ) : !entries?.length ? (
        <p>Обращений пока нет.</p>
      ) : !canReply ? (
        <p role="status">
          Для отправки ответов нужно настроить почту на сервере.
        </p>
      ) : null}
      {entries?.map((item) => (
        <FeedbackCard
          key={item.number}
          item={item}
          owner={owner}
          state={replies[item.number]}
          updateReply={updateReply}
          config={canReply ? apiConfig : null}
        />
      ))}
      {query.hasNextPage ? (
        <button
          className={styles.secondaryButton}
          type="button"
          disabled={query.isFetching}
          onClick={() => void query.fetchNextPage()}
        >
          Показать ещё
        </button>
      ) : null}
    </section>
  )
}

function FeedbackCard({
  item,
  config,
  owner,
  state,
  updateReply,
}: {
  owner: string
  state: ReplyState | undefined
  updateReply: (number: number, patch: ReplyState) => void
  item: FeedbackRecord
  config: SessionFeatureApiConfig | null
}) {
  const [confirmed, setConfirmed] = useState('')
  const [open, setOpen] = useState(false)
  const [sent, setSent] = useState('')
  const { draft, failure } = state ?? {}
  const { number, diagnostics, delivery } = item
  const error = failure && failure.attemptId === delivery?.attemptId && (
    <span className={styles.fieldError} role="alert">
      {failure.message}
    </span>
  )
  const client = useQueryClient()
  const mutationKey = ['admin-feedback', owner, number]
  const sending = useIsMutating({ mutationKey }) > 0
  const send = useMutation({
    mutationKey,
    gcTime: 0,
    retry: false,
    networkMode: 'always',
    mutationFn: (message: string) => {
      if (!config) throw new Error('Нет подключения к аккаунту')
      return feedbackApi(config).reply(number, message, delivery?.attemptId)
    },
    onSuccess: (_, message) => {
      setSent(message.trim())
      if (readReplyDraft(owner, number).trim() === message.trim())
        writeReplyDraft(owner, number, '')
    },
    onSettled: () =>
      client.invalidateQueries({ queryKey: ['admin-feedback', owner] }),
  })
  const [saved, setSaved] = useState(() => readReplyDraft(owner, number))
  const text = draft ?? saved
  // После возврата из другого раздела ввод в памяти может быть новее
  // сохранённого текста, если браузер отказал в записи.
  const storageError = text !== saved
  function setText(value: string) {
    updateReply(number, { draft: value })
    if (writeReplyDraft(owner, number, value) || !value) setSaved(value)
  }
  const reply = item.reply ?? sent
  // Ответ мог прийти с другого устройства, где текст отличался.
  useEffect(() => {
    if (!reply) return
    if (draft?.trim() === reply) updateReply(number, { draft: '' })
    if (readReplyDraft(owner, number).trim() === reply)
      writeReplyDraft(owner, number, '')
  }, [reply, draft, number, owner, updateReply])
  const timeZone = getDeviceTimeZone() ?? 'UTC'
  const date = formatDateOnlyForLocale({
    localDate: getDateKeyInTimeZone(item.createdAt, timeZone),
    options: { day: 'numeric', month: 'short', year: 'numeric' },
  })
  const textarea = useRef<HTMLTextAreaElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const confirmation = useRef<HTMLDivElement>(null)
  const engaged = useRef(false)
  useLayoutEffect(() => {
    if (!engaged.current) return
    if (reply || delivery?.attemptId) confirmation.current?.focus()
    else if (open) textarea.current?.focus()
    else trigger.current?.focus()
  }, [open, reply, delivery?.attemptId])

  async function submit(event: FormEvent) {
    event.preventDefault()
    const replyText = delivery?.text ?? text
    if (!config || !replyText.trim() || sending) return
    if (
      delivery &&
      (delivery.status !== 'uncertain' || confirmed !== delivery.attemptId)
    )
      return
    engaged.current = true
    updateReply(number, { failure: null })
    try {
      await send.mutateAsync(replyText)
    } catch (err) {
      setConfirmed('')
      const message =
        err instanceof FeedbackError && err.code === 'feedback_mail_failed'
          ? 'Почтовый сервер не принял ответ. Попробуйте ещё раз.'
          : err instanceof FeedbackError && err.status === 409
            ? 'Статус отправки изменился. Обновите список.'
            : 'Не удалось подтвердить отправку. Проверьте статус ответа.'
      updateReply(number, {
        failure: { message, attemptId: delivery?.attemptId },
      })
    }
  }

  return (
    <article
      className={styles.feedbackCard}
      aria-label={'Обращение №' + number}
    >
      <strong>
        №{number} · {feedbackTopics[item.category]}
      </strong>
      <small>
        {item.author} ·{' '}
        <time dateTime={item.createdAt}>
          {date}, {getTimeInTimeZone(item.createdAt, timeZone)}
        </time>
      </small>
      <p>{item.message}</p>
      {diagnostics ? (
        <small>
          Версия {diagnostics.version} · {diagnostics.platform} · Экран «
          {diagnostics.screen}»
        </small>
      ) : null}
      {reply ? (
        <div ref={confirmation} tabIndex={-1} role="status">
          <strong>Ответ отправлен</strong>
          <p>{reply}</p>
        </div>
      ) : delivery ? (
        <div className={styles.delivery} ref={confirmation} tabIndex={-1}>
          <strong
            role={delivery.status === 'uncertain' ? 'alert' : 'status'}
            className={delivery.retryOutcome ? styles.fieldError : undefined}
          >
            {delivery.status === 'sending'
              ? 'Письмо отправляется'
              : delivery.retryOutcome === 'rejected'
                ? 'Повторное письмо не принято.'
                : delivery.retryOutcome === 'uncertain'
                  ? 'Повторную отправку тоже не удалось подтвердить.'
                  : 'Письмо могло дойти'}
          </strong>
          {error}
          <p>{delivery.text}</p>
          {delivery.status === 'uncertain' ? (
            <>
              <p>
                {delivery.retryOutcome
                  ? 'Предыдущее письмо могло дойти.'
                  : 'Почтовый сервер не подтвердил доставку.'}{' '}
                Если отправить ответ ещё раз, автор может получить два письма.
              </p>
              {config && (
                <form onSubmit={(event) => void submit(event)}>
                  <label>
                    <input
                      type="checkbox"
                      checked={confirmed === delivery.attemptId}
                      disabled={sending}
                      onChange={(event) =>
                        setConfirmed(
                          event.target.checked ? delivery.attemptId : '',
                        )
                      }
                    />
                    Всё равно отправить ещё раз
                  </label>
                  <button
                    type="submit"
                    className={styles.primaryButton}
                    disabled={sending || confirmed !== delivery.attemptId}
                  >
                    {sending ? 'Отправляем…' : 'Отправить повторно'}
                  </button>
                </form>
              )}
            </>
          ) : (
            <small>
              Обновите список через несколько минут, чтобы проверить статус.
            </small>
          )}
        </div>
      ) : sending && !open ? (
        <p role="status">Отправляем…</p>
      ) : !config ? null : !open ? (
        <>
          {error}
          {text && (
            <small>
              {storageError
                ? 'Черновик только на этой странице'
                : 'Есть черновик ответа'}
            </small>
          )}
          <button
            className={styles.secondaryButton}
            type="button"
            ref={trigger}
            onClick={() => {
              engaged.current = true
              setOpen(true)
            }}
          >
            Ответить
          </button>
        </>
      ) : (
        <form
          onSubmit={(event) => void submit(event)}
          className={styles.field}
          onKeyDown={(event) => {
            if (
              event.key === 'Escape' &&
              !sending &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault()
              setOpen(false)
            }
          }}
        >
          <label className={styles.field}>
            Ответ на почту автора
            <textarea
              ref={textarea}
              rows={4}
              maxLength={4000}
              value={text}
              required
              readOnly={sending}
              onChange={(e) => setText(e.target.value)}
            />
          </label>
          {storageError && text && (
            <span role="alert" className={styles.fieldError}>
              Не удалось сохранить ответ в этой вкладке. Скопируйте текст перед
              перезагрузкой.
            </span>
          )}
          {error}
          <div className={styles.inboxHeader}>
            <button
              className={styles.secondaryButton}
              type="button"
              disabled={sending}
              onClick={() => setOpen(false)}
            >
              Свернуть
            </button>
            <button
              className={styles.primaryButton}
              disabled={sending || !text.trim()}
              type="submit"
            >
              {sending ? 'Отправляем…' : 'Отправить ответ'}
            </button>
          </div>
        </form>
      )}
      {(reply || delivery) &&
        text.trim() &&
        text.trim() !== (reply || delivery?.text) && (
          <div className={styles.field}>
            <label className={styles.field}>
              Неотправленный черновик
              <textarea
                readOnly
                rows={4}
                value={text}
                onFocus={(event) => event.currentTarget.select()}
              />
            </label>
            <button
              type="button"
              className={styles.secondaryButton}
              onClick={() => {
                if (window.confirm('Удалить неотправленный черновик?'))
                  setText('')
              }}
            >
              Удалить черновик
            </button>
          </div>
        )}
    </article>
  )
}
