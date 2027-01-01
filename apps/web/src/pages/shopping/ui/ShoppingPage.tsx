import { shoppingProductUrlSchema } from '@planner/contracts'
import {
  type FormEvent,
  type ReactNode,
  useCallback,
  useMemo,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import { useSearchParams } from 'react-router'

import { type SessionReadiness, useSessionAuth } from '@/features/session'
import {
  findShoppingListItemByText,
  formatShoppingListText,
  getShoppingFiltersFromSearchParams,
  hasActiveShoppingFilters,
  type ShoppingCategory,
  type ShoppingFilters,
  type ShoppingListItem,
  useCreateShoppingListItem,
  useRemoveShoppingListItem,
  useShoppingListSummary,
  useShoppingListSyncStatus,
  useUpdateShoppingListItem,
} from '@/features/shopping-list'
import { cx } from '@/shared/lib/classnames'
import { useBrowserOffline } from '@/shared/lib/offline-sync'
import { CheckIcon, CloseIcon, GlobeIcon, TrashIcon } from '@/shared/ui/Icon'
import pageStyles from '@/shared/ui/Page'
import { PageStateView, PageStatusBanner } from '@/shared/ui/PageState'

import styles from './ShoppingPage.module.css'

interface ShoppingCategoryOption {
  iconSrc: string
  label: string
  value: ShoppingCategory
}

const SHOPPING_ICON_BASE_URL = '/icons/shopping'
const OTHER_CATEGORY_OPTION = {
  iconSrc: `${SHOPPING_ICON_BASE_URL}/other.webp`,
  label: 'Прочее',
  value: 'other',
} satisfies ShoppingCategoryOption
const SHOPPING_CATEGORY_OPTIONS = [
  {
    iconSrc: `${SHOPPING_ICON_BASE_URL}/groceries.webp`,
    label: 'Продукты',
    value: 'groceries',
  },
  {
    iconSrc: `${SHOPPING_ICON_BASE_URL}/household.webp`,
    label: 'Бытовое',
    value: 'household',
  },
  OTHER_CATEGORY_OPTION,
] satisfies ShoppingCategoryOption[]
const DRAFT_CATEGORY_OPTIONS = SHOPPING_CATEGORY_OPTIONS.filter(
  (option) => option.value !== 'other',
)
const FAVORITE_ICON_SRC = `${SHOPPING_ICON_BASE_URL}/favorite.webp`
const URGENT_ICON_SRC = `${SHOPPING_ICON_BASE_URL}/urgent.webp`
type ShoppingBlockingState = 'error' | 'loading' | 'offline' | null

export function ShoppingPage() {
  const [searchParams] = useSearchParams()
  const auth = useSessionAuth()
  const draftInput = useRef<HTMLInputElement | null>(null)
  const savedDraft = useRef('')
  // The field owns its text. Preserve it if a loading/error screen replaces it.
  const attachDraftInput = useCallback((input: HTMLInputElement | null) => {
    if (input) input.value = savedDraft.current
    else savedDraft.current = draftInput.current?.value ?? ''
    draftInput.current = input
  }, [])
  const [draftCategory, setDraftCategory] = useState<ShoppingCategory | null>(
    null,
  )
  const filters = useMemo(
    () => getShoppingFiltersFromSearchParams(searchParams),
    [searchParams],
  )
  const [formError, setFormError] = useState<string | null>(null)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const isSubmittingRef = useRef(false)
  const [pendingItemIds, setPendingItemIds] = useState<Set<string>>(
    () => new Set(),
  )
  const pendingItemIdsRef = useRef<Set<string>>(new Set())
  const shoppingListQuery = useShoppingListSummary()
  const isBrowserOffline = useBrowserOffline()
  const syncStatus = useShoppingListSyncStatus()
  const createItemMutation = useCreateShoppingListItem()
  const updateItemMutation = useUpdateShoppingListItem()
  const removeItemMutation = useRemoveShoppingListItem()

  const activeItems = shoppingListQuery.activeItems
  const completedItems = shoppingListQuery.completedItems
  const filteredActiveItems = useMemo(
    () => filterShoppingItems(activeItems, filters),
    [activeItems, filters],
  )
  const filteredCompletedItems = useMemo(
    () => filterShoppingItems(completedItems, filters),
    [completedItems, filters],
  )
  // Keep the full list mounted across filter changes, but don't build hidden
  // rows when opening a filtered URL directly.
  const showAll = !hasActiveShoppingFilters(filters)
  const [hasShownAll, setHasShownAll] = useState(showAll)
  if (showAll && !hasShownAll) setHasShownAll(true)

  const completedEmptyMessage =
    completedItems.length === 0 ? 'Куплено пусто.' : 'По фильтру пусто.'
  const errorMessage = useMemo(
    () =>
      formError ||
      getShoppingErrorMessage(
        createItemMutation.error ??
          updateItemMutation.error ??
          removeItemMutation.error ??
          syncStatus.error,
      ),
    [
      createItemMutation.error,
      formError,
      removeItemMutation.error,
      syncStatus.error,
      updateItemMutation.error,
    ],
  )
  const hasShoppingData = shoppingListQuery.data !== undefined
  const isOffline =
    isBrowserOffline ||
    shoppingListQuery.readiness.status === 'offlineWithCache'
  const blockingState = resolveShoppingBlockingState({
    hasData: hasShoppingData,
    isCacheHydrating: shoppingListQuery.isCacheHydrating,
    isLoading: shoppingListQuery.isLoading,
    isOffline,
    readiness: shoppingListQuery.readiness,
  })
  const hasAccessIssue = isShoppingAccessUnavailable(
    shoppingListQuery.readiness,
  )
  const isRestoring =
    shoppingListQuery.readiness.status === 'restoringWithCache' ||
    shoppingListQuery.readiness.reason === 'auth_restoring' ||
    shoppingListQuery.readiness.reason === 'planner_pending'
  const canMutate = !hasAccessIssue && !isRestoring
  const review = syncStatus.review
  const pendingLink =
    review?.type === 'shopping.update'
      ? shoppingProductUrlSchema.safeParse(review.patch.productUrl).data
      : undefined
  const hasSyncNotice =
    syncStatus.conflictedMutationCount > 0 ||
    (syncStatus.queuedMutationCount > 0 && syncStatus.hasSyncError)

  function retryShopping() {
    void (async () => {
      if (hasAccessIssue && auth.isAuthEnabled) {
        const recoveryResult = await auth.recoverSession({
          retryDeniedRefresh: true,
        })

        if (recoveryResult !== 'recovered') {
          return
        }
      }

      await Promise.allSettled([
        shoppingListQuery.retrySession(),
        shoppingListQuery.refetch(),
      ])
    })()
  }

  if (blockingState) {
    return (
      <section className={`${pageStyles.page} ${styles.page}`}>
        <h1 className={pageStyles.visuallyHidden}>Покупки</h1>
        <div className={styles.content}>
          {blockingState === 'loading' ? (
            <PageStateView
              kind="loading"
              skeletonVariant="list"
              title={
                isBrowserOffline && shoppingListQuery.isCacheHydrating
                  ? 'Проверяем сохранённый список'
                  : 'Загружаем список покупок'
              }
            />
          ) : blockingState === 'offline' ? (
            <PageStateView
              action={{ label: 'Повторить', onClick: retryShopping }}
              description="На этом устройстве ещё нет сохранённого списка. Подключитесь к сети и попробуйте снова."
              kind="offline"
              lastSyncedAt={shoppingListQuery.lastSuccessfulSyncAt}
              showUnknownLastSync
              title="Список покупок недоступен без подключения"
            />
          ) : (
            <PageStateView
              action={{ label: 'Повторить', onClick: retryShopping }}
              description={
                hasAccessIssue
                  ? 'Восстановите сессию и повторите загрузку.'
                  : 'Попробуйте загрузить список ещё раз.'
              }
              kind="error"
              title={
                hasAccessIssue
                  ? 'Нужно восстановить доступ к списку'
                  : 'Не удалось загрузить список покупок'
              }
            />
          )}
        </div>
      </section>
    )
  }

  const status = hasAccessIssue ? (
    <PageStatusBanner
      action={{ label: 'Обновить доступ', onClick: retryShopping }}
      description="Показываем сохранённый список. Для синхронизации восстановите сессию."
      kind="error"
      lastSyncedAt={shoppingListQuery.lastSuccessfulSyncAt}
      showUnknownLastSync
      title="Нужно восстановить доступ"
    />
  ) : isRestoring ? (
    <PageStatusBanner
      description="Показываем сохранённый список и восстанавливаем синхронизацию."
      kind="info"
      lastSyncedAt={shoppingListQuery.lastSuccessfulSyncAt}
      showUnknownLastSync
      title="Восстанавливаем данные"
    />
  ) : shoppingListQuery.error && !shoppingListQuery.hasNetworkReadError ? (
    <PageStatusBanner
      action={{ label: 'Обновить', onClick: retryShopping }}
      kind="error"
      lastSyncedAt={shoppingListQuery.lastSuccessfulSyncAt}
      showUnknownLastSync
    />
  ) : undefined

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()

    if (isSubmittingRef.current) {
      return
    }

    const text = formatShoppingListText(draftInput.current?.value ?? '')

    if (!text) {
      setFormError('Введите покупку.')
      return
    }

    setFormError(null)

    const activeDuplicate = findShoppingListItemByText(activeItems, text)

    if (activeDuplicate) {
      setFormError('Такая покупка уже есть.')
      return
    }

    const completedDuplicate = findShoppingListItemByText(completedItems, text)

    isSubmittingRef.current = true
    setIsSubmitting(true)

    try {
      if (completedDuplicate) {
        await updateItemMutation.mutateAsync({
          itemId: completedDuplicate.id,
          patch: {
            status: 'new',
            ...(draftCategory === null
              ? {}
              : { shoppingCategory: draftCategory }),
          },
        })
      } else {
        await createItemMutation.mutateAsync({
          isFavorite: false,
          priority: null,
          shoppingCategory: draftCategory ?? 'other',
          text,
        })
      }
      savedDraft.current = ''
      if (draftInput.current) draftInput.current.value = ''
      setDraftCategory(null)
    } catch {
      // handled through mutation state
    } finally {
      isSubmittingRef.current = false
      setIsSubmitting(false)
    }
  }

  function runItemMutation(itemId: string, action: () => Promise<unknown>) {
    if (pendingItemIdsRef.current.has(itemId)) {
      return
    }

    const nextPendingItemIds = new Set(pendingItemIdsRef.current)
    nextPendingItemIds.add(itemId)
    pendingItemIdsRef.current = nextPendingItemIds
    setPendingItemIds(nextPendingItemIds)

    void action()
      .catch(() => undefined)
      .finally(() => {
        const next = new Set(pendingItemIdsRef.current)
        next.delete(itemId)
        pendingItemIdsRef.current = next
        setPendingItemIds(next)
      })
  }

  function handleToggleFavorite(item: ShoppingListItem) {
    runItemMutation(item.id, () =>
      updateItemMutation.mutateAsync({
        itemId: item.id,
        patch: {
          isFavorite: item.isFavorite !== true,
        },
      }),
    )
  }

  function handleToggleUrgent(item: ShoppingListItem) {
    runItemMutation(item.id, () =>
      updateItemMutation.mutateAsync({
        itemId: item.id,
        patch: {
          priority: item.priority === 'high' ? null : 'high',
        },
      }),
    )
  }

  function renderItemRow(
    item: ShoppingListItem,
    isCompleted: boolean,
    hidden: boolean,
  ) {
    const category = getShoppingCategoryOption(item.shoppingCategory)
    const productUrl =
      item.productUrl && shoppingProductUrlSchema.safeParse(item.productUrl)
    const checkboxId = `shopping-item-${item.id}`
    const isFavorite = item.isFavorite === true
    const isItemPending = pendingItemIds.has(item.id)
    const isUrgent = item.priority === 'high'

    return (
      <div
        key={item.id}
        hidden={hidden}
        className={cx(styles.itemRow, isCompleted && styles.itemRowCompleted)}
        aria-busy={isItemPending}
      >
        <div className={styles.itemToggle}>
          <input
            className={styles.checkbox}
            id={checkboxId}
            type="checkbox"
            checked={isCompleted}
            disabled={isItemPending || !canMutate}
            onChange={() => {
              runItemMutation(item.id, () =>
                updateItemMutation.mutateAsync({
                  itemId: item.id,
                  patch: isCompleted
                    ? { status: 'new' }
                    : { priority: null, status: 'archived' },
                }),
              )
            }}
          />
          <label className={styles.itemLine} htmlFor={checkboxId}>
            <span
              className={styles.categoryBadge}
              aria-label={`Тип: ${category.label}`}
              title={category.label}
            >
              <img
                src={category.iconSrc}
                alt=""
                aria-hidden="true"
                className={styles.categoryIcon}
              />
            </span>
            <span
              className={cx(
                styles.itemText,
                isCompleted && styles.itemTextCompleted,
              )}
            >
              {item.text}
            </span>
          </label>
        </div>
        <div className={styles.itemActions}>
          {productUrl && productUrl.success ? (
            <a
              className={styles.iconButton}
              href={productUrl.data}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`Открыть товар: ${item.text}`}
              title="Открыть страницу товара"
            >
              <GlobeIcon size={18} />
            </a>
          ) : null}
          <button
            className={cx(
              styles.markButton,
              isFavorite && styles.markButtonActive,
            )}
            type="button"
            aria-label={
              isFavorite
                ? `Убрать из избранного: ${item.text}`
                : `Добавить в избранное: ${item.text}`
            }
            aria-pressed={isFavorite}
            disabled={isItemPending || !canMutate}
            onClick={() => {
              handleToggleFavorite(item)
            }}
          >
            <img src={FAVORITE_ICON_SRC} alt="" aria-hidden="true" />
          </button>
          {!isCompleted ? (
            <button
              className={cx(
                styles.markButton,
                isUrgent && styles.markButtonActive,
                isUrgent && styles.markButtonUrgent,
              )}
              type="button"
              aria-label={
                isUrgent
                  ? `Снять срочность: ${item.text}`
                  : `Пометить срочным: ${item.text}`
              }
              aria-pressed={isUrgent}
              disabled={isItemPending || !canMutate}
              onClick={() => {
                handleToggleUrgent(item)
              }}
            >
              <img src={URGENT_ICON_SRC} alt="" aria-hidden="true" />
            </button>
          ) : null}
          <button
            className={styles.iconButton}
            type="button"
            aria-label={`Удалить ${item.text}`}
            disabled={isItemPending || !canMutate}
            onClick={() => {
              runItemMutation(item.id, () =>
                removeItemMutation.mutateAsync(item.id),
              )
            }}
          >
            <TrashIcon size={18} strokeWidth={2.05} />
          </button>
        </div>
      </div>
    )
  }

  function renderItems(
    items: ShoppingListItem[],
    filtered: ShoppingListItem[],
    isCompleted: boolean,
    emptyMessage: string,
  ) {
    const rows = hasShownAll ? items : filtered
    const empty = filtered.length === 0
    const visible =
      !empty && filtered.length < rows.length ? new Set(filtered) : null
    return (
      <>
        {empty ? <p className={styles.emptyCopy}>{emptyMessage}</p> : null}
        {rows.length > 0 ? (
          <div
            ref={deferDistantRows}
            className={styles.itemList}
            hidden={empty}
          >
            {rows.map((item) =>
              renderItemRow(
                item,
                isCompleted,
                visible ? !visible.has(item) : false,
              ),
            )}
          </div>
        ) : null}
      </>
    )
  }

  return (
    <section className={`${pageStyles.page} ${styles.page}`}>
      <h1 className={pageStyles.visuallyHidden}>Покупки</h1>
      <div className={styles.fixedTop}>
        <form
          className={styles.composer}
          aria-busy={isSubmitting}
          onSubmit={(event) => {
            void handleSubmit(event)
          }}
        >
          <div className={styles.composerField}>
            <input
              type="text"
              ref={attachDraftInput}
              maxLength={5000}
              placeholder="Добавить покупку"
              disabled={isSubmitting || !canMutate}
              onChange={() => {
                if (formError) setFormError(null)
              }}
            />
            <div className={styles.inputCategoryControls}>
              {DRAFT_CATEGORY_OPTIONS.map((option) => (
                <button
                  key={option.value}
                  className={cx(
                    styles.inputCategoryButton,
                    draftCategory === option.value &&
                      styles.inputCategoryButtonActive,
                  )}
                  type="button"
                  aria-label={
                    draftCategory === option.value
                      ? `Снять вид: ${option.label}`
                      : `Выбрать вид: ${option.label}`
                  }
                  aria-pressed={draftCategory === option.value}
                  disabled={isSubmitting || !canMutate}
                  onClick={() => {
                    setDraftCategory((currentCategory) =>
                      currentCategory === option.value ? null : option.value,
                    )
                  }}
                >
                  <img src={option.iconSrc} alt="" aria-hidden="true" />
                </button>
              ))}
            </div>
          </div>

          <button
            className={styles.addButton}
            type="submit"
            aria-label={isSubmitting ? 'Сохраняем покупку' : 'Добавить покупку'}
            disabled={isSubmitting || !canMutate}
          >
            <CheckIcon size={18} strokeWidth={2.15} />
          </button>
        </form>

        {status}

        {errorMessage ? (
          <p className={styles.errorMessage}>{errorMessage}</p>
        ) : null}

        {hasSyncNotice ? (
          <ShoppingSyncNotice
            key={syncStatus.conflictedMutationCount > 0 ? 'conflict' : 'sync'}
          >
            <section
              className={cx(
                styles.syncBanner,
                syncStatus.conflictedMutationCount > 0 &&
                  styles.syncBannerWarning,
              )}
              role="status"
              aria-live="polite"
            >
              <div>
                <strong>
                  {syncStatus.conflictedMutationCount > 0
                    ? 'Есть конфликтующие покупки'
                    : syncStatus.hasNetworkError
                      ? 'Нет связи с сервером'
                      : 'Не удалось синхронизировать покупки'}
                </strong>
                <span>
                  {syncStatus.conflictedMutationCount > 0
                    ? `${syncStatus.queuedMutationCount} ждут синхронизации, конфликтов: ${syncStatus.conflictedMutationCount}`
                    : syncStatus.hasNetworkError
                      ? 'Изменения сохранены на устройстве и отправятся при восстановлении связи.'
                      : 'Изменения сохранены на устройстве. Попробуйте отправить их ещё раз.'}
                </span>
                {review && (
                  <span style={{ overflowWrap: 'anywhere' }}>
                    {describeShoppingConflict(review, shoppingListQuery.data)}
                    {pendingLink && (
                      <>
                        {' '}
                        <a
                          href={pendingLink}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          Ссылка на товар
                        </a>
                        .
                      </>
                    )}{' '}
                    Выбор версии сервера снимет этот конфликт.
                  </span>
                )}
              </div>
              {review && (
                <button
                  className={styles.syncButton}
                  type="button"
                  disabled={
                    syncStatus.isSyncing ||
                    !canMutate ||
                    isOffline ||
                    shoppingListQuery.isFetching ||
                    Boolean(shoppingListQuery.readError)
                  }
                  onClick={() => syncStatus.acceptServerItem(review.id)}
                >
                  Оставить как на сервере
                </button>
              )}
              {review &&
                shoppingListQuery.hasNetworkReadError &&
                !hasAccessIssue && (
                  <button
                    className={styles.syncButton}
                    type="button"
                    disabled={shoppingListQuery.isFetching || isRestoring}
                    onClick={retryShopping}
                  >
                    Обновить
                  </button>
                )}
              {(!review || syncStatus.queuedMutationCount > 0) && (
                <button
                  className={styles.syncButton}
                  type="button"
                  disabled={syncStatus.isSyncing || !canMutate}
                  onClick={() => {
                    void syncStatus.retry()
                  }}
                >
                  {syncStatus.isSyncing ? 'Синхронизируем...' : 'Повторить'}
                </button>
              )}
            </section>
          </ShoppingSyncNotice>
        ) : shoppingListQuery.hasNetworkReadError && !hasAccessIssue ? (
          <ShoppingSyncNotice key="sync">
            <PageStatusBanner
              action={{ label: 'Обновить', onClick: retryShopping }}
              kind="offline"
              lastSyncedAt={shoppingListQuery.lastSuccessfulSyncAt}
              showUnknownLastSync
            />
          </ShoppingSyncNotice>
        ) : null}
      </div>

      <div className={styles.content}>
        <section className={styles.panel} aria-label="Актуальные покупки">
          {shoppingListQuery.isLoading ? (
            <p className={styles.emptyCopy}>Загружаем список...</p>
          ) : (
            renderItems(
              activeItems,
              filteredActiveItems,
              false,
              activeItems.length === 0 ? 'Список пуст.' : 'По фильтру пусто.',
            )
          )}
        </section>

        <section
          className={cx(styles.panel, styles.completedPanel)}
          aria-label="Купленные покупки"
          data-empty={filteredCompletedItems.length === 0 ? 'true' : undefined}
        >
          {shoppingListQuery.isLoading
            ? null
            : renderItems(
                completedItems,
                filteredCompletedItems,
                true,
                completedEmptyMessage,
              )}
        </section>
      </div>
    </section>
  )
}

// Keep the first screen in normal flow without reading layout during mount.
// Paint containment can round text positions, so release it before scrolling
// a row into view. The browser still handles jumps, find-in-page and Tab.
function deferDistantRows(list: HTMLDivElement | null) {
  const initialRows = 32
  if (
    !list ||
    list.childElementCount <= initialRows ||
    typeof IntersectionObserver === 'undefined'
  ) {
    return
  }
  const observer = new IntersectionObserver(
    (entries) => {
      for (const { target, isIntersecting } of entries) {
        if (!isIntersecting) continue
        target.removeAttribute('data-deferred')
        observer.unobserve(target)
      }
    },
    { rootMargin: '100% 0px', scrollMargin: '100% 0px' },
  )
  for (let i = initialRows; i < list.children.length; i++) {
    const row = list.children[i]
    if (!row) continue
    row.setAttribute('data-deferred', '')
    observer.observe(row)
  }
  return () => observer.disconnect()
}

function describeShoppingConflict(
  row: NonNullable<ReturnType<typeof useShoppingListSyncStatus>['review']>,
  items: ShoppingListItem[] | undefined,
) {
  const title =
    row.reviewTitle || items?.find((item) => item.id === row.itemId)?.text
  const name = title
    ? `«${title.length > 72 ? title.slice(0, 72) + '…' : title}»`
    : 'покупку'
  if (row.type === 'shopping.delete') return `Не удалось удалить ${name}.`
  if (row.type === 'shopping.update') {
    if (row.patch.status === 'archived')
      return `Не удалось отметить ${name} как купленное.`
    if (row.patch.status === 'new') {
      const category =
        row.patch.shoppingCategory &&
        getShoppingCategoryOption(row.patch.shoppingCategory)
      return `Не удалось вернуть ${name} в список${category ? ' («' + category.label + '»)' : ''}.`
    }
    if (row.patch.productUrl)
      return `Не удалось прикрепить ссылку к покупке ${name}.`
    if (row.patch.isFavorite !== undefined)
      return `Не удалось изменить отметку избранного для ${name}.`
    if (row.patch.priority !== undefined)
      return `Не удалось изменить срочность для ${name}.`
  }
  return `Не удалось изменить ${name}.`
}

function ShoppingSyncNotice({ children }: { children: ReactNode }) {
  const [isDismissed, setIsDismissed] = useState(false)

  if (isDismissed) {
    return null
  }

  return createPortal(
    <div className={styles.syncNotice}>
      {children}
      <button
        className={styles.syncCloseButton}
        type="button"
        aria-label="Закрыть уведомление о синхронизации покупок"
        onClick={() => setIsDismissed(true)}
      >
        <CloseIcon size={18} />
      </button>
    </div>,
    document.body,
  )
}

function filterShoppingItems(
  items: ShoppingListItem[],
  filters: ShoppingFilters,
): ShoppingListItem[] {
  if (!hasActiveShoppingFilters(filters)) {
    return items
  }

  return items.filter((item) => {
    const category = item.shoppingCategory ?? 'other'
    const matchesCategory =
      filters.categories.length === 0 || filters.categories.includes(category)
    const matchesFavorite = !filters.isFavorite || item.isFavorite === true
    const matchesUrgent = !filters.isUrgent || item.priority === 'high'

    return matchesCategory && matchesFavorite && matchesUrgent
  })
}

function getShoppingCategoryOption(
  category: ShoppingListItem['shoppingCategory'] | undefined,
): ShoppingCategoryOption {
  return (
    SHOPPING_CATEGORY_OPTIONS.find((option) => option.value === category) ??
    OTHER_CATEGORY_OPTION
  )
}

function getShoppingErrorMessage(error: unknown): string | null {
  if (!error) {
    return null
  }

  if (error instanceof Error && isShoppingSessionReadinessError(error)) {
    return 'Сессия недоступна. Войдите в аккаунт снова и повторите действие.'
  }

  return error instanceof Error
    ? error.message
    : 'Не удалось загрузить список покупок.'
}

function resolveShoppingBlockingState(input: {
  hasData: boolean
  isCacheHydrating: boolean
  isLoading: boolean
  isOffline: boolean
  readiness: SessionReadiness
}): ShoppingBlockingState {
  if (input.hasData) {
    return null
  }

  if (
    input.isCacheHydrating ||
    input.isLoading ||
    input.readiness.reason === 'auth_restoring' ||
    input.readiness.reason === 'planner_pending'
  ) {
    return 'loading'
  }

  if (isShoppingAccessUnavailable(input.readiness)) {
    return 'error'
  }

  if (input.isOffline) {
    return 'offline'
  }

  return 'error'
}

function isShoppingAccessUnavailable(
  readiness: Pick<SessionReadiness, 'reason'>,
): boolean {
  return (
    readiness.reason === 'no_session' || readiness.reason === 'unauthorized'
  )
}

function isShoppingSessionReadinessError(error: Error): boolean {
  return /Planner session is required|Shopping list session is not ready/i.test(
    error.message,
  )
}
