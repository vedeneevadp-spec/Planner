import type { ChaosInboxItemRecord } from '@planner/contracts'
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { Link, MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ShoppingPage } from './ShoppingPage'

const mocks = vi.hoisted(() => ({
  browserOffline: false,
  createItem: vi.fn(),
  recoverSession: vi.fn(),
  removeItem: vi.fn(),
  useShoppingListSummary: vi.fn(),
  useShoppingListSyncStatus: vi.fn(),
  updateItem: vi.fn(),
}))

vi.mock('@/features/session', () => ({
  useSessionAuth: () => ({
    isAuthEnabled: true,
    recoverSession: mocks.recoverSession,
  }),
}))

vi.mock('@/shared/lib/offline-sync', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()

  return {
    ...actual,
    useBrowserOffline: () => mocks.browserOffline,
  }
})

vi.mock('@/features/shopping-list', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()

  return {
    ...actual,
    useCreateShoppingListItem: () => ({
      error: null,
      isPending: false,
      mutateAsync: mocks.createItem,
    }),
    useRemoveShoppingListItem: () => ({
      error: null,
      isPending: false,
      mutateAsync: mocks.removeItem,
    }),
    useShoppingListSummary: mocks.useShoppingListSummary,
    useShoppingListSyncStatus: mocks.useShoppingListSyncStatus,
    useUpdateShoppingListItem: () => ({
      error: null,
      isPending: false,
      mutateAsync: mocks.updateItem,
    }),
  }
})

describe('ShoppingPage', () => {
  beforeEach(() => {
    mocks.browserOffline = false
    mocks.createItem.mockReset()
    mocks.createItem.mockResolvedValue(undefined)
    mocks.removeItem.mockReset()
    mocks.removeItem.mockResolvedValue(undefined)
    mocks.recoverSession.mockReset()
    mocks.recoverSession.mockResolvedValue('recovered')
    mocks.updateItem.mockReset()
    mocks.updateItem.mockResolvedValue(undefined)
    mocks.useShoppingListSummary.mockReturnValue(createShoppingListSummary())
    mocks.useShoppingListSyncStatus.mockReturnValue({
      conflictedMutationCount: 0,
      error: null,
      hasNetworkError: false,
      hasSyncError: false,
      isPending: false,
      isSyncing: false,
      queuedMutationCount: 0,
      retry: vi.fn(),
    })
  })

  afterEach(() => {
    cleanup()
  })

  it('blocks the composer when there is no session instead of promising a local save', () => {
    mocks.useShoppingListSummary.mockReturnValue(
      createShoppingListSummary({
        data: undefined,
        error: new Error(
          'Planner session is required to load shopping list items.',
        ),
        readiness: createReadiness({
          canReadCachedData: false,
          canRenderAppContent: false,
          canUseProtectedApi: false,
          canWriteProtectedData: false,
          reason: 'no_session',
          status: 'blockedAuth',
        }),
      }),
    )

    renderShoppingPage('/shopping')

    expect(screen.getByText('Нужно восстановить доступ к списку')).toBeVisible()
    expect(
      screen.queryByPlaceholderText('Добавить покупку'),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByText(/Изменения сохранятся локально/),
    ).not.toBeInTheDocument()
  })

  it('shows offline no-cache state instead of an empty shopping list', () => {
    mocks.browserOffline = true
    mocks.useShoppingListSummary.mockReturnValue(
      createShoppingListSummary({ data: undefined }),
    )

    renderShoppingPage('/shopping')

    expect(
      screen.getByText('Список покупок недоступен без подключения'),
    ).toBeVisible()
    expect(screen.queryByText('Список пуст.')).not.toBeInTheDocument()
  })

  it('renders an empty cached snapshot offline with sync provenance', () => {
    mocks.browserOffline = true
    mocks.useShoppingListSummary.mockReturnValue(
      createShoppingListSummary({
        hasNetworkReadError: true,
        lastSuccessfulSyncAt: '2026-08-13T09:00:00.000Z',
        readiness: createReadiness({
          canWriteProtectedData: false,
          reason: 'auth_deferred',
          status: 'offlineWithCache',
        }),
      }),
    )

    renderShoppingPage('/shopping')

    expect(screen.getByText('Список пуст.')).toBeVisible()
    expect(screen.getByText('Нет подключения')).toBeVisible()
    expect(screen.getByText(/Последняя синхронизация:/)).toBeVisible()
  })

  it.each([false, true])(
    'keeps ordinary queued saves silent even when the browser offline flag is %s',
    (browserOffline) => {
      mocks.browserOffline = browserOffline
      mocks.useShoppingListSyncStatus.mockReturnValue({
        conflictedMutationCount: 0,
        hasNetworkError: false,
        hasSyncError: false,
        isSyncing: true,
        queuedMutationCount: 2,
      })

      renderShoppingPage('/shopping')

      expect(screen.queryByRole('status')).not.toBeInTheDocument()
      expect(
        screen.queryByText('Есть изменения offline'),
      ).not.toBeInTheDocument()
    },
  )

  it('shows a retryable network failure outside the page layout and hides it after recovery', () => {
    const retry = vi.fn()
    const failedStatus = {
      conflictedMutationCount: 0,
      hasNetworkError: true,
      hasSyncError: true,
      isSyncing: false,
      queuedMutationCount: 1,
      retry,
    }
    mocks.useShoppingListSyncStatus.mockReturnValue(failedStatus)
    const { container, rerender } = renderShoppingPage('/shopping')
    const notice = screen.getByRole('status')

    expect(notice).toHaveTextContent('Нет связи с сервером')
    expect(container).not.toContainElement(notice)
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }))
    expect(retry).toHaveBeenCalledTimes(1)

    mocks.useShoppingListSyncStatus.mockReturnValue({
      ...failedStatus,
      isSyncing: true,
    })
    rerender(
      <MemoryRouter>
        <ShoppingPage />
      </MemoryRouter>,
    )
    expect(screen.getByText('Нет связи с сервером')).toBeVisible()
    expect(
      screen.getByRole('button', { name: 'Синхронизируем...' }),
    ).toBeDisabled()

    mocks.useShoppingListSyncStatus.mockReturnValue({
      ...failedStatus,
      hasNetworkError: false,
      hasSyncError: false,
      queuedMutationCount: 0,
    })
    rerender(
      <MemoryRouter>
        <ShoppingPage />
      </MemoryRouter>,
    )
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('does not reopen a dismissed notice for more edits during the same outage', () => {
    const failedStatus = {
      conflictedMutationCount: 0,
      hasNetworkError: true,
      hasSyncError: true,
      isSyncing: false,
      queuedMutationCount: 1,
    }
    mocks.useShoppingListSyncStatus.mockReturnValue(failedStatus)
    const { rerender } = renderShoppingPage('/shopping')

    fireEvent.click(
      screen.getByRole('button', {
        name: 'Закрыть уведомление о синхронизации покупок',
      }),
    )
    mocks.useShoppingListSyncStatus.mockReturnValue({
      ...failedStatus,
      queuedMutationCount: 2,
    })
    rerender(
      <MemoryRouter>
        <ShoppingPage />
      </MemoryRouter>,
    )
    expect(screen.queryByRole('status')).not.toBeInTheDocument()

    mocks.useShoppingListSyncStatus.mockReturnValue({
      ...failedStatus,
      hasNetworkError: false,
      hasSyncError: false,
      queuedMutationCount: 0,
    })
    rerender(
      <MemoryRouter>
        <ShoppingPage />
      </MemoryRouter>,
    )
    mocks.useShoppingListSyncStatus.mockReturnValue(failedStatus)
    rerender(
      <MemoryRouter>
        <ShoppingPage />
      </MemoryRouter>,
    )
    expect(screen.getByText('Нет связи с сервером')).toBeVisible()
  })

  it('does not describe a server failure as a network outage', () => {
    mocks.useShoppingListSyncStatus.mockReturnValue({
      conflictedMutationCount: 0,
      hasNetworkError: false,
      hasSyncError: true,
      isSyncing: false,
      queuedMutationCount: 1,
    })

    renderShoppingPage('/shopping')

    expect(
      screen.getByText('Не удалось синхронизировать покупки'),
    ).toBeVisible()
    expect(screen.queryByText('Нет связи с сервером')).not.toBeInTheDocument()
  })

  it('retries a denied auth session before refreshing cached shopping data', async () => {
    const refetch = vi.fn(() => Promise.resolve())
    const retrySession = vi.fn(() => Promise.resolve())
    mocks.useShoppingListSummary.mockReturnValue(
      createShoppingListSummary({
        readiness: createReadiness({
          canUseProtectedApi: false,
          canWriteProtectedData: false,
          reason: 'no_session',
          status: 'offlineWithCache',
        }),
        refetch,
        retrySession,
      }),
    )

    renderShoppingPage('/shopping')
    fireEvent.click(screen.getByRole('button', { name: 'Обновить доступ' }))

    await waitFor(() => {
      expect(mocks.recoverSession).toHaveBeenCalledWith({
        retryDeniedRefresh: true,
      })
      expect(retrySession).toHaveBeenCalledTimes(1)
      expect(refetch).toHaveBeenCalledTimes(1)
    })
  })

  it('filters items from the shopping query parameters', () => {
    mocks.useShoppingListSummary.mockReturnValue(
      createShoppingListSummary({
        activeItems: [
          createShoppingItem({
            id: 'item-1',
            shoppingCategory: 'groceries',
            text: 'Молоко',
          }),
          createShoppingItem({
            id: 'item-2',
            shoppingCategory: 'household',
            text: 'Губки',
          }),
        ],
        completedItems: [],
      }),
    )

    renderShoppingPage('/shopping?shoppingCategory=groceries')

    expect(screen.getByText('Молоко')).toBeVisible()
    expect(screen.queryByText('Губки')).not.toBeInTheDocument()
  })

  it('reuses shopping rows across filters and keeps hidden actions inaccessible', async () => {
    mocks.useShoppingListSummary.mockReturnValue(
      createShoppingListSummary({
        activeItems: [
          createShoppingItem({ id: 'milk', text: 'Молоко' }),
          createShoppingItem({ id: 'bread', text: 'Хлеб', isFavorite: true }),
        ],
        completedItems: [
          createShoppingItem({ id: 'tea', text: 'Чай', status: 'archived' }),
        ],
      }),
    )
    render(
      <MemoryRouter initialEntries={['/shopping']}>
        <Link to="/shopping?shoppingFavorite=1">Избранное</Link>
        <Link to="/shopping?shoppingUrgent=1">Срочно</Link>
        <Link to="/shopping">Все</Link>
        <ShoppingPage />
      </MemoryRouter>,
    )

    const milk = screen.getByRole('checkbox', { name: /Молоко/ })
    const tea = screen.getByRole('checkbox', { name: /Чай/ })
    fireEvent.click(screen.getByText('Избранное'))
    expect(await screen.findByText('По фильтру пусто.')).toBeInTheDocument()
    expect(screen.getAllByRole('checkbox')).toHaveLength(1)
    expect(screen.getByText('Хлеб')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Удалить Молоко' })).toBeNull()

    fireEvent.click(screen.getByText('Срочно'))
    await waitFor(() =>
      expect(screen.queryAllByRole('checkbox')).toHaveLength(0),
    )
    fireEvent.click(screen.getByText('Все'))
    expect(await screen.findByRole('checkbox', { name: /Молоко/ })).toBe(milk)
    expect(screen.getByRole('checkbox', { name: /Чай/ })).toBe(tea)
    expect(tea).toBeChecked()
  })

  it('does not reprocess visible or hidden items while typing a draft', async () => {
    const readText = vi.fn(() => 'Молоко')
    const item = createShoppingItem({ id: 'milk', text: 'Молоко' })
    Object.defineProperty(item, 'text', { get: readText })
    mocks.useShoppingListSummary.mockReturnValue(
      createShoppingListSummary({ activeItems: [item] }),
    )
    render(
      <MemoryRouter initialEntries={['/shopping']}>
        <Link to="/shopping?shoppingFavorite=1">Избранное</Link>
        <ShoppingPage />
      </MemoryRouter>,
    )

    const input = screen.getByPlaceholderText('Добавить покупку')
    expect(screen.getByText('Молоко')).toBeVisible()
    readText.mockClear()
    fireEvent.change(input, { target: { value: 'Сыр' } })
    expect(readText).not.toHaveBeenCalled()

    fireEvent.click(screen.getByText('Избранное'))
    await waitFor(() => expect(screen.getByText('Молоко')).not.toBeVisible())
    expect(input).toHaveValue('Сыр')
    readText.mockClear()
    fireEvent.change(input, { target: { value: 'Сыр мягкий' } })
    expect(readText).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Добавить покупку' }))
    await waitFor(() => expect(input).toHaveValue(''))
    expect(mocks.createItem).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Сыр мягкий' }),
    )
  })

  it('opens a shared product link independently from marking the purchase complete', () => {
    mocks.useShoppingListSummary.mockReturnValue(
      createShoppingListSummary({
        activeItems: [
          createShoppingItem({
            id: 'safe',
            text: 'Термокружка',
            productUrl: 'https://shop.example/SKU',
          }),
          createShoppingItem({
            id: 'invalid',
            text: 'Старая запись',
            productUrl: 'javascript:alert(1)',
          }),
        ],
      }),
    )
    renderShoppingPage('/shopping')
    const link = screen.getByRole('link', {
      name: 'Открыть товар: Термокружка',
    })
    expect(link).toHaveAttribute('href', 'https://shop.example/SKU')
    expect(link.closest('label')).toBeNull()
    expect(
      screen.queryByRole('link', { name: 'Открыть товар: Старая запись' }),
    ).toBeNull()
  })

  it('shows offline queue health when shopping mutations are pending or conflicted', () => {
    mocks.useShoppingListSyncStatus.mockReturnValue({
      conflictedMutationCount: 1,
      error: null,
      isPending: false,
      isSyncing: false,
      queuedMutationCount: 2,
      retry: vi.fn(),
    })

    renderShoppingPage('/shopping')

    expect(screen.getByText('Есть конфликтующие покупки')).toBeVisible()
    expect(
      screen.getByText('2 ждут синхронизации, конфликтов: 1'),
    ).toBeVisible()
  })

  it('показывает неприменённое действие и снимает конфликт без повтора удаления', () => {
    const acceptServerItem = vi.fn()
    const retry = vi.fn()
    mocks.useShoppingListSyncStatus.mockReturnValue({
      conflictedMutationCount: 1,
      queuedMutationCount: 0,
      review: { id: 'legacy', type: 'shopping.delete', reviewTitle: 'Чай' },
      acceptServerItem,
      retry,
    })
    renderShoppingPage('/shopping')
    expect(screen.getByText(/Не удалось удалить «Чай»/)).toBeVisible()
    fireEvent.click(
      screen.getByRole('button', { name: 'Оставить как на сервере' }),
    )
    expect(acceptServerItem).toHaveBeenCalledExactlyOnceWith('legacy')
    expect(retry).not.toHaveBeenCalled()
    expect(mocks.removeItem).not.toHaveBeenCalled()
  })

  it('повторяет чтение списка при конфликте, не принимая серверную версию', () => {
    const refetch = vi.fn()
    const acceptServerItem = vi.fn()
    const retry = vi.fn()
    mocks.useShoppingListSummary.mockReturnValue(
      createShoppingListSummary({
        refetch,
        hasNetworkReadError: true,
        readError: new TypeError('Failed to fetch'),
      }),
    )
    mocks.useShoppingListSyncStatus.mockReturnValue({
      conflictedMutationCount: 1,
      queuedMutationCount: 0,
      review: { id: 'legacy', type: 'shopping.delete', reviewTitle: 'Чай' },
      acceptServerItem,
      retry,
    })
    const { rerender } = renderShoppingPage('/shopping')
    const accept = screen.getByRole('button', {
      name: 'Оставить как на сервере',
    })
    expect(accept).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Обновить' }))
    expect(refetch).toHaveBeenCalledOnce()
    expect(retry).not.toHaveBeenCalled()
    expect(acceptServerItem).not.toHaveBeenCalled()
    mocks.useShoppingListSummary.mockReturnValue(createShoppingListSummary())
    rerender(
      <MemoryRouter>
        <ShoppingPage />
      </MemoryRouter>,
    )
    expect(screen.getByText(/Не удалось удалить «Чай»/)).toBeVisible()
    expect(accept).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Обновить' })).toBeNull()
  })

  it('keeps the draft through loading and a failed save, then clears it on retry', async () => {
    mocks.createItem.mockRejectedValueOnce(new Error('Ошибка сохранения'))
    const { rerender } = renderShoppingPage('/shopping')
    const field = () => screen.getByPlaceholderText('Добавить покупку')
    const submit = () =>
      fireEvent.click(screen.getByLabelText('Добавить покупку'))
    fireEvent.change(field(), { target: { value: 'Сыр' } })
    fireEvent.click(screen.getByLabelText('Выбрать вид: Продукты'))

    function reload(isLoading: boolean) {
      mocks.useShoppingListSummary.mockReturnValue(
        createShoppingListSummary({
          isLoading,
          data: isLoading ? undefined : [],
        }),
      )
      rerender(
        <MemoryRouter>
          <ShoppingPage />
        </MemoryRouter>,
      )
    }

    reload(true)
    expect(screen.queryByPlaceholderText('Добавить покупку')).toBeNull()
    reload(false)
    expect(field()).toHaveValue('Сыр')
    submit()
    await waitFor(() => expect(field()).toBeEnabled())
    expect(field()).toHaveValue('Сыр')
    submit()
    await waitFor(() => expect(field()).toHaveValue(''))
    expect(mocks.createItem).toHaveBeenCalledTimes(2)
    expect(mocks.createItem).toHaveBeenLastCalledWith(
      expect.objectContaining({ text: 'Сыр', shoppingCategory: 'groceries' }),
    )
  })

  it('submits a shopping draft only once while the local save is pending', async () => {
    const save = createDeferred<void>()
    mocks.createItem.mockReturnValue(save.promise)

    renderShoppingPage('/shopping')

    const input = screen.getByPlaceholderText('Добавить покупку')
    const form = input.closest('form')

    if (!form) {
      throw new Error('Expected the shopping composer form.')
    }

    fireEvent.change(input, { target: { value: 'Молоко' } })
    fireEvent.submit(form)
    fireEvent.submit(form)

    expect(mocks.createItem).toHaveBeenCalledTimes(1)
    expect(screen.getByLabelText('Сохраняем покупку')).toBeDisabled()

    await act(async () => {
      save.resolve()
      await save.promise
    })

    await waitFor(() => {
      expect(screen.getByLabelText('Добавить покупку')).toBeEnabled()
    })
    expect(input).toHaveValue('')
  })

  it.each([
    { selectedCategory: 'Продукты', expectedCategory: 'groceries' },
    { selectedCategory: 'Бытовое', expectedCategory: 'household' },
    { selectedCategory: null, expectedCategory: undefined },
  ])(
    'reactivates a completed purchase using the explicit category $selectedCategory',
    async ({ selectedCategory, expectedCategory }) => {
      mocks.useShoppingListSummary.mockReturnValue(
        createShoppingListSummary({
          completedItems: [
            createShoppingItem({
              id: 'completed-milk',
              text: 'Молоко',
              status: 'archived',
              shoppingCategory: 'other',
            }),
          ],
        }),
      )
      renderShoppingPage('/shopping')
      const input = screen.getByPlaceholderText('Добавить покупку')
      fireEvent.change(input, { target: { value: '  молоко  ' } })
      if (selectedCategory) {
        fireEvent.click(
          screen.getByRole('button', {
            name: `Выбрать вид: ${selectedCategory}`,
          }),
        )
      }
      fireEvent.click(screen.getByRole('button', { name: 'Добавить покупку' }))

      await waitFor(() => {
        expect(input).toHaveValue('')
      })
      expect(mocks.updateItem).toHaveBeenCalledExactlyOnceWith({
        itemId: 'completed-milk',
        patch: {
          status: 'new',
          ...(expectedCategory ? { shoppingCategory: expectedCategory } : {}),
        },
      })
      expect(mocks.createItem).not.toHaveBeenCalled()
    },
  )

  it('locks only the shopping row being changed', async () => {
    const save = createDeferred<void>()
    mocks.updateItem.mockReturnValue(save.promise)
    mocks.useShoppingListSummary.mockReturnValue(
      createShoppingListSummary({
        activeItems: [
          createShoppingItem({ id: 'item-1', text: 'Молоко' }),
          createShoppingItem({ id: 'item-2', text: 'Хлеб' }),
        ],
        completedItems: [],
      }),
    )

    renderShoppingPage('/shopping')
    fireEvent.click(screen.getByLabelText('Добавить в избранное: Молоко'))

    expect(screen.getByPlaceholderText('Добавить покупку')).toBeEnabled()
    expect(screen.getByLabelText('Удалить Молоко')).toBeDisabled()
    expect(screen.getByLabelText('Удалить Хлеб')).toBeEnabled()

    await act(async () => {
      save.resolve()
      await save.promise
    })

    await waitFor(() => {
      expect(screen.getByLabelText('Удалить Молоко')).toBeEnabled()
    })
  })
})

function renderShoppingPage(initialEntry: string) {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <ShoppingPage />
    </MemoryRouter>,
  )
}

function createShoppingListSummary(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    activeItems: [],
    completedItems: [],
    data: [],
    error: null,
    hasNetworkReadError: false,
    isCacheHydrating: false,
    isLoading: false,
    lastSuccessfulSyncAt: null,
    readiness: createReadiness(),
    refetch: vi.fn(() => Promise.resolve()),
    retrySession: vi.fn(() => Promise.resolve()),
    ...overrides,
  }
}

function createReadiness(overrides: Record<string, unknown> = {}) {
  return {
    canReadCachedData: true,
    canRenderAppContent: true,
    canUseProtectedApi: true,
    canWriteProtectedData: true,
    reason: 'ready',
    status: 'ready',
    ...overrides,
  }
}

function createShoppingItem(
  item: Pick<ChaosInboxItemRecord, 'id' | 'text'> &
    Partial<ChaosInboxItemRecord>,
): ChaosInboxItemRecord {
  const { id, text, ...overrides } = item

  return {
    activatedAt: '2026-05-01T10:00:00.000Z',
    completedAt: null,
    convertedNoteId: null,
    convertedTaskId: null,
    createdAt: '2026-05-01T10:00:00.000Z',
    deletedAt: null,
    dueDate: null,
    id,
    isFavorite: false,
    kind: 'shopping',
    linkedTaskDeleted: false,
    priority: null,
    shoppingCategory: 'other',
    source: 'manual',
    sphereId: null,
    status: 'new',
    text,
    updatedAt: '2026-05-01T10:00:00.000Z',
    userId: 'user-1',
    version: 1,
    workspaceId: 'workspace-1',
    ...overrides,
  }
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })

  return { promise, resolve }
}
