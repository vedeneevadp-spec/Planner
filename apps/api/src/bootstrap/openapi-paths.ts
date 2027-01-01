import * as contracts from '@planner/contracts'
import type { OpenAPIV3 } from 'openapi-types'

import { authorizationQuerySchema } from '../modules/auth/oauth.routes.js'
import { chaosInboxDeleteQuerySchema } from '../modules/chaos-inbox/chaos-inbox.routes.js'
import { dailyPlanQuerySchema } from '../modules/daily-plans/daily-plan.routes.js'
import { feedbackQuerySchema } from '../modules/feedback/feedback.routes.js'
import { weeklyStatsQuerySchema } from '../modules/life-spheres/life-sphere.routes.js'
import { ritualStepDraftDeleteQuerySchema } from '../modules/self-care/self-care.routes.js'
import { adminUserDeleteQuerySchema } from '../modules/session/session.routes.js'
import {
  datePathParameter,
  emojiSetIdParameter,
  emptyResponse,
  errorResponse,
  fileNameParameter,
  habitIdParameter,
  iconAssetIdParameter,
  idPathParameter,
  installationIdParameter,
  invitationIdParameter,
  jsonRequestBody,
  jsonResponse,
  membershipIdParameter,
  parameter,
  positiveIntegerSchema,
  sphereIdParameter,
  taskIdParameter,
  taskTemplateIdParameter,
  userIdParameter,
  zoneIdParameter,
} from './openapi-helpers.js'
import { createIntegrationPaths } from './openapi-integrations.js'
import { contractQueryParameters } from './openapi-schema.js'

export function createPaths(): OpenAPIV3.PathsObject {
  return {
    ...createIntegrationPaths(),
    '/api/health': {
      get: {
        operationId: 'getHealth',
        responses: {
          200: jsonResponse('HealthResponse'),
        },
        summary: 'Get API health status',
        tags: ['health'],
      },
    },
    '/api/ready': {
      get: {
        operationId: 'getReadiness',
        responses: {
          200: jsonResponse('HealthResponse'),
          503: jsonResponse('HealthResponse'),
        },
        summary: 'Get API dependency readiness',
        tags: ['health'],
      },
    },
    '/api/metrics': {
      get: {
        operationId: 'getMetrics',
        responses: {
          200: {
            content: {
              'text/plain': {
                schema: {
                  type: 'string',
                },
              },
            },
            description: 'Prometheus-compatible API metrics.',
          },
        },
        summary: 'Get API runtime metrics',
        tags: ['health'],
      },
    },
    '/api/v1/auth/sign-in': {
      post: {
        operationId: 'signIn',
        parameters: authTokenParameters(),
        description:
          'By default the refresh token is sent in an HttpOnly cookie. Native clients request x-auth-token-transport: body and persist refreshToken plus rotationRequestId. Cookie refresh and sign-out may omit the JSON body.',
        requestBody: jsonRequestBody('AuthSignInInput'),
        responses: {
          401: errorResponse(),
          200: jsonResponse('AuthTokenResponse'),
          400: errorResponse(),
          429: errorResponse(),
        },
        summary: 'Sign in with email and password',
        tags: ['auth'],
      },
    },
    '/api/v1/auth/google/config': {
      get: {
        operationId: 'getGoogleAuthConfig',
        summary: 'Get Google sign-in availability',
        tags: ['auth'],
        responses: { 200: jsonResponse('GoogleAuthConfig') },
      },
    },
    '/api/v1/auth/google/challenge': {
      post: {
        operationId: 'createGoogleAuthChallenge',
        summary: 'Create a device-bound Google sign-in nonce',
        tags: ['auth'],
        parameters: authTokenParameters(),
        responses: {
          200: jsonResponse('GoogleAuthChallenge'),
          400: errorResponse(),
          429: errorResponse(),
          503: errorResponse(),
        },
      },
    },
    '/api/v1/auth/google/sign-in': {
      post: {
        operationId: 'signInWithGoogle',
        summary: 'Verify Google identity and create a Planner session',
        tags: ['auth'],
        description:
          'Requires a fresh device-bound challenge and a Google ID token with its nonce. Existing email accounts require currentPassword on the first link (auth_google_link_required). Uses the same cookie/native token transport as password sign-in.',
        parameters: authTokenParameters(),
        requestBody: jsonRequestBody('GoogleAuthSignInInput'),
        responses: {
          200: jsonResponse('AuthTokenResponse'),
          400: errorResponse(),
          401: errorResponse(),
          409: errorResponse(),
          415: errorResponse(),
          429: errorResponse(),
          503: errorResponse(),
        },
      },
    },
    '/api/v1/auth/sign-up': {
      post: {
        operationId: 'signUp',
        parameters: authTokenParameters(),
        description:
          'By default the refresh token is sent in an HttpOnly cookie. Native clients request x-auth-token-transport: body and persist refreshToken plus rotationRequestId. Cookie refresh and sign-out may omit the JSON body.',
        requestBody: jsonRequestBody('AuthSignUpInput'),
        responses: {
          201: jsonResponse('AuthTokenResponse'),
          400: errorResponse(),
          409: errorResponse(),
          429: errorResponse(),
        },
        summary: 'Create an account with email and password',
        tags: ['auth'],
      },
    },
    '/api/v1/auth/refresh': {
      post: {
        operationId: 'refreshAuthToken',
        parameters: authTokenParameters(),
        description:
          'By default the refresh token is sent in an HttpOnly cookie. Native clients request x-auth-token-transport: body and persist refreshToken plus rotationRequestId. Cookie refresh and sign-out may omit the JSON body.',
        requestBody: jsonRequestBody('AuthRefreshInput'),
        responses: {
          200: jsonResponse('AuthTokenResponse'),
          400: errorResponse(),
          401: errorResponse(),
        },
        summary: 'Refresh an auth session',
        tags: ['auth'],
      },
    },
    '/api/v1/session': {
      get: {
        operationId: 'getSession',
        parameters: [
          parameter('optionalWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        responses: {
          200: jsonResponse('SessionResponse'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          404: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'Resolve current planner session',
        tags: ['session'],
      },
    },
    '/api/v1/backups/export': {
      get: {
        operationId: 'exportUserBackup',
        parameters: workspaceWriteParameters(),
        responses: {
          200: jsonResponse('UserBackupArchive'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          503: errorResponse(),
        },
        security: authenticatedSecurity(),
        summary: 'Export the current personal workspace',
        tags: ['backups'],
      },
    },
    '/api/v1/backups/import/preview': {
      post: {
        operationId: 'previewUserBackupImport',
        parameters: workspaceWriteParameters(),
        requestBody: jsonRequestBody('UserBackupArchiveInput'),
        responses: {
          200: jsonResponse('UserBackupPreviewResponse'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          413: errorResponse(),
        },
        security: authenticatedSecurity(),
        summary: 'Validate a personal workspace backup before restore',
        tags: ['backups'],
      },
    },
    '/api/v1/backups/import/restore': {
      post: {
        operationId: 'restoreUserBackupImport',
        parameters: [
          ...workspaceWriteParameters(),
          {
            description:
              'Stable key used to return the same completed restore result on retry.',
            in: 'header',
            name: 'Idempotency-Key',
            required: true,
            schema: {
              maxLength: 128,
              minLength: 16,
              type: 'string',
            },
          },
        ],
        requestBody: jsonRequestBody('UserBackupRestoreRequest'),
        responses: {
          200: jsonResponse('UserBackupRestoreResponse'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          409: errorResponse(),
          413: errorResponse(),
          422: errorResponse(),
          503: errorResponse(),
        },
        security: authenticatedSecurity(),
        summary: 'Merge a validated backup into the current personal workspace',
        tags: ['backups'],
      },
    },
    '/api/v1/workspaces/shared': {
      delete: createJsonOperation({
        noContentDescription: 'Shared workspace deleted.',
        operationId: 'deleteSharedWorkspace',
        parameters: workspaceWriteParameters(),
        security: authenticatedSecurity(),
        summary: 'Delete the current shared workspace',
        tags: ['session'],
      }),
      patch: createJsonOperation({
        operationId: 'updateSharedWorkspace',
        parameters: workspaceWriteParameters(),
        requestSchema: 'UpdateSharedWorkspaceInput',
        responseSchema: 'SessionWorkspaceMembership',
        security: authenticatedSecurity(),
        summary: 'Rename the current shared workspace',
        tags: ['session'],
      }),
      post: {
        operationId: 'createSharedWorkspace',
        parameters: [
          parameter('optionalWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        requestBody: jsonRequestBody('CreateSharedWorkspaceInput'),
        responses: {
          201: jsonResponse('SessionWorkspaceMembership'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          409: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'Create a shared workspace for the current actor',
        tags: ['session'],
      },
    },
    '/api/v1/workspaces/shared/leave': {
      post: createJsonOperation({
        noContentDescription: 'Shared workspace left.',
        operationId: 'leaveSharedWorkspace',
        parameters: workspaceWriteParameters(),
        security: authenticatedSecurity(),
        summary: 'Leave the current shared workspace',
        tags: ['session'],
      }),
    },
    '/api/v1/feedback': {
      post: {
        operationId: 'submitFeedback',
        tags: ['session'],
        summary: 'Оставить обращение',
        security: [{ bearerAuth: [] }],
        parameters: [
          parameter('requiredWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        requestBody: jsonRequestBody('FeedbackInput'),
        responses: {
          200: jsonResponse('FeedbackReceipt'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          409: errorResponse(),
          429: errorResponse(),
        },
      },
    },
    '/api/v1/admin/feedback': {
      get: {
        operationId: 'listFeedback',
        tags: ['session'],
        summary: 'Обращения для владельца приложения',
        security: [{ bearerAuth: [] }],
        parameters: [
          parameter('requiredWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
          ...contractQueryParameters(feedbackQuerySchema),
        ],
        responses: {
          200: jsonResponse('FeedbackList'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
        },
      },
    },
    '/api/v1/admin/feedback/{number}/reply': {
      post: {
        operationId: 'replyToFeedback',
        tags: ['session'],
        summary: 'Ответить автору обращения',
        security: [{ bearerAuth: [] }],
        parameters: [
          parameter('requiredWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
          {
            name: 'number',
            in: 'path',
            required: true,
            schema: { type: 'integer', minimum: 1, maximum: 2147483647 },
          },
        ],
        requestBody: jsonRequestBody('FeedbackReply'),
        responses: {
          204: emptyResponse('Ответ отправлен'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          404: errorResponse(),
          409: errorResponse(),
          503: errorResponse(),
        },
      },
    },
    '/api/v1/admin/users': {
      get: {
        operationId: 'listAdminUsers',
        parameters: [
          parameter('requiredWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        responses: {
          200: jsonResponse('AdminUserListResponse'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'List application users',
        tags: ['session'],
      },
    },
    '/api/v1/admin/users/{userId}/inactivity/cancel': {
      post: {
        operationId: 'cancelInactivity',
        parameters: [
          userIdParameter(),
          parameter('requiredWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        responses: {
          204: emptyResponse('Inactivity notices cancelled for this period.'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          409: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'Cancel the current inactivity review',
        tags: ['session'],
      },
    },
    '/api/v1/admin/users/{userId}': {
      delete: {
        operationId: 'deleteAdminUserAccount',
        parameters: [
          ...contractQueryParameters(adminUserDeleteQuerySchema),
          userIdParameter(),
          parameter('requiredWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        responses: {
          204: emptyResponse('Application user account deleted.'),
          409: errorResponse(),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          404: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'Permanently delete an application user account',
        tags: ['session'],
      },
    },
    '/api/v1/admin/users/{userId}/role': {
      patch: {
        operationId: 'updateAdminUserRole',
        parameters: [
          userIdParameter(),
          parameter('requiredWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        requestBody: jsonRequestBody('AdminUserRoleUpdateInput'),
        responses: {
          200: jsonResponse('AdminUserRecord'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          404: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'Update application user role',
        tags: ['session'],
      },
    },
    '/api/v1/admin/workspace-settings': {
      patch: {
        operationId: 'updateWorkspaceSettings',
        parameters: [
          parameter('requiredWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        requestBody: jsonRequestBody('WorkspaceSettingsUpdateInput'),
        responses: {
          200: jsonResponse('WorkspaceSettings'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          404: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'Update admin-configurable settings for the current workspace',
        tags: ['session'],
      },
    },
    '/api/v1/workspace-users': {
      get: {
        operationId: 'listWorkspaceUsers',
        parameters: [
          parameter('requiredWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        responses: {
          200: jsonResponse('WorkspaceUserListResponse'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'List active participants in the current workspace',
        tags: ['session'],
      },
    },
    '/api/v1/workspace-users/{membershipId}/group-role': {
      patch: {
        operationId: 'updateWorkspaceUserGroupRole',
        parameters: [
          membershipIdParameter(),
          parameter('requiredWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        requestBody: jsonRequestBody('WorkspaceUserGroupRoleUpdateInput'),
        responses: {
          200: jsonResponse('WorkspaceUserRecord'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          404: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'Update an active workspace participant group role',
        tags: ['session'],
      },
    },
    '/api/v1/workspace-users/{membershipId}': {
      delete: {
        operationId: 'removeWorkspaceUser',
        parameters: [
          membershipIdParameter(),
          parameter('requiredWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        responses: {
          204: {
            description: 'Participant removed.',
          },
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          404: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'Remove an active participant from the current workspace',
        tags: ['session'],
      },
    },
    '/api/v1/workspace-invitations': {
      get: {
        operationId: 'listWorkspaceInvitations',
        parameters: [
          parameter('requiredWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        responses: {
          200: jsonResponse('WorkspaceInvitationListResponse'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'List pending invitations for the current workspace',
        tags: ['session'],
      },
      post: {
        operationId: 'createWorkspaceInvitation',
        parameters: [
          parameter('requiredWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        requestBody: jsonRequestBody('WorkspaceInvitationCreateInput'),
        responses: {
          201: jsonResponse('WorkspaceInvitationRecord'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          409: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'Invite a participant to the current shared workspace',
        tags: ['session'],
      },
    },
    '/api/v1/workspace-invitations/me': {
      get: createJsonOperation({
        operationId: 'listReceivedWorkspaceInvitations',
        parameters: [
          parameter('optionalWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        responseSchema: 'ReceivedWorkspaceInvitationListResponse',
        security: authenticatedSecurity(),
        summary: 'List workspace invitations for the current actor',
        tags: ['session'],
      }),
    },
    '/api/v1/workspace-invitations/{invitationId}': {
      delete: {
        operationId: 'revokeWorkspaceInvitation',
        parameters: [
          invitationIdParameter(),
          parameter('requiredWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        responses: {
          204: {
            description: 'Invitation revoked.',
          },
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          404: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'Revoke a pending workspace invitation',
        tags: ['session'],
      },
    },
    '/api/v1/workspace-invitations/{invitationId}/accept': {
      post: createJsonOperation({
        noContentDescription: 'Invitation accepted.',
        operationId: 'acceptWorkspaceInvitation',
        parameters: [
          invitationIdParameter(),
          parameter('optionalWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        security: authenticatedSecurity(),
        summary: 'Accept a workspace invitation',
        tags: ['session'],
      }),
    },
    '/api/v1/workspace-invitations/{invitationId}/decline': {
      post: createJsonOperation({
        noContentDescription: 'Invitation declined.',
        operationId: 'declineWorkspaceInvitation',
        parameters: [
          invitationIdParameter(),
          parameter('optionalWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        security: authenticatedSecurity(),
        summary: 'Decline a workspace invitation',
        tags: ['session'],
      }),
    },
    '/api/v1/emoji-sets': {
      get: {
        operationId: 'listEmojiSets',
        parameters: [parameter('requiredWorkspaceIdHeader')],
        responses: {
          200: jsonResponse('EmojiSetListResponse'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          503: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'List global icon sets',
        tags: ['emojiSets'],
      },
      post: {
        operationId: 'createEmojiSet',
        parameters: [
          parameter('requiredWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        requestBody: jsonRequestBody('NewEmojiSetInput'),
        responses: {
          201: jsonResponse('EmojiSetRecord'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          409: errorResponse(),
          503: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'Create an icon set',
        tags: ['emojiSets'],
      },
    },
    '/api/v1/emoji-sets/{emojiSetId}': {
      delete: {
        operationId: 'deleteEmojiSet',
        parameters: [
          emojiSetIdParameter(),
          parameter('requiredWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        responses: {
          204: emptyResponse('Icon set deleted.'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          404: errorResponse(),
          503: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'Delete an icon set',
        tags: ['emojiSets'],
      },
      get: {
        operationId: 'getEmojiSet',
        parameters: [
          emojiSetIdParameter(),
          parameter('requiredWorkspaceIdHeader'),
        ],
        responses: {
          200: jsonResponse('EmojiSetRecord'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          404: errorResponse(),
          503: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'Get an icon set',
        tags: ['emojiSets'],
      },
    },
    '/api/v1/emoji-sets/{emojiSetId}/items': {
      post: {
        operationId: 'addEmojiSetItems',
        parameters: [
          emojiSetIdParameter(),
          parameter('requiredWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        requestBody: jsonRequestBody('AddEmojiSetItemsInput'),
        responses: {
          201: jsonResponse('EmojiSetRecord'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          404: errorResponse(),
          409: errorResponse(),
          503: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'Add icons to an icon set',
        tags: ['emojiSets'],
      },
    },
    '/api/v1/emoji-sets/{emojiSetId}/items/{iconAssetId}': {
      delete: {
        operationId: 'deleteEmojiSetItem',
        parameters: [
          emojiSetIdParameter(),
          iconAssetIdParameter(),
          parameter('requiredWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        responses: {
          204: emptyResponse('Icon asset deleted.'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          404: errorResponse(),
          503: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'Delete an icon from an icon set',
        tags: ['emojiSets'],
      },
    },
    '/api/v1/tasks': {
      get: {
        operationId: 'listTasks',
        parameters: [
          { $ref: '#/components/parameters/requiredWorkspaceIdHeader' },
          ...contractQueryParameters(contracts.taskListFiltersSchema),
        ],
        responses: {
          200: jsonResponse('TaskListResponse'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'List tasks in a workspace',
        tags: ['tasks'],
      },
      post: {
        operationId: 'createTask',
        parameters: [
          parameter('requiredWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        requestBody: jsonRequestBody('NewTaskInput'),
        responses: {
          201: jsonResponse('TaskRecord'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'Create a task',
        tags: ['tasks'],
      },
    },
    '/api/v1/tasks/page': {
      get: {
        operationId: 'listTasksPage',
        parameters: [
          { $ref: '#/components/parameters/requiredWorkspaceIdHeader' },
          ...contractQueryParameters(contracts.taskListFiltersSchema),
        ],
        responses: {
          200: jsonResponse('TaskListPageResponse'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'List tasks in a workspace with pagination metadata',
        tags: ['tasks'],
      },
    },
    '/api/v1/tasks/cursor': {
      get: {
        operationId: 'listTasksCursor',
        parameters: [
          { $ref: '#/components/parameters/requiredWorkspaceIdHeader' },
          ...contractQueryParameters(contracts.taskCursorListFiltersSchema),
        ],
        responses: {
          200: jsonResponse('TaskCursorListResponse'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'List a bounded task page using a stable keyset cursor',
        tags: ['tasks'],
      },
    },
    '/api/v1/tasks/read-model': {
      get: {
        operationId: 'getTaskReadModel',
        parameters: [
          { $ref: '#/components/parameters/requiredWorkspaceIdHeader' },
          ...contractQueryParameters(contracts.taskReadModelFiltersSchema),
        ],
        responses: {
          200: jsonResponse('TaskReadModelResponse'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'Load a bounded task snapshot for planner surfaces',
        tags: ['tasks'],
      },
    },
    '/api/v1/workspace-changes': {
      get: {
        operationId: 'watchWorkspaceChanges',
        parameters: [
          { $ref: '#/components/parameters/requiredWorkspaceIdHeader' },
          ...contractQueryParameters(contracts.workspaceChangesQuerySchema),
        ],
        responses: {
          200: {
            description:
              'SSE stream. Each data line is a WorkspaceChangesResponse.',
            content: { 'text/event-stream': { schema: { type: 'string' } } },
          },
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          503: { description: 'Server shutting down' },
        },
        security: [{ bearerAuth: [] }],
        summary: 'Stream workspace changes since a task event cursor',
        tags: ['session'],
      },
    },
    '/api/v1/task-events': {
      get: {
        operationId: 'listTaskEvents',
        parameters: [
          { $ref: '#/components/parameters/requiredWorkspaceIdHeader' },
          ...contractQueryParameters(contracts.taskEventListFiltersSchema),
        ],
        responses: {
          200: jsonResponse('TaskEventListResponse'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'List task events for cursor-based sync',
        tags: ['tasks'],
      },
    },
    '/api/v1/task-templates': {
      get: {
        operationId: 'listTaskTemplates',
        parameters: [parameter('requiredWorkspaceIdHeader')],
        responses: {
          200: jsonResponse('TaskTemplateListResponse'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'List task templates in a workspace',
        tags: ['taskTemplates'],
      },
      post: {
        operationId: 'createTaskTemplate',
        parameters: [
          parameter('requiredWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        requestBody: jsonRequestBody('NewTaskTemplateInput'),
        responses: {
          201: jsonResponse('TaskTemplateRecord'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'Create a task template',
        tags: ['taskTemplates'],
      },
    },
    '/api/v1/task-templates/{templateId}': {
      delete: {
        operationId: 'deleteTaskTemplate',
        parameters: [
          taskTemplateIdParameter(),
          parameter('requiredWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        responses: {
          204: {
            description: 'Task template deleted.',
          },
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          404: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'Soft-delete a task template',
        tags: ['taskTemplates'],
      },
    },
    '/api/v1/tasks/{taskId}': {
      get: {
        operationId: 'getTask',
        parameters: [taskIdParameter(), parameter('requiredWorkspaceIdHeader')],
        responses: {
          200: jsonResponse('TaskRecord'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          404: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'Get a task by id',
        tags: ['tasks'],
      },
      patch: {
        operationId: 'updateTask',
        parameters: [
          taskIdParameter(),
          parameter('requiredWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        requestBody: jsonRequestBody('TaskDetailsUpdateInput'),
        responses: {
          200: jsonResponse('TaskRecord'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          404: errorResponse(),
          409: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'Update task details',
        tags: ['tasks'],
      },
      delete: {
        operationId: 'deleteTask',
        parameters: [
          taskIdParameter(),
          parameter('requiredWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
          {
            in: 'query',
            name: 'expectedVersion',
            required: false,
            schema: positiveIntegerSchema(),
          },
        ],
        responses: {
          204: {
            description: 'Task deleted.',
          },
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          404: errorResponse(),
          409: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'Soft-delete a task',
        tags: ['tasks'],
      },
    },
    '/api/v1/tasks/{taskId}/copy-to-personal': {
      post: {
        operationId: 'copyTaskToPersonal',
        parameters: [
          taskIdParameter(),
          parameter('requiredWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        requestBody: jsonRequestBody('TaskPersonalTransferInput'),
        responses: {
          200: jsonResponse('TaskRecord'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          404: errorResponse(),
          409: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'Create a linked personal copy of a shared task',
        tags: ['tasks'],
      },
    },
    '/api/v1/tasks/{taskId}/move-to-personal': {
      post: {
        operationId: 'moveTaskToPersonal',
        parameters: [
          taskIdParameter(),
          parameter('requiredWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        requestBody: jsonRequestBody('TaskPersonalTransferInput'),
        responses: {
          200: jsonResponse('TaskRecord'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          404: errorResponse(),
          409: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'Move an authored shared task to personal workspace',
        tags: ['tasks'],
      },
    },
    '/api/v1/tasks/{taskId}/next-stage': {
      post: {
        operationId: 'createNextTaskStage',
        parameters: [
          taskIdParameter(),
          parameter('requiredWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        requestBody: jsonRequestBody('TaskNextStageInput'),
        responses: {
          200: jsonResponse('TaskNextStageResponse'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          404: errorResponse(),
          409: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'Create the next task stage in a task chain',
        tags: ['tasks'],
      },
    },
    '/api/v1/tasks/{taskId}/next-stage/undo': {
      post: {
        operationId: 'undoCreateNextTaskStage',
        parameters: [
          taskIdParameter(),
          parameter('requiredWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        requestBody: jsonRequestBody('TaskNextStageUndoInput'),
        responses: {
          200: jsonResponse('TaskNextStageUndoResponse'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          404: errorResponse(),
          409: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'Undo creation of the next task stage',
        tags: ['tasks'],
      },
    },
    '/api/v1/tasks/{taskId}/chain/detach': {
      post: {
        operationId: 'detachTaskFromChain',
        parameters: [
          taskIdParameter(),
          parameter('requiredWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        requestBody: jsonRequestBody('TaskChainDetachInput'),
        responses: {
          200: jsonResponse('TaskRecord'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          404: errorResponse(),
          409: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'Detach a task from its task chain',
        tags: ['tasks'],
      },
    },
    '/api/v1/tasks/{taskId}/chain/close': {
      post: {
        operationId: 'closeTaskChain',
        parameters: [
          taskIdParameter(),
          parameter('requiredWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        requestBody: jsonRequestBody('TaskChainCloseInput'),
        responses: {
          200: jsonResponse('TaskRecord'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          404: errorResponse(),
          409: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'Mark a task chain as completed',
        tags: ['tasks'],
      },
    },
    '/api/v1/tasks/{taskId}/schedule': {
      patch: {
        operationId: 'updateTaskSchedule',
        parameters: [
          taskIdParameter(),
          parameter('requiredWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        requestBody: jsonRequestBody('TaskScheduleUpdateInput'),
        responses: {
          200: jsonResponse('TaskRecord'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          404: errorResponse(),
          409: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'Update task schedule',
        tags: ['tasks'],
      },
    },
    '/api/v1/tasks/{taskId}/checklist': {
      patch: {
        operationId: 'updateTaskChecklist',
        parameters: [
          taskIdParameter(),
          parameter('requiredWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        requestBody: jsonRequestBody('TaskChecklistUpdate'),
        responses: {
          200: jsonResponse('TaskRecord'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          404: errorResponse(),
          409: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'Update task checklist item',
        tags: ['tasks'],
      },
    },
    '/api/v1/tasks/{taskId}/status': {
      patch: {
        operationId: 'updateTaskStatus',
        parameters: [
          taskIdParameter(),
          parameter('requiredWorkspaceIdHeader'),
          parameter('actorUserIdHeader'),
        ],
        requestBody: jsonRequestBody('TaskStatusUpdateInput'),
        responses: {
          200: jsonResponse('TaskRecord'),
          400: errorResponse(),
          401: errorResponse(),
          403: errorResponse(),
          404: errorResponse(),
          409: errorResponse(),
        },
        security: [{ bearerAuth: [] }],
        summary: 'Update task status',
        tags: ['tasks'],
      },
    },
    ...createBacklogPaths(),
  }
}

type ApiParameter = OpenAPIV3.ParameterObject | OpenAPIV3.ReferenceObject

interface JsonOperationInput {
  description?: string
  noContentDescription?: string
  operationId: string
  parameters?: ApiParameter[]
  requestSchema?: string
  responseSchema?: string
  responseStatus?: 200 | 201
  security?: OpenAPIV3.SecurityRequirementObject[]
  summary: string
  tags: string[]
}

function createBacklogPaths(): OpenAPIV3.PathsObject {
  return {
    '/api/v1/alice/webhook': {
      post: createJsonOperation({
        operationId: 'handleAliceWebhook',
        requestSchema: 'AliceWebhookRequest',
        responseSchema: 'AliceWebhookResponse',
        summary: 'Handle an Alice skill webhook request',
        tags: ['alice'],
      }),
    },
    '/api/v1/auth/password': {
      patch: createJsonOperation({
        operationId: 'updatePassword',
        parameters: authTokenParameters(),
        description:
          'By default the refresh token is sent in an HttpOnly cookie. Native clients request x-auth-token-transport: body and persist refreshToken plus rotationRequestId. Cookie refresh and sign-out may omit the JSON body.',
        requestSchema: 'AuthPasswordUpdateInput',
        responseSchema: 'AuthTokenResponse',
        security: authenticatedSecurity(),
        summary: 'Update the authenticated user password',
        tags: ['auth'],
      }),
    },
    '/api/v1/auth/password-reset/confirm': {
      post: createJsonOperation({
        operationId: 'confirmPasswordReset',
        parameters: authTokenParameters(),
        description:
          'By default the refresh token is sent in an HttpOnly cookie. Native clients request x-auth-token-transport: body and persist refreshToken plus rotationRequestId. Cookie refresh and sign-out may omit the JSON body.',
        requestSchema: 'AuthPasswordResetConfirmInput',
        responseSchema: 'AuthTokenResponse',
        summary: 'Complete password reset and issue a new session',
        tags: ['auth'],
      }),
    },
    '/api/v1/auth/password-reset/request': {
      post: createJsonOperation({
        noContentDescription: 'Password reset request accepted.',
        operationId: 'requestPasswordReset',
        requestSchema: 'AuthPasswordResetRequestInput',
        summary: 'Request a password reset email',
        tags: ['auth'],
      }),
    },
    '/api/v1/email-verification': {
      get: createJsonOperation({
        operationId: 'getEmailVerificationStatus',
        responseSchema: 'EmailVerificationStatus',
        security: authenticatedSecurity(),
        summary: 'Read mailbox verification status for the authenticated user',
        tags: ['auth'],
      }),
    },
    '/api/v1/email-verification/request': {
      post: createJsonOperation({
        operationId: 'requestEmailVerification',
        noContentDescription: 'Verification code sent to the account email.',
        security: authenticatedSecurity(),
        summary: 'Send a short-lived mailbox verification code',
        tags: ['auth'],
      }),
    },
    '/api/v1/email-verification/confirm': {
      post: createJsonOperation({
        operationId: 'confirmEmailVerification',
        requestSchema: 'EmailVerificationConfirmInput',
        responseSchema: 'EmailVerificationStatus',
        security: authenticatedSecurity(),
        summary: 'Confirm mailbox ownership with a single-use code',
        tags: ['auth'],
      }),
    },
    '/api/v1/auth/sign-out': {
      post: createJsonOperation({
        noContentDescription: 'Auth session revoked.',
        operationId: 'signOut',
        requestSchema: 'AuthSignOutInput',
        summary: 'Sign out and revoke the browser or device session',
        tags: ['auth'],
      }),
    },
    '/api/v1/planner-search': {
      get: createJsonOperation({
        operationId: 'searchPlanner',
        parameters: [
          { $ref: '#/components/parameters/requiredWorkspaceIdHeader' },
          ...contractQueryParameters(contracts.plannerSearchQuerySchema),
        ],
        responseSchema: 'PlannerSearchResponse',
        security: authenticatedSecurity(),
        summary:
          'Search names and notes in the current workspace, including completed records',
        tags: ['search'],
      }),
    },
    '/api/v1/chaos-inbox': {
      get: createJsonOperation({
        operationId: 'listChaosInboxItems',
        parameters: [
          { $ref: '#/components/parameters/requiredWorkspaceIdHeader' },
          ...contractQueryParameters(contracts.chaosInboxListFiltersSchema),
        ],
        responseSchema: 'ChaosInboxListRecordResponse',
        security: authenticatedSecurity(),
        summary: 'List capture inbox items',
        tags: ['chaosInbox'],
      }),
      post: createJsonOperation({
        operationId: 'createChaosInboxItems',
        parameters: workspaceWriteParameters(),
        requestSchema: 'CreateChaosInboxItemsInput',
        responseSchema: 'ChaosInboxCreatedRecordResponse',
        responseStatus: 201,
        security: authenticatedSecurity(),
        summary: 'Create capture inbox items',
        tags: ['chaosInbox'],
      }),
    },
    '/api/v1/chaos-inbox/{id}': {
      delete: createJsonOperation({
        noContentDescription: 'Capture inbox item deleted.',
        operationId: 'deleteChaosInboxItem',
        parameters: [
          idPathParameter('id'),
          ...workspaceWriteParameters(),
          ...contractQueryParameters(chaosInboxDeleteQuerySchema),
        ],
        security: authenticatedSecurity(),
        summary: 'Delete a capture inbox item',
        tags: ['chaosInbox'],
      }),
      patch: createJsonOperation({
        operationId: 'updateChaosInboxItem',
        parameters: [idPathParameter('id'), ...workspaceWriteParameters()],
        requestSchema: 'ChaosInboxItemUpdateInput',
        responseSchema: 'ChaosInboxItemRecord',
        security: authenticatedSecurity(),
        summary: 'Update capture inbox item metadata',
        tags: ['chaosInbox'],
      }),
    },
    '/api/v1/chaos-inbox/{id}/convert-to-task': {
      post: createJsonOperation({
        operationId: 'convertChaosInboxItemToTask',
        parameters: [idPathParameter('id'), ...workspaceWriteParameters()],
        responseSchema: 'ChaosInboxConvertToTaskRecordResponse',
        security: authenticatedSecurity(),
        summary: 'Convert a capture inbox item to a task',
        tags: ['chaosInbox'],
      }),
    },
    '/api/v1/chaos-inbox/bulk-convert-to-tasks': {
      post: createJsonOperation({
        operationId: 'bulkConvertChaosInboxItemsToTasks',
        parameters: workspaceWriteParameters(),
        requestSchema: 'IdListInput',
        responseSchema: 'ChaosInboxConvertToTaskRecordResponseList',
        security: authenticatedSecurity(),
        summary: 'Convert multiple capture inbox items to tasks',
        tags: ['chaosInbox'],
      }),
    },
    '/api/v1/chaos-inbox/bulk-delete': {
      post: createJsonOperation({
        noContentDescription: 'Capture inbox items deleted.',
        operationId: 'bulkDeleteChaosInboxItems',
        parameters: workspaceWriteParameters(),
        requestSchema: 'IdListInput',
        security: authenticatedSecurity(),
        summary: 'Delete multiple capture inbox items',
        tags: ['chaosInbox'],
      }),
    },
    '/api/v1/chaos-inbox/bulk-update': {
      post: createJsonOperation({
        operationId: 'bulkUpdateChaosInboxItems',
        parameters: workspaceWriteParameters(),
        requestSchema: 'ChaosInboxBulkUpdateInput',
        responseSchema: 'ChaosInboxCreatedRecordResponse',
        security: authenticatedSecurity(),
        summary: 'Update multiple capture inbox items',
        tags: ['chaosInbox'],
      }),
    },
    '/api/v1/cleaning': {
      get: createJsonOperation({
        operationId: 'listCleaningPlan',
        parameters: workspaceReadParameters(),
        responseSchema: 'CleaningListResponse',
        security: authenticatedSecurity(),
        summary: 'List cleaning zones, tasks, state and history',
        tags: ['cleaning'],
      }),
    },
    '/api/v1/cleaning/today': {
      get: createJsonOperation({
        operationId: 'getCleaningToday',
        parameters: [
          { $ref: '#/components/parameters/requiredWorkspaceIdHeader' },
          ...contractQueryParameters(contracts.cleaningTodayQuerySchema),
        ],
        responseSchema: 'CleaningTodayResponse',
        security: authenticatedSecurity(),
        summary: 'Get due cleaning tasks for a date',
        tags: ['cleaning'],
      }),
    },
    '/api/v1/cleaning/seed': {
      post: createJsonOperation({
        operationId: 'seedCleaningPlan',
        parameters: cleaningWriteParameters(),
        requestSchema: 'CleaningSeedInput',
        responseSchema: 'CleaningListResponse',
        responseStatus: 201,
        security: authenticatedSecurity(),
        summary: 'Create a cleaning starter plan atomically',
        tags: ['cleaning'],
      }),
    },
    '/api/v1/cleaning/tasks': {
      post: createJsonOperation({
        operationId: 'createCleaningTask',
        parameters: cleaningWriteParameters(),
        requestSchema: 'NewCleaningTaskInput',
        responseSchema: 'CleaningTaskRecord',
        responseStatus: 201,
        security: authenticatedSecurity(),
        summary: 'Create a cleaning task',
        tags: ['cleaning'],
      }),
    },
    '/api/v1/cleaning/tasks/{taskId}': {
      delete: createJsonOperation({
        noContentDescription: 'Cleaning task deleted.',
        operationId: 'deleteCleaningTask',
        parameters: [taskIdParameter(), ...cleaningWriteParameters()],
        requestSchema: 'CleaningTaskDeleteInput',
        security: authenticatedSecurity(),
        summary: 'Delete a cleaning task',
        tags: ['cleaning'],
      }),
      patch: createJsonOperation({
        operationId: 'updateCleaningTask',
        parameters: [taskIdParameter(), ...cleaningWriteParameters()],
        requestSchema: 'CleaningTaskUpdateInput',
        responseSchema: 'CleaningTaskRecord',
        security: authenticatedSecurity(),
        summary: 'Update a cleaning task',
        tags: ['cleaning'],
      }),
    },
    '/api/v1/cleaning/tasks/{taskId}/complete': {
      post: cleaningTaskActionOperation('completeCleaningTask', 'Complete'),
    },
    '/api/v1/cleaning/tasks/{taskId}/postpone': {
      post: cleaningTaskActionOperation('postponeCleaningTask', 'Postpone'),
    },
    '/api/v1/cleaning/tasks/{taskId}/skip': {
      post: cleaningTaskActionOperation('skipCleaningTask', 'Skip'),
    },
    '/api/v1/cleaning/zones': {
      post: createJsonOperation({
        operationId: 'createCleaningZone',
        parameters: cleaningWriteParameters(),
        requestSchema: 'NewCleaningZoneInput',
        responseSchema: 'CleaningZoneRecord',
        responseStatus: 201,
        security: authenticatedSecurity(),
        summary: 'Create a cleaning zone',
        tags: ['cleaning'],
      }),
    },
    '/api/v1/cleaning/zones/{zoneId}': {
      delete: createJsonOperation({
        noContentDescription: 'Cleaning zone deleted.',
        operationId: 'deleteCleaningZone',
        parameters: [zoneIdParameter(), ...cleaningWriteParameters()],
        requestSchema: 'CleaningZoneDeleteInput',
        security: authenticatedSecurity(),
        summary: 'Delete a cleaning zone',
        tags: ['cleaning'],
      }),
      patch: createJsonOperation({
        operationId: 'updateCleaningZone',
        parameters: [zoneIdParameter(), ...cleaningWriteParameters()],
        requestSchema: 'CleaningZoneUpdateInput',
        responseSchema: 'CleaningZoneRecord',
        security: authenticatedSecurity(),
        summary: 'Update a cleaning zone',
        tags: ['cleaning'],
      }),
    },
    '/api/v1/daily-plan': {
      get: createJsonOperation({
        operationId: 'getDailyPlan',
        parameters: [
          { $ref: '#/components/parameters/requiredWorkspaceIdHeader' },
          ...contractQueryParameters(dailyPlanQuerySchema),
        ],
        responseSchema: 'DailyPlanRecord',
        security: authenticatedSecurity(),
        summary: 'Get daily plan for a date',
        tags: ['dailyPlan'],
      }),
      put: createJsonOperation({
        operationId: 'saveDailyPlan',
        parameters: [
          { $ref: '#/components/parameters/requiredWorkspaceIdHeader' },
          { $ref: '#/components/parameters/actorUserIdHeader' },
          ...contractQueryParameters(dailyPlanQuerySchema),
        ],
        requestSchema: 'DailyPlanUpsertInput',
        responseSchema: 'DailyPlanRecord',
        security: authenticatedSecurity(),
        summary: 'Save daily plan for a date',
        tags: ['dailyPlan'],
      }),
    },
    '/api/v1/daily-plan/auto-build': {
      post: createJsonOperation({
        operationId: 'autoBuildDailyPlan',
        parameters: workspaceWriteParameters(),
        requestSchema: 'DailyPlanAutoBuildInput',
        responseSchema: 'DailyPlanRecord',
        security: authenticatedSecurity(),
        summary: 'Build a daily plan automatically',
        tags: ['dailyPlan'],
      }),
    },
    '/api/v1/daily-plan/unload': {
      post: createJsonOperation({
        operationId: 'unloadDailyPlan',
        parameters: workspaceReadParameters(),
        requestSchema: 'DailyPlanUnloadInput',
        responseSchema: 'DailyPlanUnloadResponse',
        security: authenticatedSecurity(),
        summary: 'Suggest daily plan unload actions',
        tags: ['dailyPlan'],
      }),
    },
    '/api/v1/habits': {
      get: createJsonOperation({
        operationId: 'listHabits',
        parameters: workspaceReadParameters(),
        responseSchema: 'HabitListResponse',
        security: authenticatedSecurity(),
        summary: 'List habits in a workspace',
        tags: ['habits'],
      }),
      post: createJsonOperation({
        operationId: 'createHabit',
        parameters: workspaceWriteParameters(),
        requestSchema: 'NewHabitInput',
        responseSchema: 'HabitRecord',
        responseStatus: 201,
        security: authenticatedSecurity(),
        summary: 'Create a habit',
        tags: ['habits'],
      }),
    },
    '/api/v1/habits/stats': {
      get: createJsonOperation({
        operationId: 'getHabitStats',
        parameters: [
          { $ref: '#/components/parameters/requiredWorkspaceIdHeader' },
          ...contractQueryParameters(contracts.habitStatsQuerySchema),
        ],
        responseSchema: 'HabitStatsResponse',
        security: authenticatedSecurity(),
        summary: 'Get habit statistics for a date range',
        tags: ['habits'],
      }),
    },
    '/api/v1/habits/today': {
      get: createJsonOperation({
        operationId: 'getHabitsToday',
        parameters: [
          { $ref: '#/components/parameters/requiredWorkspaceIdHeader' },
          ...contractQueryParameters(contracts.habitTodayQuerySchema),
        ],
        responseSchema: 'HabitTodayResponse',
        security: authenticatedSecurity(),
        summary: 'Get habits due for a date',
        tags: ['habits'],
      }),
    },
    '/api/v1/habits/{habitId}': {
      delete: createJsonOperation({
        noContentDescription: 'Habit deleted.',
        operationId: 'deleteHabit',
        parameters: [habitIdParameter(), ...workspaceWriteParameters()],
        security: authenticatedSecurity(),
        summary: 'Delete a habit',
        tags: ['habits'],
      }),
      patch: createJsonOperation({
        operationId: 'updateHabit',
        parameters: [habitIdParameter(), ...workspaceWriteParameters()],
        requestSchema: 'HabitUpdateInput',
        responseSchema: 'HabitRecord',
        security: authenticatedSecurity(),
        summary: 'Update a habit',
        tags: ['habits'],
      }),
    },
    '/api/v1/habits/{habitId}/entries/{date}': {
      delete: createJsonOperation({
        noContentDescription: 'Habit entry deleted.',
        operationId: 'deleteHabitEntry',
        parameters: [
          habitIdParameter(),
          datePathParameter(),
          ...workspaceWriteParameters(),
        ],
        requestSchema: 'HabitEntryDeleteInput',
        security: authenticatedSecurity(),
        summary: 'Delete a habit entry',
        tags: ['habits'],
      }),
      put: createJsonOperation({
        operationId: 'upsertHabitEntry',
        parameters: [
          habitIdParameter(),
          datePathParameter(),
          ...workspaceWriteParameters(),
        ],
        requestSchema: 'HabitEntryUpsertInput',
        responseSchema: 'HabitEntryRecord',
        security: authenticatedSecurity(),
        summary: 'Create or update a habit entry',
        tags: ['habits'],
      }),
    },
    '/api/v1/self-care': {
      get: createJsonOperation({
        operationId: 'listSelfCareItems',
        parameters: [
          { $ref: '#/components/parameters/requiredWorkspaceIdHeader' },
          ...contractQueryParameters(contracts.selfCareListQuerySchema),
        ],
        responseSchema: 'SelfCareListResponse',
        security: authenticatedSecurity(),
        summary: 'List private self-care items and related records',
        tags: ['selfCare'],
      }),
      post: createJsonOperation({
        operationId: 'createSelfCareItem',
        parameters: workspaceWriteParameters(),
        requestSchema: 'SelfCareItemInput',
        responseSchema: 'SelfCareItem',
        responseStatus: 201,
        security: authenticatedSecurity(),
        summary: 'Create a self-care item',
        tags: ['selfCare'],
      }),
    },
    '/api/v1/self-care/commands': {
      post: createJsonOperation({
        operationId: 'executeSelfCareOfflineCommand',
        parameters: workspaceWriteParameters(),
        requestSchema: 'SelfCareOfflineCommandRequest',
        responseSchema: 'SelfCareOfflineCommandResponse',
        security: authenticatedSecurity(),
        summary: 'Execute an atomic, idempotent self-care offline command',
        tags: ['selfCare'],
      }),
    },
    '/api/v1/self-care/dashboard': {
      get: createJsonOperation({
        operationId: 'getSelfCareDashboard',
        parameters: [
          { $ref: '#/components/parameters/requiredWorkspaceIdHeader' },
          ...contractQueryParameters(contracts.selfCareDateQuerySchema),
        ],
        responseSchema: 'SelfCareDashboardResponse',
        security: authenticatedSecurity(),
        summary: 'Get self-care dashboard for a date',
        tags: ['selfCare'],
      }),
    },
    '/api/v1/self-care/plan': {
      get: createJsonOperation({
        operationId: 'getSelfCarePlan',
        parameters: [
          { $ref: '#/components/parameters/requiredWorkspaceIdHeader' },
          ...contractQueryParameters(contracts.selfCareRangeQuerySchema),
        ],
        responseSchema: 'SelfCarePlanResponse',
        security: authenticatedSecurity(),
        summary: 'Get upcoming self-care plan for a date range',
        tags: ['selfCare'],
      }),
    },
    '/api/v1/self-care/occurrences': {
      get: createJsonOperation({
        operationId: 'getSelfCareOccurrences',
        parameters: [
          { $ref: '#/components/parameters/requiredWorkspaceIdHeader' },
          ...contractQueryParameters(contracts.selfCareRangeQuerySchema),
        ],
        responseSchema: 'SelfCareOccurrenceListResponse',
        security: authenticatedSecurity(),
        summary: 'List generated self-care occurrences for a date range',
        tags: ['selfCare'],
      }),
    },
    '/api/v1/self-care/ritual-step-drafts': {
      get: createJsonOperation({
        operationId: 'getSelfCareRitualStepDrafts',
        parameters: [
          { $ref: '#/components/parameters/requiredWorkspaceIdHeader' },
          ...contractQueryParameters(contracts.selfCareDateQuerySchema),
        ],
        responseSchema: 'SelfCareRitualStepDraftListResponse',
        security: authenticatedSecurity(),
        summary: 'Get ritual step drafts for a date',
        tags: ['selfCare'],
      }),
      put: createJsonOperation({
        operationId: 'upsertSelfCareRitualStepDraft',
        parameters: workspaceWriteParameters(),
        requestSchema: 'SelfCareRitualStepDraftInput',
        responseSchema: 'SelfCareRitualStepDraftListResponse',
        security: authenticatedSecurity(),
        summary: 'Create or update a ritual step draft',
        tags: ['selfCare'],
      }),
      delete: createJsonOperation({
        operationId: 'deleteSelfCareRitualStepDraft',
        parameters: [
          { $ref: '#/components/parameters/requiredWorkspaceIdHeader' },
          { $ref: '#/components/parameters/actorUserIdHeader' },
          ...contractQueryParameters(ritualStepDraftDeleteQuerySchema),
        ],
        responseSchema: 'SelfCareRitualStepDraftListResponse',
        security: authenticatedSecurity(),
        summary: 'Delete a ritual step draft',
        tags: ['selfCare'],
      }),
    },
    '/api/v1/self-care/history': {
      get: createJsonOperation({
        operationId: 'getSelfCareHistory',
        parameters: [
          { $ref: '#/components/parameters/requiredWorkspaceIdHeader' },
          ...contractQueryParameters(contracts.selfCareRangeQuerySchema),
        ],
        responseSchema: 'SelfCareHistoryResponse',
        security: authenticatedSecurity(),
        summary: 'Get self-care completion history',
        tags: ['selfCare'],
      }),
    },
    '/api/v1/self-care/analytics': {
      get: createJsonOperation({
        operationId: 'getSelfCareAnalytics',
        parameters: [
          { $ref: '#/components/parameters/requiredWorkspaceIdHeader' },
          ...contractQueryParameters(contracts.selfCareRangeQuerySchema),
        ],
        responseSchema: 'SelfCareAnalyticsResponse',
        security: authenticatedSecurity(),
        summary: 'Get supportive self-care analytics',
        tags: ['selfCare'],
      }),
    },
    '/api/v1/self-care/daily-state': {
      get: createJsonOperation({
        operationId: 'getSelfCareDailyState',
        parameters: [
          { $ref: '#/components/parameters/requiredWorkspaceIdHeader' },
          ...contractQueryParameters(contracts.selfCareDateQuerySchema),
        ],
        responseSchema: 'SelfCareDailyState',
        security: authenticatedSecurity(),
        summary: 'Get daily self-care state check-in',
        tags: ['selfCare'],
      }),
      put: createJsonOperation({
        operationId: 'upsertSelfCareDailyState',
        parameters: [
          { $ref: '#/components/parameters/requiredWorkspaceIdHeader' },
          { $ref: '#/components/parameters/actorUserIdHeader' },
          ...contractQueryParameters(contracts.selfCareDateQuerySchema),
        ],
        requestSchema: 'SelfCareDailyStateInput',
        responseSchema: 'SelfCareDailyState',
        security: authenticatedSecurity(),
        summary: 'Create or update daily self-care state check-in',
        tags: ['selfCare'],
      }),
    },
    '/api/v1/self-care/settings': {
      get: createJsonOperation({
        operationId: 'getSelfCareSettings',
        parameters: workspaceReadParameters(),
        responseSchema: 'SelfCareSettingsResponse',
        security: authenticatedSecurity(),
        summary: 'Get self-care settings',
        tags: ['selfCare'],
      }),
      patch: createJsonOperation({
        operationId: 'updateSelfCareSettings',
        parameters: workspaceWriteParameters(),
        requestSchema: 'SelfCareSettingsUpdateInput',
        responseSchema: 'SelfCareSettingsResponse',
        security: authenticatedSecurity(),
        summary: 'Update self-care settings',
        tags: ['selfCare'],
      }),
    },
    '/api/v1/self-care/templates': {
      get: createJsonOperation({
        operationId: 'listSelfCareTemplates',
        parameters: workspaceReadParameters(),
        responseSchema: 'SelfCareTemplateListResponse',
        security: authenticatedSecurity(),
        summary: 'List self-care templates',
        tags: ['selfCare'],
      }),
    },
    '/api/v1/self-care/{itemId}': {
      delete: createJsonOperation({
        noContentDescription: 'Self-care item archived or deleted.',
        operationId: 'deleteSelfCareItem',
        parameters: [idPathParameter('itemId'), ...workspaceWriteParameters()],
        security: authenticatedSecurity(),
        summary: 'Delete a self-care item',
        tags: ['selfCare'],
      }),
      patch: createJsonOperation({
        operationId: 'updateSelfCareItem',
        parameters: [idPathParameter('itemId'), ...workspaceWriteParameters()],
        requestSchema: 'SelfCareItemUpdateInput',
        responseSchema: 'SelfCareItem',
        security: authenticatedSecurity(),
        summary: 'Update a self-care item',
        tags: ['selfCare'],
      }),
    },
    '/api/v1/self-care/{itemId}/archive': {
      post: createJsonOperation({
        operationId: 'archiveSelfCareItem',
        parameters: [idPathParameter('itemId'), ...workspaceWriteParameters()],
        responseSchema: 'SelfCareItem',
        security: authenticatedSecurity(),
        summary: 'Archive a self-care item',
        tags: ['selfCare'],
      }),
    },
    '/api/v1/self-care/{itemId}/restore': {
      post: createJsonOperation({
        operationId: 'restoreSelfCareItem',
        parameters: [idPathParameter('itemId'), ...workspaceWriteParameters()],
        responseSchema: 'SelfCareItem',
        security: authenticatedSecurity(),
        summary: 'Restore an archived self-care item',
        tags: ['selfCare'],
      }),
    },
    '/api/v1/self-care/generate-occurrences': {
      post: createJsonOperation({
        operationId: 'generateSelfCareOccurrences',
        parameters: workspaceWriteParameters(),
        requestSchema: 'SelfCareRangeInput',
        responseSchema: 'SelfCareOccurrenceListResponse',
        security: authenticatedSecurity(),
        summary: 'Generate self-care occurrences for a rolling date range',
        tags: ['selfCare'],
      }),
    },
    '/api/v1/self-care/occurrences/{occurrenceId}/complete': {
      post: createJsonOperation({
        operationId: 'completeSelfCareOccurrence',
        parameters: [
          idPathParameter('occurrenceId'),
          ...workspaceWriteParameters(),
        ],
        requestSchema: 'SelfCareRitualCompletionInput',
        responseSchema: 'SelfCareCompletion',
        security: authenticatedSecurity(),
        summary: 'Complete a self-care occurrence',
        tags: ['selfCare'],
      }),
    },
    '/api/v1/self-care/items/{itemId}/complete-now': {
      post: createJsonOperation({
        operationId: 'completeSelfCareItemNow',
        parameters: [idPathParameter('itemId'), ...workspaceWriteParameters()],
        requestSchema: 'SelfCareRitualCompletionInput',
        responseSchema: 'SelfCareCompletion',
        security: authenticatedSecurity(),
        summary: 'Record an ad-hoc self-care completion',
        tags: ['selfCare'],
      }),
    },
    '/api/v1/self-care/items/{itemId}/schedule': {
      post: createJsonOperation({
        operationId: 'scheduleSelfCareItem',
        parameters: [idPathParameter('itemId'), ...workspaceWriteParameters()],
        requestSchema: 'SelfCareItemScheduleInput',
        responseSchema: 'SelfCareOccurrence',
        security: authenticatedSecurity(),
        summary: 'Schedule a self-care item occurrence',
        tags: ['selfCare'],
      }),
    },
    '/api/v1/self-care/items/{itemId}/complete-flexible-goal': {
      post: createJsonOperation({
        operationId: 'completeSelfCareFlexibleGoal',
        parameters: [idPathParameter('itemId'), ...workspaceWriteParameters()],
        requestSchema: 'SelfCareCompletionInput',
        responseSchema: 'SelfCareCompletion',
        security: authenticatedSecurity(),
        summary: 'Count progress for a flexible self-care goal',
        tags: ['selfCare'],
      }),
    },
    '/api/v1/self-care/items/{itemId}/complete-course-session': {
      post: createJsonOperation({
        operationId: 'completeSelfCareCourseSession',
        parameters: [idPathParameter('itemId'), ...workspaceWriteParameters()],
        requestSchema: 'SelfCareCompletionInput',
        responseSchema: 'SelfCareCompletion',
        security: authenticatedSecurity(),
        summary: 'Complete a self-care course session',
        tags: ['selfCare'],
      }),
    },
    '/api/v1/self-care/completions/{completionId}': {
      patch: createJsonOperation({
        operationId: 'updateSelfCareCompletion',
        parameters: [
          idPathParameter('completionId'),
          ...workspaceWriteParameters(),
        ],
        requestSchema: 'SelfCareCompletionUpdateInput',
        responseSchema: 'SelfCareCompletion',
        security: authenticatedSecurity(),
        summary: 'Update a self-care completion record',
        tags: ['selfCare'],
      }),
    },
    '/api/v1/self-care/occurrences/release-overdue': {
      post: createJsonOperation({
        operationId: 'releaseOverdueSelfCareOccurrences',
        parameters: [...workspaceWriteParameters()],
        requestSchema: 'SelfCareReleaseOverdueInput',
        responseSchema: 'SelfCareReleaseOverdueResponse',
        security: authenticatedSecurity(),
        summary:
          'Mark past still-scheduled self-care occurrences as missed so they stop showing as overdue',
        tags: ['selfCare'],
      }),
    },
    '/api/v1/self-care/occurrences/{occurrenceId}/skip': {
      post: createJsonOperation({
        operationId: 'skipSelfCareOccurrence',
        parameters: [
          idPathParameter('occurrenceId'),
          ...workspaceWriteParameters(),
        ],
        requestSchema: 'SelfCareOccurrenceSkipInput',
        responseSchema: 'SelfCareOccurrence',
        security: authenticatedSecurity(),
        summary: 'Soft-skip a self-care occurrence',
        tags: ['selfCare'],
      }),
    },
    '/api/v1/self-care/occurrences/{occurrenceId}/move': {
      post: createJsonOperation({
        operationId: 'moveSelfCareOccurrence',
        parameters: [
          idPathParameter('occurrenceId'),
          ...workspaceWriteParameters(),
        ],
        requestSchema: 'SelfCareOccurrenceMoveInput',
        responseSchema: 'SelfCareOccurrence',
        security: authenticatedSecurity(),
        summary: 'Move a self-care occurrence to another date',
        tags: ['selfCare'],
      }),
    },
    '/api/v1/self-care/occurrences/{occurrenceId}/cancel': {
      post: createJsonOperation({
        operationId: 'cancelSelfCareOccurrence',
        parameters: [
          idPathParameter('occurrenceId'),
          ...workspaceWriteParameters(),
        ],
        responseSchema: 'SelfCareOccurrence',
        security: authenticatedSecurity(),
        summary: 'Cancel a self-care appointment occurrence',
        tags: ['selfCare'],
      }),
    },
    '/api/v1/self-care/items/{itemId}/steps': {
      put: createJsonOperation({
        operationId: 'updateSelfCareRitualSteps',
        parameters: [idPathParameter('itemId'), ...workspaceWriteParameters()],
        requestSchema: 'SelfCareRitualStepsUpdateInput',
        responseSchema: 'SelfCareListResponse',
        security: authenticatedSecurity(),
        summary: 'Replace ritual checklist steps for a self-care item',
        tags: ['selfCare'],
      }),
    },
    '/api/v1/self-care/settings/gentle-mode/enable': {
      post: createJsonOperation({
        operationId: 'enableSelfCareGentleMode',
        parameters: [
          { $ref: '#/components/parameters/requiredWorkspaceIdHeader' },
          { $ref: '#/components/parameters/actorUserIdHeader' },
          ...contractQueryParameters(contracts.selfCareDateQuerySchema),
        ],
        responseSchema: 'SelfCareSettingsResponse',
        security: authenticatedSecurity(),
        summary: 'Enable gentle mode for a date',
        tags: ['selfCare'],
      }),
    },
    '/api/v1/self-care/settings/gentle-mode/disable': {
      post: createJsonOperation({
        operationId: 'disableSelfCareGentleMode',
        parameters: [
          { $ref: '#/components/parameters/requiredWorkspaceIdHeader' },
          { $ref: '#/components/parameters/actorUserIdHeader' },
          ...contractQueryParameters(contracts.selfCareDateQuerySchema),
        ],
        responseSchema: 'SelfCareSettingsResponse',
        security: authenticatedSecurity(),
        summary: 'Disable gentle mode for a date',
        tags: ['selfCare'],
      }),
    },
    '/api/v1/self-care/settings/minimum-items': {
      put: createJsonOperation({
        operationId: 'updateSelfCareMinimumItems',
        parameters: workspaceWriteParameters(),
        requestSchema: 'SelfCareMinimumItemsUpdateInput',
        responseSchema: 'SelfCareSettingsResponse',
        security: authenticatedSecurity(),
        summary: 'Update minimum daily self-care items',
        tags: ['selfCare'],
      }),
    },
    '/api/v1/self-care/templates/{templateId}/create': {
      post: createJsonOperation({
        operationId: 'createSelfCareItemFromTemplate',
        parameters: [
          idPathParameter('templateId'),
          ...workspaceWriteParameters(),
        ],
        requestSchema: 'SelfCareTemplateCreateInput',
        responseSchema: 'SelfCareItem',
        responseStatus: 201,
        security: authenticatedSecurity(),
        summary: 'Create a self-care item from a template',
        tags: ['selfCare'],
      }),
    },
    '/api/v1/icon-assets/{fileName}': {
      get: createBinaryAssetOperation(
        'getIconAsset',
        'Get an uploaded icon asset',
      ),
    },
    '/api/v1/life-spheres': {
      get: createJsonOperation({
        operationId: 'listLifeSpheres',
        parameters: workspaceReadParameters(),
        responseSchema: 'LifeSphereListResponse',
        security: authenticatedSecurity(),
        summary: 'List life spheres in a workspace',
        tags: ['lifeSpheres'],
      }),
      post: createJsonOperation({
        operationId: 'createLifeSphere',
        parameters: workspaceWriteParameters(),
        requestSchema: 'NewLifeSphereInput',
        responseSchema: 'LifeSphereRecord',
        responseStatus: 201,
        security: authenticatedSecurity(),
        summary: 'Create a life sphere',
        tags: ['lifeSpheres'],
      }),
    },
    '/api/v1/life-spheres/{sphereId}': {
      get: createJsonOperation({
        operationId: 'getLifeSphere',
        parameters: [sphereIdParameter(), ...workspaceReadParameters()],
        responseSchema: 'LifeSphereRecord',
        security: authenticatedSecurity(),
        summary: 'Get a life sphere',
        tags: ['lifeSpheres'],
      }),
      delete: createJsonOperation({
        noContentDescription: 'Life sphere deleted.',
        operationId: 'deleteLifeSphere',
        parameters: [sphereIdParameter(), ...workspaceWriteParameters()],
        security: authenticatedSecurity(),
        summary: 'Delete a life sphere',
        tags: ['lifeSpheres'],
      }),
      patch: createJsonOperation({
        operationId: 'updateLifeSphere',
        parameters: [sphereIdParameter(), ...workspaceWriteParameters()],
        requestSchema: 'LifeSphereUpdateInput',
        responseSchema: 'LifeSphereRecord',
        security: authenticatedSecurity(),
        summary: 'Update a life sphere',
        tags: ['lifeSpheres'],
      }),
    },
    '/api/v1/life-spheres/weekly-stats': {
      get: createJsonOperation({
        operationId: 'getLifeSphereWeeklyStats',
        parameters: [
          { $ref: '#/components/parameters/requiredWorkspaceIdHeader' },
          ...contractQueryParameters(weeklyStatsQuerySchema),
        ],
        responseSchema: 'WeeklySphereStatsRecordResponse',
        security: authenticatedSecurity(),
        summary: 'Get weekly life sphere statistics',
        tags: ['lifeSpheres'],
      }),
    },
    '/api/v1/oauth/alice/authorize': {
      get: createHtmlOperation(
        'getAliceOAuthAuthorizePage',
        'Render Alice OAuth authorization page',
        { parameters: contractQueryParameters(authorizationQuerySchema) },
      ),
      post: createHtmlOperation(
        'submitAliceOAuthAuthorizePage',
        'Submit Alice OAuth authorization form',
        {
          requestSchema: 'AliceOAuthAuthorizeForm',
        },
      ),
    },
    '/api/v1/oauth/alice/token': {
      post: {
        operationId: 'exchangeAliceOAuthToken',
        description:
          'Client credentials use HTTP Basic or client_id/client_secret in the body. Authorization-code grants also require code and redirect_uri; refresh grants require refresh_token.',
        requestBody: {
          required: true,
          content: {
            'application/x-www-form-urlencoded': {
              schema: { $ref: '#/components/schemas/AliceOAuthTokenRequest' },
            },
            'application/json': {
              schema: { $ref: '#/components/schemas/AliceOAuthTokenRequest' },
            },
          },
        },
        responses: {
          200: jsonResponse('AliceOAuthTokenResponse'),
          400: jsonResponse('OAuthError'),
          401: jsonResponse('OAuthError'),
          503: jsonResponse('OAuthError'),
        },
        summary: 'Exchange Alice OAuth authorization code or refresh token',
        tags: ['alice'],
      },
    },
    '/api/v1/profile': {
      delete: createJsonOperation({
        noContentDescription: 'Current user account deleted.',
        operationId: 'deleteCurrentUserAccount',
        parameters: workspaceWriteParameters(),
        security: authenticatedSecurity(),
        summary: 'Permanently delete the current user account',
        tags: ['session'],
      }),
      patch: createJsonOperation({
        operationId: 'updateUserProfile',
        parameters: workspaceWriteParameters(),
        requestSchema: 'UpdateUserProfileInput',
        responseSchema: 'UserProfile',
        security: authenticatedSecurity(),
        summary: 'Update current user profile',
        tags: ['session'],
      }),
    },
    '/api/v1/preferences': {
      patch: createJsonOperation({
        operationId: 'updateUserPreferences',
        parameters: workspaceWriteParameters(),
        requestSchema: 'UserPreferencesUpdateInput',
        responseSchema: 'UserPreferences',
        security: authenticatedSecurity(),
        summary: 'Update current user preferences',
        tags: ['session'],
      }),
    },
    '/api/v1/profile-assets/{fileName}': {
      get: createBinaryAssetOperation(
        'getProfileAvatarAsset',
        'Get an uploaded profile avatar asset',
      ),
    },
    '/api/v1/push/devices': {
      put: createJsonOperation({
        operationId: 'upsertPushDevice',
        parameters: workspaceWriteParameters(),
        requestSchema: 'PushDeviceUpsertInput',
        responseSchema: 'PushDeviceRecord',
        security: authenticatedSecurity(),
        summary: 'Register or update a native push device',
        tags: ['push'],
      }),
    },
    '/api/v1/push/devices/{installationId}': {
      delete: createJsonOperation({
        noContentDescription: 'Push device deleted.',
        operationId: 'deletePushDevice',
        parameters: [installationIdParameter(), ...workspaceWriteParameters()],
        security: authenticatedSecurity(),
        summary: 'Delete a native push device',
        tags: ['push'],
      }),
    },
    '/api/v1/push/test': {
      post: createJsonOperation({
        operationId: 'sendTestPushNotification',
        parameters: workspaceWriteParameters(),
        requestSchema: 'PushTestNotificationInput',
        responseSchema: 'PushTestNotificationResponse',
        security: authenticatedSecurity(),
        summary: 'Send a test push notification',
        tags: ['push'],
      }),
    },
  }
}

function createJsonOperation(
  input: JsonOperationInput,
): OpenAPIV3.OperationObject {
  const successResponses: OpenAPIV3.ResponsesObject =
    input.noContentDescription !== undefined
      ? {
          204: emptyResponse(input.noContentDescription),
        }
      : {
          [input.responseStatus ?? 200]: jsonResponse(
            input.responseSchema ?? 'JsonObject',
          ),
        }

  return {
    operationId: input.operationId,
    ...(input.description ? { description: input.description } : {}),
    ...(input.parameters ? { parameters: input.parameters } : {}),
    ...(input.requestSchema
      ? { requestBody: jsonRequestBody(input.requestSchema) }
      : {}),
    responses: {
      ...successResponses,
      400: errorResponse(),
      401: errorResponse(),
      403: errorResponse(),
      404: errorResponse(),
      409: errorResponse(),
      429: errorResponse(),
      503: errorResponse(),
    },
    ...(input.security ? { security: input.security } : {}),
    summary: input.summary,
    tags: input.tags,
  }
}

function createHtmlOperation(
  operationId: string,
  summary: string,
  input: {
    requestSchema?: string
    parameters?: OpenAPIV3.ParameterObject[]
  } = {},
): OpenAPIV3.OperationObject {
  return {
    operationId,
    ...(input.parameters ? { parameters: input.parameters } : {}),
    ...(input.requestSchema
      ? {
          requestBody: {
            required: true,
            content: {
              'application/x-www-form-urlencoded': {
                schema: { $ref: `#/components/schemas/${input.requestSchema}` },
              },
            },
          },
        }
      : {}),
    responses: {
      200: {
        content: {
          'text/html': {
            schema: {
              type: 'string',
            },
          },
        },
        description: 'HTML response.',
      },
      302: emptyResponse('Redirect to the OAuth callback URL.'),
      400: {
        content: {
          'text/html': {
            schema: {
              type: 'string',
            },
          },
        },
        description: 'HTML validation error response.',
      },
      401: {
        content: {
          'text/html': {
            schema: {
              type: 'string',
            },
          },
        },
        description: 'HTML authentication error response.',
      },
      409: {
        content: {
          'text/html': {
            schema: {
              type: 'string',
            },
          },
        },
        description: 'HTML conflict response.',
      },
    },
    summary,
    tags: ['alice'],
  }
}

function createBinaryAssetOperation(
  operationId: string,
  summary: string,
): OpenAPIV3.OperationObject {
  return {
    operationId,
    parameters: [fileNameParameter()],
    responses: {
      200: {
        content: {
          'image/*': {
            schema: {
              format: 'binary',
              type: 'string',
            },
          },
        },
        description: 'Binary image asset.',
      },
      400: errorResponse(),
      404: errorResponse(),
    },
    summary,
    tags: ['emojiSets'],
  }
}

function cleaningTaskActionOperation(
  operationId: string,
  verb: string,
): OpenAPIV3.OperationObject {
  return createJsonOperation({
    operationId,
    parameters: [taskIdParameter(), ...cleaningWriteParameters()],
    requestSchema: 'CleaningTaskActionInput',
    responseSchema: 'CleaningTaskActionResponse',
    security: authenticatedSecurity(),
    summary: `${verb} a cleaning task`,
    tags: ['cleaning'],
  })
}

function authenticatedSecurity(): OpenAPIV3.SecurityRequirementObject[] {
  return [{ bearerAuth: [] }]
}

function workspaceReadParameters(): ApiParameter[] {
  return [parameter('requiredWorkspaceIdHeader')]
}

function workspaceWriteParameters(): ApiParameter[] {
  return [
    parameter('requiredWorkspaceIdHeader'),
    parameter('actorUserIdHeader'),
  ]
}

function cleaningWriteParameters(): ApiParameter[] {
  return [
    ...workspaceWriteParameters(),
    {
      description:
        'Stable UUIDv7 used to replay an offline cleaning command exactly once.',
      in: 'header',
      name: 'Idempotency-Key',
      required: false,
      schema: {
        format: 'uuid',
        type: 'string',
      },
    },
  ]
}

function authTokenParameters(): OpenAPIV3.ParameterObject[] {
  return [
    {
      in: 'header',
      name: 'x-auth-token-transport',
      required: false,
      schema: { type: 'string', enum: ['body'] },
      description:
        'Return refreshToken in the JSON response for native clients; otherwise use the HttpOnly cookie.',
    },
    {
      in: 'header',
      name: 'x-auth-session-persistence',
      required: false,
      schema: { type: 'string', enum: ['session'] },
      description: 'Use a session cookie; omit for a persistent cookie.',
    },
    {
      in: 'header',
      name: 'x-auth-device-id',
      required: false,
      schema: { type: 'string', maxLength: 128 },
    },
  ]
}
