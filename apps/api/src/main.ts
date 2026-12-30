import path from 'node:path'

import type { FastifyInstance } from 'fastify'

import { resolveAppVersion } from './bootstrap/app-version.js'
import { buildApiApp } from './bootstrap/build-app.js'
import { createApiConfig } from './bootstrap/config.js'
import {
  MemoryRateLimiter,
  PostgresRateLimiter,
} from './bootstrap/rate-limit.js'
import { NoopRequestAuthenticator } from './bootstrap/request-auth.js'
import { JwtRequestAuthenticator } from './infrastructure/auth/jwt-request-authenticator.js'
import {
  createDatabaseConnection,
  type DatabaseConnection,
  destroyDatabaseConnection,
} from './infrastructure/db/client.js'
import { createDatabaseConfig } from './infrastructure/db/config.js'
import { AiContextService } from './modules/ai-context/index.js'
import {
  MemoryApiKeyRepository,
  PostgresApiKeyRepository,
} from './modules/api-keys/api-key.repository.js'
import { ApiKeyService } from './modules/api-keys/api-key.service.js'
import { PostgresEmailVerificationRepository } from './modules/auth/email-verification.repository.js'
import { EmailVerificationService } from './modules/auth/email-verification.service.js'
import { PostgresGoogleAuthRepository } from './modules/auth/google-auth.repository.js'
import { GoogleAuthService } from './modules/auth/google-auth.service.js'
import {
  AuthService,
  NoopAuthEmailSender,
  PostgresAuthRepository,
  SmtpAuthEmailSender,
} from './modules/auth/index.js'
import {
  HttpUserBackupRestoreClient,
  PostgresUserBackupRepository,
  UserBackupService,
} from './modules/backups/index.js'
import {
  ChaosInboxService,
  MemoryChaosInboxRepository,
  PostgresChaosInboxRepository,
} from './modules/chaos-inbox/index.js'
import {
  CleaningService,
  MemoryCleaningRepository,
  PostgresCleaningRepository,
} from './modules/cleaning/index.js'
import {
  DailyPlanService,
  MemoryDailyPlanRepository,
  PostgresDailyPlanRepository,
} from './modules/daily-plans/index.js'
import {
  EmojiSetService,
  LocalIconAssetStorage,
  MemoryEmojiSetRepository,
  PostgresEmojiSetRepository,
} from './modules/emoji-sets/index.js'
import {
  HabitService,
  MemoryHabitRepository,
  PostgresHabitRepository,
} from './modules/habits/index.js'
import {
  LifeSphereService,
  MemoryLifeSphereRepository,
  PostgresLifeSphereRepository,
} from './modules/life-spheres/index.js'
import {
  McpOAuthService,
  MemoryMcpAuditLogRepository,
  MemoryMcpOAuthTokenRepository,
  PostgresMcpAuditLogRepository,
  PostgresMcpOAuthTokenRepository,
} from './modules/mcp-haotika/index.js'
import {
  FirebasePushNotificationSender,
  MemoryPushNotificationsRepository,
  NoopPushNotificationSender,
  PostgresPushNotificationsRepository,
  PushNotificationsService,
} from './modules/push-notifications/index.js'
import {
  MemorySelfCareRepository,
  PostgresSelfCareRepository,
  SelfCareService,
} from './modules/self-care/index.js'
import {
  PostgresSelfCareReminderRepository,
  SelfCareRemindersPoller,
  SelfCareRemindersService,
} from './modules/self-care-reminders/index.js'
import { InactivityPoller } from './modules/session/inactivity.poller.js'
import {
  LocalProfileAvatarStorage,
  MemorySessionRepository,
  PostgresSessionRepository,
  SessionService,
} from './modules/session/index.js'
import {
  PostgresSharedTaskNotificationsRepository,
  SharedTaskNotificationsPoller,
  SharedTaskNotificationsService,
} from './modules/shared-task-notifications/index.js'
import {
  PostgresTaskReminderRepository,
  TaskRemindersPoller,
  TaskRemindersService,
} from './modules/task-reminders/index.js'
import {
  MemoryTaskTemplateRepository,
  PostgresTaskTemplateRepository,
  TaskTemplateService,
} from './modules/task-templates/index.js'
import {
  MemoryTaskRepository,
  PostgresTaskRepository,
  TaskService,
} from './modules/tasks/index.js'
export interface ApiKernel {
  app: FastifyInstance
  config: ReturnType<typeof createApiConfig>
  database: DatabaseConnection | null
  stopBackgroundJobs: () => Promise<void>
}

function createMemoryWorkspaceRepositories() {
  const sessionRepository = new MemorySessionRepository()
  const taskRepository = new MemoryTaskRepository(
    ({ workspaceId, actorUserId }, userId) =>
      sessionRepository.getWorkspaceAssigneeName(
        workspaceId,
        userId,
        actorUserId,
      ),
  )
  return { sessionRepository, taskRepository }
}

export function createApiKernel(
  env: NodeJS.ProcessEnv = process.env,
): ApiKernel {
  const config = createApiConfig(env)
  const database =
    config.storageDriver === 'postgres'
      ? createDatabaseConnection(createDatabaseConfig(env))
      : null
  const rateLimiter = database
    ? new PostgresRateLimiter(database.db)
    : new MemoryRateLimiter()
  const backupRestoreExecutor = config.userBackupRestoreHelper
    ? new HttpUserBackupRestoreClient(config.userBackupRestoreHelper)
    : null
  const { sessionRepository, taskRepository } = database
    ? {
        sessionRepository: new PostgresSessionRepository(database.db),
        taskRepository: new PostgresTaskRepository(database.db),
      }
    : createMemoryWorkspaceRepositories()
  const chaosInboxRepository = database
    ? new PostgresChaosInboxRepository(database.db)
    : new MemoryChaosInboxRepository(taskRepository)
  const dailyPlanRepository = database
    ? new PostgresDailyPlanRepository(database.db)
    : new MemoryDailyPlanRepository()
  const cleaningRepository = database
    ? new PostgresCleaningRepository(database.db)
    : new MemoryCleaningRepository()
  const taskTemplateRepository = database
    ? new PostgresTaskTemplateRepository(database.db)
    : new MemoryTaskTemplateRepository()
  const emojiSetRepository = database
    ? new PostgresEmojiSetRepository(database.db)
    : new MemoryEmojiSetRepository()
  const lifeSphereRepository = database
    ? new PostgresLifeSphereRepository(database.db)
    : new MemoryLifeSphereRepository()
  const habitRepository = database
    ? new PostgresHabitRepository(database.db)
    : new MemoryHabitRepository()
  const selfCareRepository = database
    ? new PostgresSelfCareRepository(database.db)
    : new MemorySelfCareRepository()
  const pushNotificationsRepository = database
    ? new PostgresPushNotificationsRepository(database.db)
    : new MemoryPushNotificationsRepository()
  const authRepository =
    database && config.plannerAuth
      ? new PostgresAuthRepository(database.db)
      : null
  const authEmailSender = config.plannerAuth?.smtp
    ? new SmtpAuthEmailSender(config.plannerAuth)
    : new NoopAuthEmailSender(config.appEnv)
  const emailVerificationService =
    database && config.plannerAuth
      ? new EmailVerificationService(
          new PostgresEmailVerificationRepository(database.db),
          authEmailSender,
          rateLimiter,
        )
      : undefined
  const authService =
    authRepository && config.plannerAuth
      ? new AuthService(
          authRepository,
          authEmailSender,
          config.plannerAuth,
          rateLimiter,
        )
      : undefined
  // Google uses our existing session issuance, refresh rotation and logout.
  const googleAuthService =
    database &&
    authRepository &&
    authService &&
    config.plannerAuth &&
    config.googleAuthClientId
      ? new GoogleAuthService(
          config.googleAuthClientId,
          config.plannerAuth,
          new PostgresGoogleAuthRepository(database.db),
          authRepository,
          authService,
        )
      : undefined
  const userBackupService = database
    ? new UserBackupService(
        new PostgresUserBackupRepository(
          database.db,
          config.iconAssetDirectory,
          config.appEnv === 'production' ? null : database.db,
          backupRestoreExecutor,
        ),
        resolveAppVersion(env),
      )
    : undefined
  const iconAssetStorage = new LocalIconAssetStorage(config.iconAssetDirectory)
  const profileAvatarStorage = new LocalProfileAvatarStorage(
    path.join(config.iconAssetDirectory, 'profiles'),
  )
  const sessionService = new SessionService(
    sessionRepository,
    profileAvatarStorage,
    emailVerificationService,
    config.inactivityEmailsEnabled,
  )
  const emojiSetService = new EmojiSetService(
    emojiSetRepository,
    iconAssetStorage,
  )
  const lifeSphereService = new LifeSphereService(lifeSphereRepository)
  const habitService = new HabitService(habitRepository)
  const selfCareService = new SelfCareService(selfCareRepository)
  const cleaningService = new CleaningService(cleaningRepository)
  const pushNotificationsService = new PushNotificationsService(
    pushNotificationsRepository,
    config.firebasePush
      ? new FirebasePushNotificationSender(config.firebasePush)
      : new NoopPushNotificationSender(),
  )
  const taskTemplateService = new TaskTemplateService(taskTemplateRepository)
  const taskService = new TaskService(taskRepository)
  const chaosInboxService = new ChaosInboxService(chaosInboxRepository)
  const dailyPlanService = new DailyPlanService(dailyPlanRepository)
  const aiContextService = new AiContextService({
    chaosInboxService,
    cleaningService,
    selfCareService,
    sessionService,
    taskService,
  })
  const mcpOAuthTokenRepository = database
    ? new PostgresMcpOAuthTokenRepository(database.db)
    : new MemoryMcpOAuthTokenRepository()
  const mcpAuditRepository = database
    ? new PostgresMcpAuditLogRepository(database.db)
    : new MemoryMcpAuditLogRepository()
  const mcpOAuthService = new McpOAuthService(
    mcpOAuthTokenRepository,
    config.mcpHaotika,
    authService,
  )
  const backgroundJobs: Array<{ stop: () => Promise<void> }> = []
  const requestAuthenticator =
    config.authMode === 'jwt' && config.jwtAuth
      ? new JwtRequestAuthenticator(config.jwtAuth, authRepository ?? undefined)
      : new NoopRequestAuthenticator()
  const app = buildApiApp({
    emailVerificationService,
    googleAuthService,
    aiContextService,
    apiKeyService: new ApiKeyService(
      database
        ? new PostgresApiKeyRepository(database.db)
        : new MemoryApiKeyRepository(),
    ),
    config,
    ...(authService ? { authService } : {}),
    ...(authEmailSender instanceof SmtpAuthEmailSender
      ? { feedbackMailer: authEmailSender }
      : {}),
    chaosInboxService,
    cleaningService,
    dailyPlanService,
    database,
    emojiSetService,
    habitService,
    lifeSphereService,
    mcpAuditRepository,
    mcpOAuthService,
    pushNotificationsService,
    rateLimiter,
    requestAuthenticator,
    selfCareService,
    sessionService,
    taskTemplateService,
    taskService,
    ...(userBackupService ? { userBackupService } : {}),
  })

  if (
    config.inactivityEmailsEnabled &&
    authEmailSender instanceof SmtpAuthEmailSender
  ) {
    const inactivityPoller = new InactivityPoller(
      sessionRepository,
      authEmailSender,
      app.log,
    )
    inactivityPoller.start()
    backgroundJobs.push(inactivityPoller)
  }

  if (
    database &&
    config.appEnv !== 'test' &&
    config.taskRemindersRuntime === 'api' &&
    pushNotificationsService.isAvailable()
  ) {
    const taskRemindersService = new TaskRemindersService(
      new PostgresTaskReminderRepository(database.db),
      pushNotificationsService,
    )
    const taskRemindersPoller = new TaskRemindersPoller(
      taskRemindersService,
      app.log,
    )
    const selfCareRemindersService = new SelfCareRemindersService(
      new PostgresSelfCareReminderRepository(database.db),
      pushNotificationsService,
    )
    const selfCareRemindersPoller = new SelfCareRemindersPoller(
      selfCareRemindersService,
      app.log,
    )
    const sharedTaskNotificationsService = new SharedTaskNotificationsService(
      new PostgresSharedTaskNotificationsRepository(database.db),
      pushNotificationsService,
    )
    const sharedTaskNotificationsPoller = new SharedTaskNotificationsPoller(
      sharedTaskNotificationsService,
      app.log,
    )

    taskRemindersPoller.start()
    selfCareRemindersPoller.start()
    sharedTaskNotificationsPoller.start()
    backgroundJobs.push(taskRemindersPoller)
    backgroundJobs.push(selfCareRemindersPoller)
    backgroundJobs.push(sharedTaskNotificationsPoller)
  }

  return {
    app,
    config,
    database,
    stopBackgroundJobs: async () => {
      for (const job of backgroundJobs) {
        await job.stop()
      }
    },
  }
}

export async function destroyApiKernel(kernel: ApiKernel): Promise<void> {
  await kernel.stopBackgroundJobs()
  await kernel.app.close()

  if (kernel.database) {
    await destroyDatabaseConnection(kernel.database)
  }
}
