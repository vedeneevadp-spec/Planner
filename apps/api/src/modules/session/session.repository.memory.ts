import {
  addDateDays,
  addDateMonthsClamped,
  type AdminUserRecord,
  type AssignableAppRole,
  type CalendarViewMode,
  type CreateSharedWorkspaceInput,
  type EnergyMode,
  generateUuidV7,
  getCurrentInstantMs,
  getDateKeyInTimeZone,
  type ReceivedWorkspaceInvitationRecord,
  toIsoUtc,
  type UpdateSharedWorkspaceInput,
  type UpdateUserProfileInput,
  type UserProfile,
  type WorkspaceGroupRole,
  type WorkspaceKind,
  type WorkspaceRole,
} from '@planner/contracts'

import { HttpError } from '../../bootstrap/http-error.js'
import type { AuthenticatedRequestContext } from '../../bootstrap/request-auth.js'
import { MemoryFeedbackRepository } from '../feedback/feedback.repository.memory.js'
import {
  checkInactivityBeforeDelete,
  type Inactivity,
  inactivityChanged,
  type InactivityNotice,
  type InactivityRepository,
  keepThrough,
} from './account-inactivity.js'
import type {
  SessionContext,
  SessionSnapshot,
  SessionWorkspaceMembership,
  WorkspaceInvitationCreateInput,
  WorkspaceInvitationRecord,
  WorkspaceUserGroupRole,
  WorkspaceUserRecord,
} from './session.model.js'
import type { SessionRepository } from './session.repository.js'

interface MemoryWorkspace {
  createdAt: string
  defaultTimeZone: string | null
  id: string
  kind: WorkspaceKind
  name: string
  ownerUserId: string
  slug: string
  taskCompletionConfettiEnabled: boolean
}

interface MemoryMembership {
  deletedAt: string | null
  groupRole: WorkspaceGroupRole | null
  id: string
  invitedBy: string | null
  joinedAt: string
  role: WorkspaceRole
  updatedAt: string
  userId: string
  workspaceId: string
}

interface MemoryInvitation {
  acceptedAt: string | null
  acceptedBy: string | null
  deletedAt: string | null
  declinedAt: string | null
  declinedBy: string | null
  email: string
  groupRole: WorkspaceGroupRole
  id: string
  invitedAt: string
  invitedBy: string | null
  updatedAt: string
  workspaceId: string
}

interface MemoryUser extends AdminUserRecord {
  avatarUrl: string | null
  calendarViewMode: CalendarViewMode
  defaultTimeZone: string | null
  energyMode: EnergyMode
  lastSeenTimeZone: string | null
  sharedTaskAssignedNotificationsEnabled: boolean
  sharedTaskCreatedNotificationsEnabled: boolean
  sharedTaskReadyForReviewNotificationsEnabled: boolean
  timeZoneMode: 'device' | 'manual' | 'workspace'
}

const DEFAULT_ACTOR_ID = '11111111-1111-4111-8111-111111111111'
const DEFAULT_WORKSPACE_ID = '22222222-2222-4222-8222-222222222222'

const DEFAULT_MEMORY_WORKSPACE: MemoryWorkspace = {
  createdAt: new Date(0).toISOString(),
  defaultTimeZone: null,
  id: DEFAULT_WORKSPACE_ID,
  kind: 'personal',
  name: 'Personal Workspace',
  ownerUserId: DEFAULT_ACTOR_ID,
  slug: 'personal',
  taskCompletionConfettiEnabled: true,
}

export class MemorySessionRepository
  implements SessionRepository, InactivityRepository
{
  readonly feedback = new MemoryFeedbackRepository()
  private readonly createdOn = new Map<string, string>()
  private readonly attempts = new Map<
    string,
    { id: string | null; retryAt: number }
  >()

  constructor(private readonly now = getCurrentInstantMs) {
    for (const user of this.users) this.createdOn.set(user.id, this.today())
  }

  private today() {
    return getDateKeyInTimeZone(toIsoUtc(this.now()), 'Europe/Moscow')
  }

  private users: MemoryUser[] = [
    {
      appRole: 'owner',
      avatarUrl: null,
      calendarViewMode: 'week',
      defaultTimeZone: null,
      energyMode: 'normal',
      lastSeenTimeZone: null,
      sharedTaskAssignedNotificationsEnabled: true,
      sharedTaskCreatedNotificationsEnabled: true,
      sharedTaskReadyForReviewNotificationsEnabled: true,
      timeZoneMode: 'device',
      displayName: 'Tikondra',
      email: 'dev@planner.local',
      id: DEFAULT_ACTOR_ID,
      lastSeenAt: null,
      taskCount: 0,
      updatedAt: new Date(0).toISOString(),
    },
    {
      appRole: 'user',
      avatarUrl: null,
      calendarViewMode: 'week',
      defaultTimeZone: null,
      energyMode: 'normal',
      lastSeenTimeZone: null,
      sharedTaskAssignedNotificationsEnabled: true,
      sharedTaskCreatedNotificationsEnabled: true,
      sharedTaskReadyForReviewNotificationsEnabled: true,
      timeZoneMode: 'device',
      displayName: 'Planner Reader',
      email: 'reader@planner.local',
      id: '44444444-4444-4444-8444-444444444444',
      lastSeenAt: null,
      taskCount: 0,
      updatedAt: new Date(0).toISOString(),
    },
  ]
  private workspaces: MemoryWorkspace[] = [{ ...DEFAULT_MEMORY_WORKSPACE }]
  private memberships: MemoryMembership[] = [
    {
      deletedAt: null,
      groupRole: null,
      id: generateUuidV7(),
      invitedBy: null,
      joinedAt: new Date(0).toISOString(),
      role: 'owner',
      updatedAt: new Date(0).toISOString(),
      userId: DEFAULT_ACTOR_ID,
      workspaceId: DEFAULT_WORKSPACE_ID,
    },
  ]
  private invitations: MemoryInvitation[] = []

  resolve(context: SessionContext): Promise<SessionSnapshot> {
    if (context.auth) {
      const actor = this.resolveAuthenticatedActor(
        context.auth.claims.sub,
        context.auth.claims.email ??
          `${context.auth.claims.sub}@users.planner.local`,
      )

      actor.lastSeenAt = toIsoUtc(this.now())
      actor.inactivity = null
      this.attempts.delete(actor.id)
      if (!this.hasAnyWorkspaceMembership(actor.id) && !context.workspaceId) {
        this.provisionPersonalWorkspace(actor.id, actor.displayName)
      }

      return Promise.resolve(
        this.buildSnapshot(actor, context.workspaceId, 'access_token', true),
      )
    }

    if (context.actorUserId) {
      const actor = this.resolveLegacyActor(context.actorUserId)

      return Promise.resolve(
        this.buildSnapshot(actor, context.workspaceId, 'headers', false),
      )
    }

    return Promise.resolve(
      this.buildSnapshot(this.getDefaultActor(), undefined, 'default', false),
    )
  }

  deleteUserAccount(
    session: SessionSnapshot,
    _authContext: AuthenticatedRequestContext | null,
    userId: string,
    inactivityId?: string,
  ): Promise<{ avatarUrl: string | null }> {
    const targetUser = this.getUserById(userId)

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

    if (session.actorUserId !== userId && session.appRole !== 'owner') {
      throw new HttpError(
        403,
        'account_deletion_forbidden',
        'The current user is not allowed to delete this account.',
      )
    }

    if (session.actorUserId !== userId) {
      checkInactivityBeforeDelete(
        this.inactivityState(targetUser),
        inactivityId,
      )
    }
    this.createdOn.delete(userId)
    this.attempts.delete(userId)
    const ownedWorkspaceIds = new Set(
      this.workspaces
        .filter((workspace) => workspace.ownerUserId === userId)
        .map((workspace) => workspace.id),
    )

    this.workspaces = this.workspaces.filter(
      (workspace) => !ownedWorkspaceIds.has(workspace.id),
    )
    this.memberships = this.memberships
      .filter(
        (membership) =>
          membership.userId !== userId &&
          !ownedWorkspaceIds.has(membership.workspaceId),
      )
      .map((membership) => ({
        ...membership,
        invitedBy:
          membership.invitedBy === userId ? null : membership.invitedBy,
      }))
    this.invitations = this.invitations
      .filter((invitation) => !ownedWorkspaceIds.has(invitation.workspaceId))
      .map((invitation) => ({
        ...invitation,
        acceptedBy:
          invitation.acceptedBy === userId ? null : invitation.acceptedBy,
        declinedBy:
          invitation.declinedBy === userId ? null : invitation.declinedBy,
        invitedBy:
          invitation.invitedBy === userId ? null : invitation.invitedBy,
      }))
    this.feedback.removeUser(userId)
    this.users = this.users.filter((user) => user.id !== userId)

    return Promise.resolve({ avatarUrl: targetUser.avatarUrl })
  }

  createSharedWorkspace(
    session: SessionSnapshot,
    input: CreateSharedWorkspaceInput,
  ): Promise<SessionWorkspaceMembership> {
    const sharedWorkspaceCount = this.listMembershipsForUser(
      session.actorUserId,
    ).filter(
      (membership) =>
        this.getWorkspaceById(membership.workspaceId)?.kind === 'shared',
    ).length

    if (sharedWorkspaceCount >= 3) {
      throw new HttpError(
        409,
        'shared_workspace_limit_reached',
        'A user can have up to three shared workspaces.',
      )
    }

    const id = generateUuidV7()
    const now = new Date().toISOString()
    const workspace: MemoryWorkspace = {
      createdAt: now,
      defaultTimeZone: null,
      id,
      kind: 'shared',
      name:
        input.name?.trim() || `Shared Workspace ${sharedWorkspaceCount + 1}`,
      ownerUserId: session.actorUserId,
      slug: `shared-${id.replaceAll('-', '').slice(-8)}`,
      taskCompletionConfettiEnabled: true,
    }

    this.workspaces = [...this.workspaces, workspace]
    this.memberships = [
      ...this.memberships,
      {
        deletedAt: null,
        groupRole: 'group_admin',
        id: generateUuidV7(),
        invitedBy: null,
        joinedAt: now,
        role: 'owner',
        updatedAt: now,
        userId: session.actorUserId,
        workspaceId: workspace.id,
      },
    ]

    return Promise.resolve(
      this.toWorkspaceMembership(workspace, 'owner', 'group_admin'),
    )
  }

  updateSharedWorkspace(
    session: SessionSnapshot,
    input: UpdateSharedWorkspaceInput,
  ): Promise<SessionWorkspaceMembership> {
    const workspace = this.requireOwnedSharedWorkspace(session)

    workspace.name = input.name.trim()

    return Promise.resolve(
      this.toWorkspaceMembership(workspace, session.role, session.groupRole),
    )
  }

  deleteSharedWorkspace(session: SessionSnapshot): Promise<void> {
    const workspace = this.requireOwnedSharedWorkspace(session)

    this.workspaces = this.workspaces.filter(
      (candidate) => candidate.id !== workspace.id,
    )
    this.memberships = this.memberships.filter(
      (membership) => membership.workspaceId !== workspace.id,
    )
    this.invitations = this.invitations.filter(
      (invitation) => invitation.workspaceId !== workspace.id,
    )

    return Promise.resolve()
  }

  leaveSharedWorkspace(session: SessionSnapshot): Promise<void> {
    const membership = this.memberships.find(
      (candidate) =>
        candidate.workspaceId === session.workspaceId &&
        candidate.userId === session.actorUserId &&
        candidate.deletedAt === null,
    )

    if (!membership) {
      throw new HttpError(
        404,
        'workspace_user_not_found',
        'Workspace participant was not found.',
      )
    }

    if (membership.role === 'owner') {
      throw new HttpError(
        400,
        'workspace_owner_leave_forbidden',
        'The workspace owner cannot leave their own shared workspace.',
      )
    }

    membership.deletedAt = new Date().toISOString()
    membership.updatedAt = membership.deletedAt

    return Promise.resolve()
  }

  private findSharedMember(workspaceId: string, userId: string) {
    if (this.getWorkspaceById(workspaceId)?.kind !== 'shared') return
    return this.memberships.find(
      (membership) =>
        membership.workspaceId === workspaceId &&
        membership.userId === userId &&
        membership.deletedAt === null,
    )
  }

  getWorkspaceAssigneeName(
    workspaceId: string,
    userId: string,
    actorUserId?: string,
  ) {
    // При чтении без JWT в контексте есть только ID пространства.
    if (actorUserId && !this.findSharedMember(workspaceId, actorUserId)) return
    if (!this.findSharedMember(workspaceId, userId)) return
    return this.getUserById(userId)?.displayName
  }

  listWorkspaceUsers(session: SessionSnapshot): Promise<WorkspaceUserRecord[]> {
    const viewer = this.findSharedMember(
      session.workspaceId,
      session.actorUserId,
    )
    if (!viewer) return Promise.resolve([])

    const canManage =
      viewer.role === 'owner' || viewer.groupRole === 'group_admin'
    const users = this.memberships
      .filter(
        (membership) =>
          membership.workspaceId === session.workspaceId &&
          membership.deletedAt === null,
      )
      .map((membership) => {
        const user = this.requireWorkspaceUserRecord(membership)
        return canManage || user.id === viewer.userId
          ? user
          : { ...user, email: '' }
      })
      .sort(compareWorkspaceUsers)

    return Promise.resolve(users)
  }

  listWorkspaceInvitations(
    session: SessionSnapshot,
  ): Promise<WorkspaceInvitationRecord[]> {
    const invitations = this.invitations
      .filter(
        (invitation) =>
          invitation.workspaceId === session.workspaceId &&
          invitation.deletedAt === null &&
          invitation.acceptedAt === null,
      )
      .map(
        (invitation) =>
          ({
            email: invitation.email,
            groupRole: invitation.groupRole,
            id: invitation.id,
            invitedAt: invitation.invitedAt,
            status: invitation.declinedAt ? 'declined' : 'pending',
            updatedAt: invitation.updatedAt,
          }) satisfies WorkspaceInvitationRecord,
      )
      .sort(
        (left, right) =>
          right.invitedAt.localeCompare(left.invitedAt) ||
          left.email.localeCompare(right.email),
      )

    return Promise.resolve(invitations)
  }

  createWorkspaceInvitation(
    session: SessionSnapshot,
    input: WorkspaceInvitationCreateInput,
  ): Promise<WorkspaceInvitationRecord> {
    const normalizedEmail = normalizeEmail(input.email)
    const activeMembership = this.findActiveMembershipByEmail(
      session.workspaceId,
      normalizedEmail,
    )

    if (activeMembership) {
      throw new HttpError(
        409,
        'workspace_user_already_exists',
        'The user is already a participant in this workspace.',
      )
    }

    const now = new Date().toISOString()
    const existingInvitation = this.invitations.find(
      (invitation) =>
        invitation.workspaceId === session.workspaceId &&
        invitation.email === normalizedEmail,
    )

    if (existingInvitation) {
      existingInvitation.acceptedAt = null
      existingInvitation.acceptedBy = null
      existingInvitation.declinedAt = null
      existingInvitation.declinedBy = null
      existingInvitation.deletedAt = null
      existingInvitation.groupRole = input.groupRole
      existingInvitation.invitedBy = session.actorUserId
      existingInvitation.updatedAt = now

      return Promise.resolve(
        this.toWorkspaceInvitationRecord(existingInvitation),
      )
    }

    const invitation: MemoryInvitation = {
      acceptedAt: null,
      acceptedBy: null,
      deletedAt: null,
      declinedAt: null,
      declinedBy: null,
      email: normalizedEmail,
      groupRole: input.groupRole,
      id: generateUuidV7(),
      invitedAt: now,
      invitedBy: session.actorUserId,
      updatedAt: now,
      workspaceId: session.workspaceId,
    }

    this.invitations = [...this.invitations, invitation]

    return Promise.resolve(this.toWorkspaceInvitationRecord(invitation))
  }

  updateWorkspaceUserGroupRole(
    session: SessionSnapshot,
    membershipId: string,
    groupRole: WorkspaceUserGroupRole,
  ): Promise<WorkspaceUserRecord> {
    const membership = this.memberships.find(
      (candidate) =>
        candidate.id === membershipId &&
        candidate.workspaceId === session.workspaceId &&
        candidate.deletedAt === null,
    )

    if (!membership) {
      throw new HttpError(
        404,
        'workspace_user_not_found',
        'Workspace participant was not found.',
      )
    }

    if (membership.role === 'owner') {
      throw new HttpError(
        400,
        'workspace_owner_group_role_immutable',
        'The workspace owner access is managed separately.',
      )
    }

    if (membership.userId === session.actorUserId) {
      throw new HttpError(
        400,
        'workspace_self_group_role_change_forbidden',
        'Change your own group role through a dedicated ownership flow.',
      )
    }

    membership.groupRole = groupRole
    membership.updatedAt = new Date().toISOString()

    return Promise.resolve(this.requireWorkspaceUserRecord(membership))
  }

  removeWorkspaceUser(
    session: SessionSnapshot,
    membershipId: string,
  ): Promise<void> {
    const membership = this.memberships.find(
      (candidate) =>
        candidate.id === membershipId &&
        candidate.workspaceId === session.workspaceId &&
        candidate.deletedAt === null,
    )

    if (!membership) {
      throw new HttpError(
        404,
        'workspace_user_not_found',
        'Workspace participant was not found.',
      )
    }

    if (membership.role === 'owner') {
      throw new HttpError(
        400,
        'workspace_owner_removal_forbidden',
        'The workspace owner cannot be removed.',
      )
    }

    if (membership.userId === session.actorUserId) {
      throw new HttpError(
        400,
        'workspace_self_removal_forbidden',
        'Remove your own membership through a dedicated leave flow.',
      )
    }

    membership.deletedAt = new Date().toISOString()
    membership.updatedAt = membership.deletedAt

    return Promise.resolve()
  }

  revokeWorkspaceInvitation(
    session: SessionSnapshot,
    invitationId: string,
  ): Promise<void> {
    const invitation = this.invitations.find(
      (candidate) =>
        candidate.id === invitationId &&
        candidate.workspaceId === session.workspaceId &&
        candidate.deletedAt === null &&
        candidate.acceptedAt === null,
    )

    if (!invitation) {
      throw new HttpError(
        404,
        'workspace_invitation_not_found',
        'Workspace invitation was not found.',
      )
    }

    invitation.deletedAt = new Date().toISOString()
    invitation.updatedAt = invitation.deletedAt

    return Promise.resolve()
  }

  listReceivedWorkspaceInvitations(
    session: SessionSnapshot,
  ): Promise<ReceivedWorkspaceInvitationRecord[]> {
    const invitations = this.invitations
      .filter(
        (invitation) =>
          invitation.email === session.actor.email &&
          invitation.deletedAt === null &&
          invitation.acceptedAt === null &&
          invitation.declinedAt === null,
      )
      .flatMap((invitation) => {
        const workspace = this.getWorkspaceById(invitation.workspaceId)

        if (!workspace || workspace.kind !== 'shared') {
          return []
        }

        return [
          {
            groupRole: invitation.groupRole,
            id: invitation.id,
            invitedAt: invitation.invitedAt,
            status: 'pending',
            updatedAt: invitation.updatedAt,
            workspace: {
              id: workspace.id,
              kind: workspace.kind,
              name: workspace.name,
              slug: workspace.slug,
            },
          },
        ] satisfies ReceivedWorkspaceInvitationRecord[]
      })
      .sort(
        (left, right) =>
          right.invitedAt.localeCompare(left.invitedAt) ||
          left.workspace.name.localeCompare(right.workspace.name),
      )

    return Promise.resolve(invitations)
  }

  acceptWorkspaceInvitation(
    session: SessionSnapshot,
    invitationId: string,
  ): Promise<void> {
    const invitation = this.requirePendingReceivedInvitation(
      session,
      invitationId,
    )
    const now = new Date().toISOString()
    const membership = this.memberships.find(
      (candidate) =>
        candidate.workspaceId === invitation.workspaceId &&
        candidate.userId === session.actorUserId,
    )

    if (!membership) {
      this.memberships = [
        ...this.memberships,
        {
          deletedAt: null,
          groupRole: invitation.groupRole,
          id: generateUuidV7(),
          invitedBy: invitation.invitedBy,
          joinedAt: now,
          role: 'user',
          updatedAt: now,
          userId: session.actorUserId,
          workspaceId: invitation.workspaceId,
        },
      ]
    } else if (membership.deletedAt) {
      membership.deletedAt = null
      membership.groupRole = invitation.groupRole
      membership.invitedBy = invitation.invitedBy
      membership.joinedAt = now
      membership.role = membership.role === 'owner' ? 'owner' : 'user'
      membership.updatedAt = now
    }

    invitation.acceptedAt = now
    invitation.acceptedBy = session.actorUserId
    invitation.updatedAt = now

    return Promise.resolve()
  }

  declineWorkspaceInvitation(
    session: SessionSnapshot,
    invitationId: string,
  ): Promise<void> {
    const invitation = this.requirePendingReceivedInvitation(
      session,
      invitationId,
    )
    const now = new Date().toISOString()

    invitation.declinedAt = now
    invitation.declinedBy = session.actorUserId
    invitation.updatedAt = now

    return Promise.resolve()
  }

  listAdminUsers(session: SessionSnapshot) {
    return Promise.resolve(
      this.users.map((user) => this.adminUserRecord(user, session)),
    )
  }

  private adminUserRecord(user: MemoryUser, session: SessionSnapshot) {
    const since =
      session.appRole === 'owner' ? this.inactivityStart(user) : null
    const inactivity = this.inactivityState(user, since)
    return {
      ...mapAdminUserRecord(user),
      inactivity,
      firstNoticePreview:
        !inactivity &&
        since !== null &&
        this.today() > addDateMonthsClamped(since, 2),
    }
  }

  private inactivityStart(user: MemoryUser): string | null {
    if (
      user.appRole === 'owner' ||
      this.workspaces.some(
        (workspace) =>
          workspace.ownerUserId === user.id &&
          workspace.kind === 'shared' &&
          this.memberships.some(
            (member) =>
              member.workspaceId === workspace.id &&
              member.userId !== user.id &&
              member.deletedAt === null,
          ),
      )
    )
      return null
    return user.lastSeenAt
      ? getDateKeyInTimeZone(user.lastSeenAt, 'Europe/Moscow')
      : (this.createdOn.get(user.id) ?? null)
  }

  private inactivityState(
    user: MemoryUser,
    since = this.inactivityStart(user),
  ): Inactivity | null {
    if (!since || this.today() <= addDateMonthsClamped(since, 3)) return null
    const state = user.inactivity
    if (!state)
      return {
        stage: 'queued',
        firstSentOn: null,
        reminderSentOn: null,
        keepThrough: null,
        deliveryFailed: false,
        cycleId: null,
      }
    if (
      state.stage === 'reminded' &&
      state.keepThrough &&
      this.today() > state.keepThrough
    ) {
      return { ...state, stage: 'ready' }
    }
    return { ...state }
  }

  cancelInactivity(
    session: SessionSnapshot,
    _auth: AuthenticatedRequestContext | null,
    userId: string,
  ) {
    const user = this.getUserById(userId)
    const state = user && this.inactivityState(user)
    if (!user || !state || session.appRole !== 'owner')
      throw inactivityChanged()
    user.inactivity = {
      ...state,
      cycleId: state.cycleId ?? generateUuidV7(),
      stage: 'cancelled',
      deliveryFailed: false,
    }
    this.attempts.delete(userId)
    return Promise.resolve()
  }

  claimInactivityNotice(): Promise<InactivityNotice | null> {
    const today = this.today()
    const due = this.users
      .map((user) => ({ user, state: this.inactivityState(user) }))
      .filter(
        ({ user, state }) =>
          (this.attempts.get(user.id)?.retryAt ?? 0) <= this.now() &&
          (state?.stage === 'queued' ||
            (state?.stage === 'waiting' &&
              state.keepThrough &&
              today >= addDateDays(state.keepThrough, -7))),
      )
      .sort((a, b) =>
        (a.state?.firstSentOn ?? 'z').localeCompare(
          b.state?.firstSentOn ?? 'z',
        ),
      )[0]
    if (!due?.state) return Promise.resolve(null)
    const { user, state } = due
    const attemptId = generateUuidV7()
    this.attempts.set(user.id, {
      id: attemptId,
      retryAt: this.now() + 30 * 60_000,
    })
    user.inactivity = {
      ...state,
      cycleId: state.cycleId ?? generateUuidV7(),
      deliveryFailed: false,
    }
    return Promise.resolve({
      address: user.email,
      attemptId,
      firstSentOn: state.firstSentOn,
      today,
    })
  }

  withPendingInactivityNotice(attemptId: string, start: () => undefined) {
    const user = this.users.find(
      (user) => this.attempts.get(user.id)?.id === attemptId,
    )
    if (user && (this.attempts.get(user.id)?.retryAt ?? 0) > this.now()) {
      const state = this.inactivityState(user)
      if (state?.stage === 'queued' || state?.stage === 'waiting') start()
    }
    return Promise.resolve()
  }

  finishInactivityNotice(attemptId: string, accepted: boolean) {
    const user = this.users.find(
      (user) => this.attempts.get(user.id)?.id === attemptId,
    )
    if (!user?.inactivity) return Promise.resolve()
    const state = user.inactivity
    if (accepted) {
      this.attempts.delete(user.id)
      const reminderSentOn = state.firstSentOn ? this.today() : null
      const firstSentOn = state.firstSentOn ?? this.today()
      user.inactivity = {
        ...state,
        stage: reminderSentOn ? 'reminded' : 'waiting',
        firstSentOn,
        reminderSentOn,
        keepThrough: keepThrough(firstSentOn, reminderSentOn),
      }
    } else {
      this.attempts.set(user.id, {
        id: null,
        retryAt: this.now() + 24 * 60 * 60_000,
      })
      state.deliveryFailed = true
    }
    return Promise.resolve()
  }

  updateAdminUserRole(
    session: SessionSnapshot,
    _authContext: unknown,
    userId: string,
    role: AssignableAppRole,
  ) {
    if (session.appRole !== 'owner') {
      throw new HttpError(
        403,
        'owner_required',
        'Only the global owner can manage application users.',
      )
    }

    const currentUser = this.users.find((user) => user.id === userId)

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

    currentUser.appRole = role
    currentUser.updatedAt = new Date().toISOString()

    return Promise.resolve(this.adminUserRecord(currentUser, session))
  }

  updateWorkspaceSettings(
    session: SessionSnapshot,
    _authContext: AuthenticatedRequestContext | null,
    input: {
      defaultTimeZone?: string | null | undefined
      taskCompletionConfettiEnabled?: boolean | undefined
    },
  ) {
    const workspace = this.getWorkspaceById(session.workspaceId)

    if (!workspace) {
      throw new HttpError(
        404,
        'workspace_not_found',
        'Workspace was not found.',
      )
    }

    if (input.defaultTimeZone !== undefined) {
      workspace.defaultTimeZone = input.defaultTimeZone
    }
    if (input.taskCompletionConfettiEnabled !== undefined) {
      workspace.taskCompletionConfettiEnabled =
        input.taskCompletionConfettiEnabled
    }

    return Promise.resolve({
      defaultTimeZone: workspace.defaultTimeZone,
      taskCompletionConfettiEnabled: workspace.taskCompletionConfettiEnabled,
    })
  }

  updateUserPreferences(
    session: SessionSnapshot,
    _authContext: AuthenticatedRequestContext | null,
    input: {
      calendarViewMode?: CalendarViewMode
      defaultTimeZone?: string | null
      energyMode?: EnergyMode
      lastSeenTimeZone?: string | null
      sharedTaskAssignedNotificationsEnabled?: boolean
      sharedTaskCreatedNotificationsEnabled?: boolean
      sharedTaskReadyForReviewNotificationsEnabled?: boolean
      timeZoneMode?: 'device' | 'manual' | 'workspace'
    },
  ) {
    const user = this.getUserById(session.actorUserId)

    if (!user) {
      throw new HttpError(
        404,
        'user_preferences_not_found',
        'User was not found.',
      )
    }

    user.calendarViewMode = input.calendarViewMode ?? user.calendarViewMode
    user.defaultTimeZone =
      input.defaultTimeZone === undefined
        ? user.defaultTimeZone
        : input.defaultTimeZone
    user.energyMode = input.energyMode ?? user.energyMode
    user.lastSeenTimeZone =
      input.lastSeenTimeZone === undefined
        ? user.lastSeenTimeZone
        : input.lastSeenTimeZone
    user.sharedTaskAssignedNotificationsEnabled =
      input.sharedTaskAssignedNotificationsEnabled ??
      user.sharedTaskAssignedNotificationsEnabled
    user.sharedTaskCreatedNotificationsEnabled =
      input.sharedTaskCreatedNotificationsEnabled ??
      user.sharedTaskCreatedNotificationsEnabled
    user.sharedTaskReadyForReviewNotificationsEnabled =
      input.sharedTaskReadyForReviewNotificationsEnabled ??
      user.sharedTaskReadyForReviewNotificationsEnabled
    user.timeZoneMode = input.timeZoneMode ?? user.timeZoneMode
    user.updatedAt = new Date().toISOString()

    return Promise.resolve({
      calendarViewMode: user.calendarViewMode,
      defaultTimeZone: user.defaultTimeZone,
      energyMode: user.energyMode,
      lastSeenTimeZone: user.lastSeenTimeZone,
      sharedTaskAssignedNotificationsEnabled:
        user.sharedTaskAssignedNotificationsEnabled,
      sharedTaskCreatedNotificationsEnabled:
        user.sharedTaskCreatedNotificationsEnabled,
      sharedTaskReadyForReviewNotificationsEnabled:
        user.sharedTaskReadyForReviewNotificationsEnabled,
      timeZoneMode: user.timeZoneMode,
    })
  }

  updateUserProfile(
    session: SessionSnapshot,
    input: UpdateUserProfileInput & {
      avatarUrl: string | null
    },
  ): Promise<UserProfile> {
    const user = this.getUserById(session.actorUserId)

    if (!user) {
      throw new HttpError(404, 'user_profile_not_found', 'User was not found.')
    }

    user.avatarUrl = input.avatarUrl
    user.displayName = input.displayName?.trim() ?? user.displayName
    user.updatedAt = new Date().toISOString()

    return Promise.resolve({
      avatarUrl: user.avatarUrl,
      displayName: user.displayName,
      email: user.email,
      id: user.id,
      updatedAt: user.updatedAt,
    })
  }

  private buildSnapshot(
    actor: MemoryUser,
    requestedWorkspaceId: string | undefined,
    source: SessionSnapshot['source'],
    isAuthSession: boolean,
  ): SessionSnapshot {
    let memberships = this.listMembershipsForUser(actor.id)

    if (memberships.length === 0 && isAuthSession && !requestedWorkspaceId) {
      this.provisionPersonalWorkspace(actor.id, actor.displayName)
      memberships = this.listMembershipsForUser(actor.id)
    }

    const selectedMembership = requestedWorkspaceId
      ? memberships.find(
          (membership) => membership.workspaceId === requestedWorkspaceId,
        )
      : memberships[0]

    if (!selectedMembership) {
      // Тестовая сессия владельца не должна заменять членство в группе.
      if (
        requestedWorkspaceId &&
        this.getWorkspaceById(requestedWorkspaceId)?.kind !== 'shared'
      ) {
        return this.buildFallbackSnapshot(
          actor,
          requestedWorkspaceId,
          source,
          memberships,
        )
      }

      throw new HttpError(
        isAuthSession ? 403 : 404,
        isAuthSession ? 'workspace_access_denied' : 'session_not_found',
        isAuthSession
          ? 'The current user is not allowed to access the requested workspace.'
          : 'The requested actor and workspace pair is not available.',
      )
    }

    const workspace = this.getWorkspaceById(selectedMembership.workspaceId)

    if (!workspace) {
      throw new Error(
        `Missing memory workspace "${selectedMembership.workspaceId}".`,
      )
    }

    return {
      actor: {
        avatarUrl: actor.avatarUrl,
        displayName: actor.displayName,
        email: actor.email,
        id: actor.id,
      },
      actorUserId: actor.id,
      appRole: actor.appRole,
      groupRole: selectedMembership.groupRole,
      role: selectedMembership.role,
      source,
      userPreferences: {
        calendarViewMode: actor.calendarViewMode,
        defaultTimeZone: actor.defaultTimeZone,
        energyMode: actor.energyMode,
        lastSeenTimeZone: actor.lastSeenTimeZone,
        sharedTaskAssignedNotificationsEnabled:
          actor.sharedTaskAssignedNotificationsEnabled,
        sharedTaskCreatedNotificationsEnabled:
          actor.sharedTaskCreatedNotificationsEnabled,
        sharedTaskReadyForReviewNotificationsEnabled:
          actor.sharedTaskReadyForReviewNotificationsEnabled,
        timeZoneMode: actor.timeZoneMode,
      },
      workspace: {
        id: workspace.id,
        kind: workspace.kind,
        name: workspace.name,
        slug: workspace.slug,
      },
      workspaceId: workspace.id,
      workspaceSettings: {
        defaultTimeZone: workspace.defaultTimeZone,
        taskCompletionConfettiEnabled: workspace.taskCompletionConfettiEnabled,
      },
      workspaces: memberships.map((membership) => {
        const membershipWorkspace = this.getWorkspaceById(
          membership.workspaceId,
        )

        if (!membershipWorkspace) {
          throw new Error(
            `Missing memory workspace "${membership.workspaceId}".`,
          )
        }

        return this.toWorkspaceMembership(
          membershipWorkspace,
          membership.role,
          membership.groupRole,
        )
      }),
    }
  }

  private buildFallbackSnapshot(
    actor: MemoryUser,
    workspaceId: string,
    source: SessionSnapshot['source'],
    memberships: MemoryMembership[],
  ): SessionSnapshot {
    const fallbackWorkspace =
      this.getWorkspaceById(workspaceId) ??
      ({
        ...DEFAULT_MEMORY_WORKSPACE,
        id: workspaceId,
      } satisfies MemoryWorkspace)
    const workspaceMemberships =
      memberships.length > 0
        ? memberships.map((membership) => {
            const membershipWorkspace = this.getWorkspaceById(
              membership.workspaceId,
            )

            if (!membershipWorkspace) {
              throw new Error(
                `Missing memory workspace "${membership.workspaceId}".`,
              )
            }

            return this.toWorkspaceMembership(
              membershipWorkspace,
              membership.role,
              membership.groupRole,
            )
          })
        : [this.toWorkspaceMembership(fallbackWorkspace, 'owner', null)]

    return {
      actor: {
        avatarUrl: actor.avatarUrl,
        displayName: actor.displayName,
        email: actor.email,
        id: actor.id,
      },
      actorUserId: actor.id,
      appRole: actor.appRole,
      groupRole: null,
      role: 'owner',
      source,
      userPreferences: {
        calendarViewMode: actor.calendarViewMode,
        defaultTimeZone: actor.defaultTimeZone,
        energyMode: actor.energyMode,
        lastSeenTimeZone: actor.lastSeenTimeZone,
        sharedTaskAssignedNotificationsEnabled:
          actor.sharedTaskAssignedNotificationsEnabled,
        sharedTaskCreatedNotificationsEnabled:
          actor.sharedTaskCreatedNotificationsEnabled,
        sharedTaskReadyForReviewNotificationsEnabled:
          actor.sharedTaskReadyForReviewNotificationsEnabled,
        timeZoneMode: actor.timeZoneMode,
      },
      workspace: {
        id: fallbackWorkspace.id,
        kind: fallbackWorkspace.kind,
        name: fallbackWorkspace.name,
        slug: fallbackWorkspace.slug,
      },
      workspaceId: fallbackWorkspace.id,
      workspaceSettings: {
        defaultTimeZone: fallbackWorkspace.defaultTimeZone,
        taskCompletionConfettiEnabled:
          fallbackWorkspace.taskCompletionConfettiEnabled,
      },
      workspaces: workspaceMemberships,
    }
  }

  private resolveAuthenticatedActor(
    actorUserId: string,
    email: string,
  ): MemoryUser {
    const normalizedEmail = normalizeEmail(email)
    const existingById = this.getUserById(actorUserId)

    if (existingById) {
      existingById.email = normalizedEmail
      existingById.updatedAt = new Date().toISOString()
      return existingById
    }

    const existingByEmail = this.users.find(
      (user) => user.email === normalizedEmail,
    )

    if (existingByEmail) {
      return existingByEmail
    }

    const createdUser: MemoryUser = {
      appRole: 'user',
      avatarUrl: null,
      calendarViewMode: 'week',
      defaultTimeZone: null,
      energyMode: 'normal',
      lastSeenTimeZone: null,
      sharedTaskAssignedNotificationsEnabled: true,
      sharedTaskCreatedNotificationsEnabled: true,
      sharedTaskReadyForReviewNotificationsEnabled: true,
      timeZoneMode: 'device',
      displayName: normalizedEmail.split('@')[0] ?? 'Planner User',
      email: normalizedEmail,
      id: actorUserId,
      lastSeenAt: null,
      taskCount: 0,
      updatedAt: new Date().toISOString(),
    }

    this.createdOn.set(createdUser.id, this.today())
    this.users = [...this.users, createdUser]

    return createdUser
  }

  private resolveLegacyActor(actorUserId: string): MemoryUser {
    const existingUser = this.getUserById(actorUserId)

    if (existingUser) {
      return existingUser
    }

    const createdUser: MemoryUser = {
      appRole: 'user',
      avatarUrl: null,
      calendarViewMode: 'week',
      defaultTimeZone: null,
      energyMode: 'normal',
      lastSeenTimeZone: null,
      sharedTaskAssignedNotificationsEnabled: true,
      sharedTaskCreatedNotificationsEnabled: true,
      sharedTaskReadyForReviewNotificationsEnabled: true,
      timeZoneMode: 'device',
      displayName: 'Planner User',
      email: `${actorUserId}@planner.local`,
      id: actorUserId,
      lastSeenAt: null,
      taskCount: 0,
      updatedAt: new Date().toISOString(),
    }

    this.createdOn.set(createdUser.id, this.today())
    this.users = [...this.users, createdUser]

    return createdUser
  }

  private hasAnyWorkspaceMembership(actorUserId: string): boolean {
    return this.memberships.some(
      (membership) =>
        membership.userId === actorUserId && membership.deletedAt === null,
    )
  }

  private listMembershipsForUser(actorUserId: string): MemoryMembership[] {
    return this.memberships
      .filter(
        (membership) =>
          membership.userId === actorUserId && membership.deletedAt === null,
      )
      .sort((left, right) => {
        const leftWorkspace = this.getWorkspaceById(left.workspaceId)
        const rightWorkspace = this.getWorkspaceById(right.workspaceId)

        return (
          (leftWorkspace?.createdAt ?? '').localeCompare(
            rightWorkspace?.createdAt ?? '',
          ) || left.joinedAt.localeCompare(right.joinedAt)
        )
      })
  }

  private provisionPersonalWorkspace(
    actorUserId: string,
    displayName: string,
  ): void {
    const existingPersonalWorkspace = this.workspaces.find(
      (workspace) =>
        workspace.kind === 'personal' && workspace.ownerUserId === actorUserId,
    )

    if (existingPersonalWorkspace) {
      const existingMembership = this.memberships.find(
        (membership) =>
          membership.workspaceId === existingPersonalWorkspace.id &&
          membership.userId === actorUserId,
      )

      if (!existingMembership) {
        const now = new Date().toISOString()
        this.memberships = [
          ...this.memberships,
          {
            deletedAt: null,
            groupRole: null,
            id: generateUuidV7(),
            invitedBy: null,
            joinedAt: now,
            role: 'owner',
            updatedAt: now,
            userId: actorUserId,
            workspaceId: existingPersonalWorkspace.id,
          },
        ]
      }

      return
    }

    const workspaceId = generateUuidV7()
    const now = new Date().toISOString()
    const workspace: MemoryWorkspace = {
      createdAt: now,
      defaultTimeZone: null,
      id: workspaceId,
      kind: 'personal',
      name: `${displayName}'s Workspace`,
      ownerUserId: actorUserId,
      slug: `personal-${actorUserId.replaceAll('-', '').slice(0, 12)}`,
      taskCompletionConfettiEnabled: true,
    }

    this.workspaces = [...this.workspaces, workspace]
    this.memberships = [
      ...this.memberships,
      {
        deletedAt: null,
        groupRole: null,
        id: generateUuidV7(),
        invitedBy: null,
        joinedAt: now,
        role: 'owner',
        updatedAt: now,
        userId: actorUserId,
        workspaceId,
      },
    ]
  }

  private toWorkspaceMembership(
    workspace: MemoryWorkspace,
    role: WorkspaceRole,
    groupRole: WorkspaceGroupRole | null,
  ): SessionWorkspaceMembership {
    return {
      groupRole,
      id: workspace.id,
      kind: workspace.kind,
      name: workspace.name,
      role,
      slug: workspace.slug,
    }
  }

  private toWorkspaceInvitationRecord(
    invitation: MemoryInvitation,
  ): WorkspaceInvitationRecord {
    return {
      email: invitation.email,
      groupRole: invitation.groupRole,
      id: invitation.id,
      invitedAt: invitation.invitedAt,
      status: invitation.declinedAt ? 'declined' : 'pending',
      updatedAt: invitation.updatedAt,
    }
  }

  private requirePendingReceivedInvitation(
    session: SessionSnapshot,
    invitationId: string,
  ): MemoryInvitation {
    const invitation = this.invitations.find(
      (candidate) =>
        candidate.id === invitationId &&
        candidate.email === session.actor.email &&
        candidate.deletedAt === null &&
        candidate.acceptedAt === null &&
        candidate.declinedAt === null,
    )

    if (!invitation) {
      throw new HttpError(
        404,
        'workspace_invitation_not_found',
        'Workspace invitation was not found.',
      )
    }

    return invitation
  }

  private requireWorkspaceUserRecord(
    membership: MemoryMembership,
  ): WorkspaceUserRecord {
    const user = this.getUserById(membership.userId)

    if (!user) {
      throw new Error(`Missing memory user "${membership.userId}".`)
    }

    return {
      displayName: user.displayName,
      email: user.email,
      groupRole: membership.groupRole,
      id: user.id,
      isOwner: membership.role === 'owner',
      joinedAt: membership.joinedAt,
      membershipId: membership.id,
      updatedAt: membership.updatedAt,
    }
  }

  private findActiveMembershipByEmail(
    workspaceId: string,
    email: string,
  ): MemoryMembership | undefined {
    return this.memberships.find((membership) => {
      if (
        membership.workspaceId !== workspaceId ||
        membership.deletedAt !== null
      ) {
        return false
      }

      const user = this.getUserById(membership.userId)

      return user?.email === email
    })
  }

  private getUserById(userId: string): MemoryUser | undefined {
    return this.users.find((user) => user.id === userId)
  }

  private getWorkspaceById(workspaceId: string): MemoryWorkspace | undefined {
    return this.workspaces.find((workspace) => workspace.id === workspaceId)
  }

  private requireOwnedSharedWorkspace(
    session: SessionSnapshot,
  ): MemoryWorkspace {
    const workspace = this.getWorkspaceById(session.workspaceId)

    if (!workspace) {
      throw new HttpError(
        404,
        'workspace_not_found',
        'Workspace was not found.',
      )
    }

    if (workspace.kind !== 'shared') {
      throw new HttpError(
        400,
        'shared_workspace_required',
        'Only shared workspaces can be renamed or deleted.',
      )
    }

    if (workspace.ownerUserId !== session.actorUserId) {
      throw new HttpError(
        403,
        'shared_workspace_creator_required',
        'Only the workspace creator can rename or delete it.',
      )
    }

    return workspace
  }

  private getDefaultActor(): MemoryUser {
    const actor = this.getUserById(DEFAULT_ACTOR_ID)

    if (!actor) {
      throw new Error('Default memory actor is missing.')
    }

    return actor
  }
}

function mapAdminUserRecord(user: MemoryUser): AdminUserRecord {
  return {
    appRole: user.appRole,
    displayName: user.displayName,
    email: user.email,
    id: user.id,
    lastSeenAt: user.lastSeenAt,
    taskCount: user.taskCount,
    updatedAt: user.updatedAt,
  }
}

function compareWorkspaceUsers(
  left: WorkspaceUserRecord,
  right: WorkspaceUserRecord,
): number {
  return (
    compareWorkspaceUserRole(
      left.isOwner,
      left.groupRole,
      right.isOwner,
      right.groupRole,
    ) ||
    left.displayName.localeCompare(right.displayName) ||
    left.email.localeCompare(right.email)
  )
}

function compareWorkspaceUserRole(
  leftIsOwner: boolean,
  leftGroupRole: WorkspaceGroupRole | null,
  rightIsOwner: boolean,
  rightGroupRole: WorkspaceGroupRole | null,
): number {
  const order = {
    group_admin: 1,
    member: 3,
    owner: 0,
    senior_member: 2,
  } satisfies Record<
    'group_admin' | 'member' | 'owner' | 'senior_member',
    number
  >

  const leftKey = leftIsOwner ? 'owner' : (leftGroupRole ?? 'member')
  const rightKey = rightIsOwner ? 'owner' : (rightGroupRole ?? 'member')

  return order[leftKey] - order[rightKey]
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase()
}
