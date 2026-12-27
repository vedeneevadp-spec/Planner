import { afterEach, describe, expect, it } from 'vitest'

import {
  clearSubmittedDraft,
  emptyDraft,
  readDraft,
  rememberAttempt,
  reviseDraft,
  saveDraft,
} from './feedback-draft'

describe('Черновики обращения в двух вкладках', () => {
  const key = 'feedback-test:author'
  it('повтор сохраняет ключ только для того же обращения с теми же данными', () => {
    const original = { ...emptyDraft(), message: 'Показания' }
    const space = reviseDraft(
      { ...original, message: '  Показания\n' },
      original,
      [],
    )
    expect(space.mutationId).toBe(original.mutationId)
    const other = reviseDraft({ ...space, message: 'Счётчик' }, space, [
      original,
    ])
    expect(other.mutationId).not.toBe(original.mutationId)
    expect(reviseDraft(space, other, [original]).mutationId).toBe(
      original.mutationId,
    )
    expect(
      reviseDraft({ ...original, category: 'idea' }, original, [original])
        .mutationId,
    ).not.toBe(original.mutationId)
    expect(
      reviseDraft(
        {
          ...original,
          diagnostics: { version: '1.0.0', platform: 'Веб', screen: 'Сегодня' },
        },
        original,
        [original],
      ).mutationId,
    ).not.toBe(original.mutationId)
  })
  it('после двух сбоев возвращает ключ исходного текста даже после перезагрузки', () => {
    const first = saveDraft(
      key,
      { ...emptyDraft(), message: 'Газ' },
      emptyDraft(),
      [],
      { submitting: true },
    ).draft
    const second = saveDraft(
      key,
      { ...first, message: 'Газ и уточнение' },
      first,
      [first],
      { submitting: true },
    ).draft
    const restored = readDraft(key)
    expect(
      reviseDraft(
        { ...second, message: ' Газ ' },
        restored.draft,
        restored.attempts ?? [],
      ).mutationId,
    ).toBe(first.mutationId)
    clearSubmittedDraft(key, first.mutationId)
    expect(readDraft(key).attempts).toEqual([second])
    clearSubmittedDraft(key, second.mutationId)
    expect(readDraft(key).attempts).toBeUndefined()
    expect(
      rememberAttempt(second, Array.from({ length: 20 }, emptyDraft)),
    ).toHaveLength(8)
  })
  afterEach(() => {
    localStorage.removeItem(key)
    sessionStorage.removeItem(key)
  })

  it('после конфликта сохраняет обе версии, включая правки после перезагрузки', () => {
    const original = saveDraft(
      key,
      { ...emptyDraft(), message: 'Начало' },
      emptyDraft(),
    )
    expect(original.location).toBe('shared')
    const first = readDraft(key).draft
    const second = readDraft(key).draft
    const shared = saveDraft(
      key,
      { ...first, message: 'Новый общий текст' },
      first,
    )
    expect(shared.location).toBe('shared')

    const fork = saveDraft(
      key,
      { ...second, message: 'Из второй вкладки' },
      second,
    )
    expect(fork.location).toBe('tab')
    expect(readDraft(key)).toEqual({
      draftId: original.draftId,
      draft: fork.draft,
      tabOnly: true,
    })
    const edited = saveDraft(
      key,
      { ...fork.draft, message: 'После перезагрузки' },
      readDraft(key).draft,
    )
    expect(edited.location).toBe('tab')
    clearSubmittedDraft(key, original.draft.mutationId)
    expect(readDraft(key)).toEqual({
      draftId: original.draftId,
      draft: edited.draft,
      tabOnly: true,
    })
    clearSubmittedDraft(key, edited.draft.mutationId)
    expect(readDraft(key)).toEqual({
      draftId: original.draftId,
      draft: shared.draft,
      tabOnly: false,
    })
  })

  it('возвращает ключ неподтверждённой отправки после правки и перезапуска', () => {
    const sent = { ...emptyDraft(), message: 'Свет ' }
    localStorage.setItem(key, JSON.stringify({ ...sent, attempted: sent }))
    for (const message of ['Свет и газ', '']) {
      const current = readDraft(key)
      const edit = reviseDraft(
        { ...current.draft, message },
        current.draft,
        current.attempts ?? [],
      )
      saveDraft(key, edit, current.draft, current.attempts)
      const restored = readDraft(key)
      expect(restored.draft.message).toBe(message)
      expect(restored.attempts?.[0]?.message).toBe('Свет')
      expect(
        reviseDraft(
          { ...edit, message: 'Свет' },
          restored.draft,
          restored.attempts ?? [],
        ).mutationId,
      ).toBe(sent.mutationId)
    }
    expect(readDraft(key + '-other').attempts).toBeUndefined()
    clearSubmittedDraft(key, sent.mutationId)
    expect(readDraft(key).attempts).toBeUndefined()
  })

  it('заранее открытая вкладка сохраняет попытку другой вкладки после потери ответа', () => {
    const first = saveDraft(
      key,
      { ...emptyDraft(), message: 'Газ' },
      emptyDraft(),
    ).draft
    const tab = readDraft(key)
    saveDraft(key, first, first, [], { submitting: true })
    saveDraft(key, { ...first, message: 'Газ и свет' }, tab.draft, tab.attempts)
    const restored = readDraft(key)
    expect(restored.attempts).toEqual([first])
    const retry = saveDraft(
      key,
      { ...restored.draft, message: 'Газ' },
      restored.draft,
      [],
      { submitting: true },
    )
    expect(retry.draft.mutationId).toBe(first.mutationId)
    expect(retry.attempts).toEqual([first])
  })

  it('узнаёт общую попытку после разных правок в обеих вкладках и перезапуска', () => {
    const initial = saveDraft(
      key,
      { ...emptyDraft(), message: 'Газ' },
      emptyDraft(),
    ).draft
    const secondTab = readDraft(key)
    const lost = saveDraft(key, initial, initial, [], { submitting: true })
    const edited = saveDraft(
      key,
      { ...initial, message: 'Газ и вода' },
      initial,
      lost.attempts,
    )
    const fork = saveDraft(
      key,
      { ...initial, message: 'Газ и свет' },
      secondTab.draft,
      secondTab.attempts,
    )
    expect(fork.location).toBe('tab')
    const afterReload = readDraft(key)
    expect(afterReload.draft.message).toBe('Газ и свет')
    expect(afterReload.attempts).toEqual([initial])
    const retry = saveDraft(
      key,
      { ...afterReload.draft, message: 'Газ' },
      afterReload.draft,
      afterReload.attempts,
      { submitting: true },
    )
    expect(retry.draft.mutationId).toBe(initial.mutationId)
    clearSubmittedDraft(key, retry.draft.mutationId)
    expect(readDraft(key)).toEqual({
      draftId: edited.draftId,
      draft: edited.draft,
      tabOnly: false,
    })
    const fresh = saveDraft(
      key,
      { ...emptyDraft(), message: 'Газ' },
      emptyDraft(),
      [],
      { submitting: true },
    )
    expect(fresh.draft.mutationId).not.toBe(initial.mutationId)
  })

  it('не возвращает уже подтверждённую попытку в общий черновик', () => {
    const first = saveDraft(
      key,
      { ...emptyDraft(), message: 'Газ' },
      emptyDraft(),
      [],
      { submitting: true },
    )
    const second = saveDraft(
      key,
      { ...first.draft, message: 'Свет' },
      first.draft,
      first.attempts,
      { submitting: true },
    )
    expect(second.attempts).toHaveLength(2)
    clearSubmittedDraft(key, first.draft.mutationId)
    const edited = saveDraft(
      key,
      { ...second.draft, message: 'Вода' },
      second.draft,
      second.attempts,
    )
    expect(edited.attempts).toEqual([second.draft])
    clearSubmittedDraft(key, edited.draft.mutationId)
    const again = saveDraft(key, first.draft, emptyDraft(), [], {
      submitting: true,
    })
    expect(again.draft.mutationId).not.toBe(first.draft.mutationId)
  })

  it.each([false, true])(
    'различает удаление в другой вкладке и сбой хранилища (%s)',
    (storageError) => {
      const previous = { ...emptyDraft(), message: 'Газ' }
      const edit = saveDraft(
        key,
        { ...previous, message: 'Свет' },
        previous,
        [previous],
        { storageError },
      )
      expect(edit.attempts).toEqual(storageError ? [previous] : [])
      expect(readDraft(key).attempts ?? []).toEqual(edit.attempts)
    },
  )

  it.each([false, true])(
    'повтор из второй вкладки после правки до отправки не дублирует обращение, перезагрузка %s',
    (reload) => {
      const initial = saveDraft(
        key,
        { ...emptyDraft(), message: 'Газ' },
        emptyDraft(),
      )
      const second = readDraft(key)
      const edited = saveDraft(
        key,
        { ...second.draft, message: 'Газ и свет' },
        second.draft,
      )
      const sent = saveDraft(key, initial.draft, initial.draft, [], {
        submitting: true,
      })
      expect(sent.location).toBe('tab')
      const privateCopy = sessionStorage.getItem(key)!
      sessionStorage.removeItem(key)
      const current = reload ? readDraft(key) : edited
      expect(current.draft.message).toBe('Газ и свет')
      const retry = saveDraft(
        key,
        { ...current.draft, message: ' Газ ' },
        current.draft,
        current.attempts,
        { submitting: true },
      )
      expect(retry.draft.mutationId).toBe(sent.draft.mutationId)
      clearSubmittedDraft(key, retry.draft.mutationId)
      expect(readDraft(key).draft.message).toBe('')
      const fresh = saveDraft(
        key,
        { ...emptyDraft(), message: 'Газ' },
        emptyDraft(),
        [],
        { submitting: true },
      )
      expect(fresh.draft.mutationId).not.toBe(sent.draft.mutationId)
      sessionStorage.setItem(key, privateCopy)
      expect(readDraft(key).draft.message).toBe('Газ')
    },
  )

  it('очистка ввода в старой вкладке не стирает свежий черновик', () => {
    const older = saveDraft(
      key,
      { ...emptyDraft(), message: 'Раньше' },
      emptyDraft(),
    ).draft
    const newer = saveDraft(key, { ...older, message: 'Сейчас' }, older).draft
    saveDraft(key, emptyDraft(), older)
    clearSubmittedDraft(key, older.mutationId)
    expect(readDraft(key)).toEqual({
      draftId: older.mutationId,
      draft: newer,
      tabOnly: false,
    })
  })
})
