import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'

import {
  adminUserListResponseSchema,
  apiErrorSchema,
  type AuthTokenResponse,
  authTokenResponseSchema,
  chaosInboxCreatedRecordResponseSchema,
  chaosInboxItemRecordSchema,
  chaosInboxListRecordResponseSchema,
  emojiSetListResponseSchema,
  emojiSetRecordSchema,
  feedbackListSchema,
  lifeSphereListRecordResponseSchema,
  lifeSphereRecordSchema,
  receivedWorkspaceInvitationListResponseSchema,
  sessionResponseSchema,
  sessionWorkspaceMembershipSchema,
  taskCursorListResponseSchema,
  taskEventListResponseSchema,
  taskListPageResponseSchema,
  taskListResponseSchema,
  taskReadModelResponseSchema,
  taskRecordSchema,
  taskTemplateListResponseSchema,
  taskTemplateRecordSchema,
  userPreferencesSchema,
  userProfileSchema,
  workspaceChangesResponseSchema,
  workspaceInvitationListResponseSchema,
  workspaceInvitationRecordSchema,
  workspaceSettingsSchema,
  workspaceUserListResponseSchema,
  workspaceUserRecordSchema,
} from '@planner/contracts'
import type { LightMyRequestResponse } from 'fastify'

import type { AuthRequestMetadata, AuthService } from '../modules/auth/index.js'
import {
  ChaosInboxService,
  MemoryChaosInboxRepository,
} from '../modules/chaos-inbox/index.js'
import {
  type EmojiSetRepository,
  EmojiSetService,
  LocalIconAssetStorage,
  MemoryEmojiSetRepository,
} from '../modules/emoji-sets/index.js'
import {
  LifeSphereService,
  MemoryLifeSphereRepository,
} from '../modules/life-spheres/index.js'
import {
  LocalProfileAvatarStorage,
  MemorySessionRepository,
  type SessionRepository,
  SessionService,
} from '../modules/session/index.js'
import {
  MemoryTaskTemplateRepository,
  TaskTemplateService,
} from '../modules/task-templates/index.js'
import { MemoryTaskRepository, TaskService } from '../modules/tasks/index.js'
import { buildApiApp } from './build-app.js'
import { createApiConfig } from './config.js'
import { HttpError } from './http-error.js'
import type { RequestAuthenticator } from './request-auth.js'

const AUTH_TOKEN = 'planner-test-token'
const DEFAULT_OWNER_USER_ID = '11111111-1111-4111-8111-111111111111'
const DEFAULT_OWNER_WORKSPACE_ID = '22222222-2222-4222-8222-222222222222'
const AUTH_CONTEXT = {
  accessToken: AUTH_TOKEN,
  claims: {
    email: 'planner-auth@planner.local',
    payload: {
      email: 'planner-auth@planner.local',
      role: 'authenticated',
      sub: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    },
    role: 'authenticated' as const,
    sub: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  },
}

const READER_AUTH_CONTEXT = {
  accessToken: 'planner-reader-token',
  claims: {
    email: 'reader@planner.local',
    payload: {
      email: 'reader@planner.local',
      role: 'authenticated',
      sub: '44444444-4444-4444-8444-444444444444',
    },
    role: 'authenticated' as const,
    sub: '44444444-4444-4444-8444-444444444444',
  },
}

const authRequestAuthenticator: RequestAuthenticator = {
  authenticate(request) {
    if (request.headers.authorization !== `Bearer ${AUTH_TOKEN}`) {
      throw new HttpError(
        401,
        'authentication_required',
        'A valid bearer token is required for this request.',
      )
    }

    return Promise.resolve(AUTH_CONTEXT)
  },
}

const guestSessionRepository: SessionRepository = {
  feedback: new MemorySessionRepository().feedback,
  resolve() {
    return Promise.resolve({
      actor: {
        avatarUrl: null,
        displayName: 'Planner Guest',
        email: 'guest@planner.local',
        id: AUTH_CONTEXT.claims.sub,
      },
      actorUserId: AUTH_CONTEXT.claims.sub,
      appRole: 'guest',
      groupRole: null,
      role: 'guest',
      source: 'access_token',
      userPreferences: {
        calendarViewMode: 'week',
        defaultTimeZone: null,
        energyMode: 'normal',
        lastSeenTimeZone: null,
        timeZoneMode: 'device',
      },
      workspace: {
        id: 'workspace-guest',
        kind: 'personal',
        name: 'Guest Workspace',
        slug: 'guest',
      },
      workspaceId: 'workspace-guest',
      workspaceSettings: {
        defaultTimeZone: null,
        taskCompletionConfettiEnabled: true,
      },
      workspaces: [
        {
          groupRole: null,
          id: 'workspace-guest',
          kind: 'personal',
          name: 'Guest Workspace',
          role: 'guest',
          slug: 'guest',
        },
      ],
    })
  },
  cancelInactivity() {
    throw new Error('cancelInactivity should not be called.')
  },
  deleteUserAccount() {
    throw new HttpError(
      403,
      'account_deletion_forbidden',
      'The current user is not allowed to delete this account.',
    )
  },
  createSharedWorkspace() {
    throw new HttpError(
      403,
      'workspace_admin_required',
      'The current workspace role cannot create shared workspaces.',
    )
  },
  updateSharedWorkspace() {
    throw new HttpError(
      403,
      'shared_workspace_creator_required',
      'Only the workspace creator can rename or delete it.',
    )
  },
  deleteSharedWorkspace() {
    throw new HttpError(
      403,
      'shared_workspace_creator_required',
      'Only the workspace creator can rename or delete it.',
    )
  },
  leaveSharedWorkspace() {
    throw new HttpError(
      400,
      'workspace_owner_leave_forbidden',
      'The workspace owner cannot leave their own shared workspace.',
    )
  },
  listWorkspaceUsers() {
    return Promise.resolve([])
  },
  listWorkspaceInvitations() {
    return Promise.resolve([])
  },
  createWorkspaceInvitation() {
    throw new HttpError(
      403,
      'workspace_participants_manage_forbidden',
      'Only workspace owners and group admins can manage participants.',
    )
  },
  updateWorkspaceUserGroupRole() {
    throw new HttpError(
      403,
      'workspace_participants_manage_forbidden',
      'Only workspace owners and group admins can manage participants.',
    )
  },
  removeWorkspaceUser() {
    throw new HttpError(
      403,
      'workspace_participants_manage_forbidden',
      'Only workspace owners and group admins can manage participants.',
    )
  },
  revokeWorkspaceInvitation() {
    throw new HttpError(
      403,
      'workspace_participants_manage_forbidden',
      'Only workspace owners and group admins can manage participants.',
    )
  },
  listReceivedWorkspaceInvitations() {
    return Promise.resolve([])
  },
  acceptWorkspaceInvitation() {
    throw new HttpError(
      404,
      'workspace_invitation_not_found',
      'Workspace invitation was not found.',
    )
  },
  declineWorkspaceInvitation() {
    throw new HttpError(
      404,
      'workspace_invitation_not_found',
      'Workspace invitation was not found.',
    )
  },
  listAdminUsers() {
    return Promise.resolve([])
  },
  updateAdminUserRole() {
    throw new HttpError(
      403,
      'owner_required',
      'Only the global owner can manage application users.',
    )
  },
  updateWorkspaceSettings() {
    throw new HttpError(
      403,
      'workspace_settings_manage_forbidden',
      'Only application admins can update workspace settings.',
    )
  },
  updateUserPreferences(_session, _authContext, input) {
    return Promise.resolve({
      calendarViewMode: input.calendarViewMode ?? 'week',
      defaultTimeZone: input.defaultTimeZone ?? null,
      energyMode: input.energyMode ?? 'normal',
      lastSeenTimeZone: input.lastSeenTimeZone ?? null,
      timeZoneMode: input.timeZoneMode ?? 'device',
    })
  },
  updateUserProfile() {
    throw new HttpError(
      403,
      'workspace_access_denied',
      'The current user is not allowed to update this profile.',
    )
  },
}

function createTestConfig(env: NodeJS.ProcessEnv = {}) {
  return createApiConfig({
    API_STORAGE_DRIVER: 'memory',
    NODE_ENV: 'test',
    ...env,
  })
}

function createCookieAuthService() {
  let issuedTokenCounter = 0
  const refreshRequests: Array<{
    refreshToken: string
    rotationRequestId: string | undefined
  }> = []
  const refreshTokens: string[] = []
  const revokedRefreshTokens: string[] = []
  const signInMetadata: AuthRequestMetadata[] = []

  function createResponse(): AuthTokenResponse & { refreshToken: string } {
    issuedTokenCounter += 1

    return {
      accessToken: `access-token-${issuedTokenCounter}`,
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      refreshToken: `refresh-token-${issuedTokenCounter}`,
      user: {
        email: 'auth@example.test',
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      },
    }
  }

  return {
    refreshRequests,
    refreshTokens,
    revokedRefreshTokens,
    confirmPasswordReset() {
      return Promise.resolve(createResponse())
    },
    refresh(
      refreshToken: string,
      _metadata: AuthRequestMetadata,
      rotationRequestId?: string,
    ) {
      refreshRequests.push({ refreshToken, rotationRequestId })
      refreshTokens.push(refreshToken)
      return Promise.resolve(createResponse())
    },
    requestPasswordReset() {
      return Promise.resolve()
    },
    signIn(_input: unknown, metadata: AuthRequestMetadata) {
      signInMetadata.push(metadata)
      return Promise.resolve(createResponse())
    },
    signOut(refreshToken: string) {
      revokedRefreshTokens.push(refreshToken)
      return Promise.resolve()
    },
    signUp() {
      return Promise.resolve(createResponse())
    },
    signInMetadata,
    updatePassword() {
      return Promise.resolve(createResponse())
    },
  } as unknown as AuthService & {
    refreshRequests: Array<{
      refreshToken: string
      rotationRequestId: string | undefined
    }>
    refreshTokens: string[]
    revokedRefreshTokens: string[]
    signInMetadata: AuthRequestMetadata[]
  }
}

void describe('buildApiApp', () => {
  let app: ReturnType<typeof buildApiApp> | null = null
  const temporaryDirectories: string[] = []

  void afterEach(async () => {
    if (app) {
      await app.close()
      app = null
    }

    await Promise.all(
      temporaryDirectories.splice(0).map((directory) =>
        rm(directory, {
          force: true,
          recursive: true,
        }),
      ),
    )
  })

  void it('uses a one MiB default request body budget', async () => {
    app = buildApiApp({
      config: createTestConfig(),
      database: null,
      sessionService: new SessionService(new MemorySessionRepository()),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    assert.equal(app.initialConfig.bodyLimit, 1024 * 1024)

    const response = await app.inject({
      headers: {
        'x-actor-user-id': DEFAULT_OWNER_USER_ID,
        'x-workspace-id': DEFAULT_OWNER_WORKSPACE_ID,
      },
      method: 'PATCH',
      payload: {
        padding: 'x'.repeat(1024 * 1024),
      },
      url: '/api/v1/preferences',
    })

    assert.equal(response.statusCode, 413)
  })

  void it('принимает обращение один раз, отправляет ответ только на почту автора и допускает повтор при сбое почты', async () => {
    const sent: string[] = []
    let fail = true
    let loseResponse = false
    app = buildApiApp({
      config: createTestConfig(),
      database: null,
      sessionService: new SessionService(new MemorySessionRepository()),
      taskService: new TaskService(new MemoryTaskRepository()),
      feedbackMailer: {
        sendFeedbackReply(email, number, reply) {
          if (fail)
            return Promise.reject(
              Object.assign(new Error('SMTP offline'), { responseCode: 451 }),
            )
          sent.push([email, number, reply].join(' '))
          if (loseResponse) return Promise.reject(new Error('connection lost'))
          return Promise.resolve()
        },
      },
    })
    const headers = {
      'x-actor-user-id': DEFAULT_OWNER_USER_ID,
      'x-workspace-id': DEFAULT_OWNER_WORKSPACE_ID,
    }
    const payload = {
      category: 'idea',
      message: '  Счётчики  ',
      mutationId: '01922222-2222-7222-8222-222222222222',
    }
    const submit = {
      headers,
      method: 'POST',
      url: '/api/v1/feedback',
      payload,
    } as const
    for (const bad of [
      { message: '  ' },
      { message: 'а'.repeat(2001) },
      { email: 'elsewhere@example.test' },
      { diagnostics: { version: '1.2.4', platform: 'Веб', screen: 'Сегодня' } },
      {
        category: 'error',
        diagnostics: {
          version: '1.2.4',
          platform: 'Веб',
          screen: 'Сегодня',
          url: 'private',
        },
      },
    ]) {
      assert.equal(
        (await app.inject({ ...submit, payload: { ...payload, ...bad } }))
          .statusCode,
        400,
      )
    }
    for (let i = 0; i < 2; i++)
      assert.deepEqual((await app.inject(submit)).json(), { number: 1 })
    assert.equal(
      (
        await app.inject({
          ...submit,
          payload: { ...payload, message: 'Другое' },
        })
      ).statusCode,
      409,
    )
    const reply = {
      headers,
      method: 'POST',
      url: '/api/v1/admin/feedback/1/reply',
      payload: { reply: 'Спасибо' },
    } as const
    assert.equal((await app.inject(reply)).statusCode, 503)
    fail = false
    for (let i = 0; i < 2; i++)
      assert.equal((await app.inject(reply)).statusCode, 204)
    assert.equal(
      (await app.inject({ ...reply, payload: { reply: 'Ещё раз' } }))
        .statusCode,
      409,
    )
    assert.deepEqual(sent, ['dev@planner.local 1 Спасибо'])
    const response = await app.inject({
      headers,
      method: 'GET',
      url: '/api/v1/admin/feedback',
    })
    assert.equal(response.headers['cache-control'], 'no-store')
    const inbox = feedbackListSchema.parse(response.json())
    assert.equal(inbox.items.length, 1)
    assert.equal(inbox.items[0]?.reply, 'Спасибо')
    assert.equal(inbox.items[0]?.message, 'Счётчики')
    const second = await app.inject({
      ...submit,
      payload: {
        ...payload,
        mutationId: '01922222-2222-7222-8222-222222222223',
      },
    })
    const retry = {
      ...reply,
      url:
        '/api/v1/admin/feedback/' +
        second.json<{ number: number }>().number +
        '/reply',
    }
    loseResponse = true
    assert.equal((await app.inject(retry)).statusCode, 503)
    loseResponse = false
    assert.equal((await app.inject(retry)).statusCode, 409)
    const current = feedbackListSchema.parse(
      (
        await app.inject({
          headers,
          method: 'GET',
          url: '/api/v1/admin/feedback',
        })
      ).json(),
    )
    const delivery = current.items[0]?.delivery
    assert.equal(delivery?.status, 'uncertain')
    assert.equal(sent.length, 2)
    const api = app
    const repeat = (confirmedAttempt?: string) =>
      api.inject({ ...retry, payload: { ...retry.payload, confirmedAttempt } })
    fail = true
    const rejected = await repeat(delivery?.attemptId)
    assert.equal(rejected.statusCode, 503)
    assert.equal(
      rejected.json<{ error: { code: string } }>().error.code,
      'feedback_retry_rejected',
    )
    const after = feedbackListSchema.parse(
      (
        await app.inject({
          headers,
          method: 'GET',
          url: '/api/v1/admin/feedback',
        })
      ).json(),
    ).items[0]?.delivery
    assert.equal(after?.status, 'uncertain')
    assert.equal(after?.retryOutcome, 'rejected')
    assert.equal(after?.text, delivery?.text)
    fail = false
    assert.equal((await repeat(delivery?.attemptId)).statusCode, 409)
    assert.equal((await repeat(after?.attemptId)).statusCode, 204)
    assert.equal(sent.length, 3)
  })

  void it('lists all application users for the global owner', async () => {
    app = buildApiApp({
      config: createTestConfig(),
      database: null,
      sessionService: new SessionService(new MemorySessionRepository()),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const response = await app.inject({
      headers: {
        'x-actor-user-id': '11111111-1111-4111-8111-111111111111',
        'x-workspace-id': 'workspace-1',
      },
      method: 'GET',
      url: '/api/v1/admin/users',
    })

    assert.equal(response.statusCode, 200)

    const body = adminUserListResponseSchema.parse(response.json())

    assert.equal(body.users.length, 2)
    assert.equal(body.users[0]?.id, '11111111-1111-4111-8111-111111111111')
    assert.equal(body.users[0]?.appRole, 'owner')
    assert.equal(body.users[0]?.lastSeenAt, null)
    assert.equal(body.users[0]?.taskCount, 0)
    assert.equal(body.users[1]?.appRole, 'user')
  })

  void it('lets the global owner permanently delete an application user', async () => {
    const sessionRepository = new MemorySessionRepository()

    app = buildApiApp({
      config: createTestConfig(),
      database: null,
      sessionService: new SessionService(sessionRepository),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const deleteResponse = await app.inject({
      headers: {
        'x-actor-user-id': '11111111-1111-4111-8111-111111111111',
        'x-workspace-id': '22222222-2222-4222-8222-222222222222',
      },
      method: 'DELETE',
      url: '/api/v1/admin/users/44444444-4444-4444-8444-444444444444',
    })

    assert.equal(deleteResponse.statusCode, 204)

    const listResponse = await app.inject({
      headers: {
        'x-actor-user-id': '11111111-1111-4111-8111-111111111111',
        'x-workspace-id': '22222222-2222-4222-8222-222222222222',
      },
      method: 'GET',
      url: '/api/v1/admin/users',
    })
    const users = adminUserListResponseSchema.parse(listResponse.json()).users

    assert.deepEqual(
      users.map((user) => user.id),
      ['11111111-1111-4111-8111-111111111111'],
    )
  })

  void it('protects the global owner from self-deletion', async () => {
    app = buildApiApp({
      config: createTestConfig(),
      database: null,
      sessionService: new SessionService(new MemorySessionRepository()),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const response = await app.inject({
      headers: {
        'x-actor-user-id': '11111111-1111-4111-8111-111111111111',
        'x-workspace-id': '22222222-2222-4222-8222-222222222222',
      },
      method: 'DELETE',
      url: '/api/v1/profile',
    })

    assert.equal(response.statusCode, 400)
    assert.equal(
      apiErrorSchema.parse(response.json()).error.code,
      'owner_account_deletion_forbidden',
    )
  })

  void it('forbids application user management for non-owner role', async () => {
    app = buildApiApp({
      config: createTestConfig({
        API_AUTH_MODE: 'jwt',
        AUTH_JWT_SECRET: 'planner-test-jwt-secret-with-at-least-32-chars',
      }),
      database: null,
      requestAuthenticator: authRequestAuthenticator,
      sessionService: new SessionService(guestSessionRepository),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const response = await app.inject({
      headers: {
        authorization: `Bearer ${AUTH_TOKEN}`,
        'x-workspace-id': 'workspace-guest',
      },
      method: 'GET',
      url: '/api/v1/admin/users',
    })

    assert.equal(response.statusCode, 403)

    const body = apiErrorSchema.parse(response.json())

    assert.equal(body.error.code, 'owner_required')
    const cancel = await app.inject({
      headers: {
        authorization: `Bearer ${AUTH_TOKEN}`,
        'x-workspace-id': 'workspace-guest',
      },
      method: 'POST',
      url: '/api/v1/admin/users/44444444-4444-4444-8444-444444444444/inactivity/cancel',
    })
    assert.equal(cancel.statusCode, 403)
    const headers = {
      authorization: 'Bearer ' + AUTH_TOKEN,
      'x-workspace-id': 'workspace-guest',
    }
    assert.equal(
      (
        await app.inject({
          headers,
          method: 'GET',
          url: '/api/v1/admin/feedback',
        })
      ).statusCode,
      403,
    )
    assert.equal(
      (
        await app.inject({
          headers,
          method: 'POST',
          url: '/api/v1/admin/feedback/1/reply',
          payload: { reply: 'Тест' },
        })
      ).statusCode,
      403,
    )
  })

  void it('updates workspace settings for application admins', async () => {
    const sessionRepository = new MemorySessionRepository()

    app = buildApiApp({
      config: createTestConfig(),
      database: null,
      sessionService: new SessionService(sessionRepository),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const response = await app.inject({
      headers: {
        'x-actor-user-id': '11111111-1111-4111-8111-111111111111',
        'x-workspace-id': '22222222-2222-4222-8222-222222222222',
      },
      method: 'PATCH',
      payload: {
        taskCompletionConfettiEnabled: false,
      },
      url: '/api/v1/admin/workspace-settings',
    })

    assert.equal(response.statusCode, 200)
    assert.deepEqual(workspaceSettingsSchema.parse(response.json()), {
      defaultTimeZone: null,
      taskCompletionConfettiEnabled: false,
    })

    const sessionResponse = await app.inject({
      headers: {
        'x-actor-user-id': '11111111-1111-4111-8111-111111111111',
        'x-workspace-id': '22222222-2222-4222-8222-222222222222',
      },
      method: 'GET',
      url: '/api/v1/session',
    })

    assert.equal(sessionResponse.statusCode, 200)
    assert.equal(
      sessionResponseSchema.parse(sessionResponse.json()).workspaceSettings
        .taskCompletionConfettiEnabled,
      false,
    )
  })

  void it('updates user preferences for the current actor', async () => {
    const sessionRepository = new MemorySessionRepository()

    app = buildApiApp({
      config: createTestConfig(),
      database: null,
      sessionService: new SessionService(sessionRepository),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const response = await app.inject({
      headers: {
        'x-actor-user-id': '11111111-1111-4111-8111-111111111111',
        'x-workspace-id': '22222222-2222-4222-8222-222222222222',
      },
      method: 'PATCH',
      payload: {
        calendarViewMode: 'schedule',
        sharedTaskCreatedNotificationsEnabled: false,
      },
      url: '/api/v1/preferences',
    })

    assert.equal(response.statusCode, 200)
    assert.deepEqual(userPreferencesSchema.parse(response.json()), {
      calendarViewMode: 'schedule',
      defaultTimeZone: null,
      energyMode: 'normal',
      lastSeenTimeZone: null,
      sharedTaskAssignedNotificationsEnabled: true,
      sharedTaskCreatedNotificationsEnabled: false,
      sharedTaskReadyForReviewNotificationsEnabled: true,
      timeZoneMode: 'device',
    })

    const energyResponse = await app.inject({
      headers: {
        'x-actor-user-id': '11111111-1111-4111-8111-111111111111',
        'x-workspace-id': '22222222-2222-4222-8222-222222222222',
      },
      method: 'PATCH',
      payload: {
        energyMode: 'maximum',
      },
      url: '/api/v1/preferences',
    })

    assert.equal(energyResponse.statusCode, 200)
    assert.deepEqual(userPreferencesSchema.parse(energyResponse.json()), {
      calendarViewMode: 'schedule',
      defaultTimeZone: null,
      energyMode: 'maximum',
      lastSeenTimeZone: null,
      sharedTaskAssignedNotificationsEnabled: true,
      sharedTaskCreatedNotificationsEnabled: false,
      sharedTaskReadyForReviewNotificationsEnabled: true,
      timeZoneMode: 'device',
    })

    const notificationsResponse = await app.inject({
      headers: {
        'x-actor-user-id': '11111111-1111-4111-8111-111111111111',
        'x-workspace-id': '22222222-2222-4222-8222-222222222222',
      },
      method: 'PATCH',
      payload: {
        sharedTaskAssignedNotificationsEnabled: false,
        sharedTaskReadyForReviewNotificationsEnabled: false,
      },
      url: '/api/v1/preferences',
    })

    assert.equal(notificationsResponse.statusCode, 200)
    assert.deepEqual(
      userPreferencesSchema.parse(notificationsResponse.json()),
      {
        calendarViewMode: 'schedule',
        defaultTimeZone: null,
        energyMode: 'maximum',
        lastSeenTimeZone: null,
        sharedTaskAssignedNotificationsEnabled: false,
        sharedTaskCreatedNotificationsEnabled: false,
        sharedTaskReadyForReviewNotificationsEnabled: false,
        timeZoneMode: 'device',
      },
    )

    const sessionResponse = await app.inject({
      headers: {
        'x-actor-user-id': '11111111-1111-4111-8111-111111111111',
        'x-workspace-id': '22222222-2222-4222-8222-222222222222',
      },
      method: 'GET',
      url: '/api/v1/session',
    })

    assert.equal(sessionResponse.statusCode, 200)
    assert.deepEqual(
      sessionResponseSchema.parse(sessionResponse.json()).userPreferences,
      {
        calendarViewMode: 'schedule',
        defaultTimeZone: null,
        energyMode: 'maximum',
        lastSeenTimeZone: null,
        sharedTaskAssignedNotificationsEnabled: false,
        sharedTaskCreatedNotificationsEnabled: false,
        sharedTaskReadyForReviewNotificationsEnabled: false,
        timeZoneMode: 'device',
      },
    )
  })

  void it('forbids workspace settings updates for non-admin roles', async () => {
    app = buildApiApp({
      config: createTestConfig({
        API_AUTH_MODE: 'jwt',
        AUTH_JWT_SECRET: 'planner-test-jwt-secret-with-at-least-32-chars',
      }),
      database: null,
      requestAuthenticator: authRequestAuthenticator,
      sessionService: new SessionService(guestSessionRepository),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const response = await app.inject({
      headers: {
        authorization: `Bearer ${AUTH_TOKEN}`,
        'x-workspace-id': 'workspace-guest',
      },
      method: 'PATCH',
      payload: {
        taskCompletionConfettiEnabled: false,
      },
      url: '/api/v1/admin/workspace-settings',
    })

    assert.equal(response.statusCode, 403)
    assert.equal(
      apiErrorSchema.parse(response.json()).error.code,
      'workspace_settings_manage_forbidden',
    )
  })

  void it('creates, updates and lists tasks via the HTTP API', async () => {
    app = buildApiApp({
      config: createTestConfig(),
      database: null,
      lifeSphereService: new LifeSphereService(
        new MemoryLifeSphereRepository(),
      ),
      sessionService: new SessionService(new MemorySessionRepository()),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const sphereResponse = await app.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': 'workspace-1',
      },
      method: 'POST',
      payload: {
        color: '#2f6f62',
        description: 'Inbox processing',
        icon: 'folder',
        name: 'Inbox',
      },
      url: '/api/v1/life-spheres',
    })
    const sphere = lifeSphereRecordSchema.parse(sphereResponse.json())

    const createResponse = await app.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': 'workspace-1',
      },
      method: 'POST',
      payload: {
        dueDate: '2026-04-15',
        icon: 'svg:calendar',
        importance: 'important',
        note: 'first note',
        plannedDate: '2026-04-15',
        plannedEndTime: '10:00',
        plannedStartTime: '09:00',
        project: 'Inbox',
        projectId: sphere.id,
        sphereId: sphere.id,
        title: 'Prepare planner backend',
        urgency: 'urgent',
      },
      url: '/api/v1/tasks',
    })

    assert.equal(createResponse.statusCode, 201)

    const createdTask = taskRecordSchema.parse(createResponse.json())

    assert.equal(createdTask.version, 1)
    assert.equal(createdTask.icon, 'svg:calendar')
    assert.equal(createdTask.importance, 'important')
    assert.equal(createdTask.sphereId, sphere.id)
    assert.equal(createdTask.urgency, 'urgent')
    assert.equal(createdTask.workspaceId, 'workspace-1')

    const detailsResponse = await app.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': 'workspace-1',
      },
      method: 'PATCH',
      payload: {
        dueDate: null,
        expectedVersion: createdTask.version,
        icon: 'svg:check',
        importance: 'not_important',
        note: 'updated note',
        plannedDate: '2026-04-16',
        plannedEndTime: '12:30',
        plannedStartTime: '11:30',
        project: '',
        projectId: null,
        title: 'Prepare planner UI',
        urgency: 'not_urgent',
      },
      url: `/api/v1/tasks/${createdTask.id}`,
    })

    assert.equal(detailsResponse.statusCode, 200)

    const detailsTask = taskRecordSchema.parse(detailsResponse.json())

    assert.equal(detailsTask.version, 2)
    assert.equal(detailsTask.title, 'Prepare planner UI')
    assert.equal(detailsTask.icon, 'svg:check')
    assert.equal(detailsTask.importance, 'not_important')
    assert.equal(detailsTask.note, 'updated note')
    assert.equal(detailsTask.plannedDate, '2026-04-16')
    assert.equal(detailsTask.plannedStartTime, '11:30')
    assert.equal(detailsTask.plannedEndTime, '12:30')
    assert.equal(detailsTask.projectId, null)

    const statusResponse = await app.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': 'workspace-1',
      },
      method: 'PATCH',
      payload: {
        expectedVersion: detailsTask.version,
        status: 'done',
      },
      url: `/api/v1/tasks/${createdTask.id}/status`,
    })

    assert.equal(statusResponse.statusCode, 200)

    const updatedTask = taskRecordSchema.parse(statusResponse.json())

    assert.equal(updatedTask.status, 'done')
    assert.equal(updatedTask.version, 3)

    const statusReplayResponse = await app.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': 'workspace-1',
      },
      method: 'PATCH',
      payload: {
        expectedVersion: detailsTask.version,
        status: 'done',
      },
      url: `/api/v1/tasks/${createdTask.id}/status`,
    })

    assert.equal(statusReplayResponse.statusCode, 409)
    assert.equal(
      apiErrorSchema.parse(statusReplayResponse.json()).error.code,
      'task_version_conflict',
    )
    const unversioned = await app.inject({
      headers: { 'x-actor-user-id': 'user-1', 'x-workspace-id': 'workspace-1' },
      method: 'PATCH',
      payload: { status: 'done' },
      url: `/api/v1/tasks/${createdTask.id}/status`,
    })
    assert.equal(unversioned.statusCode, 200)
    assert.equal(
      taskRecordSchema.parse(unversioned.json()).version,
      updatedTask.version,
    )
    for (const completion of [
      { instantUtc: '2026-12-25', timeZone: 'UTC' },
      { instantUtc: '2026-12-25T16:57:00.000Z', timeZone: 'Bad/Zone' },
    ]) {
      const invalid: { statusCode: number } = await app.inject({
        headers: {
          'x-actor-user-id': 'user-1',
          'x-workspace-id': 'workspace-1',
        },
        method: 'PATCH',
        payload: { status: 'done', completion },
        url: `/api/v1/tasks/${createdTask.id}/status`,
      })
      assert.equal(invalid.statusCode, 400)
    }

    const listResponse = await app.inject({
      headers: {
        'x-workspace-id': 'workspace-1',
      },
      method: 'GET',
      url: '/api/v1/tasks?status=done',
    })

    assert.equal(listResponse.statusCode, 200)

    const tasks = taskListResponseSchema.parse(listResponse.json())

    assert.equal(tasks.length, 1)
    assert.equal(tasks[0]?.id, createdTask.id)

    const pageResponse = await app.inject({
      headers: {
        'x-workspace-id': 'workspace-1',
      },
      method: 'GET',
      url: '/api/v1/tasks/page?status=done&limit=1&offset=0',
    })

    assert.equal(pageResponse.statusCode, 200)

    const taskPage = taskListPageResponseSchema.parse(pageResponse.json())

    assert.equal(taskPage.items.length, 1)
    assert.equal(taskPage.items[0]?.id, createdTask.id)
    assert.equal(taskPage.hasMore, false)
    assert.equal(taskPage.nextOffset, null)

    const getResponse = await app.inject({
      headers: {
        'x-workspace-id': 'workspace-1',
      },
      method: 'GET',
      url: `/api/v1/tasks/${createdTask.id}`,
    })

    assert.equal(getResponse.statusCode, 200)
    assert.equal(taskRecordSchema.parse(getResponse.json()).id, createdTask.id)

    const readModelResponse = await app.inject({
      headers: {
        'x-workspace-id': 'workspace-1',
      },
      method: 'GET',
      url: '/api/v1/tasks/read-model?dateFrom=2026-04-16&dateTo=2026-04-16&activeLimit=10&rangeLimit=10&historyLimit=10',
    })

    assert.equal(readModelResponse.statusCode, 200)

    const taskReadModel = taskReadModelResponseSchema.parse(
      readModelResponse.json(),
    )

    assert.equal(taskReadModel.items.length, 1)
    assert.equal(taskReadModel.totalCount, 1)
    assert.equal(taskReadModel.returnedCount, 1)
    assert.equal(taskReadModel.historyNextCursor, null)
    assert.equal(taskReadModel.sources.active.totalCount, 0)
    assert.equal(taskReadModel.sources.range.totalCount, 1)
    assert.equal(taskReadModel.truncated, false)

    const cursorResponse = await app.inject({
      headers: {
        'x-workspace-id': 'workspace-1',
      },
      method: 'GET',
      url: '/api/v1/tasks/cursor?scope=closed&direction=desc&limit=1',
    })

    assert.equal(cursorResponse.statusCode, 200)

    const cursorPage = taskCursorListResponseSchema.parse(cursorResponse.json())

    assert.equal(cursorPage.items[0]?.id, createdTask.id)
    assert.equal(cursorPage.totalCount, 1)
    assert.equal(cursorPage.truncated, false)

    const invalidCursorResponse = await app.inject({
      headers: {
        'x-workspace-id': 'workspace-1',
      },
      method: 'GET',
      url: '/api/v1/tasks/cursor?cursor=not-a-valid-cursor',
    })

    assert.equal(invalidCursorResponse.statusCode, 400)

    const deleteResponse = await app.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': 'workspace-1',
      },
      method: 'DELETE',
      url: `/api/v1/tasks/${createdTask.id}?expectedVersion=${updatedTask.version}`,
    })

    assert.equal(deleteResponse.statusCode, 204)

    const eventsResponse = await app.inject({
      headers: {
        'x-workspace-id': 'workspace-1',
      },
      method: 'GET',
      url: '/api/v1/task-events?afterEventId=0&limit=10',
    })

    assert.equal(eventsResponse.statusCode, 200)

    const eventsBody = taskEventListResponseSchema.parse(eventsResponse.json())

    assert.equal(eventsBody.nextEventId, 4)
    assert.deepEqual(
      eventsBody.events.map((event) => event.eventType),
      ['task.created', 'task.updated', 'task.status_changed', 'task.deleted'],
    )
    assert.equal(eventsBody.events[0]?.taskId, createdTask.id)

    const deletedListResponse = await app.inject({
      headers: {
        'x-workspace-id': 'workspace-1',
      },
      method: 'GET',
      url: '/api/v1/tasks',
    })

    assert.equal(deletedListResponse.statusCode, 200)

    const deletedTasks = taskListResponseSchema.parse(
      deletedListResponse.json(),
    )

    assert.equal(deletedTasks.length, 0)
  })

  void it('rejects assignees outside shared workspaces', async () => {
    app = buildApiApp({
      config: createTestConfig(),
      database: null,
      sessionService: new SessionService(new MemorySessionRepository()),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const createResponse = await app.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': 'workspace-1',
      },
      method: 'POST',
      payload: {
        assigneeUserId: '44444444-4444-4444-8444-444444444444',
        dueDate: null,
        note: '',
        plannedDate: null,
        plannedEndTime: null,
        plannedStartTime: null,
        project: '',
        projectId: null,
        resource: null,
        sphereId: null,
        title: 'Personal assignment',
      },
      url: '/api/v1/tasks',
    })

    assert.equal(createResponse.statusCode, 400)

    const body = apiErrorSchema.parse(createResponse.json())

    assert.equal(body.error.code, 'task_assignee_shared_workspace_required')
  })

  void it('enforces shared task confirmation workflow and delete permissions', async () => {
    const sessionRepository = new MemorySessionRepository()
    const groupAdminAuthContext = {
      accessToken: 'planner-group-admin-token',
      claims: {
        email: 'group-admin@planner.local',
        payload: {
          email: 'group-admin@planner.local',
          role: 'authenticated',
          sub: '55555555-5555-4555-8555-555555555555',
        },
        role: 'authenticated' as const,
        sub: '55555555-5555-4555-8555-555555555555',
      },
    }
    const observerAuthContext = {
      accessToken: 'planner-observer-token',
      claims: {
        email: 'observer@planner.local',
        payload: {
          email: 'observer@planner.local',
          role: 'authenticated',
          sub: '66666666-6666-4666-8666-666666666666',
        },
        role: 'authenticated' as const,
        sub: '66666666-6666-4666-8666-666666666666',
      },
    }

    app = buildApiApp({
      config: createTestConfig(),
      database: null,
      sessionService: new SessionService(sessionRepository),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const ownerId = '11111111-1111-4111-8111-111111111111'
    const readerId = '44444444-4444-4444-8444-444444444444'
    const groupAdminId = groupAdminAuthContext.claims.sub
    const observerId = observerAuthContext.claims.sub
    const ownerSession = await sessionRepository.resolve({
      actorUserId: ownerId,
      auth: null,
      workspaceId: undefined,
    })
    const sharedWorkspace = await sessionRepository.createSharedWorkspace(
      ownerSession,
      {
        name: 'Team Workspace',
      },
    )
    const sharedSession = await sessionRepository.resolve({
      actorUserId: ownerId,
      auth: null,
      workspaceId: sharedWorkspace.id,
    })

    await sessionRepository.createWorkspaceInvitation(sharedSession, {
      email: 'reader@planner.local',
      groupRole: 'member',
    })
    const readerSession = await sessionRepository.resolve({
      actorUserId: undefined,
      auth: READER_AUTH_CONTEXT,
      workspaceId: undefined,
    })
    const readerInvitations =
      await sessionRepository.listReceivedWorkspaceInvitations(readerSession)
    await sessionRepository.acceptWorkspaceInvitation(
      readerSession,
      readerInvitations[0]!.id,
    )
    await sessionRepository.createWorkspaceInvitation(sharedSession, {
      email: groupAdminAuthContext.claims.email,
      groupRole: 'group_admin',
    })
    const groupAdminSession = await sessionRepository.resolve({
      actorUserId: undefined,
      auth: groupAdminAuthContext,
      workspaceId: undefined,
    })
    const groupAdminInvitations =
      await sessionRepository.listReceivedWorkspaceInvitations(
        groupAdminSession,
      )
    await sessionRepository.acceptWorkspaceInvitation(
      groupAdminSession,
      groupAdminInvitations[0]!.id,
    )
    await sessionRepository.createWorkspaceInvitation(sharedSession, {
      email: observerAuthContext.claims.email,
      groupRole: 'member',
    })
    const observerSession = await sessionRepository.resolve({
      actorUserId: undefined,
      auth: observerAuthContext,
      workspaceId: undefined,
    })
    const observerInvitations =
      await sessionRepository.listReceivedWorkspaceInvitations(observerSession)
    await sessionRepository.acceptWorkspaceInvitation(
      observerSession,
      observerInvitations[0]!.id,
    )
    const sessionRepositoryInternals = sessionRepository as unknown as {
      memberships: Array<{
        groupRole: string | null
        role: string
        userId: string
        workspaceId: string
      }>
    }
    const observerMembership = sessionRepositoryInternals.memberships.find(
      (membership) =>
        membership.userId === observerId &&
        membership.workspaceId === sharedWorkspace.id,
    )

    assert.ok(observerMembership)

    observerMembership.role = 'admin'
    observerMembership.groupRole = 'member'

    const createResponse = await app.inject({
      headers: {
        'x-actor-user-id': ownerId,
        'x-workspace-id': sharedWorkspace.id,
      },
      method: 'POST',
      payload: {
        assigneeUserId: readerId,
        dueDate: null,
        note: 'Awaiting implementation',
        plannedDate: null,
        plannedEndTime: null,
        plannedStartTime: null,
        project: '',
        projectId: null,
        requiresConfirmation: true,
        resource: null,
        sphereId: null,
        title: 'Prepare review',
      },
      url: '/api/v1/tasks',
    })

    assert.equal(createResponse.statusCode, 201)

    const createdTask = taskRecordSchema.parse(createResponse.json())

    assert.equal(createdTask.authorDisplayName, 'Tikondra')
    assert.equal(createdTask.authorUserId, ownerId)
    assert.equal(createdTask.requiresConfirmation, true)

    const forbiddenTaskUpdateResponse = await app.inject({
      headers: {
        'x-actor-user-id': readerId,
        'x-workspace-id': sharedWorkspace.id,
      },
      method: 'PATCH',
      payload: {
        assigneeUserId: readerId,
        dueDate: null,
        expectedVersion: createdTask.version,
        icon: '',
        importance: 'not_important',
        note: 'Attempt to edit confirmed task',
        plannedDate: null,
        plannedEndTime: null,
        plannedStartTime: null,
        project: '',
        projectId: null,
        requiresConfirmation: true,
        resource: null,
        sphereId: null,
        title: 'Prepare review',
        urgency: 'not_urgent',
      },
      url: `/api/v1/tasks/${createdTask.id}`,
    })

    assert.equal(forbiddenTaskUpdateResponse.statusCode, 403)
    assert.equal(
      apiErrorSchema.parse(forbiddenTaskUpdateResponse.json()).error.code,
      'task_manage_forbidden',
    )

    const forbiddenScheduleResponse = await app.inject({
      headers: {
        'x-actor-user-id': readerId,
        'x-workspace-id': sharedWorkspace.id,
      },
      method: 'PATCH',
      payload: {
        expectedVersion: createdTask.version,
        schedule: {
          plannedDate: '2026-04-30',
          plannedEndTime: null,
          plannedStartTime: null,
        },
      },
      url: `/api/v1/tasks/${createdTask.id}/schedule`,
    })

    assert.equal(forbiddenScheduleResponse.statusCode, 403)
    assert.equal(
      apiErrorSchema.parse(forbiddenScheduleResponse.json()).error.code,
      'task_manage_forbidden',
    )

    const forbiddenConfirmationUpdateResponse = await app.inject({
      headers: {
        'x-actor-user-id': readerId,
        'x-workspace-id': sharedWorkspace.id,
      },
      method: 'PATCH',
      payload: {
        assigneeUserId: readerId,
        dueDate: null,
        expectedVersion: createdTask.version,
        icon: '',
        importance: 'not_important',
        note: 'Attempt to bypass review',
        plannedDate: null,
        plannedEndTime: null,
        plannedStartTime: null,
        project: '',
        projectId: null,
        requiresConfirmation: false,
        resource: null,
        sphereId: null,
        title: 'Prepare review',
        urgency: 'not_urgent',
      },
      url: `/api/v1/tasks/${createdTask.id}`,
    })

    assert.equal(forbiddenConfirmationUpdateResponse.statusCode, 403)
    assert.equal(
      apiErrorSchema.parse(forbiddenConfirmationUpdateResponse.json()).error
        .code,
      'task_manage_forbidden',
    )

    const workStatusResponse = await app.inject({
      headers: {
        'x-actor-user-id': readerId,
        'x-workspace-id': sharedWorkspace.id,
      },
      method: 'PATCH',
      payload: {
        expectedVersion: createdTask.version,
        status: 'in_progress',
      },
      url: `/api/v1/tasks/${createdTask.id}/status`,
    })

    assert.equal(workStatusResponse.statusCode, 200)

    const inProgressTask = taskRecordSchema.parse(workStatusResponse.json())

    assert.equal(inProgressTask.status, 'in_progress')

    const groupAdminScheduleResponse = await app.inject({
      headers: {
        'x-actor-user-id': groupAdminId,
        'x-workspace-id': sharedWorkspace.id,
      },
      method: 'PATCH',
      payload: {
        expectedVersion: inProgressTask.version,
        schedule: {
          plannedDate: '2026-04-30',
          plannedEndTime: null,
          plannedStartTime: null,
        },
      },
      url: `/api/v1/tasks/${createdTask.id}/schedule`,
    })

    assert.equal(groupAdminScheduleResponse.statusCode, 200)

    const groupAdminScheduledTask = taskRecordSchema.parse(
      groupAdminScheduleResponse.json(),
    )

    assert.equal(groupAdminScheduledTask.plannedDate, '2026-04-30')

    const groupAdminDoneResponse = await app.inject({
      headers: {
        'x-actor-user-id': groupAdminId,
        'x-workspace-id': sharedWorkspace.id,
      },
      method: 'PATCH',
      payload: {
        expectedVersion: groupAdminScheduledTask.version,
        status: 'done',
      },
      url: `/api/v1/tasks/${createdTask.id}/status`,
    })

    assert.equal(groupAdminDoneResponse.statusCode, 403)
    assert.equal(
      apiErrorSchema.parse(groupAdminDoneResponse.json()).error.code,
      'task_confirmation_required',
    )

    const readyForReviewResponse = await app.inject({
      headers: {
        'x-actor-user-id': readerId,
        'x-workspace-id': sharedWorkspace.id,
      },
      method: 'PATCH',
      payload: {
        expectedVersion: groupAdminScheduledTask.version,
        status: 'ready_for_review',
      },
      url: `/api/v1/tasks/${createdTask.id}/status`,
    })

    assert.equal(readyForReviewResponse.statusCode, 200)

    const readyForReviewTask = taskRecordSchema.parse(
      readyForReviewResponse.json(),
    )

    assert.equal(readyForReviewTask.status, 'ready_for_review')
    assert.equal(readyForReviewTask.completedAt, null)

    const backToInProgressResponse = await app.inject({
      headers: {
        'x-actor-user-id': readerId,
        'x-workspace-id': sharedWorkspace.id,
      },
      method: 'PATCH',
      payload: {
        expectedVersion: readyForReviewTask.version,
        status: 'in_progress',
      },
      url: `/api/v1/tasks/${createdTask.id}/status`,
    })

    assert.equal(backToInProgressResponse.statusCode, 200)

    const reviewedBackTask = taskRecordSchema.parse(
      backToInProgressResponse.json(),
    )

    assert.equal(reviewedBackTask.status, 'in_progress')

    const forbiddenTodoResponse = await app.inject({
      headers: {
        'x-actor-user-id': readerId,
        'x-workspace-id': sharedWorkspace.id,
      },
      method: 'PATCH',
      payload: {
        expectedVersion: reviewedBackTask.version,
        status: 'todo',
      },
      url: `/api/v1/tasks/${createdTask.id}/status`,
    })

    assert.equal(forbiddenTodoResponse.statusCode, 403)
    assert.equal(
      apiErrorSchema.parse(forbiddenTodoResponse.json()).error.code,
      'task_status_forbidden',
    )

    const reviewAgainResponse = await app.inject({
      headers: {
        'x-actor-user-id': readerId,
        'x-workspace-id': sharedWorkspace.id,
      },
      method: 'PATCH',
      payload: {
        expectedVersion: reviewedBackTask.version,
        status: 'ready_for_review',
      },
      url: `/api/v1/tasks/${createdTask.id}/status`,
    })

    assert.equal(reviewAgainResponse.statusCode, 200)

    const reviewedAgainTask = taskRecordSchema.parse(reviewAgainResponse.json())

    assert.equal(reviewedAgainTask.status, 'ready_for_review')

    const forbiddenDoneResponse = await app.inject({
      headers: {
        'x-actor-user-id': readerId,
        'x-workspace-id': sharedWorkspace.id,
      },
      method: 'PATCH',
      payload: {
        expectedVersion: reviewedAgainTask.version,
        status: 'done',
      },
      url: `/api/v1/tasks/${createdTask.id}/status`,
    })

    assert.equal(forbiddenDoneResponse.statusCode, 403)
    assert.equal(
      apiErrorSchema.parse(forbiddenDoneResponse.json()).error.code,
      'task_status_forbidden',
    )

    const forbiddenDeleteResponse = await app.inject({
      headers: {
        'x-actor-user-id': readerId,
        'x-workspace-id': sharedWorkspace.id,
      },
      method: 'DELETE',
      url: `/api/v1/tasks/${createdTask.id}?expectedVersion=${reviewedAgainTask.version}`,
    })

    assert.equal(forbiddenDeleteResponse.statusCode, 403)
    assert.equal(
      apiErrorSchema.parse(forbiddenDeleteResponse.json()).error.code,
      'task_delete_forbidden',
    )

    const ownerDoneResponse = await app.inject({
      headers: {
        'x-actor-user-id': ownerId,
        'x-workspace-id': sharedWorkspace.id,
      },
      method: 'PATCH',
      payload: {
        expectedVersion: reviewedAgainTask.version,
        status: 'done',
      },
      url: `/api/v1/tasks/${createdTask.id}/status`,
    })

    assert.equal(ownerDoneResponse.statusCode, 200)
    assert.equal(
      taskRecordSchema.parse(ownerDoneResponse.json()).status,
      'done',
    )

    const groupAdminAssignedTaskResponse = await app.inject({
      headers: {
        'x-actor-user-id': ownerId,
        'x-workspace-id': sharedWorkspace.id,
      },
      method: 'POST',
      payload: {
        assigneeUserId: groupAdminId,
        dueDate: null,
        note: 'Assigned admin task',
        plannedDate: null,
        plannedEndTime: null,
        plannedStartTime: null,
        project: '',
        projectId: null,
        requiresConfirmation: true,
        resource: null,
        sphereId: null,
        title: 'Admin assignee task',
      },
      url: '/api/v1/tasks',
    })

    assert.equal(groupAdminAssignedTaskResponse.statusCode, 201)

    const groupAdminAssignedTask = taskRecordSchema.parse(
      groupAdminAssignedTaskResponse.json(),
    )

    const groupAdminAssignedUpdateResponse = await app.inject({
      headers: {
        'x-actor-user-id': groupAdminId,
        'x-workspace-id': sharedWorkspace.id,
      },
      method: 'PATCH',
      payload: {
        assigneeUserId: groupAdminId,
        dueDate: null,
        expectedVersion: groupAdminAssignedTask.version,
        icon: '',
        importance: 'not_important',
        note: 'Admin assignee edit attempt',
        plannedDate: null,
        plannedEndTime: null,
        plannedStartTime: null,
        project: '',
        projectId: null,
        requiresConfirmation: true,
        resource: null,
        sphereId: null,
        title: 'Admin assignee task',
        urgency: 'not_urgent',
      },
      url: `/api/v1/tasks/${groupAdminAssignedTask.id}`,
    })

    assert.equal(groupAdminAssignedUpdateResponse.statusCode, 403)
    assert.equal(
      apiErrorSchema.parse(groupAdminAssignedUpdateResponse.json()).error.code,
      'task_manage_forbidden',
    )

    const groupAdminAssignedScheduleResponse = await app.inject({
      headers: {
        'x-actor-user-id': groupAdminId,
        'x-workspace-id': sharedWorkspace.id,
      },
      method: 'PATCH',
      payload: {
        expectedVersion: groupAdminAssignedTask.version,
        schedule: {
          plannedDate: '2026-05-02',
          plannedEndTime: null,
          plannedStartTime: null,
        },
      },
      url: `/api/v1/tasks/${groupAdminAssignedTask.id}/schedule`,
    })

    assert.equal(groupAdminAssignedScheduleResponse.statusCode, 403)
    assert.equal(
      apiErrorSchema.parse(groupAdminAssignedScheduleResponse.json()).error
        .code,
      'task_manage_forbidden',
    )

    const groupAdminAssignedWorkResponse = await app.inject({
      headers: {
        'x-actor-user-id': groupAdminId,
        'x-workspace-id': sharedWorkspace.id,
      },
      method: 'PATCH',
      payload: {
        expectedVersion: groupAdminAssignedTask.version,
        status: 'in_progress',
      },
      url: `/api/v1/tasks/${groupAdminAssignedTask.id}/status`,
    })

    assert.equal(groupAdminAssignedWorkResponse.statusCode, 200)

    const groupAdminAssignedInProgress = taskRecordSchema.parse(
      groupAdminAssignedWorkResponse.json(),
    )

    assert.equal(groupAdminAssignedInProgress.status, 'in_progress')

    const groupAdminAssignedDeleteResponse = await app.inject({
      headers: {
        'x-actor-user-id': groupAdminId,
        'x-workspace-id': sharedWorkspace.id,
      },
      method: 'DELETE',
      url: `/api/v1/tasks/${groupAdminAssignedTask.id}?expectedVersion=${groupAdminAssignedInProgress.version}`,
    })

    assert.equal(groupAdminAssignedDeleteResponse.statusCode, 403)
    assert.equal(
      apiErrorSchema.parse(groupAdminAssignedDeleteResponse.json()).error.code,
      'task_delete_forbidden',
    )

    const openSharedTaskResponse = await app.inject({
      headers: {
        'x-actor-user-id': ownerId,
        'x-workspace-id': sharedWorkspace.id,
      },
      method: 'POST',
      payload: {
        assigneeUserId: readerId,
        dueDate: null,
        note: 'Open shared task',
        plannedDate: null,
        plannedEndTime: null,
        plannedStartTime: null,
        project: '',
        projectId: null,
        requiresConfirmation: false,
        resource: null,
        sphereId: null,
        title: 'Shared task',
      },
      url: '/api/v1/tasks',
    })

    assert.equal(openSharedTaskResponse.statusCode, 201)

    const openSharedTask = taskRecordSchema.parse(openSharedTaskResponse.json())

    const observerUpdateResponse = await app.inject({
      headers: {
        'x-actor-user-id': observerId,
        'x-workspace-id': sharedWorkspace.id,
      },
      method: 'PATCH',
      payload: {
        assigneeUserId: readerId,
        dueDate: null,
        expectedVersion: openSharedTask.version,
        icon: '',
        importance: 'not_important',
        note: 'Observer edit attempt',
        plannedDate: null,
        plannedEndTime: null,
        plannedStartTime: null,
        project: '',
        projectId: null,
        requiresConfirmation: false,
        resource: null,
        sphereId: null,
        title: 'Shared task',
        urgency: 'not_urgent',
      },
      url: `/api/v1/tasks/${openSharedTask.id}`,
    })

    assert.equal(observerUpdateResponse.statusCode, 403)
    assert.equal(
      apiErrorSchema.parse(observerUpdateResponse.json()).error.code,
      'task_manage_forbidden',
    )

    const observerStatusResponse = await app.inject({
      headers: {
        'x-actor-user-id': observerId,
        'x-workspace-id': sharedWorkspace.id,
      },
      method: 'PATCH',
      payload: {
        expectedVersion: openSharedTask.version,
        status: 'ready_for_review',
      },
      url: `/api/v1/tasks/${openSharedTask.id}/status`,
    })

    assert.equal(observerStatusResponse.statusCode, 403)
    assert.equal(
      apiErrorSchema.parse(observerStatusResponse.json()).error.code,
      'task_status_forbidden',
    )

    const observerDeleteResponse = await app.inject({
      headers: {
        'x-actor-user-id': observerId,
        'x-workspace-id': sharedWorkspace.id,
      },
      method: 'DELETE',
      url: `/api/v1/tasks/${openSharedTask.id}?expectedVersion=${openSharedTask.version}`,
    })

    assert.equal(observerDeleteResponse.statusCode, 403)
    assert.equal(
      apiErrorSchema.parse(observerDeleteResponse.json()).error.code,
      'task_delete_forbidden',
    )

    const assigneeUpdateResponse = await app.inject({
      headers: {
        'x-actor-user-id': readerId,
        'x-workspace-id': sharedWorkspace.id,
      },
      method: 'PATCH',
      payload: {
        assigneeUserId: readerId,
        dueDate: null,
        expectedVersion: openSharedTask.version,
        icon: '',
        importance: 'not_important',
        note: 'Assignee edit attempt',
        plannedDate: null,
        plannedEndTime: null,
        plannedStartTime: null,
        project: '',
        projectId: null,
        requiresConfirmation: false,
        resource: null,
        sphereId: null,
        title: 'Shared task',
        urgency: 'not_urgent',
      },
      url: `/api/v1/tasks/${openSharedTask.id}`,
    })

    assert.equal(assigneeUpdateResponse.statusCode, 403)
    assert.equal(
      apiErrorSchema.parse(assigneeUpdateResponse.json()).error.code,
      'task_manage_forbidden',
    )

    const assigneeScheduleResponse = await app.inject({
      headers: {
        'x-actor-user-id': readerId,
        'x-workspace-id': sharedWorkspace.id,
      },
      method: 'PATCH',
      payload: {
        expectedVersion: openSharedTask.version,
        schedule: {
          plannedDate: '2026-05-01',
          plannedEndTime: null,
          plannedStartTime: null,
        },
      },
      url: `/api/v1/tasks/${openSharedTask.id}/schedule`,
    })

    assert.equal(assigneeScheduleResponse.statusCode, 403)
    assert.equal(
      apiErrorSchema.parse(assigneeScheduleResponse.json()).error.code,
      'task_manage_forbidden',
    )

    const assigneeOpenWorkResponse = await app.inject({
      headers: {
        'x-actor-user-id': readerId,
        'x-workspace-id': sharedWorkspace.id,
      },
      method: 'PATCH',
      payload: {
        expectedVersion: openSharedTask.version,
        status: 'in_progress',
      },
      url: `/api/v1/tasks/${openSharedTask.id}/status`,
    })

    assert.equal(assigneeOpenWorkResponse.statusCode, 200)

    const openSharedTaskInProgress = taskRecordSchema.parse(
      assigneeOpenWorkResponse.json(),
    )

    assert.equal(openSharedTaskInProgress.status, 'in_progress')

    const assigneeOpenTodoResponse = await app.inject({
      headers: {
        'x-actor-user-id': readerId,
        'x-workspace-id': sharedWorkspace.id,
      },
      method: 'PATCH',
      payload: {
        expectedVersion: openSharedTaskInProgress.version,
        status: 'todo',
      },
      url: `/api/v1/tasks/${openSharedTask.id}/status`,
    })

    assert.equal(assigneeOpenTodoResponse.statusCode, 403)
    assert.equal(
      apiErrorSchema.parse(assigneeOpenTodoResponse.json()).error.code,
      'task_status_forbidden',
    )

    const readerTaskResponse = await app.inject({
      headers: {
        'x-actor-user-id': readerId,
        'x-workspace-id': sharedWorkspace.id,
      },
      method: 'POST',
      payload: {
        assigneeUserId: null,
        dueDate: null,
        note: '',
        plannedDate: null,
        plannedEndTime: null,
        plannedStartTime: null,
        project: '',
        projectId: null,
        requiresConfirmation: false,
        resource: null,
        sphereId: null,
        title: 'Reader task',
      },
      url: '/api/v1/tasks',
    })

    assert.equal(readerTaskResponse.statusCode, 201)

    const readerTask = taskRecordSchema.parse(readerTaskResponse.json())

    assert.equal(readerTask.authorUserId, readerId)

    const ownerDeleteResponse = await app.inject({
      headers: {
        'x-actor-user-id': ownerId,
        'x-workspace-id': sharedWorkspace.id,
      },
      method: 'DELETE',
      url: `/api/v1/tasks/${readerTask.id}?expectedVersion=${readerTask.version}`,
    })

    assert.equal(ownerDeleteResponse.statusCode, 204)
  })

  void it('creates, updates and lists life spheres via the HTTP API', async () => {
    app = buildApiApp({
      config: createTestConfig(),
      database: null,
      lifeSphereService: new LifeSphereService(
        new MemoryLifeSphereRepository(),
      ),
      sessionService: new SessionService(new MemorySessionRepository()),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const createResponse = await app.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': 'workspace-1',
      },
      method: 'POST',
      payload: {
        color: '#2f6f62',
        description: 'Planner product work',
        icon: 'folder',
        name: 'Planner',
      },
      url: '/api/v1/life-spheres',
    })

    assert.equal(createResponse.statusCode, 201)

    const createdSphere = lifeSphereRecordSchema.parse(createResponse.json())

    assert.equal(createdSphere.name, 'Planner')
    assert.equal(createdSphere.workspaceId, 'workspace-1')

    const updateResponse = await app.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': 'workspace-1',
      },
      method: 'PATCH',
      payload: {
        color: '#3f5f9f',
        description: 'Updated sphere context',
        expectedVersion: createdSphere.version,
        icon: 'target',
        name: 'Planner App',
      },
      url: `/api/v1/life-spheres/${createdSphere.id}`,
    })

    assert.equal(updateResponse.statusCode, 200)

    const updatedSphere = lifeSphereRecordSchema.parse(updateResponse.json())

    assert.equal(updatedSphere.name, 'Planner App')
    assert.equal(updatedSphere.version, 2)

    const listResponse = await app.inject({
      headers: {
        'x-workspace-id': 'workspace-1',
      },
      method: 'GET',
      url: '/api/v1/life-spheres',
    })

    assert.equal(listResponse.statusCode, 200)

    const spheres = lifeSphereListRecordResponseSchema.parse(
      listResponse.json(),
    )

    assert.equal(spheres.length, 1)
    assert.equal(spheres[0]?.id, createdSphere.id)
  })

  void it('creates, lists and deletes task templates via the HTTP API', async () => {
    app = buildApiApp({
      config: createTestConfig(),
      database: null,
      sessionService: new SessionService(new MemorySessionRepository()),
      taskService: new TaskService(new MemoryTaskRepository()),
      taskTemplateService: new TaskTemplateService(
        new MemoryTaskTemplateRepository(),
      ),
    })

    const createResponse = await app.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': 'workspace-1',
      },
      method: 'POST',
      payload: {
        dueDate: null,
        note: 'Reusable checklist',
        plannedDate: null,
        plannedEndTime: null,
        plannedStartTime: null,
        project: '',
        projectId: null,
        title: 'Weekly review',
      },
      url: '/api/v1/task-templates',
    })

    assert.equal(createResponse.statusCode, 201)

    const createdTemplate = taskTemplateRecordSchema.parse(
      createResponse.json(),
    )

    assert.equal(createdTemplate.title, 'Weekly review')
    assert.equal(createdTemplate.workspaceId, 'workspace-1')

    const listResponse = await app.inject({
      headers: {
        'x-workspace-id': 'workspace-1',
      },
      method: 'GET',
      url: '/api/v1/task-templates',
    })

    assert.equal(listResponse.statusCode, 200)

    const templates = taskTemplateListResponseSchema.parse(listResponse.json())

    assert.equal(templates.length, 1)
    assert.equal(templates[0]?.id, createdTemplate.id)

    const deleteResponse = await app.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': 'workspace-1',
      },
      method: 'DELETE',
      url: `/api/v1/task-templates/${createdTemplate.id}`,
    })

    assert.equal(deleteResponse.statusCode, 204)
  })

  void it('creates, lists and manages global icon sets via the HTTP API', async () => {
    const iconAssetDirectory = await mkdtemp(
      path.join(tmpdir(), 'planner-icon-assets-'),
    )

    temporaryDirectories.push(iconAssetDirectory)

    app = buildApiApp({
      config: createTestConfig({
        API_ICON_ASSET_DIR: iconAssetDirectory,
      }),
      database: null,
      emojiSetService: new EmojiSetService(
        new MemoryEmojiSetRepository(),
        new LocalIconAssetStorage(iconAssetDirectory),
      ),
      sessionService: new SessionService(new MemorySessionRepository()),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const createPayload = {
      description: 'Uploaded icons for planning markers',
      items: [
        {
          keywords: ['focus', 'target'],
          label: 'Focus',
          value: `data:image/png;base64,${Buffer.alloc(800 * 1024, 1).toString('base64')}`,
        },
        {
          label: 'Folder',
          value: 'data:image/webp;base64,UklGRg==',
        },
      ],
      title: 'Planner icons',
    }

    assert.ok(Buffer.byteLength(JSON.stringify(createPayload)) > 1024 * 1024)

    const createResponse = await app.inject({
      headers: {
        'x-actor-user-id': DEFAULT_OWNER_USER_ID,
        'x-workspace-id': DEFAULT_OWNER_WORKSPACE_ID,
      },
      method: 'POST',
      payload: createPayload,
      url: '/api/v1/emoji-sets',
    })

    assert.equal(createResponse.statusCode, 201)

    const createdEmojiSet = emojiSetRecordSchema.parse(createResponse.json())

    assert.equal(createdEmojiSet.title, 'Planner icons')
    assert.equal(createdEmojiSet.source, 'custom')
    assert.equal(createdEmojiSet.workspaceId, DEFAULT_OWNER_WORKSPACE_ID)
    assert.equal(createdEmojiSet.items.length, 2)
    assert.equal(createdEmojiSet.items[0]?.kind, 'image')
    assert.equal(createdEmojiSet.items[0]?.shortcode, 'icon-1')
    const iconAssetUrl = createdEmojiSet.items[0]?.value

    assert.ok(iconAssetUrl)
    assert.match(iconAssetUrl, /^\/api\/v1\/icon-assets\/.+\.png$/)

    const iconAssetResponse = await app.inject({
      method: 'GET',
      url: iconAssetUrl,
    })

    assert.equal(iconAssetResponse.statusCode, 200)
    assert.match(
      String(iconAssetResponse.headers['content-type']),
      /^image\/png/,
    )

    const legacyIconAssetFileName =
      '22222222-2222-4222-8222-222222222222-019daf9c-9d3b-7c20-a85f-0004f1fbef25-000-019daf9c-9d3b-77b6-b936-887672ef6a0f.jpg'

    await writeFile(
      path.join(iconAssetDirectory, legacyIconAssetFileName),
      Buffer.from('legacy image'),
    )

    const legacyIconAssetResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/icon-assets/${legacyIconAssetFileName}`,
    })

    assert.equal(legacyIconAssetResponse.statusCode, 200)

    const listResponse = await app.inject({
      headers: {
        'x-workspace-id': 'workspace-1',
      },
      method: 'GET',
      url: '/api/v1/emoji-sets',
    })

    assert.equal(listResponse.statusCode, 200)

    const emojiSets = emojiSetListResponseSchema.parse(listResponse.json())

    assert.equal(emojiSets.length, 1)
    assert.equal(emojiSets[0]?.id, createdEmojiSet.id)

    const crossWorkspaceListResponse = await app.inject({
      headers: {
        'x-workspace-id': 'workspace-2',
      },
      method: 'GET',
      url: '/api/v1/emoji-sets',
    })

    assert.equal(crossWorkspaceListResponse.statusCode, 200)

    const emojiSetsFromOtherWorkspace = emojiSetListResponseSchema.parse(
      crossWorkspaceListResponse.json(),
    )

    assert.equal(emojiSetsFromOtherWorkspace.length, 1)
    assert.equal(emojiSetsFromOtherWorkspace[0]?.id, createdEmojiSet.id)

    const addItemsResponse = await app.inject({
      headers: {
        'x-actor-user-id': DEFAULT_OWNER_USER_ID,
        'x-workspace-id': DEFAULT_OWNER_WORKSPACE_ID,
      },
      method: 'POST',
      payload: {
        items: [
          {
            label: 'Archive',
            value: 'data:image/png;base64,iVBORw0KGgo=',
          },
        ],
      },
      url: `/api/v1/emoji-sets/${createdEmojiSet.id}/items`,
    })

    assert.equal(addItemsResponse.statusCode, 201)

    const updatedEmojiSet = emojiSetRecordSchema.parse(addItemsResponse.json())

    assert.equal(updatedEmojiSet.items.length, 3)
    assert.equal(updatedEmojiSet.items[2]?.shortcode, 'icon-3')
    assert.equal(
      updatedEmojiSet.items[2]?.workspaceId,
      createdEmojiSet.workspaceId,
    )

    const addedIconAsset = updatedEmojiSet.items[2]

    assert.ok(addedIconAsset)

    const deleteItemResponse = await app.inject({
      headers: {
        'x-actor-user-id': DEFAULT_OWNER_USER_ID,
        'x-workspace-id': DEFAULT_OWNER_WORKSPACE_ID,
      },
      method: 'DELETE',
      url: `/api/v1/emoji-sets/${createdEmojiSet.id}/items/${addedIconAsset.id}`,
    })

    assert.equal(deleteItemResponse.statusCode, 204)

    const deletedIconAssetResponse = await app.inject({
      method: 'GET',
      url: addedIconAsset.value,
    })

    assert.equal(deletedIconAssetResponse.statusCode, 404)

    const listAfterItemDeleteResponse = await app.inject({
      headers: {
        'x-workspace-id': 'workspace-1',
      },
      method: 'GET',
      url: '/api/v1/emoji-sets',
    })

    assert.equal(listAfterItemDeleteResponse.statusCode, 200)

    const emojiSetsAfterItemDelete = emojiSetListResponseSchema.parse(
      listAfterItemDeleteResponse.json(),
    )

    assert.equal(emojiSetsAfterItemDelete.length, 1)
    assert.equal(emojiSetsAfterItemDelete[0]?.items.length, 2)

    const deleteSetResponse = await app.inject({
      headers: {
        'x-actor-user-id': DEFAULT_OWNER_USER_ID,
        'x-workspace-id': DEFAULT_OWNER_WORKSPACE_ID,
      },
      method: 'DELETE',
      url: `/api/v1/emoji-sets/${createdEmojiSet.id}`,
    })

    assert.equal(deleteSetResponse.statusCode, 204)

    const deletedSetIconAssetResponse = await app.inject({
      method: 'GET',
      url: iconAssetUrl,
    })

    assert.equal(deletedSetIconAssetResponse.statusCode, 404)

    const listAfterSetDeleteResponse = await app.inject({
      headers: {
        'x-workspace-id': 'workspace-1',
      },
      method: 'GET',
      url: '/api/v1/emoji-sets',
    })

    assert.equal(listAfterSetDeleteResponse.statusCode, 200)

    const emojiSetsAfterSetDelete = emojiSetListResponseSchema.parse(
      listAfterSetDeleteResponse.json(),
    )

    assert.equal(emojiSetsAfterSetDelete.length, 0)
  })

  void it('updates the current user profile and serves uploaded avatars', async () => {
    const profileAssetDirectory = await mkdtemp(
      path.join(tmpdir(), 'planner-profile-assets-'),
    )

    temporaryDirectories.push(profileAssetDirectory)

    app = buildApiApp({
      config: createTestConfig({
        API_ICON_ASSET_DIR: profileAssetDirectory,
      }),
      database: null,
      sessionService: new SessionService(
        new MemorySessionRepository(),
        new LocalProfileAvatarStorage(
          path.join(profileAssetDirectory, 'profiles'),
        ),
      ),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const actorUserId = '11111111-1111-4111-8111-111111111111'
    const workspaceId = '22222222-2222-4222-8222-222222222222'
    const profilePayload = {
      avatarDataUrl: `data:image/png;base64,${Buffer.alloc(900 * 1024, 1).toString('base64')}`,
      displayName: 'Planner Captain',
    }

    assert.ok(Buffer.byteLength(JSON.stringify(profilePayload)) > 1024 * 1024)

    const updateResponse = await app.inject({
      headers: {
        'x-actor-user-id': actorUserId,
        'x-workspace-id': workspaceId,
      },
      method: 'PATCH',
      payload: profilePayload,
      url: '/api/v1/profile',
    })

    assert.equal(updateResponse.statusCode, 200)

    const profile = userProfileSchema.parse(updateResponse.json())

    assert.equal(profile.displayName, 'Planner Captain')
    assert.match(
      profile.avatarUrl ?? '',
      /^\/api\/v1\/profile-assets\/.+\.png$/,
    )

    const avatarResponse = await app.inject({
      method: 'GET',
      url: profile.avatarUrl ?? '',
    })

    assert.equal(avatarResponse.statusCode, 200)
    assert.match(String(avatarResponse.headers['content-type']), /^image\/png/)

    const sessionResponse = await app.inject({
      headers: {
        'x-actor-user-id': actorUserId,
        'x-workspace-id': workspaceId,
      },
      method: 'GET',
      url: '/api/v1/session',
    })

    const session = sessionResponseSchema.parse(sessionResponse.json())

    assert.equal(session.actor.displayName, 'Planner Captain')
    assert.equal(session.actor.avatarUrl, profile.avatarUrl)

    const removeAvatarResponse = await app.inject({
      headers: {
        'x-actor-user-id': actorUserId,
        'x-workspace-id': workspaceId,
      },
      method: 'PATCH',
      payload: {
        removeAvatar: true,
      },
      url: '/api/v1/profile',
    })

    assert.equal(removeAvatarResponse.statusCode, 200)

    const removedProfile = userProfileSchema.parse(removeAvatarResponse.json())

    assert.equal(removedProfile.avatarUrl, null)

    const removedAvatarResponse = await app.inject({
      method: 'GET',
      url: profile.avatarUrl ?? '',
    })

    assert.equal(removedAvatarResponse.statusCode, 404)
  })

  void it('returns a retryable error when icon set repository times out', async () => {
    const timeoutRepository: EmojiSetRepository = {
      addItems() {
        return Promise.reject(
          Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT' }),
        )
      },
      create() {
        return Promise.reject(
          Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT' }),
        )
      },
      deleteItem() {
        return Promise.reject(
          Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT' }),
        )
      },
      deleteSet() {
        return Promise.reject(
          Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT' }),
        )
      },
      getById() {
        return Promise.reject(
          Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT' }),
        )
      },
      listByWorkspace() {
        return Promise.reject(
          Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT' }),
        )
      },
    }

    app = buildApiApp({
      config: createTestConfig(),
      database: null,
      emojiSetService: new EmojiSetService(timeoutRepository),
      sessionService: new SessionService(new MemorySessionRepository()),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const response = await app.inject({
      headers: {
        'x-actor-user-id': DEFAULT_OWNER_USER_ID,
        'x-workspace-id': DEFAULT_OWNER_WORKSPACE_ID,
      },
      method: 'POST',
      payload: {
        items: [
          {
            label: 'Archive',
            value: 'data:image/png;base64,iVBORw0KGgo=',
          },
        ],
      },
      url: '/api/v1/emoji-sets/icon-set-1/items',
    })

    assert.equal(response.statusCode, 503)

    const body = apiErrorSchema.parse(response.json())

    assert.equal(body.error.code, 'database_unavailable')
  })

  void it('forbids icon set management for guest application role', async () => {
    app = buildApiApp({
      config: createTestConfig({
        API_AUTH_MODE: 'jwt',
        AUTH_JWT_SECRET: 'planner-test-jwt-secret-with-at-least-32-chars',
      }),
      database: null,
      emojiSetService: new EmojiSetService(new MemoryEmojiSetRepository()),
      requestAuthenticator: authRequestAuthenticator,
      sessionService: new SessionService(guestSessionRepository),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const response = await app.inject({
      headers: {
        authorization: `Bearer ${AUTH_TOKEN}`,
        'x-workspace-id': 'workspace-guest',
      },
      method: 'POST',
      payload: {
        description: '',
        items: [
          {
            label: 'Focus',
            value: 'data:image/png;base64,iVBORw0KGgo=',
          },
        ],
        title: 'Guest set',
      },
      url: '/api/v1/emoji-sets',
    })

    assert.equal(response.statusCode, 403)

    const body = apiErrorSchema.parse(response.json())

    assert.equal(body.error.code, 'app_admin_required')
  })

  void it('allows non-admin application roles to read global icon sets', async () => {
    const repository = new MemoryEmojiSetRepository()

    await repository.create({
      context: {
        actorUserId: 'user-1',
        auth: null,
        workspaceId: 'workspace-owner',
      },
      input: {
        description: 'Uploaded icons for everyone',
        items: [
          {
            label: 'Focus',
            value: 'data:image/png;base64,iVBORw0KGgo=',
          },
        ],
        title: 'Shared icons',
      },
    })

    app = buildApiApp({
      config: createTestConfig({
        API_AUTH_MODE: 'jwt',
        AUTH_JWT_SECRET: 'planner-test-jwt-secret-with-at-least-32-chars',
      }),
      database: null,
      emojiSetService: new EmojiSetService(repository),
      requestAuthenticator: authRequestAuthenticator,
      sessionService: new SessionService(guestSessionRepository),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const response = await app.inject({
      headers: {
        authorization: `Bearer ${AUTH_TOKEN}`,
        'x-workspace-id': 'workspace-guest',
      },
      method: 'GET',
      url: '/api/v1/emoji-sets',
    })

    assert.equal(response.statusCode, 200)

    const body = emojiSetListResponseSchema.parse(response.json())

    assert.equal(body.length, 1)
    assert.equal(body[0]?.title, 'Shared icons')
    assert.equal(body[0]?.workspaceId, 'workspace-owner')
  })

  void it('reads global icon sets without resolving an authenticated session', async () => {
    const repository = new MemoryEmojiSetRepository()

    await repository.create({
      context: {
        actorUserId: 'user-1',
        auth: null,
        workspaceId: 'workspace-owner',
      },
      input: {
        description: 'Uploaded icons for everyone',
        items: [
          {
            label: 'Focus',
            value: 'data:image/png;base64,iVBORw0KGgo=',
          },
        ],
        title: 'Shared icons',
      },
    })

    const failingSessionRepository: SessionRepository = {
      feedback: new MemorySessionRepository().feedback,
      resolve() {
        return Promise.reject(
          Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT' }),
        )
      },
      cancelInactivity() {
        throw new Error('cancelInactivity should not be called.')
      },
      deleteUserAccount() {
        throw new Error('deleteUserAccount should not be called.')
      },
      createSharedWorkspace() {
        throw new Error('createSharedWorkspace should not be called.')
      },
      updateSharedWorkspace() {
        throw new Error('updateSharedWorkspace should not be called.')
      },
      deleteSharedWorkspace() {
        throw new Error('deleteSharedWorkspace should not be called.')
      },
      leaveSharedWorkspace() {
        throw new Error('leaveSharedWorkspace should not be called.')
      },
      listWorkspaceUsers() {
        throw new Error('listWorkspaceUsers should not be called.')
      },
      listWorkspaceInvitations() {
        throw new Error('listWorkspaceInvitations should not be called.')
      },
      createWorkspaceInvitation() {
        throw new Error('createWorkspaceInvitation should not be called.')
      },
      updateWorkspaceUserGroupRole() {
        throw new Error('updateWorkspaceUserGroupRole should not be called.')
      },
      removeWorkspaceUser() {
        throw new Error('removeWorkspaceUser should not be called.')
      },
      revokeWorkspaceInvitation() {
        throw new Error('revokeWorkspaceInvitation should not be called.')
      },
      listReceivedWorkspaceInvitations() {
        throw new Error(
          'listReceivedWorkspaceInvitations should not be called.',
        )
      },
      acceptWorkspaceInvitation() {
        throw new Error('acceptWorkspaceInvitation should not be called.')
      },
      declineWorkspaceInvitation() {
        throw new Error('declineWorkspaceInvitation should not be called.')
      },
      listAdminUsers() {
        throw new Error('listAdminUsers should not be called.')
      },
      updateAdminUserRole() {
        throw new Error('updateAdminUserRole should not be called.')
      },
      updateWorkspaceSettings() {
        throw new Error('updateWorkspaceSettings should not be called.')
      },
      updateUserPreferences() {
        throw new Error('updateUserPreferences should not be called.')
      },
      updateUserProfile() {
        throw new Error('updateUserProfile should not be called.')
      },
    }

    app = buildApiApp({
      config: createTestConfig({
        API_AUTH_MODE: 'jwt',
        AUTH_JWT_SECRET: 'planner-test-jwt-secret-with-at-least-32-chars',
      }),
      database: null,
      emojiSetService: new EmojiSetService(repository),
      requestAuthenticator: authRequestAuthenticator,
      sessionService: new SessionService(failingSessionRepository),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const response = await app.inject({
      headers: {
        authorization: `Bearer ${AUTH_TOKEN}`,
        'x-workspace-id': 'workspace-guest',
      },
      method: 'GET',
      url: '/api/v1/emoji-sets',
    })

    assert.equal(response.statusCode, 200)

    const body = emojiSetListResponseSchema.parse(response.json())

    assert.equal(body.length, 1)
    assert.equal(body[0]?.title, 'Shared icons')
  })

  void it('returns a typed validation error for malformed requests', async () => {
    app = buildApiApp({
      config: createTestConfig(),
      database: null,
      sessionService: new SessionService(new MemorySessionRepository()),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const response = await app.inject({
      headers: {
        'x-workspace-id': 'workspace-1',
      },
      method: 'GET',
      url: '/api/v1/tasks?status=invalid',
    })

    assert.equal(response.statusCode, 400)

    const body = apiErrorSchema.parse(response.json())

    assert.equal(body.error.code, 'invalid_query')
  })

  void it('сообщает другому клиенту только о сохранённых изменениях в его пространстве', async () => {
    app = buildApiApp({
      config: createTestConfig(),
      database: null,
      sessionService: new SessionService(new MemorySessionRepository()),
      taskService: new TaskService(new MemoryTaskRepository()),
      chaosInboxService: new ChaosInboxService(
        new MemoryChaosInboxRepository(),
      ),
    })
    const session = await app.inject({ url: '/api/v1/session' })
    const headers = {
      'x-actor-user-id': String(session.headers['x-workspace-actor-id']),
      'x-workspace-id': String(session.headers['x-workspace-id']),
      'x-workspace-client': 'reader',
    }
    const url = '/api/v1/workspace-changes?afterEventId=0'
    const initial = await app.inject({ headers, url, payloadAsStream: true })
    assert.equal(initial.statusCode, 200)
    const stream = initial.stream()
    const events = stream[Symbol.asyncIterator]()
    const read = async () => {
      const value: unknown = (await events.next()).value
      return workspaceChangesResponseSchema.parse(
        JSON.parse(String(value).slice(6)),
      )
    }
    const start = await read()
    assert.deepEqual(start.changed, [])
    assert.equal(start.revision, session.headers['x-workspace-revision'])
    const task = { title: 'Проверить', project: '', note: '', resource: -1 }
    const writer = { ...headers, 'x-workspace-client': 'writer' }
    const invalid = await app.inject({
      headers: writer,
      method: 'POST',
      url: '/api/v1/tasks',
      payload: {},
    })
    assert.equal(invalid.statusCode, 400)
    const purchase = {
      headers: writer,
      method: 'POST' as const,
      url: '/api/v1/chaos-inbox',
      payload: { items: [{ kind: 'shopping', text: 'Хлеб' }] },
    }
    assert.equal((await app.inject(purchase)).statusCode, 201)
    const next = await read()
    assert.deepEqual(next.changed, ['shopping'])
    assert.equal(next.nextEventId, 0)
    await app.inject({ ...purchase, headers })
    await app.inject({
      ...purchase,
      headers: { ...writer, 'x-workspace-id': 'workspace-2' },
    })
    const remote = await app.inject({
      headers: writer,
      method: 'POST',
      url: '/api/v1/tasks',
      payload: task,
    })
    assert.equal(remote.statusCode, 201)
    const delta = await read()
    assert.deepEqual(delta.changed, [])
    assert.equal(delta.tasks[0]?.title, task.title)
    assert.ok(delta.nextEventId > 0)
    stream.destroy()
    assert.equal((await app.inject(purchase)).statusCode, 201)
    const resumed = await app.inject({
      headers,
      url: '/api/v1/workspace-changes',
      query: {
        afterEventId: String(delta.nextEventId),
        revision: delta.revision,
      },
      payloadAsStream: true,
    })
    const resumedStream = resumed.stream()
    const value: unknown = (await resumedStream[Symbol.asyncIterator]().next())
      .value
    const missed = workspaceChangesResponseSchema.parse(
      JSON.parse(String(value).slice(6)),
    )
    assert.deepEqual(missed.changed, ['shopping'])
    assert.deepEqual(missed.tasks, [])
    resumedStream.destroy()
  })

  void it('returns task event sync cursor responses', async () => {
    app = buildApiApp({
      config: createTestConfig(),
      database: null,
      sessionService: new SessionService(new MemorySessionRepository()),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const response = await app.inject({
      headers: {
        'x-workspace-id': 'workspace-1',
      },
      method: 'GET',
      url: '/api/v1/task-events?afterEventId=5&limit=50',
    })

    assert.equal(response.statusCode, 200)

    const body = taskEventListResponseSchema.parse(response.json())

    assert.equal(body.nextEventId, 5)
    assert.deepEqual(body.events, [])
  })

  void it('stores browser refresh sessions in an HttpOnly cookie', async () => {
    app = buildApiApp({
      authService: createCookieAuthService(),
      config: createTestConfig({
        API_CORS_ORIGIN: 'http://127.0.0.1:5173',
      }),
      database: null,
      sessionService: new SessionService(new MemorySessionRepository()),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const response = await app.inject({
      headers: {
        origin: 'http://127.0.0.1:5173',
      },
      method: 'POST',
      payload: {
        email: 'auth@example.test',
        password: 'secret-password',
      },
      url: '/api/v1/auth/sign-in',
    })

    assert.equal(response.statusCode, 200)

    const body = authTokenResponseSchema.parse(response.json())
    const setCookie = String(response.headers['set-cookie'])

    assert.equal(body.accessToken, 'access-token-1')
    assert.equal(body.refreshToken, undefined)
    assert.match(setCookie, /planner_refresh_token=refresh-token-1/)
    assert.match(setCookie, /HttpOnly/)
    assert.match(setCookie, /SameSite=Lax/)
    assert.match(setCookie, /Path=\/api\/v1\/auth/)
  })

  void it('rate limits sign-in by IP independently from the email bucket', async () => {
    app = buildApiApp({
      authService: createCookieAuthService(),
      config: createTestConfig(),
      database: null,
      sessionService: new SessionService(new MemorySessionRepository()),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    for (let requestIndex = 0; requestIndex < 50; requestIndex += 1) {
      const response: LightMyRequestResponse = await app.inject({
        method: 'POST',
        payload: {
          email: `distributed-${requestIndex}@example.test`,
          password: 'secret-password',
        },
        url: '/api/v1/auth/sign-in',
      })

      assert.equal(response.statusCode, 200)
    }

    const limitedResponse = await app.inject({
      method: 'POST',
      payload: {
        email: 'distributed-final@example.test',
        password: 'secret-password',
      },
      url: '/api/v1/auth/sign-in',
    })

    assert.equal(limitedResponse.statusCode, 429)
    assert.equal(
      apiErrorSchema.parse(limitedResponse.json()).error.code,
      'rate_limit_exceeded',
    )
  })

  void it('refreshes and clears browser sessions through the refresh cookie', async () => {
    const authService = createCookieAuthService()

    app = buildApiApp({
      authService,
      config: createTestConfig(),
      database: null,
      sessionService: new SessionService(new MemorySessionRepository()),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const refreshResponse = await app.inject({
      headers: {
        cookie: 'planner_refresh_token=refresh-token-cookie',
      },
      method: 'POST',
      payload: {},
      url: '/api/v1/auth/refresh',
    })

    assert.equal(refreshResponse.statusCode, 200)
    assert.deepEqual(authService.refreshTokens, ['refresh-token-cookie'])
    assert.equal(
      authTokenResponseSchema.parse(refreshResponse.json()).refreshToken,
      undefined,
    )
    assert.match(
      String(refreshResponse.headers['set-cookie']),
      /planner_refresh_token=refresh-token-1/,
    )

    const signOutResponse = await app.inject({
      headers: {
        cookie: 'planner_refresh_token=refresh-token-1',
      },
      method: 'POST',
      payload: {},
      url: '/api/v1/auth/sign-out',
    })

    assert.equal(signOutResponse.statusCode, 204)
    assert.deepEqual(authService.revokedRefreshTokens, ['refresh-token-1'])
    assert.match(String(signOutResponse.headers['set-cookie']), /Max-Age=0/)
  })

  void it('keeps body refresh tokens for native auth clients', async () => {
    const authService = createCookieAuthService()

    app = buildApiApp({
      authService,
      config: createTestConfig(),
      database: null,
      sessionService: new SessionService(new MemorySessionRepository()),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const response = await app.inject({
      headers: {
        'x-auth-device-id': 'native-device-1',
        'x-auth-token-transport': 'body',
      },
      method: 'POST',
      payload: {
        email: 'auth@example.test',
        password: 'secret-password',
      },
      url: '/api/v1/auth/sign-in',
    })

    assert.equal(response.statusCode, 200)
    assert.equal(
      authTokenResponseSchema.parse(response.json()).refreshToken,
      'refresh-token-1',
    )
    assert.equal(authService.signInMetadata[0]?.deviceId, 'native-device-1')
    assert.equal(response.headers['set-cookie'], undefined)
  })

  void it('passes a native rotation request id to the auth service', async () => {
    const authService = createCookieAuthService()

    app = buildApiApp({
      authService,
      config: createTestConfig(),
      database: null,
      sessionService: new SessionService(new MemorySessionRepository()),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const response = await app.inject({
      headers: {
        'x-auth-device-id': 'native-device-1',
        'x-auth-token-transport': 'body',
      },
      method: 'POST',
      payload: {
        refreshToken: 'persisted-refresh-token',
        rotationRequestId: '0198f5f2-01d0-7a3f-88cb-9cb66f8f8585',
      },
      url: '/api/v1/auth/refresh',
    })

    assert.equal(response.statusCode, 200)
    assert.deepEqual(authService.refreshRequests, [
      {
        refreshToken: 'persisted-refresh-token',
        rotationRequestId: '0198f5f2-01d0-7a3f-88cb-9cb66f8f8585',
      },
    ])
  })

  void it('issues a fresh browser session after password updates', async () => {
    app = buildApiApp({
      authService: createCookieAuthService(),
      config: createTestConfig(),
      database: null,
      requestAuthenticator: authRequestAuthenticator,
      sessionService: new SessionService(new MemorySessionRepository()),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const response = await app.inject({
      headers: {
        authorization: `Bearer ${AUTH_TOKEN}`,
      },
      method: 'PATCH',
      payload: {
        currentPassword: 'old-password',
        password: 'new-password',
      },
      url: '/api/v1/auth/password',
    })

    assert.equal(response.statusCode, 200)

    const body = authTokenResponseSchema.parse(response.json())
    const setCookie = String(response.headers['set-cookie'])

    assert.equal(body.accessToken, 'access-token-1')
    assert.equal(body.refreshToken, undefined)
    assert.match(setCookie, /planner_refresh_token=refresh-token-1/)
    assert.match(setCookie, /HttpOnly/)
  })

  void it('uses session cookies when remember-session is disabled', async () => {
    app = buildApiApp({
      authService: createCookieAuthService(),
      config: createTestConfig(),
      database: null,
      sessionService: new SessionService(new MemorySessionRepository()),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const response = await app.inject({
      headers: {
        'x-auth-session-persistence': 'session',
      },
      method: 'POST',
      payload: {
        email: 'auth@example.test',
        password: 'secret-password',
      },
      url: '/api/v1/auth/sign-in',
    })
    const setCookie = String(response.headers['set-cookie'])

    assert.equal(response.statusCode, 200)
    assert.match(setCookie, /planner_refresh_token=refresh-token-1/)
    assert.doesNotMatch(setCookie, /Max-Age=/)
    assert.match(setCookie, /HttpOnly/)
  })

  void it('resolves a session without explicit headers', async () => {
    app = buildApiApp({
      config: createTestConfig(),
      database: null,
      sessionService: new SessionService(new MemorySessionRepository()),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/session',
    })

    assert.equal(response.statusCode, 200)

    const body = sessionResponseSchema.parse(response.json())

    assert.equal(body.source, 'default')
    assert.equal(body.actor.email, 'dev@planner.local')
    assert.equal(body.workspace.slug, 'personal')
  })

  void it('returns a retryable error when session resolution times out', async () => {
    const timeoutRepository: SessionRepository = {
      feedback: new MemorySessionRepository().feedback,
      resolve() {
        return Promise.reject(
          Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT' }),
        )
      },
      cancelInactivity() {
        throw new Error('cancelInactivity should not be called.')
      },
      deleteUserAccount() {
        throw new Error('Not implemented.')
      },
      createSharedWorkspace() {
        throw new Error('Not implemented.')
      },
      updateSharedWorkspace() {
        throw new Error('Not implemented.')
      },
      deleteSharedWorkspace() {
        throw new Error('Not implemented.')
      },
      leaveSharedWorkspace() {
        throw new Error('Not implemented.')
      },
      listWorkspaceUsers() {
        throw new Error('Not implemented.')
      },
      listWorkspaceInvitations() {
        throw new Error('Not implemented.')
      },
      createWorkspaceInvitation() {
        throw new Error('Not implemented.')
      },
      updateWorkspaceUserGroupRole() {
        throw new Error('Not implemented.')
      },
      removeWorkspaceUser() {
        throw new Error('Not implemented.')
      },
      revokeWorkspaceInvitation() {
        throw new Error('Not implemented.')
      },
      listReceivedWorkspaceInvitations() {
        throw new Error('Not implemented.')
      },
      acceptWorkspaceInvitation() {
        throw new Error('Not implemented.')
      },
      declineWorkspaceInvitation() {
        throw new Error('Not implemented.')
      },
      listAdminUsers() {
        throw new Error('Not implemented.')
      },
      updateAdminUserRole() {
        throw new Error('Not implemented.')
      },
      updateWorkspaceSettings() {
        throw new Error('Not implemented.')
      },
      updateUserPreferences() {
        throw new Error('Not implemented.')
      },
      updateUserProfile() {
        throw new Error('Not implemented.')
      },
    }

    app = buildApiApp({
      config: createTestConfig(),
      database: null,
      sessionService: new SessionService(timeoutRepository),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/session',
    })

    assert.equal(response.statusCode, 503)

    const body = apiErrorSchema.parse(response.json())

    assert.equal(body.error.code, 'database_unavailable')
  })

  void it('creates a shared workspace for the current actor', async () => {
    app = buildApiApp({
      config: createTestConfig(),
      database: null,
      sessionService: new SessionService(new MemorySessionRepository()),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const response = await app.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': '22222222-2222-4222-8222-222222222222',
      },
      method: 'POST',
      payload: {
        name: 'Family Workspace',
      },
      url: '/api/v1/workspaces/shared',
    })

    assert.equal(response.statusCode, 201)

    const workspace = sessionWorkspaceMembershipSchema.parse(response.json())

    assert.equal(workspace.kind, 'shared')
    assert.equal(workspace.groupRole, 'group_admin')
    assert.equal(workspace.role, 'owner')
    assert.equal(workspace.name, 'Family Workspace')
  })

  void it('renames a shared workspace for its creator', async () => {
    app = buildApiApp({
      config: createTestConfig(),
      database: null,
      sessionService: new SessionService(new MemorySessionRepository()),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const workspaceResponse = await app.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': '22222222-2222-4222-8222-222222222222',
      },
      method: 'POST',
      payload: {
        name: 'Family Workspace',
      },
      url: '/api/v1/workspaces/shared',
    })

    const workspace = sessionWorkspaceMembershipSchema.parse(
      workspaceResponse.json(),
    )
    const renameResponse = await app.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': workspace.id,
      },
      method: 'PATCH',
      payload: {
        name: 'Renamed Workspace',
      },
      url: '/api/v1/workspaces/shared',
    })

    assert.equal(renameResponse.statusCode, 200)

    const renamedWorkspace = sessionWorkspaceMembershipSchema.parse(
      renameResponse.json(),
    )

    assert.equal(renamedWorkspace.name, 'Renamed Workspace')

    const sessionResponse = await app.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': workspace.id,
      },
      method: 'GET',
      url: '/api/v1/session',
    })

    assert.equal(sessionResponse.statusCode, 200)
    assert.equal(
      sessionResponseSchema.parse(sessionResponse.json()).workspace.name,
      'Renamed Workspace',
    )
  })

  void it('deletes a shared workspace for its creator', async () => {
    const sessionRepository = new MemorySessionRepository()

    app = buildApiApp({
      config: createTestConfig(),
      database: null,
      sessionService: new SessionService(sessionRepository),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const workspaceResponse = await app.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': '22222222-2222-4222-8222-222222222222',
      },
      method: 'POST',
      payload: {
        name: 'Family Workspace',
      },
      url: '/api/v1/workspaces/shared',
    })

    const workspace = sessionWorkspaceMembershipSchema.parse(
      workspaceResponse.json(),
    )
    const deleteResponse = await app.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': workspace.id,
      },
      method: 'DELETE',
      url: '/api/v1/workspaces/shared',
    })

    assert.equal(deleteResponse.statusCode, 204)

    const sessionRepositoryInternals = sessionRepository as unknown as {
      memberships: Array<{ workspaceId: string }>
      workspaces: Array<{ id: string }>
    }
    const currentWorkspaces = sessionRepositoryInternals.workspaces.map(
      (item) => item.id,
    )

    assert.equal(currentWorkspaces.includes(workspace.id), false)
    assert.equal(
      sessionRepositoryInternals.memberships.some(
        (item) => item.workspaceId === workspace.id,
      ),
      false,
    )
  })

  void it('forbids renaming a shared workspace for non-creators', async () => {
    const sessionRepository = new MemorySessionRepository()

    app = buildApiApp({
      config: createTestConfig(),
      database: null,
      sessionService: new SessionService(sessionRepository),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const workspaceResponse = await app.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': '22222222-2222-4222-8222-222222222222',
      },
      method: 'POST',
      payload: {
        name: 'Team Workspace',
      },
      url: '/api/v1/workspaces/shared',
    })

    const workspace = sessionWorkspaceMembershipSchema.parse(
      workspaceResponse.json(),
    )

    const inviteResponse = await app.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': workspace.id,
      },
      method: 'POST',
      payload: {
        email: READER_AUTH_CONTEXT.claims.email,
        groupRole: 'member',
      },
      url: '/api/v1/workspace-invitations',
    })

    assert.equal(inviteResponse.statusCode, 201)

    const readerSession = await sessionRepository.resolve({
      actorUserId: undefined,
      auth: READER_AUTH_CONTEXT,
      workspaceId: undefined,
    })
    await sessionRepository.acceptWorkspaceInvitation(
      readerSession,
      workspaceInvitationRecordSchema.parse(inviteResponse.json()).id,
    )

    const renameResponse = await app.inject({
      headers: {
        'x-actor-user-id': READER_AUTH_CONTEXT.claims.sub,
        'x-workspace-id': workspace.id,
      },
      method: 'PATCH',
      payload: {
        name: 'Renamed by Admin',
      },
      url: '/api/v1/workspaces/shared',
    })

    assert.equal(renameResponse.statusCode, 403)
    assert.equal(
      apiErrorSchema.parse(renameResponse.json()).error.code,
      'shared_workspace_creator_required',
    )
  })

  void it('allows all shared workspace participants to collaborate on shopping list items', async () => {
    const sessionRepository = new MemorySessionRepository()

    app = buildApiApp({
      chaosInboxService: new ChaosInboxService(
        new MemoryChaosInboxRepository(),
      ),
      config: createTestConfig(),
      database: null,
      sessionService: new SessionService(sessionRepository),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const workspaceResponse = await app.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': '22222222-2222-4222-8222-222222222222',
      },
      method: 'POST',
      payload: {
        name: 'Family Workspace',
      },
      url: '/api/v1/workspaces/shared',
    })

    const workspace = sessionWorkspaceMembershipSchema.parse(
      workspaceResponse.json(),
    )

    const inviteResponse = await app.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': workspace.id,
      },
      method: 'POST',
      payload: {
        email: READER_AUTH_CONTEXT.claims.email,
        groupRole: 'member',
      },
      url: '/api/v1/workspace-invitations',
    })

    assert.equal(inviteResponse.statusCode, 201)

    const readerSession = await sessionRepository.resolve({
      actorUserId: undefined,
      auth: READER_AUTH_CONTEXT,
      workspaceId: undefined,
    })
    await sessionRepository.acceptWorkspaceInvitation(
      readerSession,
      workspaceInvitationRecordSchema.parse(inviteResponse.json()).id,
    )

    const createResponse = await app.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': workspace.id,
      },
      method: 'POST',
      payload: {
        items: [
          {
            isFavorite: true,
            kind: 'shopping',
            priority: 'high',
            shoppingCategory: 'groceries',
            text: 'Milk',
          },
        ],
      },
      url: '/api/v1/chaos-inbox',
    })

    assert.equal(createResponse.statusCode, 201)

    const createdItem = chaosInboxCreatedRecordResponseSchema.parse(
      createResponse.json(),
    ).items[0]!
    assert.equal(createdItem.isFavorite, true)
    assert.equal(createdItem.priority, 'high')
    assert.equal(createdItem.shoppingCategory, 'groceries')

    const listResponse = await app.inject({
      headers: {
        'x-actor-user-id': READER_AUTH_CONTEXT.claims.sub,
        'x-workspace-id': workspace.id,
      },
      method: 'GET',
      url: '/api/v1/chaos-inbox?kind=shopping&limit=200',
    })

    assert.equal(listResponse.statusCode, 200)
    assert.equal(
      chaosInboxListRecordResponseSchema.parse(listResponse.json()).items
        .length,
      1,
    )

    const updateResponse = await app.inject({
      headers: {
        'x-actor-user-id': READER_AUTH_CONTEXT.claims.sub,
        'x-workspace-id': workspace.id,
      },
      method: 'PATCH',
      payload: {
        isFavorite: false,
        shoppingCategory: 'household',
        status: 'archived',
      },
      url: `/api/v1/chaos-inbox/${createdItem.id}`,
    })

    assert.equal(updateResponse.statusCode, 200)
    const updatedItem = chaosInboxItemRecordSchema.parse(updateResponse.json())
    assert.equal(updatedItem.isFavorite, false)
    assert.equal(updatedItem.shoppingCategory, 'household')
    assert.equal(
      chaosInboxItemRecordSchema.parse(updateResponse.json()).status,
      'archived',
    )

    const deleteResponse = await app.inject({
      headers: {
        'x-actor-user-id': READER_AUTH_CONTEXT.claims.sub,
        'x-workspace-id': workspace.id,
      },
      method: 'DELETE',
      url: `/api/v1/chaos-inbox/${createdItem.id}`,
    })

    assert.equal(deleteResponse.statusCode, 204)
  })

  void it('creates and lists workspace invitations for a shared workspace', async () => {
    app = buildApiApp({
      config: createTestConfig(),
      database: null,
      sessionService: new SessionService(new MemorySessionRepository()),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const workspaceResponse = await app.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': '22222222-2222-4222-8222-222222222222',
      },
      method: 'POST',
      payload: {
        name: 'Family Workspace',
      },
      url: '/api/v1/workspaces/shared',
    })

    const workspace = sessionWorkspaceMembershipSchema.parse(
      workspaceResponse.json(),
    )
    const inviteResponse = await app.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': workspace.id,
      },
      method: 'POST',
      payload: {
        email: 'reader@planner.local',
        groupRole: 'group_admin',
      },
      url: '/api/v1/workspace-invitations',
    })

    assert.equal(inviteResponse.statusCode, 201)

    const invitation = workspaceInvitationRecordSchema.parse(
      inviteResponse.json(),
    )

    assert.equal(invitation.email, 'reader@planner.local')
    assert.equal(invitation.groupRole, 'group_admin')

    const invitationsResponse = await app.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': workspace.id,
      },
      method: 'GET',
      url: '/api/v1/workspace-invitations',
    })

    assert.equal(invitationsResponse.statusCode, 200)

    const invitations = workspaceInvitationListResponseSchema.parse(
      invitationsResponse.json(),
    )

    assert.equal(invitations.invitations.length, 1)
    assert.equal(invitations.invitations[0]?.email, 'reader@planner.local')

    const declineResponse = await app.inject({
      headers: {
        'x-actor-user-id': READER_AUTH_CONTEXT.claims.sub,
        'x-workspace-id': '22222222-2222-4222-8222-222222222222',
      },
      method: 'POST',
      url: `/api/v1/workspace-invitations/${invitation.id}/decline`,
    })

    assert.equal(declineResponse.statusCode, 204)

    const declinedInvitationsResponse = await app.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': workspace.id,
      },
      method: 'GET',
      url: '/api/v1/workspace-invitations',
    })

    assert.equal(declinedInvitationsResponse.statusCode, 200)

    const declinedInvitations = workspaceInvitationListResponseSchema.parse(
      declinedInvitationsResponse.json(),
    )

    assert.equal(declinedInvitations.invitations[0]?.status, 'declined')
  })

  void it('updates workspace participant group roles', async () => {
    const sessionRepository = new MemorySessionRepository()

    app = buildApiApp({
      config: createTestConfig(),
      database: null,
      sessionService: new SessionService(sessionRepository),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const workspaceResponse = await app.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': '22222222-2222-4222-8222-222222222222',
      },
      method: 'POST',
      payload: {
        name: 'Team Workspace',
      },
      url: '/api/v1/workspaces/shared',
    })

    const workspace = sessionWorkspaceMembershipSchema.parse(
      workspaceResponse.json(),
    )

    const inviteResponse = await app.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': workspace.id,
      },
      method: 'POST',
      payload: {
        email: READER_AUTH_CONTEXT.claims.email,
        groupRole: 'member',
      },
      url: '/api/v1/workspace-invitations',
    })

    assert.equal(inviteResponse.statusCode, 201)

    const readerSession = await sessionRepository.resolve({
      actorUserId: undefined,
      auth: READER_AUTH_CONTEXT,
      workspaceId: undefined,
    })
    const receivedInvitations =
      await sessionRepository.listReceivedWorkspaceInvitations(readerSession)
    await sessionRepository.acceptWorkspaceInvitation(
      readerSession,
      receivedInvitations[0]!.id,
    )

    const usersResponse = await app.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': workspace.id,
      },
      method: 'GET',
      url: '/api/v1/workspace-users',
    })

    assert.equal(usersResponse.statusCode, 200)

    const users = workspaceUserListResponseSchema.parse(usersResponse.json())
    const readerMembership = users.users.find(
      (candidate) => candidate.email === READER_AUTH_CONTEXT.claims.email,
    )

    assert.ok(readerMembership)
    assert.equal(readerMembership.groupRole, 'member')
    assert.equal(readerMembership.isOwner, false)

    const memberHeaders = {
      'x-actor-user-id': readerSession.actorUserId,
      'x-workspace-id': workspace.id,
    }
    const memberList = await app.inject({
      headers: memberHeaders,
      method: 'GET',
      url: '/api/v1/workspace-users',
    })
    assert.equal(memberList.statusCode, 200)
    assert.deepEqual(
      workspaceUserListResponseSchema
        .parse(memberList.json())
        .users.map((user) => user.id),
      users.users.map((user) => user.id),
    )
    const promotion = await app.inject({
      headers: memberHeaders,
      method: 'PATCH',
      payload: { groupRole: 'group_admin' },
      url: `/api/v1/workspace-users/${readerMembership.membershipId}/group-role`,
    })
    assert.equal(promotion.statusCode, 403)

    const updateResponse = await app.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': workspace.id,
      },
      method: 'PATCH',
      payload: {
        groupRole: 'senior_member',
      },
      url: `/api/v1/workspace-users/${readerMembership.membershipId}/group-role`,
    })

    assert.equal(updateResponse.statusCode, 200)

    const updatedUser = workspaceUserRecordSchema.parse(updateResponse.json())

    assert.equal(updatedUser.groupRole, 'senior_member')
    assert.equal(updatedUser.isOwner, false)
  })

  void it('accepts matching workspace invitations and revokes task access on removal', async () => {
    const sessionService = new SessionService(
      new MemorySessionRepository(),
      undefined,
      { isVerified: () => Promise.resolve(true) },
    )
    const setupApp = buildApiApp({
      config: createTestConfig(),
      database: null,
      sessionService,
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const workspaceResponse = await setupApp.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': '22222222-2222-4222-8222-222222222222',
      },
      method: 'POST',
      payload: {
        name: 'Team Workspace',
      },
      url: '/api/v1/workspaces/shared',
    })

    const workspace = sessionWorkspaceMembershipSchema.parse(
      workspaceResponse.json(),
    )
    const inviteResponse = await setupApp.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': workspace.id,
      },
      method: 'POST',
      payload: {
        email: AUTH_CONTEXT.claims.email,
        groupRole: 'member',
      },
      url: '/api/v1/workspace-invitations',
    })

    assert.equal(inviteResponse.statusCode, 201)

    await setupApp.close()

    app = buildApiApp({
      config: createTestConfig({
        API_AUTH_MODE: 'jwt',
        AUTH_JWT_SECRET: 'planner-test-jwt-secret-with-at-least-32-chars',
      }),
      database: null,
      requestAuthenticator: authRequestAuthenticator,
      sessionService,
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const receivedInvitationsResponse = await app.inject({
      headers: {
        authorization: `Bearer ${AUTH_TOKEN}`,
      },
      method: 'GET',
      url: '/api/v1/workspace-invitations/me',
    })

    assert.equal(receivedInvitationsResponse.statusCode, 200)

    const receivedInvitations =
      receivedWorkspaceInvitationListResponseSchema.parse(
        receivedInvitationsResponse.json(),
      )

    assert.equal(receivedInvitations.invitations.length, 1)
    assert.equal(receivedInvitations.invitations[0]?.workspace.id, workspace.id)

    const acceptResponse = await app.inject({
      headers: {
        authorization: `Bearer ${AUTH_TOKEN}`,
      },
      method: 'POST',
      url: `/api/v1/workspace-invitations/${receivedInvitations.invitations[0].id}/accept`,
    })

    assert.equal(acceptResponse.statusCode, 204)

    const sessionResponse = await app.inject({
      headers: {
        authorization: `Bearer ${AUTH_TOKEN}`,
        'x-workspace-id': workspace.id,
      },
      method: 'GET',
      url: '/api/v1/session',
    })

    assert.equal(sessionResponse.statusCode, 200)

    const session = sessionResponseSchema.parse(sessionResponse.json())

    assert.equal(session.workspaceId, workspace.id)
    assert.equal(session.actor.email, AUTH_CONTEXT.claims.email)
    assert.ok(
      session.workspaces.some((candidate) => candidate.id === workspace.id),
    )

    const verifyApp = buildApiApp({
      config: createTestConfig(),
      database: null,
      sessionService,
      taskService: new TaskService(new MemoryTaskRepository()),
    })
    const usersResponse = await verifyApp.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': workspace.id,
      },
      method: 'GET',
      url: '/api/v1/workspace-users',
    })

    assert.equal(usersResponse.statusCode, 200)

    const users = workspaceUserListResponseSchema.parse(usersResponse.json())

    const member = users.users.find(
      (candidate) => candidate.email === AUTH_CONTEXT.claims.email,
    )
    assert.ok(member)

    const invitationsResponse = await verifyApp.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': workspace.id,
      },
      method: 'GET',
      url: '/api/v1/workspace-invitations',
    })

    assert.equal(invitationsResponse.statusCode, 200)

    const invitations = workspaceInvitationListResponseSchema.parse(
      invitationsResponse.json(),
    )

    assert.equal(invitations.invitations.length, 0)

    const taskRequest = {
      headers: {
        authorization: `Bearer ${AUTH_TOKEN}`,
        'x-workspace-id': workspace.id,
      },
      method: 'GET',
      url: '/api/v1/tasks',
    } as const
    assert.equal((await app.inject(taskRequest)).statusCode, 200)
    const removal = await verifyApp.inject({
      headers: {
        'x-actor-user-id': 'user-1',
        'x-workspace-id': workspace.id,
      },
      method: 'DELETE',
      url: `/api/v1/workspace-users/${member.membershipId}`,
    })
    assert.equal(removal.statusCode, 204)
    await verifyApp.close()

    const denied = await app.inject(taskRequest)
    assert.equal(denied.statusCode, 403)
    assert.equal(
      apiErrorSchema.parse(denied.json()).error.code,
      'workspace_access_denied',
    )
  })

  void it('serves OpenAPI JSON without request authentication', async () => {
    app = buildApiApp({
      config: createTestConfig({
        API_AUTH_MODE: 'jwt',
        AUTH_JWT_SECRET: 'planner-test-jwt-secret-with-at-least-32-chars',
      }),
      database: null,
      requestAuthenticator: authRequestAuthenticator,
      sessionService: new SessionService(new MemorySessionRepository()),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const response = await app.inject({
      method: 'GET',
      url: '/api/openapi.json',
    })

    assert.equal(response.statusCode, 200)

    const body: {
      components?: {
        schemas?: Record<string, { properties?: Record<string, unknown> }>
      }
      openapi?: string
      paths?: Record<string, unknown>
      servers?: Array<{ url: string }>
    } = response.json()

    assert.equal(body.openapi, '3.0.3')
    for (const origin of ['https://chaotika.ru', 'http://127.0.0.1:3001']) {
      assert.equal(
        new URL(body.servers?.[0]?.url ?? '', `${origin}/api/openapi.json`)
          .href,
        `${origin}/`,
      )
    }
    assert.ok(body.paths?.['/api/public/v1/tasks'])
    assert.ok(body.paths?.['/api/public/v1/shopping'])
    assert.ok(
      Object.keys(body.paths ?? {}).every((path) =>
        path.startsWith('/api/public/v1/'),
      ),
    )
    assert.equal(body.components?.schemas?.UserPreferences, undefined)
    assert.equal(body.components?.schemas?.PushDeviceRecord, undefined)
    for (const url of ['/api/docs/json', '/api/docs/yaml']) {
      const swaggerDocument: { statusCode: number; body: string } =
        await app.inject({ method: 'GET', url })
      assert.equal(swaggerDocument.statusCode, 200)
      assert.ok(swaggerDocument.body.includes('/api/public/v1/tasks'))
      assert.ok(!swaggerDocument.body.includes('/api/v1/'))
      assert.ok(!swaggerDocument.body.includes('UserPreferences'))
    }
    // The complete catalog remains available to development tools and CI.
    assert.ok(app.swagger().paths?.['/api/v1/tasks'])
  })

  void it('serves the Swagger UI with its static security policy', async () => {
    app = buildApiApp({
      config: createTestConfig({
        API_AUTH_MODE: 'jwt',
        AUTH_JWT_SECRET: 'planner-test-jwt-secret-with-at-least-32-chars',
      }),
      database: null,
      requestAuthenticator: authRequestAuthenticator,
      sessionService: new SessionService(new MemorySessionRepository()),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const response = await app.inject({
      method: 'GET',
      url: '/api/docs/',
    })

    assert.equal(response.statusCode, 200)
    assert.match(response.headers['content-type'] ?? '', /^text\/html/)
    assert.match(
      response.headers['content-security-policy'] ?? '',
      /script-src/,
    )
    assert.match(response.payload, /Swagger UI/)

    for (const [asset, contentType] of [
      ['swagger-ui.css', /text\/css/],
      ['swagger-ui-bundle.js', /(?:application|text)\/javascript/],
    ] as const) {
      const staticResponse: typeof response = await app.inject({
        method: 'GET',
        url: `/api/docs/static/${asset}`,
      })
      assert.equal(staticResponse.statusCode, 200)
      assert.match(staticResponse.headers['content-type'] ?? '', contentType)
      assert.ok(staticResponse.rawPayload.length > 0)
    }
  })

  void it('requires a bearer token when request authentication is enabled', async () => {
    app = buildApiApp({
      config: createTestConfig({
        API_AUTH_MODE: 'jwt',
        AUTH_JWT_SECRET: 'planner-test-jwt-secret-with-at-least-32-chars',
      }),
      database: null,
      requestAuthenticator: authRequestAuthenticator,
      sessionService: new SessionService(new MemorySessionRepository()),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/session',
    })

    assert.equal(response.statusCode, 401)

    const body = apiErrorSchema.parse(response.json())

    assert.equal(body.error.code, 'authentication_required')
  })

  void it('trusts forwarded metadata only from configured proxy addresses', async () => {
    app = buildApiApp({
      config: createTestConfig({ API_TRUST_PROXY_HOPS: '1' }),
      database: null,
      sessionService: new SessionService(new MemorySessionRepository()),
      taskService: new TaskService(new MemoryTaskRepository()),
    })
    app.get('/proxy-metadata-test', (request) => ({
      ip: request.ip,
      host: request.host,
      protocol: request.protocol,
    }))
    const headers = {
      host: 'api.example.test',
      'x-forwarded-for': '198.51.100.12, 203.0.113.5',
      'x-forwarded-host': 'forwarded.example.test',
      'x-forwarded-proto': 'https',
    }
    const untrusted = await app.inject({
      url: '/proxy-metadata-test',
      remoteAddress: '192.0.2.10',
      headers,
    })
    assert.equal(untrusted.statusCode, 200)
    assert.deepEqual(untrusted.json(), {
      ip: '192.0.2.10',
      host: 'api.example.test',
      protocol: 'http',
    })
    for (const remoteAddress of ['127.0.0.1', '::1']) {
      const trusted: LightMyRequestResponse = await app.inject({
        url: '/proxy-metadata-test',
        remoteAddress,
        headers,
      })
      assert.equal(trusted.statusCode, 200)
      assert.deepEqual(trusted.json(), {
        ip: '203.0.113.5',
        host: 'forwarded.example.test',
        protocol: 'https',
      })
    }
  })

  void it('rate limits protected requests before request authentication', async () => {
    let authenticateCalls = 0

    app = buildApiApp({
      config: createTestConfig({
        API_AUTH_MODE: 'jwt',
        AUTH_JWT_SECRET: 'planner-test-jwt-secret-with-at-least-32-chars',
      }),
      database: null,
      requestAuthenticator: {
        authenticate() {
          authenticateCalls += 1

          throw new HttpError(
            401,
            'authentication_required',
            'A valid bearer token is required for this request.',
          )
        },
      },
      sessionService: new SessionService(new MemorySessionRepository()),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    let response: LightMyRequestResponse | null = null

    for (let requestIndex = 0; requestIndex <= 600; requestIndex += 1) {
      response = await app.inject({
        method: 'GET',
        url: '/api/v1/session',
      })
    }

    assert.ok(response)
    assert.equal(response.statusCode, 429)
    assert.equal(authenticateCalls, 600)

    const body = apiErrorSchema.parse(response.json())

    assert.equal(body.error.code, 'rate_limit_exceeded')
  })

  void it('resolves session and task writes from authenticated requests', async () => {
    app = buildApiApp({
      config: createTestConfig({
        API_AUTH_MODE: 'jwt',
        AUTH_JWT_SECRET: 'planner-test-jwt-secret-with-at-least-32-chars',
      }),
      database: null,
      requestAuthenticator: authRequestAuthenticator,
      sessionService: new SessionService(new MemorySessionRepository()),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const sessionResponse = await app.inject({
      headers: {
        authorization: `Bearer ${AUTH_TOKEN}`,
        'x-workspace-id': 'workspace-auth',
      },
      method: 'GET',
      url: '/api/v1/session',
    })

    assert.equal(sessionResponse.statusCode, 200)

    const session = sessionResponseSchema.parse(sessionResponse.json())

    assert.equal(session.actor.id, AUTH_CONTEXT.claims.sub)
    assert.equal(session.source, 'access_token')
    assert.equal(session.workspace.id, 'workspace-auth')

    const createResponse = await app.inject({
      headers: {
        authorization: `Bearer ${AUTH_TOKEN}`,
        'x-workspace-id': 'workspace-auth',
      },
      method: 'POST',
      payload: {
        dueDate: null,
        note: 'created under bearer auth',
        plannedDate: null,
        plannedEndTime: null,
        plannedStartTime: null,
        project: '',
        title: 'Authenticated task write',
      },
      url: '/api/v1/tasks',
    })

    assert.equal(createResponse.statusCode, 201)

    const createdTask = taskRecordSchema.parse(createResponse.json())

    assert.equal(createdTask.workspaceId, 'workspace-auth')
  })

  void it('forbids task writes for guest workspace role', async () => {
    app = buildApiApp({
      config: createTestConfig({
        API_AUTH_MODE: 'jwt',
        AUTH_JWT_SECRET: 'planner-test-jwt-secret-with-at-least-32-chars',
      }),
      database: null,
      requestAuthenticator: authRequestAuthenticator,
      sessionService: new SessionService(guestSessionRepository),
      taskService: new TaskService(new MemoryTaskRepository()),
    })

    const response = await app.inject({
      headers: {
        authorization: `Bearer ${AUTH_TOKEN}`,
        'x-workspace-id': 'workspace-guest',
      },
      method: 'POST',
      payload: {
        dueDate: null,
        note: '',
        plannedDate: null,
        plannedEndTime: null,
        plannedStartTime: null,
        project: '',
        title: 'Guest cannot write',
      },
      url: '/api/v1/tasks',
    })

    assert.equal(response.statusCode, 403)

    const body = apiErrorSchema.parse(response.json())

    assert.equal(body.error.code, 'workspace_write_forbidden')
  })
})
