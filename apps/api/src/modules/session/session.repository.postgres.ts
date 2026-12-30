import {
  type AdminUserRecord,
  type AppRole,
  type AssignableAppRole,
  type CreateSharedWorkspaceInput,
  generateUuidV7,
  type ReceivedWorkspaceInvitationRecord,
  type SessionWorkspaceMembership,
  type UpdateSharedWorkspaceInput,
  type UpdateUserProfileInput,
  type UserProfile,
  type WorkspaceRole,
} from '@planner/contracts'
import { type Kysely, sql } from 'kysely'

import { HttpError } from '../../bootstrap/http-error.js'
import type { AuthenticatedRequestContext } from '../../bootstrap/request-auth.js'
import { isTransientDatabaseError } from '../../infrastructure/db/errors.js'
import {
  type DatabaseExecutor,
  withOptionalRls,
  withWriteTransaction,
} from '../../infrastructure/db/rls.js'
import type { DatabaseSchema } from '../../infrastructure/db/schema.js'
import { PostgresFeedbackRepository } from '../feedback/feedback.repository.postgres.js'
import {
  checkInactivityBeforeDelete,
  inactivityChanged,
  type InactivityNotice,
  type InactivityRepository,
} from './account-inactivity.js'
import type {
  SessionContext,
  SessionSnapshot,
  UserPreferencesUpdateInput,
  WorkspaceInvitationCreateInput,
  WorkspaceInvitationRecord,
  WorkspaceSettings,
  WorkspaceSettingsUpdateInput,
  WorkspaceUserGroupRole,
  WorkspaceUserRecord,
} from './session.model.js'
import type { SessionRepository } from './session.repository.js'
import {
  mapAdminUserRecord,
  mapReceivedWorkspaceInvitationRecord,
  mapUserProfileRecord,
  mapWorkspaceInvitationRecord,
  mapWorkspaceUserRecord,
} from './session.repository.postgres.mappers.js'
import {
  countSharedWorkspaces,
  createAdminUserQuery,
  createReceivedWorkspaceInvitationQuery,
  createSessionQuery,
  createWorkspaceInvitationQuery,
  findActorByEmail,
  findActorById,
  findReceivedWorkspaceInvitationById,
  findSessionByActorId,
  findWorkspaceInvitationById,
  findWorkspaceMemberByUserId,
  findWorkspaceUserByEmail,
  findWorkspaceUserByMembershipId,
  listSessionWorkspaces,
} from './session.repository.postgres.queries.js'
import type {
  AppActorRow,
  SessionRow,
  WorkspaceMembershipRow,
  WorkspaceUserRow,
} from './session.repository.postgres.rows.js'

export class PostgresSessionRepository
  implements SessionRepository, InactivityRepository
{
  readonly feedback: PostgresFeedbackRepository
  constructor(private readonly db: Kysely<DatabaseSchema>) {
    this.feedback = new PostgresFeedbackRepository(db)
  }

  async resolve(context: SessionContext): Promise<SessionSnapshot> {
    if (!context.auth) {
      const session = context.workspaceId
        ? await this.resolveExplicitSession(this.db, context, null)
        : await this.resolveDefaultSession(this.db, context, null)
      const workspaces = await this.loadSessionWorkspacesWithRetry(
        session.actorId,
      )

      return this.mapSessionSnapshot(context, session, workspaces)
    }

    return withOptionalRls(this.db, context.auth, async (executor) => {
      const authenticatedActor = await this.ensureAuthenticatedActorWorkspace(
        executor,
        context.auth!,
        context.workspaceId,
      )
      const session = context.workspaceId
        ? await this.resolveExplicitSession(
            executor,
            context,
            authenticatedActor,
          )
        : await this.resolveDefaultSession(
            executor,
            context,
            authenticatedActor,
          )
      const workspaces = await listSessionWorkspaces(executor, session.actorId)

      if (session.actorId === context.auth?.claims.sub) {
        await sql`select app.record_account_visit()`.execute(executor)
      }
      return this.mapSessionSnapshot(context, session, workspaces)
    })
  }

  async claimInactivityNotice() {
    const result = await sql<InactivityNotice>`
      select address, attempt_id as "attemptId", first_sent_on::text as "firstSentOn", today::text
      from app.claim_inactivity_notice()
    `.execute(this.db)
    return result.rows[0] ?? null
  }

  async withPendingInactivityNotice(attemptId: string, start: () => undefined) {
    await this.db.transaction().execute(async (trx) => {
      const result = await sql<{ pending: boolean }>`
        select app.lock_inactivity_notice(${attemptId}::uuid) as pending
      `.execute(trx)
      if (result.rows[0]?.pending) start()
    })
  }

  async finishInactivityNotice(attemptId: string, accepted: boolean) {
    await sql`select app.finish_inactivity_notice(${attemptId}::uuid, ${accepted})`.execute(
      this.db,
    )
  }

  async cancelInactivity(
    session: SessionSnapshot,
    authContext: AuthenticatedRequestContext | null,
    userId: string,
  ) {
    await withWriteTransaction(
      this.db,
      authContext ?? createInternalAuthenticatedContext(session),
      async (trx) => {
        const result = await sql<{
          cancelled: boolean
        }>`select app.cancel_inactivity(${userId}::uuid) as cancelled`.execute(
          trx,
        )
        if (!result.rows[0]?.cancelled) throw inactivityChanged()
      },
      session.actorUserId,
    )
  }

  async deleteUserAccount(
    session: SessionSnapshot,
    authContext: AuthenticatedRequestContext | null,
    userId: string,
    inactivityId?: string,
  ): Promise<{ avatarUrl: string | null }> {
    const effectiveAuthContext =
      authContext ?? createInternalAuthenticatedContext(session)

    return withWriteTransaction(
      this.db,
      effectiveAuthContext,
      async (trx) => {
        const targetUser = await trx
          .selectFrom('app.users')
          .select(['app_role as appRole', 'avatar_url as avatarUrl'])
          .where('id', '=', userId)
          .where('deleted_at', 'is', null)
          .forUpdate()
          .executeTakeFirst()

        if (!targetUser) {
          throw new HttpError(
            404,
            'admin_user_not_found',
            'Application user was not found.',
          )
        }

        if (targetUser.appRole === 'owner') {
          throw new HttpError(
            400,
            'owner_account_deletion_forbidden',
            'The global owner account cannot be deleted.',
          )
        }

        if (session.actorUserId !== userId) {
          const state = await sql<{
            inactivity: AdminUserRecord['inactivity']
          }>`
            select app.admin_inactivity(${userId}::uuid) as inactivity
          `.execute(trx)
          checkInactivityBeforeDelete(state.rows[0]?.inactivity, inactivityId)
        }

        const result = await sql<{ deleted: boolean }>`
          select app.delete_user_account(${userId}::uuid) as deleted
        `.execute(trx)

        if (!result.rows[0]?.deleted) {
          throw new HttpError(
            403,
            'account_deletion_forbidden',
            'The current user is not allowed to delete this account.',
          )
        }

        return { avatarUrl: targetUser.avatarUrl }
      },
      session.actorUserId,
    )
  }

  async createSharedWorkspace(
    session: SessionSnapshot,
    input: CreateSharedWorkspaceInput,
    authContext: AuthenticatedRequestContext | null = null,
  ): Promise<SessionWorkspaceMembership> {
    return withWriteTransaction(this.db, authContext, async (trx) => {
      const existingSharedWorkspaces = await countSharedWorkspaces(
        trx,
        session.actorUserId,
      )

      if (existingSharedWorkspaces >= 3) {
        throw new HttpError(
          409,
          'shared_workspace_limit_reached',
          'A user can have up to three shared workspaces.',
        )
      }

      const workspaceId = generateUuidV7()
      const workspaceName =
        input.name?.trim() || `Shared Workspace ${existingSharedWorkspaces + 1}`
      const workspaceSlug = this.createSharedWorkspaceSlug(
        session.actorUserId,
        workspaceId,
      )

      await trx
        .insertInto('app.workspaces')
        .values({
          description: '',
          id: workspaceId,
          kind: 'shared',
          name: workspaceName,
          owner_user_id: session.actorUserId,
          slug: workspaceSlug,
          task_completion_confetti_enabled: true,
        })
        .executeTakeFirstOrThrow()

      await trx
        .insertInto('app.workspace_members')
        .values({
          group_role: 'group_admin',
          id: generateUuidV7(),
          role: 'owner',
          user_id: session.actorUserId,
          workspace_id: workspaceId,
        })
        .execute()

      return {
        groupRole: 'group_admin',
        id: workspaceId,
        kind: 'shared',
        name: workspaceName,
        role: 'owner',
        slug: workspaceSlug,
      }
    })
  }

  async updateSharedWorkspace(
    session: SessionSnapshot,
    input: UpdateSharedWorkspaceInput,
    authContext: AuthenticatedRequestContext | null = null,
  ): Promise<SessionWorkspaceMembership> {
    return withWriteTransaction(this.db, authContext, async (trx) => {
      const workspace = await trx
        .updateTable('app.workspaces')
        .set({
          name: input.name.trim(),
        })
        .where('id', '=', session.workspaceId)
        .where('kind', '=', 'shared')
        .where('owner_user_id', '=', session.actorUserId)
        .where('deleted_at', 'is', null)
        .returning(['id', 'kind', 'name', 'slug'])
        .executeTakeFirst()

      if (!workspace) {
        throw new HttpError(
          403,
          'shared_workspace_creator_required',
          'Only the workspace creator can rename or delete it.',
        )
      }

      return {
        groupRole: session.groupRole,
        id: workspace.id,
        kind: workspace.kind,
        name: workspace.name,
        role: session.role,
        slug: workspace.slug,
      }
    })
  }

  async deleteSharedWorkspace(
    session: SessionSnapshot,
    authContext: AuthenticatedRequestContext | null = null,
  ): Promise<void> {
    const deletedWorkspace = await withWriteTransaction(
      this.db,
      authContext,
      (trx) =>
        trx
          .deleteFrom('app.workspaces')
          .where('id', '=', session.workspaceId)
          .where('kind', '=', 'shared')
          .where('owner_user_id', '=', session.actorUserId)
          .where('deleted_at', 'is', null)
          .returning('id')
          .executeTakeFirst(),
      session.actorUserId,
    )

    if (!deletedWorkspace) {
      throw new HttpError(
        403,
        'shared_workspace_creator_required',
        'Only the workspace creator can rename or delete it.',
      )
    }
  }

  async leaveSharedWorkspace(
    session: SessionSnapshot,
    authContext: AuthenticatedRequestContext | null = null,
  ): Promise<void> {
    const deletedMembership = await withWriteTransaction(
      this.db,
      authContext,
      async (trx) => {
        if (authContext) {
          const result = await sql<{ leftWorkspace: boolean }>`
            select app.leave_shared_workspace(
              ${session.workspaceId}::uuid
            ) as "leftWorkspace"
          `.execute(trx)

          return result.rows[0]?.leftWorkspace
            ? { id: session.workspaceId }
            : undefined
        }

        return trx
          .updateTable('app.workspace_members')
          .set({ deleted_at: new Date() })
          .where('workspace_id', '=', session.workspaceId)
          .where('user_id', '=', session.actorUserId)
          .where('role', '<>', 'owner')
          .where('deleted_at', 'is', null)
          .returning('id')
          .executeTakeFirst()
      },
      session.actorUserId,
    )

    if (!deletedMembership) {
      throw new HttpError(
        session.role === 'owner' ? 400 : 404,
        session.role === 'owner'
          ? 'workspace_owner_leave_forbidden'
          : 'workspace_user_not_found',
        session.role === 'owner'
          ? 'The workspace owner cannot leave their own shared workspace.'
          : 'Workspace participant was not found.',
      )
    }
  }

  async listWorkspaceUsers(
    session: SessionSnapshot,
    authContext: AuthenticatedRequestContext | null = null,
  ): Promise<WorkspaceUserRecord[]> {
    const { rows } = await withOptionalRls(
      this.db,
      authContext ?? createInternalAuthenticatedContext(session),
      (executor) =>
        sql<WorkspaceUserRow>`
          select user_id as id, user_id as "userId", display_name as "displayName",
                 email, group_role as "groupRole", is_owner as "isOwner",
                 membership_id as "membershipId", joined_at as "joinedAt",
                 updated_at as "updatedAt"
          from app.list_shared_workspace_participants(${session.workspaceId}::uuid)
          order by
            case
              when is_owner then 0
              when group_role = 'group_admin' then 1
              when group_role = 'senior_member' then 2
              else 3
            end, display_name, email
        `.execute(executor),
      session.actorUserId,
      { requireClaims: true },
    )

    return rows.map(mapWorkspaceUserRecord)
  }

  async listWorkspaceInvitations(
    session: SessionSnapshot,
    authContext: AuthenticatedRequestContext | null = null,
  ): Promise<WorkspaceInvitationRecord[]> {
    const rows = await withOptionalRls(
      this.db,
      authContext,
      (executor) =>
        createWorkspaceInvitationQuery(executor, session.workspaceId)
          .orderBy('invitation.created_at', 'desc')
          .orderBy('invitation.email', 'asc')
          .execute(),
      session.actorUserId,
    )

    return rows.map(mapWorkspaceInvitationRecord)
  }

  async createWorkspaceInvitation(
    session: SessionSnapshot,
    input: WorkspaceInvitationCreateInput,
    authContext: AuthenticatedRequestContext | null = null,
  ): Promise<WorkspaceInvitationRecord> {
    return withWriteTransaction(
      this.db,
      authContext,
      async (trx) => {
        const normalizedEmail = normalizeEmail(input.email)
        const existingMember = await findWorkspaceUserByEmail(
          trx,
          session.workspaceId,
          normalizedEmail,
        )

        if (existingMember) {
          throw new HttpError(
            409,
            'workspace_user_already_exists',
            'The user is already a participant in this workspace.',
          )
        }

        const invitation = await trx
          .insertInto('app.workspace_invitations')
          .values({
            email: normalizedEmail,
            group_role: input.groupRole,
            id: generateUuidV7(),
            invited_by: session.actorUserId,
            workspace_id: session.workspaceId,
          })
          .onConflict((conflict) =>
            conflict.columns(['workspace_id', 'email']).doUpdateSet({
              accepted_at: null,
              accepted_by: null,
              deleted_at: null,
              declined_at: null,
              declined_by: null,
              group_role: input.groupRole,
              invited_by: session.actorUserId,
            }),
          )
          .returning([
            'email',
            'declined_at as declinedAt',
            'group_role as groupRole',
            'id',
            'created_at as invitedAt',
            'updated_at as updatedAt',
          ])
          .executeTakeFirstOrThrow()

        return mapWorkspaceInvitationRecord(invitation)
      },
      session.actorUserId,
    )
  }

  async updateWorkspaceUserGroupRole(
    session: SessionSnapshot,
    membershipId: string,
    groupRole: WorkspaceUserGroupRole,
    authContext: AuthenticatedRequestContext | null = null,
  ): Promise<WorkspaceUserRecord> {
    return withWriteTransaction(
      this.db,
      authContext,
      async (trx) => {
        const existingMember = await findWorkspaceUserByMembershipId(
          trx,
          session.workspaceId,
          membershipId,
        )

        if (!existingMember) {
          throw new HttpError(
            404,
            'workspace_user_not_found',
            'Workspace participant was not found.',
          )
        }

        if (existingMember.isOwner) {
          throw new HttpError(
            400,
            'workspace_owner_group_role_immutable',
            'The workspace owner access is managed separately.',
          )
        }

        if (existingMember.userId === session.actorUserId) {
          throw new HttpError(
            400,
            'workspace_self_group_role_change_forbidden',
            'Change your own group role through a dedicated ownership flow.',
          )
        }

        await trx
          .updateTable('app.workspace_members')
          .set({ group_role: groupRole })
          .where('id', '=', membershipId)
          .where('workspace_id', '=', session.workspaceId)
          .where('deleted_at', 'is', null)
          .executeTakeFirst()

        const updatedMember = await findWorkspaceUserByMembershipId(
          trx,
          session.workspaceId,
          membershipId,
        )

        if (!updatedMember) {
          throw new Error('Failed to resolve updated workspace participant.')
        }

        return mapWorkspaceUserRecord(updatedMember)
      },
      session.actorUserId,
    )
  }

  async removeWorkspaceUser(
    session: SessionSnapshot,
    membershipId: string,
    authContext: AuthenticatedRequestContext | null = null,
  ): Promise<void> {
    await withWriteTransaction(
      this.db,
      authContext,
      async (trx) => {
        const existingMember = await findWorkspaceUserByMembershipId(
          trx,
          session.workspaceId,
          membershipId,
        )

        if (!existingMember) {
          throw new HttpError(
            404,
            'workspace_user_not_found',
            'Workspace participant was not found.',
          )
        }

        if (existingMember.isOwner) {
          throw new HttpError(
            400,
            'workspace_owner_removal_forbidden',
            'The workspace owner cannot be removed.',
          )
        }

        if (existingMember.userId === session.actorUserId) {
          throw new HttpError(
            400,
            'workspace_self_removal_forbidden',
            'Remove your own membership through a dedicated leave flow.',
          )
        }

        await trx
          .updateTable('app.workspace_members')
          .set({ deleted_at: new Date() })
          .where('id', '=', membershipId)
          .where('workspace_id', '=', session.workspaceId)
          .where('deleted_at', 'is', null)
          .executeTakeFirst()
      },
      session.actorUserId,
    )
  }

  async revokeWorkspaceInvitation(
    session: SessionSnapshot,
    invitationId: string,
    authContext: AuthenticatedRequestContext | null = null,
  ): Promise<void> {
    await withWriteTransaction(
      this.db,
      authContext,
      async (trx) => {
        const existingInvitation = await findWorkspaceInvitationById(
          trx,
          session.workspaceId,
          invitationId,
        )

        if (!existingInvitation) {
          throw new HttpError(
            404,
            'workspace_invitation_not_found',
            'Workspace invitation was not found.',
          )
        }

        await trx
          .updateTable('app.workspace_invitations')
          .set({ deleted_at: new Date() })
          .where('id', '=', invitationId)
          .where('workspace_id', '=', session.workspaceId)
          .where('accepted_at', 'is', null)
          .where('deleted_at', 'is', null)
          .executeTakeFirst()
      },
      session.actorUserId,
    )
  }

  async listReceivedWorkspaceInvitations(
    session: SessionSnapshot,
    authContext: AuthenticatedRequestContext | null = null,
  ): Promise<ReceivedWorkspaceInvitationRecord[]> {
    const rows = await withOptionalRls(
      this.db,
      authContext,
      (executor) =>
        createReceivedWorkspaceInvitationQuery(executor, session.actor.email)
          .orderBy('invitation.created_at', 'desc')
          .orderBy('workspace.name', 'asc')
          .execute(),
      session.actorUserId,
    )

    return rows.map(mapReceivedWorkspaceInvitationRecord)
  }

  async acceptWorkspaceInvitation(
    session: SessionSnapshot,
    invitationId: string,
    authContext: AuthenticatedRequestContext | null = null,
  ): Promise<void> {
    await withWriteTransaction(
      this.db,
      authContext,
      async (trx) => {
        const invitation = await findReceivedWorkspaceInvitationById(
          trx,
          session.actor.email,
          invitationId,
        )

        if (!invitation) {
          throw new HttpError(
            404,
            'workspace_invitation_not_found',
            'Workspace invitation was not found.',
          )
        }

        const existingMember = await findWorkspaceMemberByUserId(
          trx,
          invitation.workspaceId,
          session.actorUserId,
        )

        if (!existingMember) {
          await trx
            .insertInto('app.workspace_members')
            .values({
              group_role: invitation.groupRole,
              id: generateUuidV7(),
              invited_by: invitation.invitedBy,
              role: 'user',
              user_id: session.actorUserId,
              workspace_id: invitation.workspaceId,
            })
            .execute()
        } else if (existingMember.deletedAt) {
          await trx
            .updateTable('app.workspace_members')
            .set({
              deleted_at: null,
              group_role: invitation.groupRole,
              invited_by: invitation.invitedBy,
              role: existingMember.role === 'owner' ? 'owner' : 'user',
            })
            .where('id', '=', existingMember.id)
            .executeTakeFirst()
        }

        if (authContext) {
          const result = await sql<{ accepted: boolean }>`
            select app.accept_workspace_invitation(
              ${invitationId}::uuid
            ) as accepted
          `.execute(trx)

          if (!result.rows[0]?.accepted) {
            throw new HttpError(
              404,
              'workspace_invitation_not_found',
              'Workspace invitation was not found.',
            )
          }
        } else {
          await trx
            .updateTable('app.workspace_invitations')
            .set({
              accepted_at: new Date(),
              accepted_by: session.actorUserId,
            })
            .where('id', '=', invitationId)
            .where('accepted_at', 'is', null)
            .where('declined_at', 'is', null)
            .where('deleted_at', 'is', null)
            .executeTakeFirst()
        }
      },
      session.actorUserId,
    )
  }

  async declineWorkspaceInvitation(
    session: SessionSnapshot,
    invitationId: string,
    authContext: AuthenticatedRequestContext | null = null,
  ): Promise<void> {
    const declinedInvitation = await withWriteTransaction(
      this.db,
      authContext,
      async (trx) => {
        if (authContext) {
          const result = await sql<{ declined: boolean }>`
            select app.decline_workspace_invitation(
              ${invitationId}::uuid
            ) as declined
          `.execute(trx)

          return result.rows[0]?.declined ? { id: invitationId } : undefined
        }

        return trx
          .updateTable('app.workspace_invitations')
          .set({
            declined_at: new Date(),
            declined_by: session.actorUserId,
          })
          .where('id', '=', invitationId)
          .where('email', '=', session.actor.email)
          .where('accepted_at', 'is', null)
          .where('declined_at', 'is', null)
          .where('deleted_at', 'is', null)
          .returning('id')
          .executeTakeFirst()
      },
      session.actorUserId,
    )

    if (!declinedInvitation) {
      throw new HttpError(
        404,
        'workspace_invitation_not_found',
        'Workspace invitation was not found.',
      )
    }
  }

  async listAdminUsers(
    session: SessionSnapshot,
    authContext: AuthenticatedRequestContext | null = null,
  ): Promise<AdminUserRecord[]> {
    const rows = await withOptionalRls(
      this.db,
      authContext ??
        (session.appRole === 'owner'
          ? createInternalAuthenticatedContext(session)
          : null),
      (executor) =>
        createAdminUserQuery(executor)
          .orderBy(
            sql<number>`case when actor.app_role = 'owner' then 0 else 1 end`,
          )
          .orderBy('actor.display_name', 'asc')
          .orderBy('actor.email', 'asc')
          .execute(),
      session.actorUserId,
    )

    return rows.map(mapAdminUserRecord)
  }

  async updateAdminUserRole(
    session: SessionSnapshot,
    authContext: AuthenticatedRequestContext | null,
    userId: string,
    role: AssignableAppRole,
  ): Promise<AdminUserRecord> {
    return withWriteTransaction(
      this.db,
      authContext,
      async (trx) => {
        const currentUser = await createAdminUserQuery(trx)
          .where('actor.id', '=', userId)
          .executeTakeFirst()

        if (!currentUser) {
          throw new HttpError(
            404,
            'admin_user_not_found',
            'Application user was not found.',
          )
        }

        if (currentUser.appRole === 'owner') {
          throw new HttpError(
            400,
            'owner_role_immutable',
            'The global owner role cannot be changed.',
          )
        }

        if (authContext) {
          const updateResult = await sql<{ updated: boolean }>`
            select app.set_user_app_role(
              ${userId}::uuid,
              ${role}::app.app_role
            ) as updated
          `.execute(trx)

          if (!updateResult.rows[0]?.updated) {
            throw new HttpError(
              403,
              'admin_user_role_update_forbidden',
              'Only the global owner can update application roles.',
            )
          }
        } else {
          await trx
            .updateTable('app.users')
            .set({ app_role: role })
            .where('id', '=', userId)
            .where('deleted_at', 'is', null)
            .executeTakeFirst()
        }

        const updatedUser = await createAdminUserQuery(trx)
          .where('actor.id', '=', userId)
          .executeTakeFirst()

        if (!updatedUser) {
          throw new Error('Failed to resolve updated application user.')
        }

        return mapAdminUserRecord(updatedUser)
      },
      session.actorUserId,
    )
  }

  async updateWorkspaceSettings(
    session: SessionSnapshot,
    authContext: AuthenticatedRequestContext | null,
    input: WorkspaceSettingsUpdateInput,
  ): Promise<WorkspaceSettings> {
    const updatedWorkspace = await withWriteTransaction(
      this.db,
      authContext,
      (trx) =>
        trx
          .updateTable('app.workspaces')
          .set({
            ...(input.defaultTimeZone !== undefined
              ? { default_time_zone: input.defaultTimeZone }
              : {}),
            task_completion_confetti_enabled:
              input.taskCompletionConfettiEnabled,
          })
          .where('id', '=', session.workspaceId)
          .where('deleted_at', 'is', null)
          .returning([
            'default_time_zone as defaultTimeZone',
            'task_completion_confetti_enabled as taskCompletionConfettiEnabled',
          ])
          .executeTakeFirst(),
    )

    if (!updatedWorkspace) {
      throw new HttpError(
        404,
        'workspace_not_found',
        'Workspace was not found.',
      )
    }

    return {
      defaultTimeZone: updatedWorkspace.defaultTimeZone,
      taskCompletionConfettiEnabled:
        updatedWorkspace.taskCompletionConfettiEnabled,
    }
  }

  async updateUserPreferences(
    session: SessionSnapshot,
    authContext: AuthenticatedRequestContext | null,
    input: UserPreferencesUpdateInput,
  ) {
    const update = {
      ...(input.calendarViewMode
        ? { calendar_view_mode: input.calendarViewMode }
        : {}),
      ...(input.defaultTimeZone !== undefined
        ? { default_time_zone: input.defaultTimeZone }
        : {}),
      ...(input.energyMode ? { energy_mode: input.energyMode } : {}),
      ...(input.lastSeenTimeZone !== undefined
        ? { last_seen_time_zone: input.lastSeenTimeZone }
        : {}),
      ...(input.sharedTaskAssignedNotificationsEnabled !== undefined
        ? {
            shared_task_assigned_notifications_enabled:
              input.sharedTaskAssignedNotificationsEnabled,
          }
        : {}),
      ...(input.sharedTaskCreatedNotificationsEnabled !== undefined
        ? {
            shared_task_created_notifications_enabled:
              input.sharedTaskCreatedNotificationsEnabled,
          }
        : {}),
      ...(input.sharedTaskReadyForReviewNotificationsEnabled !== undefined
        ? {
            shared_task_ready_for_review_notifications_enabled:
              input.sharedTaskReadyForReviewNotificationsEnabled,
          }
        : {}),
      ...(input.timeZoneMode ? { time_zone_mode: input.timeZoneMode } : {}),
    }
    const returningColumns = [
      'calendar_view_mode as calendarViewMode',
      'default_time_zone as defaultTimeZone',
      'energy_mode as energyMode',
      'last_seen_time_zone as lastSeenTimeZone',
      'shared_task_assigned_notifications_enabled as sharedTaskAssignedNotificationsEnabled',
      'shared_task_created_notifications_enabled as sharedTaskCreatedNotificationsEnabled',
      'shared_task_ready_for_review_notifications_enabled as sharedTaskReadyForReviewNotificationsEnabled',
      'time_zone_mode as timeZoneMode',
    ] as const

    if (authContext) {
      const preferences = await withWriteTransaction(
        this.db,
        authContext,
        (trx) =>
          trx
            .updateTable('app.users')
            .set(update)
            .where('id', '=', session.actorUserId)
            .where('deleted_at', 'is', null)
            .returning(returningColumns)
            .executeTakeFirst(),
        session.actorUserId,
      )

      if (!preferences) {
        throw new HttpError(
          404,
          'user_preferences_not_found',
          'User was not found.',
        )
      }

      return preferences
    }

    const updatedPreferences = await this.db
      .updateTable('app.users')
      .set(update)
      .where('id', '=', session.actorUserId)
      .where('deleted_at', 'is', null)
      .returning(returningColumns)
      .executeTakeFirst()

    if (!updatedPreferences) {
      throw new HttpError(
        404,
        'user_preferences_not_found',
        'User was not found.',
      )
    }

    return {
      calendarViewMode: updatedPreferences.calendarViewMode,
      defaultTimeZone: updatedPreferences.defaultTimeZone,
      energyMode: updatedPreferences.energyMode,
      lastSeenTimeZone: updatedPreferences.lastSeenTimeZone,
      sharedTaskAssignedNotificationsEnabled:
        updatedPreferences.sharedTaskAssignedNotificationsEnabled,
      sharedTaskCreatedNotificationsEnabled:
        updatedPreferences.sharedTaskCreatedNotificationsEnabled,
      sharedTaskReadyForReviewNotificationsEnabled:
        updatedPreferences.sharedTaskReadyForReviewNotificationsEnabled,
      timeZoneMode: updatedPreferences.timeZoneMode,
    }
  }

  async updateUserProfile(
    session: SessionSnapshot,
    input: UpdateUserProfileInput & {
      avatarUrl: string | null
    },
    authContext: AuthenticatedRequestContext | null = null,
  ): Promise<UserProfile> {
    const updatedProfile = await withWriteTransaction(
      this.db,
      authContext,
      (trx) =>
        trx
          .updateTable('app.users')
          .set({
            avatar_url: input.avatarUrl,
            display_name:
              input.displayName?.trim() ?? session.actor.displayName,
          })
          .where('id', '=', session.actorUserId)
          .where('deleted_at', 'is', null)
          .returning([
            'avatar_url as avatarUrl',
            'display_name as displayName',
            'email',
            'id',
            'updated_at as updatedAt',
          ])
          .executeTakeFirst(),
      session.actorUserId,
    )

    if (!updatedProfile) {
      throw new HttpError(404, 'user_profile_not_found', 'User was not found.')
    }

    return mapUserProfileRecord(updatedProfile)
  }

  private async loadSessionWorkspacesWithRetry(
    actorUserId: string,
  ): Promise<WorkspaceMembershipRow[]> {
    try {
      return await listSessionWorkspaces(this.db, actorUserId)
    } catch (error) {
      if (!isTransientDatabaseError(error)) {
        throw error
      }

      return listSessionWorkspaces(this.db, actorUserId)
    }
  }

  private async resolveDefaultSession(
    executor: DatabaseExecutor,
    context: SessionContext,
    authenticatedActor: AppActorRow | null,
  ): Promise<SessionRow> {
    const actorUserId = authenticatedActor?.id ?? context.actorUserId
    const session = actorUserId
      ? await findSessionByActorId(executor, actorUserId)
      : await createSessionQuery(executor).executeTakeFirst()

    if (!session) {
      throw new HttpError(
        404,
        'session_not_found',
        'No workspace membership is available for the current environment.',
      )
    }

    return session
  }

  private async resolveExplicitSession(
    executor: DatabaseExecutor,
    context: SessionContext,
    authenticatedActor: AppActorRow | null,
  ): Promise<SessionRow> {
    const workspaceId = context.workspaceId ?? ''
    const actorUserId = authenticatedActor?.id ?? context.actorUserId
    const session = actorUserId
      ? await findSessionByActorId(executor, actorUserId, workspaceId)
      : undefined

    if (!session) {
      throw new HttpError(
        context.auth ? 403 : 404,
        context.auth ? 'workspace_access_denied' : 'session_not_found',
        context.auth
          ? 'The current user is not allowed to access the requested workspace.'
          : 'The requested actor and workspace pair is not available.',
      )
    }

    return session
  }

  private async ensureAuthenticatedActorWorkspace(
    executor: DatabaseExecutor,
    authContext: AuthenticatedRequestContext,
    requestedWorkspaceId?: string,
  ): Promise<AppActorRow> {
    const actor = await this.ensureAuthenticatedActor(
      executor,
      authContext,
      requestedWorkspaceId,
    )
    const existingSession = await findSessionByActorId(executor, actor.id)

    if (!existingSession && !requestedWorkspaceId) {
      await this.provisionPersonalWorkspace(executor, actor, 'owner')
    }

    return actor
  }

  private async ensureAuthenticatedActor(
    executor: DatabaseExecutor,
    authContext: AuthenticatedRequestContext,
    requestedWorkspaceId?: string,
  ): Promise<AppActorRow> {
    const authActor = await findActorById(executor, authContext.claims.sub)
    const authEmail = this.resolveOptionalAuthEmail(authContext)
    const emailActor = authEmail
      ? await findActorByEmail(executor, authEmail)
      : null

    if (authActor && emailActor && emailActor.id !== authActor.id) {
      const preferredActor = await this.selectPreferredAuthenticatedActor(
        executor,
        authActor,
        emailActor,
        requestedWorkspaceId,
      )

      return this.syncAuthenticatedActorProfile(
        executor,
        preferredActor,
        authContext,
      )
    }

    if (authActor) {
      return this.syncAuthenticatedActorProfile(
        executor,
        authActor,
        authContext,
      )
    }

    if (emailActor) {
      return this.syncAuthenticatedActorProfile(
        executor,
        emailActor,
        authContext,
      )
    }

    return this.createAuthenticatedActor(executor, authContext)
  }

  private async selectPreferredAuthenticatedActor(
    executor: DatabaseExecutor,
    authActor: AppActorRow,
    emailActor: AppActorRow,
    requestedWorkspaceId?: string,
  ): Promise<AppActorRow> {
    if (requestedWorkspaceId) {
      const authOwnsRequestedWorkspace = await this.hasWorkspaceAccess(
        executor,
        authActor.id,
        requestedWorkspaceId,
      )
      const emailOwnsRequestedWorkspace = await this.hasWorkspaceAccess(
        executor,
        emailActor.id,
        requestedWorkspaceId,
      )

      if (authOwnsRequestedWorkspace !== emailOwnsRequestedWorkspace) {
        return authOwnsRequestedWorkspace ? authActor : emailActor
      }
    }

    const authHasAnyWorkspace = await this.hasAnyWorkspaceAccess(
      executor,
      authActor.id,
    )
    const emailHasAnyWorkspace = await this.hasAnyWorkspaceAccess(
      executor,
      emailActor.id,
    )

    if (authHasAnyWorkspace !== emailHasAnyWorkspace) {
      return authHasAnyWorkspace ? authActor : emailActor
    }

    return authActor
  }

  private async hasWorkspaceAccess(
    executor: DatabaseExecutor,
    actorUserId: string,
    workspaceId: string,
  ): Promise<boolean> {
    return Boolean(
      await findSessionByActorId(executor, actorUserId, workspaceId),
    )
  }

  private async hasAnyWorkspaceAccess(
    executor: DatabaseExecutor,
    actorUserId: string,
  ): Promise<boolean> {
    return Boolean(await findSessionByActorId(executor, actorUserId))
  }

  private async syncAuthenticatedActorProfile(
    executor: DatabaseExecutor,
    actor: AppActorRow,
    authContext: AuthenticatedRequestContext,
  ): Promise<AppActorRow> {
    const desiredEmail = this.resolveOptionalAuthEmail(authContext)

    if (!desiredEmail || actor.email === desiredEmail) {
      return {
        ...actor,
        email: actor.email,
      }
    }

    await executor
      .updateTable('app.users')
      .set({
        email: desiredEmail,
      })
      .where('id', '=', actor.id)
      .execute()

    return {
      ...actor,
      email: desiredEmail,
    }
  }

  private createAuthenticatedActor(
    executor: DatabaseExecutor,
    authContext: AuthenticatedRequestContext,
  ): Promise<AppActorRow> {
    return this.resolveInitialAppRole(executor).then((appRole) =>
      this.createActorRecord(executor, {
        appRole,
        avatarUrl: null,
        calendarViewMode: 'week',
        defaultTimeZone: null,
        energyMode: 'normal',
        lastSeenTimeZone: null,
        sharedTaskAssignedNotificationsEnabled: true,
        sharedTaskCreatedNotificationsEnabled: true,
        sharedTaskReadyForReviewNotificationsEnabled: true,
        timeZoneMode: 'device',
        displayName: this.resolveAuthDisplayName(authContext),
        email: this.resolveAuthEmail(authContext),
        id: authContext.claims.sub,
        locale: 'en-US',
        timezone: 'UTC',
      }),
    )
  }

  private async resolveInitialAppRole(
    executor: DatabaseExecutor,
  ): Promise<AppRole> {
    const ownerCount = await executor
      .selectFrom('app.users')
      .select(({ fn }) => fn.countAll<number>().as('total'))
      .where('app_role', '=', 'owner')
      .where('deleted_at', 'is', null)
      .executeTakeFirst()

    return Number(ownerCount?.total ?? 0) > 0 ? 'user' : 'owner'
  }

  private async createActorRecord(
    executor: DatabaseExecutor,
    actor: AppActorRow,
  ): Promise<AppActorRow> {
    try {
      return await this.insertActorRecord(executor, actor)
    } catch (error) {
      if (actor.appRole === 'owner' && isUniqueConstraintError(error)) {
        return this.insertActorRecord(executor, {
          ...actor,
          appRole: 'user',
        })
      }

      throw error
    }
  }

  private async insertActorRecord(
    executor: DatabaseExecutor,
    actor: AppActorRow,
  ): Promise<AppActorRow> {
    const insertedActor = await executor
      .insertInto('app.users')
      .values({
        app_role: actor.appRole,
        avatar_url: actor.avatarUrl,
        calendar_view_mode: actor.calendarViewMode,
        default_time_zone: actor.defaultTimeZone,
        energy_mode: actor.energyMode,
        last_seen_time_zone: actor.lastSeenTimeZone,
        shared_task_assigned_notifications_enabled:
          actor.sharedTaskAssignedNotificationsEnabled,
        shared_task_created_notifications_enabled:
          actor.sharedTaskCreatedNotificationsEnabled,
        shared_task_ready_for_review_notifications_enabled:
          actor.sharedTaskReadyForReviewNotificationsEnabled,
        time_zone_mode: actor.timeZoneMode,
        display_name: actor.displayName,
        email: actor.email,
        id: actor.id,
        locale: actor.locale,
        timezone: actor.timezone,
      })
      .onConflict((conflict) => conflict.column('id').doNothing())
      .returning([
        'app_role as appRole',
        'avatar_url as avatarUrl',
        'calendar_view_mode as calendarViewMode',
        'default_time_zone as defaultTimeZone',
        'energy_mode as energyMode',
        'last_seen_time_zone as lastSeenTimeZone',
        'shared_task_assigned_notifications_enabled as sharedTaskAssignedNotificationsEnabled',
        'shared_task_created_notifications_enabled as sharedTaskCreatedNotificationsEnabled',
        'shared_task_ready_for_review_notifications_enabled as sharedTaskReadyForReviewNotificationsEnabled',
        'time_zone_mode as timeZoneMode',
        'display_name as displayName',
        'email',
        'id',
        'locale',
        'timezone',
      ])
      .executeTakeFirst()

    if (insertedActor) {
      return insertedActor
    }

    const existingActor = await findActorById(executor, actor.id)

    if (!existingActor) {
      throw new Error(
        `Failed to resolve actor "${actor.id}" after provisioning.`,
      )
    }

    return existingActor
  }

  private async provisionPersonalWorkspace(
    executor: DatabaseExecutor,
    actor: Pick<AppActorRow, 'displayName' | 'id'>,
    role: WorkspaceRole,
  ): Promise<void> {
    const workspaceSlug = this.createPersonalWorkspaceSlug(actor.id)
    const provisionResult = await sql<{ workspace_id: string }>`
      select provisioned_workspace_id as workspace_id
      from app.session_provision_personal_workspace(
        ${actor.id}::uuid,
        ${generateUuidV7()}::uuid,
        ${generateUuidV7()}::uuid,
        ${this.createPersonalWorkspaceName(actor.displayName)},
        ${workspaceSlug},
        ${role}::app.workspace_role
      )
    `.execute(executor)

    if (!provisionResult.rows[0]?.workspace_id) {
      throw new Error('Failed to provision a personal workspace.')
    }
  }

  private mapSessionSnapshot(
    context: SessionContext,
    session: SessionRow,
    workspaces: SessionWorkspaceMembership[],
  ): SessionSnapshot {
    return {
      actor: {
        avatarUrl: session.actorAvatarUrl,
        displayName: session.actorDisplayName,
        email: session.actorEmail,
        id: session.actorId,
      },
      actorUserId: session.actorId,
      appRole: session.appRole,
      groupRole: session.groupRole,
      role: session.role,
      source: context.auth
        ? 'access_token'
        : context.actorUserId && context.workspaceId
          ? 'headers'
          : 'default',
      userPreferences: {
        calendarViewMode: session.calendarViewMode,
        defaultTimeZone: session.defaultTimeZone,
        energyMode: session.energyMode,
        lastSeenTimeZone: session.lastSeenTimeZone,
        sharedTaskAssignedNotificationsEnabled:
          session.sharedTaskAssignedNotificationsEnabled,
        sharedTaskCreatedNotificationsEnabled:
          session.sharedTaskCreatedNotificationsEnabled,
        sharedTaskReadyForReviewNotificationsEnabled:
          session.sharedTaskReadyForReviewNotificationsEnabled,
        timeZoneMode: session.timeZoneMode,
      },
      workspace: {
        id: session.workspaceId,
        kind: session.workspaceKind,
        name: session.workspaceName,
        slug: session.workspaceSlug,
      },
      workspaceId: session.workspaceId,
      workspaceSettings: {
        defaultTimeZone: session.workspaceDefaultTimeZone,
        taskCompletionConfettiEnabled: session.taskCompletionConfettiEnabled,
      },
      workspaces,
    }
  }

  private resolveAuthEmail(authContext: AuthenticatedRequestContext): string {
    const email = this.resolveOptionalAuthEmail(authContext)

    if (email) {
      return email
    }

    return `${authContext.claims.sub}@users.planner.local`
  }

  private resolveOptionalAuthEmail(
    authContext: AuthenticatedRequestContext,
  ): string | null {
    const payloadEmail = this.getStringClaim(
      authContext.claims.payload,
      'email',
    )
    const email = authContext.claims.email ?? payloadEmail

    return email ? email.toLowerCase() : null
  }

  private resolveAuthProvidedDisplayName(
    authContext: AuthenticatedRequestContext,
  ): string | null {
    const userMetadata = this.getRecordClaim(
      authContext.claims.payload,
      'user_metadata',
    )

    return (
      (userMetadata ? this.getStringClaim(userMetadata, 'full_name') : null) ??
      (userMetadata ? this.getStringClaim(userMetadata, 'name') : null) ??
      (userMetadata
        ? this.getStringClaim(userMetadata, 'display_name')
        : null) ??
      this.getStringClaim(authContext.claims.payload, 'full_name') ??
      this.getStringClaim(authContext.claims.payload, 'name') ??
      this.getStringClaim(authContext.claims.payload, 'display_name')
    )
  }

  private resolveAuthDisplayName(
    authContext: AuthenticatedRequestContext,
  ): string {
    const displayName = this.resolveAuthProvidedDisplayName(authContext)

    if (displayName) {
      return displayName
    }

    const email = this.resolveAuthEmail(authContext)
    const emailLocalPart = email.split('@')[0]?.trim()

    if (emailLocalPart) {
      return emailLocalPart
    }

    return 'Planner User'
  }

  private createPersonalWorkspaceName(displayName: string): string {
    return `${displayName}'s Workspace`
  }

  private createPersonalWorkspaceSlug(actorUserId: string): string {
    return `personal-${actorUserId.replaceAll('-', '')}`
  }

  private createSharedWorkspaceSlug(
    actorUserId: string,
    workspaceId: string,
  ): string {
    const actorPart = actorUserId.replaceAll('-', '').slice(0, 8)
    const workspacePart = workspaceId.replaceAll('-', '').slice(-8)

    return `shared-${actorPart}-${workspacePart}`
  }

  private getRecordClaim(
    payload: Record<string, unknown>,
    key: string,
  ): Record<string, unknown> | null {
    const value = payload[key]

    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return null
    }

    return value as Record<string, unknown>
  }

  private getStringClaim(
    payload: Record<string, unknown>,
    key: string,
  ): string | null {
    const value = payload[key]

    if (typeof value !== 'string') {
      return null
    }

    const normalizedValue = value.trim()

    return normalizedValue.length > 0 ? normalizedValue : null
  }
}

function createInternalAuthenticatedContext(
  session: SessionSnapshot,
): AuthenticatedRequestContext {
  return {
    accessToken: 'internal-session-repository',
    claims: {
      email: session.actor.email,
      payload: {
        email: session.actor.email,
      },
      role: 'authenticated',
      sub: session.actorUserId,
    },
  }
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase()
}

function isUniqueConstraintError(error: unknown): boolean {
  return getErrorCode(error) === '23505'
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined
  }

  const code = error.code

  return typeof code === 'string' ? code : undefined
}
