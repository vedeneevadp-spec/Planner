import {
  type FeedbackInput,
  feedbackInputSchema,
  generateUuidV7,
  isUuidV7,
} from '@planner/contracts'

export function emptyDraft(): FeedbackInput {
  return { category: 'error', message: '', mutationId: generateUuidV7() }
}

// Храним только последние варианты одного незавершённого обращения.
const attemptLimit = 8

export function rememberAttempt(
  draft: FeedbackInput,
  attempts: FeedbackInput[],
) {
  return [
    draft,
    ...attempts.filter((entry) => entry.mutationId !== draft.mutationId),
  ].slice(0, attemptLimit)
}

export function reviseDraft(
  next: FeedbackInput,
  previous: FeedbackInput,
  attempts: FeedbackInput[],
) {
  // Match the request after contract normalization, not individual keystrokes.
  const sameContent = (draft: FeedbackInput) =>
    draft.category === next.category &&
    draft.message.trim() === next.message.trim() &&
    draft.diagnostics?.platform === next.diagnostics?.platform &&
    draft.diagnostics?.version === next.diagnostics?.version &&
    draft.diagnostics?.screen === next.diagnostics?.screen
  const match =
    attempts.find(sameContent) ?? (sameContent(previous) ? previous : null)
  return { ...next, mutationId: match?.mutationId ?? generateUuidV7() }
}

interface SavedDraft {
  draftId: string
  draft: FeedbackInput
  attempts?: FeedbackInput[]
}

function stored(key: string, tabOnly = false): SavedDraft | null {
  const raw = (tabOnly ? sessionStorage : localStorage).getItem(key)
  if (!raw) return null
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  if (
    value &&
    typeof value === 'object' &&
    'message' in value &&
    typeof value.message === 'string' &&
    value.message.length <= 2000
  ) {
    // У старых черновиков есть только поля обращения. Снимок отправки
    // разбираем отдельно, чтобы он никогда не попал в запрос к API.
    const { draftId, attempted, attempts, ...fields }: Record<string, unknown> =
      {
        ...value,
      }
    const parsed = feedbackInputSchema.safeParse({
      ...fields,
      message: 'draft',
    })
    if (parsed.success) {
      const saved = (
        Array.isArray(attempts) ? attempts.slice(0, attemptLimit) : [attempted]
      ).flatMap((entry) => {
        const parsed = feedbackInputSchema.safeParse(entry)
        return parsed.success ? [parsed.data] : []
      })
      return {
        draftId:
          typeof draftId === 'string' && isUuidV7(draftId)
            ? draftId
            : parsed.data.mutationId,
        draft: { ...parsed.data, message: value.message },
        ...(saved.length ? { attempts: saved } : {}),
      }
    }
  }
  return null
}

function encode(
  draft: FeedbackInput,
  draftId: string,
  attempts: FeedbackInput[],
) {
  return JSON.stringify({
    ...draft,
    draftId,
    ...(attempts.length ? { attempts } : {}),
  })
}

export function readDraft(key: string): SavedDraft & { tabOnly: boolean } {
  try {
    const tab = stored(key, true)
    if (tab) return { ...tab, tabOnly: true }
  } catch {
    /* Storage may be disabled independently. */
  }
  try {
    const shared = stored(key)
    if (shared) return { ...shared, tabOnly: false }
  } catch {
    /* The form still works in memory. */
  }
  const draft = emptyDraft()
  return { draft, draftId: draft.mutationId, tabOnly: false }
}

// draftId связывает вкладки одного черновика независимо от правок.
// mutationId относится только к одной версии отправляемых данных.
export function saveDraft(
  key: string,
  next: FeedbackInput,
  previous: FeedbackInput,
  knownAttempts: FeedbackInput[] = [],
  options: {
    draftId?: string
    submitting?: boolean
    storageError?: boolean
  } = {},
) {
  let shared: SavedDraft | null = null
  let attempts = knownAttempts
  let draftId = options.draftId
  let readable = false
  try {
    shared = stored(key)
    const revision =
      shared?.draft.mutationId === previous.mutationId
        ? shared
        : stored(key, true)
    if (revision?.draft.mutationId === previous.mutationId)
      draftId ??= revision.draftId
    if (previous.message) draftId ??= previous.mutationId
    // При раздельном редактировании общий журнал хранит только отправки.
    // Текст в редакторе соседней вкладки при этом не меняется.
    const source = shared?.draftId === draftId ? shared : revision
    if (source?.draftId === draftId || (!shared && !revision)) {
      const saved = source?.attempts ?? []
      attempts = options.storageError
        ? knownAttempts.reduceRight(
            (history, item) => rememberAttempt(item, history),
            saved,
          )
        : saved
    }
    readable = true
  } catch {
    // При недоступном хранилище сохраняем ключи повторов в открытой форме.
  }
  const draft = reviseDraft(next, previous, attempts)
  const id = draftId ?? draft.mutationId
  if (options.submitting) attempts = rememberAttempt(draft, attempts)
  const result = (location: 'shared' | 'tab' | 'unavailable') => ({
    location,
    draft,
    draftId: id,
    attempts,
  })
  if (!readable) return result('unavailable')
  try {
    const tabOnly =
      shared !== null &&
      shared.draft.mutationId !== previous.mutationId &&
      shared.draft.mutationId !== draft.mutationId
    const storage = tabOnly ? sessionStorage : localStorage
    if (draft.message || attempts.length)
      storage.setItem(key, encode(draft, id, attempts))
    else storage.removeItem(key)
    if (!tabOnly) sessionStorage.removeItem(key)
    else if (options.submitting && shared?.draftId === id)
      localStorage.setItem(key, encode(shared.draft, id, attempts))
    return result(tabOnly ? 'tab' : 'shared')
  } catch {
    return result('unavailable')
  }
}

export function clearSubmittedDraft(key: string, mutationId: string) {
  for (const tabOnly of [true, false]) {
    try {
      const saved = stored(key, tabOnly)
      const storage = tabOnly ? sessionStorage : localStorage
      if (saved?.draft.mutationId === mutationId) storage.removeItem(key)
      else if (
        saved?.attempts?.some((item) => item.mutationId === mutationId)
      ) {
        const attempts = saved.attempts.filter(
          (item) => item.mutationId !== mutationId,
        )
        storage.setItem(key, encode(saved.draft, saved.draftId, attempts))
      }
    } catch {
      /* A retry with this mutation ID is idempotent. */
    }
  }
}
