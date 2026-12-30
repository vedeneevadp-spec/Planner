import { useLayoutEffect, useRef, useState } from 'react'
import { Link, useLocation } from 'react-router'

import {
  getWorkspaceParticipantsErrorMessage,
  useAcceptWorkspaceInvitation,
  useDeclineWorkspaceInvitation,
  useEmailVerification,
  useReceivedWorkspaceInvitations,
} from '@/features/session'

import { MoreGroup } from './MoreGroup'
import styles from './MorePage.module.css'

const roleLabels = {
  group_admin: 'Администратор группы',
  member: 'Участник',
  senior_member: 'Старший участник',
}

export function WorkspaceInvitations({
  canOpenProfile,
  onRespond,
}: {
  canOpenProfile: boolean
  onRespond: () => void
}) {
  const { status } = useEmailVerification()
  const received = useReceivedWorkspaceInvitations()
  const accept = useAcceptWorkspaceInvitation()
  const decline = useDeclineWorkspaceInvitation()
  const invitations = received.data?.invitations ?? []
  const busy = accept.isPending || decline.isPending
  const [error, setError] = useState<string | null>(null)
  const firstCard = useRef<HTMLElement>(null)
  const location = useLocation()

  // При переходе из профиля сохраняется прокрутка. Фоновое обновление её менять не должно.
  useLayoutEffect(() => {
    firstCard.current?.scrollIntoView?.({ block: 'nearest' })
  }, [location.key])

  async function respond(action: Promise<unknown>) {
    setError(null)
    try {
      await action
      onRespond()
    } catch (reason) {
      setError(getWorkspaceParticipantsErrorMessage(reason))
      void received.refetch()
    }
  }

  if (!invitations.length && status.data?.verified === false) {
    return (
      <MoreGroup title="Приглашения">
        <div className={styles.workspaceCopy}>
          <p>
            Чтобы увидеть приглашения в общие пространства, подтвердите почту в
            профиле.
          </p>
          {canOpenProfile ? (
            <Link className={styles.backLink} to="/profile">
              Подтвердить почту
            </Link>
          ) : (
            <p>Профиль доступен в личном пространстве.</p>
          )}
        </div>
      </MoreGroup>
    )
  }

  if (!invitations.length && !received.isError && !error) return null

  return (
    <MoreGroup title="Приглашения">
      {invitations.map(({ id, workspace, groupRole }, index) => (
        <article
          ref={index === 0 ? firstCard : undefined}
          className={styles.workspacePanel}
          key={id}
          aria-label={workspace.name}
        >
          <div className={styles.workspaceCopy}>
            <strong>{workspace.name}</strong>
            <p>{roleLabels[groupRole]}</p>
          </div>
          <div className={styles.workspaceFormActions}>
            <button
              type="button"
              className={styles.formPrimaryButton}
              disabled={busy}
              onClick={() => {
                void respond(
                  accept.mutateAsync({
                    invitationId: id,
                    workspaceId: workspace.id,
                  }),
                )
              }}
            >
              {accept.isPending && accept.variables?.invitationId === id
                ? 'Входим…'
                : 'Вступить'}
            </button>
            <button
              type="button"
              className={styles.formGhostButton}
              disabled={busy}
              onClick={() => {
                void respond(decline.mutateAsync(id))
              }}
            >
              {decline.isPending && decline.variables === id
                ? 'Отклоняем…'
                : 'Отклонить'}
            </button>
          </div>
        </article>
      ))}
      {error ? (
        <p className={styles.workspaceError} role="alert">
          {error}
        </p>
      ) : null}
      {received.isError ? (
        <div className={styles.workspaceCopy}>
          <p role="alert">Не удалось загрузить приглашения.</p>
          <button
            type="button"
            className={styles.formGhostButton}
            disabled={received.isFetching}
            onClick={() => void received.refetch()}
          >
            Повторить
          </button>
        </div>
      ) : null}
    </MoreGroup>
  )
}
