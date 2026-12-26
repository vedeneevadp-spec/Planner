import {
  adminUserListResponseSchema,
  adminUserRecordSchema,
  adminUserRoleUpdateInputSchema,
  createSharedWorkspaceInputSchema,
  receivedWorkspaceInvitationListResponseSchema,
  sessionResponseSchema,
  sessionWorkspaceMembershipSchema,
  updateSharedWorkspaceInputSchema,
  updateUserProfileInputSchema,
  userPreferencesSchema,
  userProfileSchema,
  workspaceInvitationCreateInputSchema,
  workspaceInvitationListResponseSchema,
  workspaceInvitationRecordSchema,
  workspaceSettingsSchema,
  workspaceUserGroupRoleUpdateInputSchema,
  workspaceUserListResponseSchema,
  workspaceUserRecordSchema,
} from '@planner/contracts'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'

import { HttpError } from '../../bootstrap/http-error.js'
import { getRequestAuth } from '../../bootstrap/request-auth.js'
import { areLegacySessionOverridesAllowed } from '../../bootstrap/route-context.js'
import { parseOrThrow } from '../../bootstrap/validation.js'
import {
  legacyUserPreferencesUpdateInputSchema,
  legacyWorkspaceSettingsUpdateInputSchema,
  withLegacySessionPreferences,
  withLegacyUserPreferences,
  withLegacyWorkspaceSettings,
} from './session.legacy-preferences.js'
import type { SessionService } from './session.service.js'

const PROFILE_BODY_LIMIT_BYTES = 3 * 1024 * 1024

const legacySessionHeadersSchema = z.object({
  'x-actor-user-id': z.string().min(1).optional(),
  'x-workspace-id': z.string().min(1).optional(),
})

const authSessionHeadersSchema = z.object({
  'x-workspace-id': z.string().min(1).optional(),
})

const requiredSessionAuthHeadersSchema = z.object({
  'x-workspace-id': z.string().min(1),
})

const requiredSessionLegacyHeadersSchema =
  requiredSessionAuthHeadersSchema.extend({
    'x-actor-user-id': z.string().min(1),
  })

export const adminUserDeleteQuerySchema = z.object({
  inactivityId: z.uuid().optional(),
})

const userParamsSchema = z.object({
  userId: z.string().min(1),
})

const membershipParamsSchema = z.object({
  membershipId: z.string().min(1),
})

const invitationParamsSchema = z.object({
  invitationId: z.string().min(1),
})

export function registerSessionRoutes(
  app: FastifyInstance,
  service: SessionService,
  readEpoch: (userId: string, workspaceId: string) => Promise<string> = () =>
    Promise.resolve('0'),
): void {
  async function readSnapshotEpochs(
    session: Awaited<ReturnType<SessionService['resolveSession']>>,
  ) {
    const personal = session.workspaces.find(
      (workspace) => workspace.kind === 'personal',
    )
    const ids = [
      ...new Set([session.workspaceId, ...(personal ? [personal.id] : [])]),
    ].sort()
    return Object.fromEntries(
      await Promise.all(
        ids.map(
          async (id) => [id, await readEpoch(session.actorUserId, id)] as const,
        ),
      ),
    )
  }
  app.get('/api/v1/session', async (request, reply) => {
    const context = resolveOptionalSessionContext(request)
    let session = await service.resolveSession(context)
    let epoch = await readSnapshotEpochs(session)
    // A cached pre-restore profile must never be paired with a new epoch.
    // Retry the read if restore committed while the fresh snapshot loaded.
    for (let attempt = 0; attempt < 3; attempt++) {
      const fresh = await service.resolveSession(context, { fresh: true })
      const nextEpoch = await readSnapshotEpochs(fresh)
      if (
        fresh.workspaceId === session.workspaceId &&
        JSON.stringify(nextEpoch) === JSON.stringify(epoch)
      ) {
        reply.header('x-workspace-id', fresh.workspaceId)
        reply.header('x-workspace-epoch', nextEpoch[fresh.workspaceId])
        reply.header('x-workspace-epochs', JSON.stringify(nextEpoch))
        reply.header('x-workspace-actor-id', fresh.actorUserId)
        return withLegacySessionPreferences(sessionResponseSchema.parse(fresh))
      }
      session = fresh
      epoch = nextEpoch
    }
    throw new HttpError(
      409,
      'workspace_restored',
      'Данные восстанавливаются. Повторите загрузку профиля.',
    )
  })

  app.patch(
    '/api/v1/profile',
    { bodyLimit: PROFILE_BODY_LIMIT_BYTES },
    async (request) => {
      const context = resolveRequiredSessionContext(request)
      const input = parseOrThrow(
        updateUserProfileInputSchema,
        request.body ?? {},
        'invalid_body',
      )
      const profile = await service.updateUserProfile(context, input)

      return userProfileSchema.parse(profile)
    },
  )

  app.delete('/api/v1/profile', async (request, reply) => {
    const context = resolveRequiredSessionContext(request)

    await service.deleteCurrentUserAccount(context)

    return reply.code(204).send()
  })

  app.patch('/api/v1/preferences', async (request) => {
    const context = resolveRequiredSessionContext(request)
    const input = parseOrThrow(
      legacyUserPreferencesUpdateInputSchema,
      request.body ?? {},
      'invalid_body',
    )
    const preferences =
      Object.keys(input).length === 0
        ? (await service.resolveSession(context)).userPreferences
        : await service.updateUserPreferences(context, input)

    return withLegacyUserPreferences(userPreferencesSchema.parse(preferences))
  })

  app.post('/api/v1/workspaces/shared', async (request, reply) => {
    const context = resolveOptionalSessionContext(request)
    const input = parseOrThrow(
      createSharedWorkspaceInputSchema,
      request.body ?? {},
      'invalid_body',
    )
    const workspace = await service.createSharedWorkspace(context, input)

    reply.code(201)

    return sessionWorkspaceMembershipSchema.parse(workspace)
  })

  app.patch('/api/v1/workspaces/shared', async (request) => {
    const context = resolveRequiredSessionContext(request)
    const input = parseOrThrow(
      updateSharedWorkspaceInputSchema,
      request.body ?? {},
      'invalid_body',
    )
    const workspace = await service.updateSharedWorkspace(context, input)

    return sessionWorkspaceMembershipSchema.parse(workspace)
  })

  app.delete('/api/v1/workspaces/shared', async (request, reply) => {
    const context = resolveRequiredSessionContext(request)

    await service.deleteSharedWorkspace(context)

    return reply.code(204).send()
  })

  app.post('/api/v1/workspaces/shared/leave', async (request, reply) => {
    const context = resolveRequiredSessionContext(request)

    await service.leaveSharedWorkspace(context)

    return reply.code(204).send()
  })

  app.get('/api/v1/admin/users', async (request) => {
    const context = resolveRequiredSessionContext(request)
    const users = await service.listAdminUsers(context)

    return adminUserListResponseSchema.parse({
      users,
      inactivityEmailsEnabled: service.inactivityEmailsEnabled,
    })
  })

  app.patch('/api/v1/admin/users/:userId/role', async (request) => {
    const context = resolveRequiredSessionContext(request)
    const params = parseOrThrow(
      userParamsSchema,
      request.params,
      'invalid_params',
    )
    const input = parseOrThrow(
      adminUserRoleUpdateInputSchema,
      request.body,
      'invalid_body',
    )
    const user = await service.updateAdminUserRole(
      context,
      params.userId,
      input.role,
    )

    return adminUserRecordSchema.parse(user)
  })

  app.post(
    '/api/v1/admin/users/:userId/inactivity/cancel',
    async (request, reply) => {
      const context = resolveRequiredSessionContext(request)
      const { userId } = parseOrThrow(
        userParamsSchema,
        request.params,
        'invalid_params',
      )
      await service.cancelInactivity(context, userId)
      return reply.code(204).send()
    },
  )

  app.delete('/api/v1/admin/users/:userId', async (request, reply) => {
    const context = resolveRequiredSessionContext(request)
    const params = parseOrThrow(
      userParamsSchema,
      request.params,
      'invalid_params',
    )

    const query = parseOrThrow(
      adminUserDeleteQuerySchema,
      request.query,
      'invalid_query',
    )
    await service.deleteAdminUserAccount(
      context,
      params.userId,
      query.inactivityId,
    )

    return reply.code(204).send()
  })

  app.patch('/api/v1/admin/workspace-settings', async (request) => {
    const context = resolveRequiredSessionContext(request)
    const input = parseOrThrow(
      legacyWorkspaceSettingsUpdateInputSchema,
      request.body,
      'invalid_body',
    )
    const settings = await service.updateWorkspaceSettings(context, input)

    return withLegacyWorkspaceSettings(workspaceSettingsSchema.parse(settings))
  })

  app.get('/api/v1/workspace-users', async (request) => {
    const context = resolveRequiredSessionContext(request)
    const users = await service.listWorkspaceUsers(context)

    return workspaceUserListResponseSchema.parse({ users })
  })

  app.patch(
    '/api/v1/workspace-users/:membershipId/group-role',
    async (request) => {
      const context = resolveRequiredSessionContext(request)
      const params = parseOrThrow(
        membershipParamsSchema,
        request.params,
        'invalid_params',
      )
      const input = parseOrThrow(
        workspaceUserGroupRoleUpdateInputSchema,
        request.body,
        'invalid_body',
      )
      const user = await service.updateWorkspaceUserGroupRole(
        context,
        params.membershipId,
        input.groupRole,
      )

      return workspaceUserRecordSchema.parse(user)
    },
  )

  app.delete(
    '/api/v1/workspace-users/:membershipId',
    async (request, reply) => {
      const context = resolveRequiredSessionContext(request)
      const params = parseOrThrow(
        membershipParamsSchema,
        request.params,
        'invalid_params',
      )

      await service.removeWorkspaceUser(context, params.membershipId)

      return reply.code(204).send()
    },
  )

  app.get('/api/v1/workspace-invitations', async (request) => {
    const context = resolveRequiredSessionContext(request)
    const invitations = await service.listWorkspaceInvitations(context)

    return workspaceInvitationListResponseSchema.parse({ invitations })
  })

  app.get('/api/v1/workspace-invitations/me', async (request) => {
    const context = resolveOptionalSessionContext(request)
    const invitations = await service.listReceivedWorkspaceInvitations(context)

    return receivedWorkspaceInvitationListResponseSchema.parse({ invitations })
  })

  app.post('/api/v1/workspace-invitations', async (request, reply) => {
    const context = resolveRequiredSessionContext(request)
    const input = parseOrThrow(
      workspaceInvitationCreateInputSchema,
      request.body ?? {},
      'invalid_body',
    )
    const invitation = await service.createWorkspaceInvitation(context, input)

    reply.code(201)

    return workspaceInvitationRecordSchema.parse(invitation)
  })

  app.delete(
    '/api/v1/workspace-invitations/:invitationId',
    async (request, reply) => {
      const context = resolveRequiredSessionContext(request)
      const params = parseOrThrow(
        invitationParamsSchema,
        request.params,
        'invalid_params',
      )

      await service.revokeWorkspaceInvitation(context, params.invitationId)

      return reply.code(204).send()
    },
  )

  app.post(
    '/api/v1/workspace-invitations/:invitationId/accept',
    async (request, reply) => {
      const context = resolveOptionalSessionContext(request)
      const params = parseOrThrow(
        invitationParamsSchema,
        request.params,
        'invalid_params',
      )

      await service.acceptWorkspaceInvitation(context, params.invitationId)

      return reply.code(204).send()
    },
  )

  app.post(
    '/api/v1/workspace-invitations/:invitationId/decline',
    async (request, reply) => {
      const context = resolveOptionalSessionContext(request)
      const params = parseOrThrow(
        invitationParamsSchema,
        request.params,
        'invalid_params',
      )

      await service.declineWorkspaceInvitation(context, params.invitationId)

      return reply.code(204).send()
    },
  )
}

function resolveOptionalSessionContext(request: FastifyRequest) {
  const authContext = getRequestAuth(request)

  if (authContext) {
    const headers = parseOrThrow(
      authSessionHeadersSchema,
      request.headers,
      'invalid_headers',
    )

    return {
      actorUserId: undefined,
      auth: authContext,
      workspaceId: headers['x-workspace-id'],
    }
  }

  if (!areLegacySessionOverridesAllowed()) {
    throw new HttpError(
      401,
      'authentication_required',
      'A valid bearer token is required for this request.',
    )
  }

  const headers = parseOrThrow(
    legacySessionHeadersSchema,
    request.headers,
    'invalid_headers',
  )

  if (
    Boolean(headers['x-actor-user-id']) !== Boolean(headers['x-workspace-id'])
  ) {
    throw new HttpError(
      400,
      'invalid_headers',
      'x-actor-user-id and x-workspace-id must be provided together.',
    )
  }

  return {
    actorUserId: headers['x-actor-user-id'],
    auth: null,
    workspaceId: headers['x-workspace-id'],
  }
}

export function resolveRequiredSessionContext(request: FastifyRequest) {
  const authContext = getRequestAuth(request)

  if (authContext) {
    const headers = parseOrThrow(
      requiredSessionAuthHeadersSchema,
      request.headers,
      'invalid_headers',
    )

    return {
      actorUserId: undefined,
      auth: authContext,
      workspaceId: headers['x-workspace-id'],
    }
  }

  if (!areLegacySessionOverridesAllowed()) {
    throw new HttpError(
      401,
      'authentication_required',
      'A valid bearer token is required for this request.',
    )
  }

  const headers = parseOrThrow(
    requiredSessionLegacyHeadersSchema,
    request.headers,
    'invalid_headers',
  )

  return {
    actorUserId: headers['x-actor-user-id'],
    auth: null,
    workspaceId: headers['x-workspace-id'],
  }
}
