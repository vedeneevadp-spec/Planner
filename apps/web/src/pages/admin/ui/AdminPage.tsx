import type {
  AdminUserRecord,
  AppRole,
  AssignableAppRole,
} from '@planner/contracts'
import {
  type ChangeEvent,
  type FormEvent,
  useEffect,
  useMemo,
  useState,
} from 'react'

import { EmojiGlyph, type NewEmojiAssetInput } from '@/entities/emoji-set'
import { AccountDeletionDialog } from '@/features/account-deletion'
import {
  useAddEmojiSetItems,
  useCreateEmojiSet,
  useDeleteEmojiSet,
  useDeleteEmojiSetItem,
  useEmojiSets,
} from '@/features/emoji-library'
import {
  useAdminUsers,
  useCancelInactivity,
  useDeleteAdminUserAccount,
  usePlannerSession,
  useUpdateAdminUserRole,
  useUpdateWorkspaceSettings,
} from '@/features/session'
import { cx } from '@/shared/lib/classnames'
import {
  formatDateOnlyForLocale,
  getDateKeyInTimeZone,
  getDeviceTimeZone,
  getTimeInTimeZone,
} from '@/shared/time/time.service'
import { TrashIcon } from '@/shared/ui/Icon'
import pageStyles from '@/shared/ui/Page'
import { PageHeader } from '@/shared/ui/PageHeader'
import { SelectPicker } from '@/shared/ui/SelectPicker'

import { matchesFilter, type UserFilter } from '../lib/admin-user-filter'
import { type AdminUserSort, sortAdminUsers } from '../lib/admin-user-sort'
import {
  ACCEPTED_ICON_TYPES,
  createLabelFromFile,
  formatFileSize,
  MAX_ICON_ASSET_BYTES,
  prepareIconUpload,
  validateIconFile,
} from '../lib/icon-upload'
import styles from './AdminPage.module.css'
import { FeedbackInbox } from './FeedbackInbox'
import { InactivityFilters, InactivityReview } from './InactivityReview'

interface DraftIconItem {
  draftId: string
  fileError: string | null
  fileName: string
  label: string
  value: string
}

type AdminSection = 'users' | 'icons' | 'settings' | 'feedback'

const ADMIN_SECTIONS: Array<{ id: AdminSection; label: string }> = [
  { id: 'users', label: 'Пользователи' },
  { id: 'feedback', label: 'Обращения' },
  { id: 'icons', label: 'Иконки' },
  { id: 'settings', label: 'Настройки' },
]

const DEFAULT_WORKSPACE_SETTINGS = {
  taskCompletionConfettiEnabled: true,
}
const NEW_ICON_SET_TARGET = 'new'
const MANAGEABLE_APP_ROLES = [
  'admin',
  'test',
  'user',
  'guest',
] satisfies AssignableAppRole[]
const ROLE_LABELS: Record<AppRole, string> = {
  admin: 'admin',
  guest: 'guest',
  owner: 'owner',
  test: 'test',
  user: 'user',
}
const ADMIN_USER_SORT_OPTIONS: Array<{
  label: string
  value: AdminUserSort
}> = [
  { label: 'По имени', value: 'name' },
  { label: 'Задач: сначала больше', value: 'tasks-desc' },
  { label: 'Задач: сначала меньше', value: 'tasks-asc' },
  { label: 'Заходили недавно', value: 'last-seen-desc' },
  { label: 'Заходили давно', value: 'last-seen-asc' },
]

let draftItemCounter = 0

function createDraftIconItem(): DraftIconItem {
  draftItemCounter += 1

  return {
    draftId: `icon-item-${draftItemCounter}`,
    fileError: null,
    fileName: '',
    label: '',
    value: '',
  }
}

function canManageAdmin(role: AppRole | undefined): boolean {
  return role === 'admin' || role === 'owner'
}

function formatAdminUserLastSeen(value: string | null): string {
  if (!value) return 'Нет данных о входе'
  const timeZone = getDeviceTimeZone() ?? 'UTC'
  try {
    const date = formatDateOnlyForLocale({
      localDate: getDateKeyInTimeZone(value, timeZone),
      options: { day: 'numeric', month: 'short', year: 'numeric' },
    })
    return `Активность ${date}, ${getTimeInTimeZone(value, timeZone)}`
  } catch {
    return value
  }
}

export function AdminPage() {
  const sessionQuery = usePlannerSession()
  const iconSetsQuery = useEmojiSets()
  const addIconSetItems = useAddEmojiSetItems()
  const createIconSet = useCreateEmojiSet()
  const deleteIconSet = useDeleteEmojiSet()
  const deleteIconSetItem = useDeleteEmojiSetItem()
  const updateWorkspaceSettings = useUpdateWorkspaceSettings()
  const deleteAdminUserAccount = useDeleteAdminUserAccount()
  const cancelInactivity = useCancelInactivity()
  const [userFilter, setUserFilter] = useState<UserFilter>('all')
  const [activeSection, setActiveSection] = useState<AdminSection>('users')
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [targetSetId, setTargetSetId] = useState(NEW_ICON_SET_TARGET)
  const [items, setItems] = useState<DraftIconItem[]>(() => [
    createDraftIconItem(),
  ])
  const [formError, setFormError] = useState<string | null>(null)
  const [libraryError, setLibraryError] = useState<string | null>(null)
  const [settingsError, setSettingsError] = useState<string | null>(null)
  const [userError, setUserError] = useState<string | null>(null)
  const [userSort, setUserSort] = useState<AdminUserSort>('name')
  const [deletingUser, setDeletingUser] = useState<AdminUserRecord | null>(null)
  const [brokenIconIds, setBrokenIconIds] = useState<Set<string>>(
    () => new Set(),
  )
  const session = sessionQuery.data
  const canManage = canManageAdmin(session?.appRole)
  const isOwner = session?.appRole === 'owner'
  const workspaceSettings =
    session?.workspaceSettings ?? DEFAULT_WORKSPACE_SETTINGS
  const adminUsersQuery = useAdminUsers({ enabled: isOwner })
  const updateAdminUserRole = useUpdateAdminUserRole()
  const adminUsers = useMemo(
    () => adminUsersQuery.data?.users ?? [],
    [adminUsersQuery.data?.users],
  )
  const sortedAdminUsers = useMemo(
    () =>
      sortAdminUsers(
        adminUsers.filter((user) => matchesFilter(user, userFilter)),
        userSort,
      ),
    [adminUsers, userSort, userFilter],
  )
  const iconSets = iconSetsQuery.data ?? []
  const isCreatingNewSet = targetSetId === NEW_ICON_SET_TARGET
  const isSaving = createIconSet.isPending || addIconSetItems.isPending
  const isDeleting = deleteIconSet.isPending || deleteIconSetItem.isPending
  const isUpdatingSettings = updateWorkspaceSettings.isPending
  const isUpdatingUsers =
    updateAdminUserRole.isPending ||
    deleteAdminUserAccount.isPending ||
    cancelInactivity.isPending

  useEffect(() => {
    if (!canManage) {
      return
    }

    if (
      !isOwner &&
      (activeSection === 'users' || activeSection === 'feedback')
    ) {
      setActiveSection('icons')
    }
  }, [activeSection, canManage, isOwner])

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setFormError(null)

    const normalizedTitle = title.trim()
    const normalizedItems = normalizeDraftItems(items)

    if (isCreatingNewSet && !normalizedTitle) {
      setFormError('Название набора обязательно.')
      return
    }

    if (normalizedItems.length === 0) {
      setFormError('Добавьте хотя бы одну иконку.')
      return
    }

    if (hasIncompleteDraftItem(items)) {
      setFormError('У каждой иконки должны быть название и файл.')
      return
    }

    if (items.some((item) => item.fileError)) {
      setFormError('Исправьте ошибки загрузки файлов.')
      return
    }

    if (
      !isCreatingNewSet &&
      !iconSets.some((iconSet) => iconSet.id === targetSetId)
    ) {
      setFormError('Выберите существующий набор или создайте новый.')
      return
    }

    try {
      if (isCreatingNewSet) {
        await createIconSet.mutateAsync({
          description,
          items: normalizedItems,
          title: normalizedTitle,
        })
        setTitle('')
        setDescription('')
      } else {
        await addIconSetItems.mutateAsync({
          emojiSetId: targetSetId,
          items: normalizedItems,
        })
      }

      setItems([createDraftIconItem()])
    } catch (error) {
      setFormError(
        error instanceof Error
          ? error.message
          : 'Не удалось сохранить набор иконок.',
      )
    }
  }

  function updateItem<Field extends keyof Omit<DraftIconItem, 'draftId'>>(
    draftId: string,
    field: Field,
    value: DraftIconItem[Field],
  ) {
    setItems((currentItems) =>
      currentItems.map((item) =>
        item.draftId === draftId ? { ...item, [field]: value } : item,
      ),
    )
  }

  async function handleIconFileChange(
    draftId: string,
    event: ChangeEvent<HTMLInputElement>,
  ) {
    const file = event.currentTarget.files?.[0]
    event.currentTarget.value = ''

    if (!file) {
      return
    }

    const validationError = validateIconFile(file)

    if (validationError) {
      setItems((currentItems) =>
        currentItems.map((item) =>
          item.draftId === draftId
            ? {
                ...item,
                fileError: validationError,
                fileName: file.name,
                value: '',
              }
            : item,
        ),
      )
      return
    }

    try {
      const { value } = await prepareIconUpload(file)

      setItems((currentItems) =>
        currentItems.map((item) =>
          item.draftId === draftId
            ? {
                ...item,
                fileError: null,
                fileName: file.name,
                label: item.label.trim()
                  ? item.label
                  : createLabelFromFile(file),
                value,
              }
            : item,
        ),
      )
    } catch (error) {
      setItems((currentItems) =>
        currentItems.map((item) =>
          item.draftId === draftId
            ? {
                ...item,
                fileError:
                  error instanceof Error
                    ? error.message
                    : 'Не удалось прочитать файл.',
                fileName: file.name,
                value: '',
              }
            : item,
        ),
      )
    }
  }

  async function handleDeleteIconSet(iconSetId: string, iconSetTitle: string) {
    if (!window.confirm(`Удалить набор "${iconSetTitle}" вместе с иконками?`)) {
      return
    }

    setLibraryError(null)

    try {
      await deleteIconSet.mutateAsync(iconSetId)

      if (targetSetId === iconSetId) {
        setTargetSetId(NEW_ICON_SET_TARGET)
      }
    } catch (error) {
      setLibraryError(
        error instanceof Error ? error.message : 'Не удалось удалить набор.',
      )
    }
  }

  async function handleDeleteIconItem(
    iconSetId: string,
    iconAssetId: string,
    iconLabel: string,
  ) {
    if (!window.confirm(`Удалить иконку "${iconLabel}"?`)) {
      return
    }

    setLibraryError(null)

    try {
      await deleteIconSetItem.mutateAsync({
        emojiSetId: iconSetId,
        iconAssetId,
      })
      setBrokenIconIds((currentIconIds) => {
        const nextIconIds = new Set(currentIconIds)

        nextIconIds.delete(iconAssetId)

        return nextIconIds
      })
    } catch (error) {
      setLibraryError(
        error instanceof Error ? error.message : 'Не удалось удалить иконку.',
      )
    }
  }

  async function handleUserRoleChange(userId: string, role: AssignableAppRole) {
    setUserError(null)

    try {
      await updateAdminUserRole.mutateAsync({ role, userId })
    } catch (error) {
      setUserError(
        error instanceof Error
          ? error.message
          : 'Не удалось обновить роль пользователя.',
      )
    }
  }

  async function handleCancelInactivity(user: AdminUserRecord) {
    if (
      !window.confirm(
        `Оставить аккаунт ${user.email}? Уберём отметку и прекратим рассылку до следующего периода неактивности.`,
      )
    )
      return
    setUserError(null)
    try {
      await cancelInactivity.mutateAsync(user.id)
    } catch (error) {
      setUserError(
        error instanceof Error
          ? error.message
          : 'Не удалось отменить рассылку.',
      )
    }
  }

  async function handleDeleteUserAccount() {
    if (!deletingUser) {
      return
    }

    setUserError(null)

    try {
      const state = deletingUser.inactivity
      await deleteAdminUserAccount.mutateAsync(
        state?.stage === 'ready' && state.cycleId
          ? { userId: deletingUser.id, inactivityId: state.cycleId }
          : deletingUser.id,
      )
      setDeletingUser(null)
    } catch (error) {
      setUserError(
        error instanceof Error
          ? error.message
          : 'Не удалось удалить аккаунт пользователя.',
      )
    }
  }

  async function handleTaskCompletionConfettiChange(enabled: boolean) {
    setSettingsError(null)

    try {
      await updateWorkspaceSettings.mutateAsync({
        taskCompletionConfettiEnabled: enabled,
      })
    } catch (error) {
      setSettingsError(
        error instanceof Error
          ? error.message
          : 'Не удалось обновить настройки.',
      )
    }
  }

  function markIconAsBroken(iconAssetId: string) {
    setBrokenIconIds((currentIconIds) => {
      if (currentIconIds.has(iconAssetId)) {
        return currentIconIds
      }

      const nextIconIds = new Set(currentIconIds)

      nextIconIds.add(iconAssetId)

      return nextIconIds
    })
  }

  if (sessionQuery.isLoading) {
    return (
      <section className={pageStyles.page}>
        <PageHeader kicker="Admin" />
      </section>
    )
  }

  if (!canManage) {
    return (
      <section className={pageStyles.page}>
        <PageHeader kicker="Admin" />
      </section>
    )
  }

  return (
    <section className={pageStyles.page}>
      <PageHeader kicker="Admin" />

      <div
        className={cx(styles.sectionTabs, isOwner && styles.ownerTabs)}
        role="tablist"
        aria-label="Разделы админки"
      >
        {ADMIN_SECTIONS.filter(
          (section) => section.id !== 'feedback' || isOwner,
        ).map((section) => (
          <button
            key={section.id}
            aria-selected={activeSection === section.id}
            className={cx(
              styles.sectionTab,
              activeSection === section.id && styles.sectionTabActive,
            )}
            role="tab"
            type="button"
            onClick={() => setActiveSection(section.id)}
          >
            {section.label}
          </button>
        ))}
      </div>

      {isOwner && session ? (
        <FeedbackInbox
          key={session.actorUserId}
          owner={session.actorUserId}
          active={activeSection === 'feedback'}
        />
      ) : null}
      {activeSection === 'users' ? (
        <section className={styles.section}>
          <div className={cx(styles.sectionHeader, styles.userSectionHeader)}>
            <div className={styles.userSectionTitle}>
              <h3>Пользователи приложения</h3>
              {isOwner ? (
                <span className={styles.countBadge}>{adminUsers.length}</span>
              ) : null}
            </div>
            {isOwner && adminUsers.length > 1 ? (
              <SelectPicker
                ariaLabel="Сортировка пользователей"
                className={styles.userSort}
                options={ADMIN_USER_SORT_OPTIONS}
                value={userSort}
                onChange={setUserSort}
              />
            ) : null}
          </div>

          {isOwner &&
          adminUsersQuery.data?.inactivityEmailsEnabled !== undefined ? (
            <InactivityFilters
              users={adminUsers}
              selected={userFilter}
              onSelect={setUserFilter}
              enabled={adminUsersQuery.data.inactivityEmailsEnabled}
            />
          ) : null}
          {userError ? <p className={styles.formError}>{userError}</p> : null}

          {!isOwner ? (
            <div className={pageStyles.emptyPanel}>
              Список пользователей доступен только глобальному owner.
            </div>
          ) : adminUsersQuery.isLoading ? (
            <div className={pageStyles.emptyPanel}>
              Загружаем пользователей.
            </div>
          ) : adminUsersQuery.isError ? (
            <p className={styles.formError} role="alert">
              Не удалось обновить список пользователей.
            </p>
          ) : sortedAdminUsers.length > 0 ? (
            <div className={styles.userList}>
              {sortedAdminUsers.map((user) => (
                <div className={styles.userRow} key={user.id}>
                  <div className={styles.userIdentity}>
                    <strong>{user.displayName}</strong>
                    <span>{user.email}</span>
                  </div>
                  <div className={styles.userMeta}>
                    <span className={styles.statusBadge}>
                      Задач: {user.taskCount}
                    </span>
                    <span
                      className={cx(
                        styles.statusBadge,
                        !user.lastSeenAt && styles.statusBadgeMuted,
                      )}
                    >
                      {formatAdminUserLastSeen(user.lastSeenAt)}
                    </span>
                    {user.id === session?.actorUserId ? (
                      <span className={styles.currentUserBadge}>вы</span>
                    ) : null}
                  </div>
                  <div className={styles.userActions}>
                    {user.appRole === 'owner' ? (
                      <span className={styles.roleValue}>
                        {ROLE_LABELS[user.appRole]}
                      </span>
                    ) : (
                      <>
                        <SelectPicker
                          className={styles.roleSelect}
                          value={user.appRole}
                          disabled={isUpdatingUsers}
                          ariaLabel={`Роль ${user.displayName}`}
                          options={MANAGEABLE_APP_ROLES.map((role) => ({
                            label: ROLE_LABELS[role],
                            value: role,
                          }))}
                          onChange={(nextRole) => {
                            void handleUserRoleChange(user.id, nextRole)
                          }}
                        />
                        <button
                          aria-label={`Удалить аккаунт ${user.displayName}`}
                          className={styles.userDeleteButton}
                          disabled={isUpdatingUsers}
                          type="button"
                          onClick={() => {
                            setUserError(null)
                            deleteAdminUserAccount.reset()
                            setDeletingUser(user)
                          }}
                        >
                          <TrashIcon size={17} strokeWidth={2.1} />
                        </button>
                      </>
                    )}
                  </div>
                  {user.inactivity && (
                    <InactivityReview
                      state={user.inactivity}
                      name={user.displayName}
                      disabled={isUpdatingUsers}
                      onCancel={() => void handleCancelInactivity(user)}
                    />
                  )}
                </div>
              ))}
            </div>
          ) : (
            <div className={pageStyles.emptyPanel}>
              {userFilter === 'all'
                ? 'Пользователей пока нет.'
                : 'Нет пользователей с таким статусом.'}
            </div>
          )}

          {deletingUser && (
            <AccountDeletionDialog
              displayName={deletingUser.displayName}
              email={deletingUser.email}
              errorMessage={userError}
              isOpen
              isPending={deleteAdminUserAccount.isPending}
              onCancel={() => setDeletingUser(null)}
              onConfirm={() => {
                void handleDeleteUserAccount()
              }}
            />
          )}
        </section>
      ) : null}

      {activeSection === 'icons' ? (
        <>
          <form
            className={styles.panel}
            onSubmit={(event) => {
              void handleSubmit(event)
            }}
          >
            <div className={styles.formHeader}>
              <div>
                <p className={styles.eyebrow}>Icon registry</p>
                <h3>{isCreatingNewSet ? 'Новый набор' : 'Пополнить набор'}</h3>
              </div>
              <button
                className={styles.secondaryButton}
                type="button"
                onClick={() =>
                  setItems((currentItems) => [
                    ...currentItems,
                    createDraftIconItem(),
                  ])
                }
              >
                Добавить иконку
              </button>
            </div>

            <div className={styles.formGrid}>
              <SelectPicker
                className={styles.field}
                label="Куда добавить"
                value={targetSetId}
                options={[
                  {
                    label: 'Создать новый набор',
                    value: NEW_ICON_SET_TARGET,
                  },
                  ...iconSets.map((iconSet) => ({
                    label: iconSet.title,
                    value: iconSet.id,
                  })),
                ]}
                onChange={setTargetSetId}
              />

              {isCreatingNewSet ? (
                <label className={styles.field}>
                  <span>Название набора</span>
                  <input
                    required
                    value={title}
                    placeholder="Рабочие статусы"
                    onChange={(event) => setTitle(event.target.value)}
                  />
                </label>
              ) : null}
            </div>

            {isCreatingNewSet ? (
              <label className={styles.field}>
                <span>Описание</span>
                <textarea
                  rows={3}
                  value={description}
                  placeholder="Иконки для сфер и задач"
                  onChange={(event) => setDescription(event.target.value)}
                />
              </label>
            ) : (
              <div className={styles.selectedSetNote}>
                Иконки будут добавлены в выбранный набор.
              </div>
            )}

            <div className={styles.itemList}>
              {items.map((item, index) => (
                <div className={styles.itemRow} key={item.draftId}>
                  <div className={styles.previewCell}>
                    {item.value ? (
                      <EmojiGlyph
                        kind="image"
                        label={item.label}
                        value={item.value}
                      />
                    ) : (
                      <span className={styles.emptyGlyph}>{index + 1}</span>
                    )}
                  </div>

                  <label className={styles.nameField}>
                    <span>Название иконки</span>
                    <input
                      value={item.label}
                      placeholder="Фокус"
                      onChange={(event) =>
                        updateItem(item.draftId, 'label', event.target.value)
                      }
                    />
                  </label>

                  <label className={styles.uploadField}>
                    <span>Файл</span>
                    <span className={styles.uploadControl}>
                      <input
                        className={styles.fileInput}
                        type="file"
                        accept={ACCEPTED_ICON_TYPES}
                        onChange={(event) => {
                          void handleIconFileChange(item.draftId, event)
                        }}
                      />
                      <span className={styles.uploadText}>
                        {item.fileName || 'Выбрать файл'}
                      </span>
                    </span>
                    {item.fileError ? (
                      <small className={styles.fieldError}>
                        {item.fileError}
                      </small>
                    ) : (
                      <small className={styles.fileHint}>
                        PNG, WebP, JPG, GIF, WebM или TGS; WebM/TGS сохраняются
                        как PNG до {formatFileSize(MAX_ICON_ASSET_BYTES)}.
                      </small>
                    )}
                  </label>

                  <button
                    className={styles.iconButton}
                    type="button"
                    aria-label="Удалить иконку"
                    disabled={items.length === 1}
                    onClick={() =>
                      setItems((currentItems) =>
                        currentItems.filter(
                          (candidate) => candidate.draftId !== item.draftId,
                        ),
                      )
                    }
                  >
                    x
                  </button>
                </div>
              ))}
            </div>

            {formError ? <p className={styles.formError}>{formError}</p> : null}

            <button
              className={styles.primaryButton}
              type="submit"
              disabled={isSaving}
            >
              {isSaving
                ? 'Сохраняем'
                : isCreatingNewSet
                  ? 'Сохранить набор'
                  : 'Добавить в набор'}
            </button>
          </form>

          <section className={styles.section}>
            <div className={styles.sectionHeader}>
              <div>
                <p className={styles.eyebrow}>Library</p>
                <h3>Наборы</h3>
              </div>
              <span className={styles.countBadge}>{iconSets.length}</span>
            </div>

            {libraryError ? (
              <p className={styles.formError}>{libraryError}</p>
            ) : null}

            {iconSetsQuery.isLoading ? (
              <div className={pageStyles.emptyPanel}>Загружаем наборы.</div>
            ) : iconSets.length > 0 ? (
              <div className={styles.setGrid}>
                {iconSets.map((iconSet) => (
                  <article className={styles.setCard} key={iconSet.id}>
                    <div className={styles.setCardHeader}>
                      <div>
                        <p className={styles.eyebrow}>Icon set</p>
                        <h4>{iconSet.title}</h4>
                      </div>
                      <div className={styles.setHeaderActions}>
                        <span className={styles.countBadge}>
                          {iconSet.items.length}
                        </span>
                        <button
                          className={styles.dangerButton}
                          type="button"
                          disabled={isDeleting}
                          onClick={() => {
                            void handleDeleteIconSet(iconSet.id, iconSet.title)
                          }}
                        >
                          Удалить набор
                        </button>
                      </div>
                    </div>
                    {iconSet.description ? (
                      <p className={styles.description}>
                        {iconSet.description}
                      </p>
                    ) : null}
                    <div className={styles.previewList}>
                      {iconSet.items.length > 0 ? (
                        iconSet.items.map((item) => {
                          const isBroken = brokenIconIds.has(item.id)

                          return (
                            <span
                              className={cx(
                                styles.iconChip,
                                isBroken && styles.brokenIconChip,
                              )}
                              key={item.id}
                            >
                              <EmojiGlyph
                                kind={item.kind}
                                label={item.label}
                                value={item.value}
                                onError={() => markIconAsBroken(item.id)}
                              />
                              <span className={styles.iconLabel}>
                                {item.label}
                              </span>
                              {isBroken ? (
                                <span className={styles.brokenLabel}>
                                  битая
                                </span>
                              ) : null}
                              <button
                                className={styles.chipDeleteButton}
                                type="button"
                                disabled={isDeleting}
                                onClick={() => {
                                  void handleDeleteIconItem(
                                    iconSet.id,
                                    item.id,
                                    item.label,
                                  )
                                }}
                              >
                                Удалить
                              </button>
                            </span>
                          )
                        })
                      ) : (
                        <p className={styles.emptySetNote}>
                          В наборе пока нет иконок.
                        </p>
                      )}
                    </div>
                  </article>
                ))}
              </div>
            ) : (
              <div className={pageStyles.emptyPanel}>Наборов пока нет.</div>
            )}
          </section>
        </>
      ) : null}

      {activeSection === 'settings' ? (
        <section className={styles.section}>
          <div className={styles.sectionHeader}>
            <div>
              <p className={styles.eyebrow}>Settings</p>
              <h3>Поведение приложения</h3>
            </div>
          </div>
          <p className={styles.sectionCopy}>
            Управляйте поведением приложения для текущего workspace.
          </p>

          {settingsError ? (
            <p className={styles.formError}>{settingsError}</p>
          ) : null}

          <div className={styles.toggleRow}>
            <label
              className={styles.toggleCopy}
              htmlFor="task-completion-confetti-enabled"
            >
              <strong>Конфетти при завершении задачи</strong>
              <span>
                Показывать анимацию, когда пользователь нажимает кнопку
                завершения.
              </span>
            </label>
            <span className={styles.toggleControl}>
              <input
                id="task-completion-confetti-enabled"
                className={styles.toggleInput}
                type="checkbox"
                checked={workspaceSettings.taskCompletionConfettiEnabled}
                disabled={isUpdatingSettings}
                onChange={(event) => {
                  void handleTaskCompletionConfettiChange(event.target.checked)
                }}
              />
              <span className={styles.toggleTrack}>
                <span className={styles.toggleThumb} />
              </span>
            </span>
          </div>
        </section>
      ) : null}
    </section>
  )
}

function normalizeDraftItems(items: DraftIconItem[]): NewEmojiAssetInput[] {
  return items
    .filter((item) => hasAnyDraftItemValue(item))
    .map((item) => ({
      kind: 'image',
      label: item.label.trim(),
      value: item.value.trim(),
    }))
}

function hasIncompleteDraftItem(items: DraftIconItem[]): boolean {
  return items.some(
    (item) =>
      hasAnyDraftItemValue(item) && (!item.label.trim() || !item.value.trim()),
  )
}

function hasAnyDraftItemValue(item: DraftIconItem): boolean {
  return Boolean(item.label.trim() || item.value.trim() || item.fileName.trim())
}
