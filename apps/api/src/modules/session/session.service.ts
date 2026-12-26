import type {
  AssignableAppRole,
  CreateSharedWorkspaceInput,
  UpdateSharedWorkspaceInput,
} from '@planner/contracts'

import { HttpError } from '../../bootstrap/http-error.js'
import { isTransientDatabaseError } from '../../infrastructure/db/errors.js'
import {
  NoopProfileAvatarStorage,
  type ProfileAvatarStorage,
} from './profile-avatar.storage.js'
import type {
  SessionContext,
  SessionSnapshot,
  UpdateUserProfileInput,
  UserPreferencesUpdateInput,
  UserProfile,
  WorkspaceInvitationCreateInput,
  WorkspaceSettingsUpdateInput,
  WorkspaceUserGroupRole,
} from './session.model.js'
import type { SessionRepository } from './session.repository.js'

const AUTH_SESSION_CACHE_TTL_MS = 30_000

interface CachedSessionSnapshot {
  expiresAt: number
  snapshot: SessionSnapshot
}

export class SessionService {
  private readonly authSessionCache = new Map<string, CachedSessionSnapshot>()
  private readonly profileAvatarStorage: ProfileAvatarStorage
  private readonly repository: SessionRepository

  constructor(
    repository: SessionRepository,
    profileAvatarStorage: ProfileAvatarStorage = new NoopProfileAvatarStorage(),
    private readonly emailVerifier?: {
      isVerified(userId: string): Promise<boolean>
    },
    readonly inactivityEmailsEnabled = false,
  ) {
    this.repository = repository
    this.profileAvatarStorage = profileAvatarStorage
  }

  get feedback() {
    return this.repository.feedback
  }

  async resolveSession(
    context: SessionContext,
    options: { fresh?: boolean } = {},
  ) {
    const cacheKey = getAuthSessionCacheKey(context)

    if (cacheKey && !options.fresh) {
      const cached = this.authSessionCache.get(cacheKey)

      if (cached && cached.expiresAt > Date.now()) {
        return cached.snapshot
      }
    }

    const snapshot = await withRepositoryErrorMapping(() =>
      this.repository.resolve(context),
    )

    if (cacheKey) {
      this.authSessionCache.set(cacheKey, {
        expiresAt: Date.now() + AUTH_SESSION_CACHE_TTL_MS,
        snapshot,
      })
    }

    return snapshot
  }

  async listAdminUsers(context: SessionContext) {
    const session = await this.resolveSession(context)

    assertCanManageAdminUsers(session)

    return withRepositoryErrorMapping(() =>
      this.repository.listAdminUsers(session, context.auth),
    )
  }

  async cancelInactivity(context: SessionContext, userId: string) {
    const session = await this.resolveSession(context)
    assertCanManageAdminUsers(session)
    await withRepositoryErrorMapping(() =>
      this.repository.cancelInactivity(session, context.auth, userId),
    )
  }

  async deleteAdminUserAccount(
    context: SessionContext,
    userId: string,
    inactivityId?: string,
  ) {
    const session = await this.resolveSession(context)

    assertCanManageAdminUsers(session)
    await this.deleteUserAccount(session, context, userId, inactivityId)
  }

  async deleteCurrentUserAccount(context: SessionContext) {
    const session = await this.resolveSession(context)

    if (session.appRole === 'owner') {
      throw new HttpError(
        400,
        'owner_account_deletion_forbidden',
        'The global owner account cannot be deleted.',
      )
    }

    await this.deleteUserAccount(session, context, session.actorUserId)
  }

  async createSharedWorkspace(
    context: SessionContext,
    input: CreateSharedWorkspaceInput,
  ) {
    const session = await this.resolveSession(context)
    const workspace = await withRepositoryErrorMapping(() =>
      this.repository.createSharedWorkspace(session, input, context.auth),
    )

    this.authSessionCache.clear()

    return workspace
  }

  async updateSharedWorkspace(
    context: SessionContext,
    input: UpdateSharedWorkspaceInput,
  ) {
    const session = await this.resolveSession(context)

    assertCanManageSharedWorkspace(session)

    const workspace = await withRepositoryErrorMapping(() =>
      this.repository.updateSharedWorkspace(session, input, context.auth),
    )

    this.authSessionCache.clear()

    return workspace
  }

  async deleteSharedWorkspace(context: SessionContext) {
    const session = await this.resolveSession(context)

    assertCanManageSharedWorkspace(session)

    await withRepositoryErrorMapping(() =>
      this.repository.deleteSharedWorkspace(session, context.auth),
    )

    this.authSessionCache.clear()
  }

  async leaveSharedWorkspace(context: SessionContext) {
    const session = await this.resolveSession(context)

    assertCanLeaveSharedWorkspace(session)

    await withRepositoryErrorMapping(() =>
      this.repository.leaveSharedWorkspace(session, context.auth),
    )

    this.authSessionCache.clear()
  }

  async listWorkspaceUsers(context: SessionContext) {
    const session = await this.resolveSession(context)

    assertSharedWorkspace(session)

    return withRepositoryErrorMapping(() =>
      this.repository.listWorkspaceUsers(session, context.auth),
    )
  }

  async listWorkspaceInvitations(context: SessionContext) {
    const session = await this.resolveSession(context)

    assertSharedWorkspace(session)
    assertCanManageWorkspaceParticipants(session)

    return withRepositoryErrorMapping(() =>
      this.repository.listWorkspaceInvitations(session, context.auth),
    )
  }

  async createWorkspaceInvitation(
    context: SessionContext,
    input: WorkspaceInvitationCreateInput,
  ) {
    const session = await this.resolveSession(context)

    assertSharedWorkspace(session)
    assertCanManageWorkspaceParticipants(session)

    const invitation = await withRepositoryErrorMapping(() =>
      this.repository.createWorkspaceInvitation(session, input, context.auth),
    )

    this.authSessionCache.clear()

    return invitation
  }

  async updateWorkspaceUserGroupRole(
    context: SessionContext,
    membershipId: string,
    groupRole: WorkspaceUserGroupRole,
  ) {
    const session = await this.resolveSession(context)

    assertSharedWorkspace(session)
    assertCanManageWorkspaceParticipants(session)

    const user = await withRepositoryErrorMapping(() =>
      this.repository.updateWorkspaceUserGroupRole(
        session,
        membershipId,
        groupRole,
        context.auth,
      ),
    )

    this.authSessionCache.clear()

    return user
  }

  async removeWorkspaceUser(context: SessionContext, membershipId: string) {
    const session = await this.resolveSession(context)

    assertSharedWorkspace(session)
    assertCanManageWorkspaceParticipants(session)

    await withRepositoryErrorMapping(() =>
      this.repository.removeWorkspaceUser(session, membershipId, context.auth),
    )

    this.authSessionCache.clear()
  }

  async revokeWorkspaceInvitation(
    context: SessionContext,
    invitationId: string,
  ) {
    const session = await this.resolveSession(context)

    assertSharedWorkspace(session)
    assertCanManageWorkspaceParticipants(session)

    await withRepositoryErrorMapping(() =>
      this.repository.revokeWorkspaceInvitation(
        session,
        invitationId,
        context.auth,
      ),
    )

    this.authSessionCache.clear()
  }

  async listReceivedWorkspaceInvitations(context: SessionContext) {
    const session = await this.resolveSession(context)

    if (
      context.auth &&
      !(await this.emailVerifier?.isVerified(session.actorUserId))
    ) {
      return []
    }

    return withRepositoryErrorMapping(() =>
      this.repository.listReceivedWorkspaceInvitations(session, context.auth),
    )
  }

  async acceptWorkspaceInvitation(
    context: SessionContext,
    invitationId: string,
  ) {
    const session = await this.resolveSession(context)

    await this.assertInvitationEmailVerified(context, session.actorUserId)

    await withRepositoryErrorMapping(() =>
      this.repository.acceptWorkspaceInvitation(
        session,
        invitationId,
        context.auth,
      ),
    )

    this.authSessionCache.clear()
  }

  async declineWorkspaceInvitation(
    context: SessionContext,
    invitationId: string,
  ) {
    const session = await this.resolveSession(context)

    await this.assertInvitationEmailVerified(context, session.actorUserId)

    await withRepositoryErrorMapping(() =>
      this.repository.declineWorkspaceInvitation(
        session,
        invitationId,
        context.auth,
      ),
    )

    this.authSessionCache.clear()
  }

  private async assertInvitationEmailVerified(
    context: SessionContext,
    userId: string,
  ): Promise<void> {
    if (context.auth && !(await this.emailVerifier?.isVerified(userId))) {
      throw new HttpError(
        403,
        'email_verification_required',
        'Подтвердите email в профиле, чтобы принимать приглашения.',
      )
    }
  }

  async updateAdminUserRole(
    context: SessionContext,
    userId: string,
    role: AssignableAppRole,
  ) {
    const session = await this.resolveSession(context)

    assertCanManageAdminUsers(session)

    const user = await withRepositoryErrorMapping(() =>
      this.repository.updateAdminUserRole(session, context.auth, userId, role),
    )

    this.authSessionCache.clear()

    return user
  }

  async updateWorkspaceSettings(
    context: SessionContext,
    input: WorkspaceSettingsUpdateInput,
  ) {
    const session = await this.resolveSession(context)

    assertCanManageWorkspaceSettings(session)

    const settings = await withRepositoryErrorMapping(() =>
      this.repository.updateWorkspaceSettings(session, context.auth, input),
    )

    this.authSessionCache.clear()

    return settings
  }

  async updateUserPreferences(
    context: SessionContext,
    input: UserPreferencesUpdateInput,
  ) {
    const session = await this.resolveSession(context)
    const preferences = await withRepositoryErrorMapping(() =>
      this.repository.updateUserPreferences(session, context.auth, input),
    )

    this.authSessionCache.clear()

    return preferences
  }

  async updateUserProfile(
    context: SessionContext,
    input: UpdateUserProfileInput,
  ): Promise<UserProfile> {
    const session = await this.resolveSession(context)
    const previousAvatarUrl = session.actor.avatarUrl
    let nextAvatarUrl = previousAvatarUrl
    let storedAvatarUrl: string | null = null

    if (input.avatarDataUrl) {
      storedAvatarUrl = await this.profileAvatarStorage.storeProfileAvatar({
        dataUrl: input.avatarDataUrl,
        userId: session.actorUserId,
      })
      nextAvatarUrl = storedAvatarUrl
    } else if (input.removeAvatar) {
      nextAvatarUrl = null
    }

    let profile: UserProfile
    try {
      profile = await withRepositoryErrorMapping(() =>
        this.repository.updateUserProfile(
          session,
          {
            ...input,
            avatarUrl: nextAvatarUrl,
          },
          context.auth,
        ),
      )
    } catch (error) {
      // A disconnected database may have committed before losing its reply.
      // Keep the immutable upload until its ownership can be reconciled;
      // deleting it here could break an already committed profile.
      this.authSessionCache.clear()
      throw error
    }
    this.authSessionCache.clear()

    // The database now owns the new avatar. Cleanup failure must never roll
    // it back or turn a committed profile update into a retryable error.
    if (
      previousAvatarUrl &&
      previousAvatarUrl !== nextAvatarUrl &&
      !previousAvatarUrl.startsWith('data:')
    ) {
      try {
        await this.profileAvatarStorage.deleteProfileAvatar(previousAvatarUrl)
      } catch {
        console.warn(
          '[profile] Failed to remove an obsolete avatar after commit.',
        )
      }
    }
    return profile
  }

  private async deleteUserAccount(
    session: SessionSnapshot,
    context: SessionContext,
    userId: string,
    inactivityId?: string,
  ): Promise<void> {
    const deletedAccount = await withRepositoryErrorMapping(() =>
      this.repository.deleteUserAccount(
        session,
        context.auth,
        userId,
        inactivityId,
      ),
    )

    this.authSessionCache.clear()

    if (
      !deletedAccount.avatarUrl ||
      deletedAccount.avatarUrl.startsWith('data:')
    ) {
      return
    }

    try {
      await this.profileAvatarStorage.deleteProfileAvatar(
        deletedAccount.avatarUrl,
      )
    } catch (error) {
      console.error(
        'Failed to delete profile avatar after account deletion.',
        error,
      )
    }
  }
}

async function withRepositoryErrorMapping<T>(
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (error instanceof HttpError) {
      throw error
    }

    if (isTransientDatabaseError(error)) {
      throw new HttpError(
        503,
        'database_unavailable',
        'Database request timed out. Please retry the action.',
      )
    }

    throw error
  }
}

function getAuthSessionCacheKey(context: SessionContext): string | null {
  if (!context.auth || context.auth.claims.payload.api_key_id) {
    return null
  }

  return [
    context.auth.claims.sub,
    context.auth.claims.sessionId ?? 'session',
    context.workspaceId ?? 'default',
  ].join(':')
}

function assertSharedWorkspace(session: SessionSnapshot): void {
  if (session.workspace.kind === 'shared') {
    return
  }

  throw new HttpError(
    400,
    'shared_workspace_required',
    'Only shared workspaces support participant management.',
  )
}

function assertCanManageWorkspaceParticipants(session: SessionSnapshot): void {
  if (session.role === 'owner' || session.groupRole === 'group_admin') {
    return
  }

  throw new HttpError(
    403,
    'workspace_participants_manage_forbidden',
    'Only workspace owners and group admins can manage participants.',
  )
}

function assertCanManageSharedWorkspace(session: SessionSnapshot): void {
  if (session.workspace.kind !== 'shared') {
    throw new HttpError(
      400,
      'shared_workspace_required',
      'Only shared workspaces can be renamed or deleted.',
    )
  }

  if (session.role === 'owner') {
    return
  }

  throw new HttpError(
    403,
    'shared_workspace_creator_required',
    'Only the workspace creator can rename or delete it.',
  )
}

function assertCanLeaveSharedWorkspace(session: SessionSnapshot): void {
  if (session.workspace.kind !== 'shared') {
    throw new HttpError(
      400,
      'shared_workspace_required',
      'Only shared workspaces can be left.',
    )
  }

  if (session.role !== 'owner') {
    return
  }

  throw new HttpError(
    400,
    'workspace_owner_leave_forbidden',
    'The workspace owner cannot leave their own shared workspace.',
  )
}

function assertCanManageAdminUsers(session: SessionSnapshot): void {
  if (session.appRole === 'owner') {
    return
  }

  throw new HttpError(
    403,
    'owner_required',
    'Only the global owner can manage application users.',
  )
}

function assertCanManageWorkspaceSettings(session: SessionSnapshot): void {
  if (session.appRole === 'admin' || session.appRole === 'owner') {
    return
  }

  throw new HttpError(
    403,
    'workspace_settings_manage_forbidden',
    'Only application admins can update workspace settings.',
  )
}
