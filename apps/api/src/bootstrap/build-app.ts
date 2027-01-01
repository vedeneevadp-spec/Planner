import path from 'node:path'

import cors from '@fastify/cors'
import type {
  ApiError,
  HealthDatabaseStatus,
  HealthResponse,
} from '@planner/contracts'
import { healthResponseSchema } from '@planner/contracts'
import Fastify from 'fastify'
import fastifyRateLimit from 'fastify-rate-limit'

import type { DatabaseConnection } from '../infrastructure/db/client.js'
import { pingDatabase } from '../infrastructure/db/client.js'
import {
  isWorkspaceEpochConflict,
  readWorkspaceEpoch,
} from '../infrastructure/db/workspace-epochs.js'
import type { AiContextService } from '../modules/ai-context/index.js'
import {
  createAliceCommandParser,
  registerAliceRoutes,
} from '../modules/alice/index.js'
import { registerApiKeyRoutes } from '../modules/api-keys/api-key.routes.js'
import type { ApiKeyService } from '../modules/api-keys/api-key.service.js'
import { registerPublicApiRoutes } from '../modules/api-keys/public-api.routes.js'
import { registerEmailVerificationRoutes } from '../modules/auth/email-verification.routes.js'
import type { EmailVerificationService } from '../modules/auth/email-verification.service.js'
import type { GoogleAuthService } from '../modules/auth/google-auth.service.js'
import type { AuthService } from '../modules/auth/index.js'
import {
  registerAuthRoutes,
  registerOAuthRoutes,
} from '../modules/auth/index.js'
import type { UserBackupService } from '../modules/backups/index.js'
import { registerUserBackupRoutes } from '../modules/backups/index.js'
import type { ChaosInboxService } from '../modules/chaos-inbox/index.js'
import { registerChaosInboxRoutes } from '../modules/chaos-inbox/index.js'
import type { CleaningService } from '../modules/cleaning/index.js'
import { registerCleaningRoutes } from '../modules/cleaning/index.js'
import type { DailyPlanService } from '../modules/daily-plans/index.js'
import { registerDailyPlanRoutes } from '../modules/daily-plans/index.js'
import type { EmojiSetService } from '../modules/emoji-sets/index.js'
import {
  registerEmojiSetRoutes,
  registerIconAssetRoutes,
} from '../modules/emoji-sets/index.js'
import type { FeedbackMailer } from '../modules/feedback/feedback.repository.js'
import { registerFeedbackRoutes } from '../modules/feedback/feedback.routes.js'
import type { HabitService } from '../modules/habits/index.js'
import { registerHabitRoutes } from '../modules/habits/index.js'
import type { LifeSphereService } from '../modules/life-spheres/index.js'
import { registerLifeSphereRoutes } from '../modules/life-spheres/index.js'
import {
  type McpAuditLogRepository,
  type McpOAuthService,
  McpPlannerService,
  registerMcpHaotikaRoutes,
} from '../modules/mcp-haotika/index.js'
import { PostgresPlannerSearchRepository } from '../modules/planner-search/planner-search.repository.postgres.js'
import { registerPlannerSearchRoutes } from '../modules/planner-search/planner-search.routes.js'
import type { PushNotificationsService } from '../modules/push-notifications/index.js'
import { registerPushNotificationsRoutes } from '../modules/push-notifications/index.js'
import type { SelfCareService } from '../modules/self-care/index.js'
import { registerSelfCareRoutes } from '../modules/self-care/index.js'
import type { SessionService } from '../modules/session/index.js'
import {
  registerProfileAvatarRoutes,
  registerSessionRoutes,
} from '../modules/session/index.js'
import { registerWorkspaceChanges } from '../modules/session/workspace-changes.routes.js'
import type { TaskTemplateService } from '../modules/task-templates/index.js'
import { registerTaskTemplateRoutes } from '../modules/task-templates/index.js'
import type { TaskService } from '../modules/tasks/index.js'
import { registerTaskRoutes } from '../modules/tasks/index.js'
import type { ApiConfig } from './config.js'
import { HttpError } from './http-error.js'
import {
  createErrorDiagnostics,
  createRequestId,
  recordUnhandledRequestError,
  registerApiObservability,
} from './observability.js'
import { registerOpenApi } from './openapi.js'
import {
  getClientAddress,
  MemoryRateLimiter,
  type RateLimiter,
} from './rate-limit.js'
import {
  NoopRequestAuthenticator,
  type RequestAuthenticator,
} from './request-auth.js'
import { registerApiRouteRegistry } from './route-registry.js'

const DEFAULT_API_BODY_LIMIT_BYTES = 1024 * 1024

export interface BuildApiAppOptions {
  feedbackMailer?: FeedbackMailer
  emailVerificationService?: EmailVerificationService | undefined
  googleAuthService?: GoogleAuthService | undefined
  config: ApiConfig
  database: DatabaseConnection | null
  databaseStatusResolver?: (
    database: DatabaseConnection | null,
  ) => Promise<HealthDatabaseStatus>
  requestAuthenticator?: RequestAuthenticator
  authService?: AuthService
  aiContextService?: AiContextService
  apiKeyService?: ApiKeyService
  chaosInboxService?: ChaosInboxService
  cleaningService?: CleaningService
  dailyPlanService?: DailyPlanService
  emojiSetService?: EmojiSetService
  habitService?: HabitService
  lifeSphereService?: LifeSphereService
  mcpAuditRepository?: McpAuditLogRepository
  mcpOAuthService?: McpOAuthService
  pushNotificationsService?: PushNotificationsService
  rateLimiter?: RateLimiter
  selfCareService?: SelfCareService
  sessionService: SessionService
  taskTemplateService?: TaskTemplateService
  taskService: TaskService
  userBackupService?: UserBackupService
}

const PROTECTED_API_RATE_LIMIT_PER_MINUTE = 600
const RATE_LIMIT_WINDOW_MS = 60_000

export function buildApiApp({
  config,
  database,
  databaseStatusResolver = getDatabaseStatus,
  requestAuthenticator = new NoopRequestAuthenticator(),
  authService,
  emailVerificationService,
  googleAuthService,
  feedbackMailer,
  aiContextService,
  apiKeyService,
  chaosInboxService,
  cleaningService,
  dailyPlanService,
  emojiSetService,
  habitService,
  lifeSphereService,
  mcpAuditRepository,
  mcpOAuthService,
  pushNotificationsService,
  rateLimiter = new MemoryRateLimiter(),
  selfCareService,
  sessionService,
  taskTemplateService,
  taskService,
  userBackupService,
}: BuildApiAppOptions) {
  const app = Fastify({
    bodyLimit: DEFAULT_API_BODY_LIMIT_BYTES,
    genReqId: createRequestId,
    logger: config.appEnv !== 'test',
    routerOptions: {
      maxParamLength: 260,
    },
    trustProxy: config.trustedProxies,
  })
  app.register(cors, {
    exposedHeaders: [
      'x-workspace-id',
      'x-workspace-epoch',
      'x-workspace-epochs',
      'x-workspace-actor-id',
      'x-workspace-revision',
    ],
    credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    origin: resolveCorsOrigin(config.corsOrigin),
  })
  registerApiRouteRegistry(app)
  registerApiObservability(app)
  registerOpenApi(app, config)
  if (apiKeyService && chaosInboxService) {
    registerPublicApiRoutes(app, {
      keys: apiKeyService,
      sessions: sessionService,
      tasks: taskService,
      shopping: chaosInboxService,
      rateLimiter,
    })
  }
  if (aiContextService && mcpOAuthService && mcpAuditRepository) {
    app.register(async (instance) => {
      instance.register(fastifyRateLimit, {
        errorResponseBuilder: (_request, context) =>
          new HttpError(
            429,
            'rate_limit_exceeded',
            'Too many requests. Please try again later.',
            {
              retryAfterSeconds: Math.max(1, Math.ceil(context.ttl / 1000)),
            },
          ),
        global: false,
        keyGenerator: getClientAddress,
        max: PROTECTED_API_RATE_LIMIT_PER_MINUTE,
        timeWindow: RATE_LIMIT_WINDOW_MS,
      })
      await instance.after()
      registerMcpHaotikaRoutes(instance, {
        aiContextService,
        plannerService: new McpPlannerService({
          sessionService,
          taskService,
          shoppingService: chaosInboxService,
        }),
        auditRepository: mcpAuditRepository,
        config: config.mcpHaotika,
        oauthService: mcpOAuthService,
        rateLimiter,
        sessionService,
      })
    })
  }
  registerIconAssetRoutes(app, config.iconAssetDirectory)
  registerProfileAvatarRoutes(
    app,
    path.join(config.iconAssetDirectory, 'profiles'),
  )

  app.get('/api/health', async (): Promise<HealthResponse> => {
    const databaseStatus = await databaseStatusResolver(database)

    return healthResponseSchema.parse({
      appEnv: config.appEnv,
      databaseStatus,
      status: 'ok',
      storageDriver: config.storageDriver,
      timestamp: new Date().toISOString(),
    })
  })
  app.get('/api/ready', async (_request, reply): Promise<HealthResponse> => {
    const databaseStatus = await databaseStatusResolver(database)
    const isReady = databaseStatus !== 'down'
    const response = healthResponseSchema.parse({
      appEnv: config.appEnv,
      databaseStatus,
      status: isReady ? 'ok' : 'unavailable',
      storageDriver: config.storageDriver,
      timestamp: new Date().toISOString(),
    })

    if (!isReady) {
      reply.code(503)
    }

    return response
  })
  registerAliceRoutes(app, {
    ...(chaosInboxService ? { chaosInboxService } : {}),
    commandParser: createAliceCommandParser(config.aliceCommandLlm),
    requestAuthenticator,
    rateLimiter,
    sessionService,
    taskService,
  })

  app.register(async (instance) => {
    instance.register(fastifyRateLimit, {
      errorResponseBuilder: (_request, context) =>
        new HttpError(
          429,
          'rate_limit_exceeded',
          'Too many requests. Please try again later.',
          {
            retryAfterSeconds: Math.max(1, Math.ceil(context.ttl / 1000)),
          },
        ),
      keyGenerator: getClientAddress,
      max: PROTECTED_API_RATE_LIMIT_PER_MINUTE,
      timeWindow: RATE_LIMIT_WINDOW_MS,
    })
    await instance.after()
    instance.decorateRequest('authContext', null)
    instance.addHook('preParsing', async (request, _reply, payload) => {
      if (isPublicRequest(request.method, request.url)) {
        return payload
      }

      request.authContext = await requestAuthenticator.authenticate(request, {
        batchSessionCheck:
          request.method === 'GET' &&
          /^\/api\/v1\/self-care(?:\/(?:plan|dashboard))?$/.test(
            request.routeOptions.url ?? '',
          ),
      })
      return payload
    })

    registerWorkspaceChanges(
      instance,
      sessionService,
      taskService,
      requestAuthenticator,
    )
    if (apiKeyService)
      registerApiKeyRoutes(instance, apiKeyService, sessionService)

    if (authService) {
      registerAuthRoutes(instance, authService, {
        googleAuthService,
        isSecureCookie: config.appEnv === 'production',
        rateLimiter,
        refreshCookieMaxAgeSeconds:
          config.plannerAuth?.refreshTokenTtlSeconds ?? 60 * 60 * 24 * 30,
      })
      registerOAuthRoutes(instance, {
        aliceOAuth: config.aliceOAuth,
        rateLimiter,
        service: authService,
      })
    }
    if (emailVerificationService) {
      registerEmailVerificationRoutes(instance, emailVerificationService)
    }
    registerFeedbackRoutes(
      instance,
      sessionService,
      sessionService.feedback,
      rateLimiter,
      feedbackMailer,
    )
    registerSessionRoutes(instance, sessionService, (userId, workspaceId) =>
      readWorkspaceEpoch(database, userId, workspaceId),
    )
    if (userBackupService) {
      registerUserBackupRoutes(instance, sessionService, userBackupService)
    }
    if (emojiSetService) {
      registerEmojiSetRoutes(instance, sessionService, emojiSetService)
    }
    if (lifeSphereService) {
      registerLifeSphereRoutes(instance, sessionService, lifeSphereService)
    }
    if (habitService) {
      registerHabitRoutes(instance, sessionService, habitService)
    }
    if (selfCareService) {
      registerSelfCareRoutes(instance, sessionService, selfCareService)
    }
    if (cleaningService) {
      registerCleaningRoutes(instance, sessionService, cleaningService)
    }
    if (pushNotificationsService) {
      registerPushNotificationsRoutes(
        instance,
        sessionService,
        pushNotificationsService,
      )
    }
    if (taskTemplateService) {
      registerTaskTemplateRoutes(instance, sessionService, taskTemplateService)
    }
    registerPlannerSearchRoutes(instance, sessionService, {
      boundedSearch: database
        ? new PostgresPlannerSearchRepository(database.db)
        : undefined,
      taskService,
      chaosInboxService,
      cleaningService,
      selfCareService,
    })
    registerTaskRoutes(instance, sessionService, taskService)
    if (dailyPlanService) {
      registerDailyPlanRoutes(instance, sessionService, dailyPlanService)
    }
    if (chaosInboxService) {
      registerChaosInboxRoutes(instance, sessionService, chaosInboxService)
    }
  })

  app.setErrorHandler((error, request, reply) => {
    if (isWorkspaceEpochConflict(error)) {
      return reply.status(409).send({
        error: {
          code: 'workspace_restored',
          message:
            'Данные восстановлены из копии. Обновите приложение; старое изменение не применено.',
        },
      })
    }
    const diagnostics = createErrorDiagnostics(request, reply)
    const fastifyHttpError = createFastifyHttpError(error)

    if (!(error instanceof HttpError) && fastifyHttpError === null) {
      recordUnhandledRequestError(app)
      request.log.error(
        { err: error, ...diagnostics },
        'Unhandled request error.',
      )
    }

    const httpError =
      error instanceof HttpError
        ? error
        : (fastifyHttpError ??
          new HttpError(500, 'internal_error', 'Internal server error.'))

    const payload: ApiError = {
      error: {
        code: httpError.code,
        details: {
          ...(isRecord(httpError.details) ? httpError.details : {}),
          errorId: diagnostics.errorId,
          requestId: diagnostics.requestId,
          ...(httpError.details !== undefined && !isRecord(httpError.details)
            ? { cause: httpError.details }
            : {}),
        },
        message: httpError.message,
      },
    }

    if (
      httpError.statusCode === 429 &&
      isRecord(httpError.details) &&
      typeof httpError.details.retryAfterSeconds === 'number'
    ) {
      reply.header(
        'Retry-After',
        Math.max(1, Math.ceil(httpError.details.retryAfterSeconds)),
      )
    }
    reply.status(httpError.statusCode).send(payload)
  })

  return app
}

const NATIVE_APP_CORS_ORIGINS = [
  'capacitor://localhost',
  'http://localhost',
  'https://localhost',
  'ionic://localhost',
] as const

function resolveCorsOrigin(corsOrigin: string): true | string | string[] {
  if (corsOrigin === '*') {
    return true
  }

  const configuredOrigins = corsOrigin
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0)
  const allowedOrigins = Array.from(
    new Set([...configuredOrigins, ...NATIVE_APP_CORS_ORIGINS]),
  )

  return allowedOrigins.length === 1 ? allowedOrigins[0]! : allowedOrigins
}

function isPublicRequest(method: string, url: string): boolean {
  if (method === 'OPTIONS') {
    return true
  }

  const [path = url] = url.split('?')

  return (
    path === '/api/health' ||
    path === '/api/ready' ||
    path === '/api/metrics' ||
    path === '/api/v1/auth/sign-in' ||
    path === '/api/v1/auth/google/config' ||
    path === '/api/v1/auth/google/challenge' ||
    path === '/api/v1/auth/google/sign-in' ||
    path === '/api/v1/auth/sign-out' ||
    path === '/api/v1/auth/sign-up' ||
    path === '/api/v1/auth/refresh' ||
    path === '/api/v1/auth/password-reset/request' ||
    path === '/api/v1/auth/password-reset/confirm' ||
    path === '/api/v1/alice/webhook' ||
    path === '/api/v1/oauth/alice/authorize' ||
    path === '/api/v1/oauth/alice/token' ||
    path === '/.well-known/oauth-authorization-server' ||
    path === '/.well-known/oauth-protected-resource' ||
    path === '/docs/mcp-haotika' ||
    path === '/mcp' ||
    path === '/oauth/authorize' ||
    path === '/oauth/revoke' ||
    path === '/oauth/token' ||
    path.startsWith('/api/v1/icon-assets/') ||
    path.startsWith('/api/v1/profile-assets/') ||
    path === '/api/openapi.json' ||
    path === '/api/docs' ||
    path.startsWith('/api/docs/')
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function createFastifyHttpError(error: unknown): HttpError | null {
  if (!isRecord(error)) {
    return null
  }

  if (error.code === 'FST_ERR_CTP_BODY_TOO_LARGE' && error.statusCode === 413) {
    return new HttpError(413, 'payload_too_large', 'Request body is too large.')
  }
  if (
    error.statusCode === 400 &&
    (error.code === 'FST_ERR_CTP_INVALID_JSON_BODY' ||
      error.code === 'FST_ERR_CTP_EMPTY_JSON_BODY')
  ) {
    return new HttpError(
      400,
      'invalid_body',
      'Request body must be valid JSON.',
    )
  }
  if (
    error.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE' &&
    error.statusCode === 415
  ) {
    return new HttpError(
      415,
      'unsupported_media_type',
      'Use Content-Type: application/json.',
    )
  }

  return null
}

async function getDatabaseStatus(
  database: DatabaseConnection | null,
): Promise<HealthDatabaseStatus> {
  if (!database) {
    return 'disabled'
  }

  try {
    await pingDatabase(database)

    return 'up'
  } catch {
    return 'down'
  }
}
