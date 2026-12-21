import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { createApiConfig } from './config.js'

const VALID_PRODUCTION_ENV = {
  API_AUTH_MODE: 'jwt',
  API_CORS_ORIGIN: 'https://chaotika.ru',
  API_DB_RLS_MODE: 'transaction_local',
  AUTH_JWT_SECRET: 'planner-test-jwt-secret-with-at-least-32-chars',
  DATABASE_URL: 'postgres://planner:planner@127.0.0.1:54329/planner',
  NODE_ENV: 'production',
  USER_BACKUP_RESTORE_HELPER_SECRET:
    'planner-test-restore-helper-secret-32-chars',
  USER_BACKUP_RESTORE_HELPER_URL:
    'http://127.0.0.1:3012/internal/user-backup/restore',
} satisfies NodeJS.ProcessEnv

void describe('createApiConfig', () => {
  void it('keeps inactivity mail opt-in, with SMTP and a public HTTPS link', () => {
    const enabled = {
      ...VALID_PRODUCTION_ENV,
      API_INACTIVITY_EMAILS_ENABLED: 'true',
    }
    assert.equal(
      createApiConfig(VALID_PRODUCTION_ENV).inactivityEmailsEnabled,
      false,
    )
    assert.throws(() => createApiConfig(enabled), /requires SMTP/)
    const configured = {
      ...enabled,
      AUTH_SMTP_HOST: 'mail.example.test',
      AUTH_PUBLIC_APP_URL: 'https://planner.example.test',
    }
    assert.equal(createApiConfig(configured).inactivityEmailsEnabled, true)
    assert.equal(
      createApiConfig({ ...configured, NODE_ENV: 'test' })
        .inactivityEmailsEnabled,
      false,
    )
  })
  void it('enables Google only with an explicit web client id', () => {
    assert.equal(createApiConfig(VALID_PRODUCTION_ENV).googleAuthClientId, null)
    assert.equal(
      createApiConfig({
        ...VALID_PRODUCTION_ENV,
        AUTH_GOOGLE_CLIENT_ID: '123-web.apps.googleusercontent.com',
      }).googleAuthClientId,
      '123-web.apps.googleusercontent.com',
    )
    assert.throws(
      () =>
        createApiConfig({
          ...VALID_PRODUCTION_ENV,
          AUTH_GOOGLE_CLIENT_ID: 'not-a-client',
        }),
      /AUTH_GOOGLE_CLIENT_ID/,
    )
  })
  void it('resolves the API port from API_PORT, PORT, or the local default', () => {
    const defaultConfig = createApiConfig({
      NODE_ENV: 'development',
    })
    const platformPortConfig = createApiConfig({
      ...VALID_PRODUCTION_ENV,
      PORT: '10000',
    })
    const explicitPortConfig = createApiConfig({
      ...VALID_PRODUCTION_ENV,
      API_PORT: '3001',
      PORT: '10000',
    })

    assert.equal(defaultConfig.port, 3001)
    assert.equal(platformPortConfig.port, 10000)
    assert.equal(explicitPortConfig.port, 3001)
  })

  void it('defaults to postgres storage driver', () => {
    const config = createApiConfig({
      NODE_ENV: 'development',
    })

    assert.equal(config.storageDriver, 'postgres')
  })

  void it('allows memory storage only in test runtime', () => {
    const testConfig = createApiConfig({
      API_STORAGE_DRIVER: 'memory',
      NODE_ENV: 'test',
    })

    assert.equal(testConfig.storageDriver, 'memory')
    assert.throws(
      () =>
        createApiConfig({
          API_STORAGE_DRIVER: 'memory',
          NODE_ENV: 'development',
        }),
      /Postgres is the only application storage driver/,
    )
  })

  void it('defaults locally issued access tokens to fifteen minutes', () => {
    const config = createApiConfig(VALID_PRODUCTION_ENV)

    assert.equal(config.plannerAuth?.accessTokenTtlSeconds, 900)
  })

  void it('builds Firebase push config from explicit env vars', () => {
    const config = createApiConfig({
      ...VALID_PRODUCTION_ENV,
      FIREBASE_CLIENT_EMAIL: 'firebase-admin@example.iam.gserviceaccount.com',
      FIREBASE_PRIVATE_KEY: 'line1\\nline2',
      FIREBASE_PROJECT_ID: 'planner-mobile',
    })

    assert.deepEqual(config.firebasePush, {
      clientEmail: 'firebase-admin@example.iam.gserviceaccount.com',
      privateKey: 'line1\nline2',
      projectId: 'planner-mobile',
    })
  })

  void it('requires a complete Firebase env var set when push config is enabled', () => {
    assert.throws(
      () =>
        createApiConfig({
          ...VALID_PRODUCTION_ENV,
          FIREBASE_PROJECT_ID: 'planner-mobile',
        }),
      /must be configured together/,
    )
  })

  void it('builds Alice OAuth config when client credentials are configured', () => {
    const config = createApiConfig({
      ...VALID_PRODUCTION_ENV,
      ALICE_OAUTH_CLIENT_ID: 'alice-client',
      ALICE_OAUTH_CLIENT_SECRET: 'alice-secret',
    })

    assert.deepEqual(config.aliceOAuth, {
      authorizationCodeTtlSeconds: 300,
      clientId: 'alice-client',
      clientSecret: 'alice-secret',
      redirectUri: 'https://social.yandex.net/broker/redirect',
    })
  })

  void it('requires a complete Alice OAuth env var set when enabled', () => {
    assert.throws(
      () =>
        createApiConfig({
          ...VALID_PRODUCTION_ENV,
          ALICE_OAUTH_CLIENT_ID: 'alice-client',
        }),
      /ALICE_OAUTH_CLIENT_ID/,
    )
  })

  void it('builds Alice YandexGPT Lite parser config when model credentials are configured', () => {
    const config = createApiConfig({
      ...VALID_PRODUCTION_ENV,
      ALICE_LLM_API_KEY: 'llm-key',
      ALICE_LLM_YANDEX_FOLDER_ID: 'folder-id',
    })

    assert.deepEqual(config.aliceCommandLlm, {
      apiFormat: 'chat_completions',
      apiKey: 'llm-key',
      endpoint: 'https://ai.api.cloud.yandex.net/v1/chat/completions',
      model: 'gpt://folder-id/yandexgpt-5-lite',
      provider: 'yandex',
      timeoutMs: 2500,
    })
  })

  void it('builds Alice YandexGPT Lite parser config from Yandex aliases when provider is selected', () => {
    const config = createApiConfig({
      ...VALID_PRODUCTION_ENV,
      ALICE_LLM_PROVIDER: 'yandex',
      YANDEX_API_KEY: 'yandex-key',
      YANDEX_FOLDER_ID: 'folder-id',
    })

    assert.deepEqual(config.aliceCommandLlm, {
      apiFormat: 'chat_completions',
      apiKey: 'yandex-key',
      endpoint: 'https://ai.api.cloud.yandex.net/v1/chat/completions',
      model: 'gpt://folder-id/yandexgpt-5-lite',
      provider: 'yandex',
      timeoutMs: 2500,
    })
  })

  void it('supports explicit OpenAI-compatible Alice LLM parser config', () => {
    const config = createApiConfig({
      ...VALID_PRODUCTION_ENV,
      ALICE_LLM_ENDPOINT: 'http://127.0.0.1:11434/v1/chat/completions',
      ALICE_LLM_MODEL: 'local-parser-model',
      ALICE_LLM_PROVIDER: 'openai-compatible',
    })

    assert.deepEqual(config.aliceCommandLlm, {
      apiFormat: 'chat_completions',
      apiKey: null,
      endpoint: 'http://127.0.0.1:11434/v1/chat/completions',
      model: 'local-parser-model',
      provider: 'openai-compatible',
      timeoutMs: 2500,
    })
  })

  void it('requires a complete Alice LLM parser env var set when enabled', () => {
    assert.throws(
      () =>
        createApiConfig({
          ...VALID_PRODUCTION_ENV,
          ALICE_LLM_API_KEY: 'llm-key',
        }),
      /ALICE_LLM_MODEL/,
    )
  })

  void it('does not enable Alice LLM parsing from provider defaults alone', () => {
    const config = createApiConfig({
      ...VALID_PRODUCTION_ENV,
      ALICE_LLM_ENDPOINT: 'https://ai.api.cloud.yandex.net/v1/chat/completions',
      ALICE_LLM_PROVIDER: 'yandex',
    })

    assert.equal(config.aliceCommandLlm, null)
  })

  void it('rejects unsafe production runtime configuration', () => {
    assert.throws(
      () =>
        createApiConfig({
          API_CORS_ORIGIN: 'https://chaotika.ru',
          AUTH_JWT_SECRET: VALID_PRODUCTION_ENV.AUTH_JWT_SECRET,
          NODE_ENV: 'production',
        }),
      /API_AUTH_MODE=jwt/,
    )
    assert.throws(
      () =>
        createApiConfig({
          ...VALID_PRODUCTION_ENV,
          API_CORS_ORIGIN: '*',
        }),
      /API_CORS_ORIGIN/,
    )
    assert.throws(
      () =>
        createApiConfig({
          ...VALID_PRODUCTION_ENV,
          AUTH_JWT_SECRET: 'change_me_to_a_long_random_secret',
        }),
      /AUTH_JWT_SECRET/,
    )
    assert.throws(
      () =>
        createApiConfig({
          ...VALID_PRODUCTION_ENV,
          API_DB_RLS_MODE: 'disabled',
        }),
      /API_DB_RLS_MODE=disabled/,
    )
    assert.throws(
      () =>
        createApiConfig({
          ...VALID_PRODUCTION_ENV,
          API_DB_RLS_MODE: 'maybe',
        }),
      /Invalid API_DB_RLS_MODE/,
    )
    assert.throws(
      () =>
        createApiConfig({
          ...VALID_PRODUCTION_ENV,
          MIGRATE_DATABASE_URL:
            'postgres://owner:secret@127.0.0.1:5432/planner',
        }),
      /MIGRATE_DATABASE_URL must not be exposed/,
    )
    assert.throws(
      () =>
        createApiConfig({
          ...VALID_PRODUCTION_ENV,
          USER_BACKUP_RESTORE_DATABASE_URL:
            'postgres://restore:secret@127.0.0.1:5432/planner',
        }),
      /USER_BACKUP_RESTORE_DATABASE_URL must not be exposed/,
    )
    assert.throws(
      () =>
        createApiConfig({
          ...VALID_PRODUCTION_ENV,
          USER_BACKUP_RESTORE_HELPER_URL: undefined,
        }),
      /must be configured together/,
    )
  })

  void it('requires TLS for remote production PostgreSQL connections', () => {
    for (const databaseUrl of [
      'postgres://planner:secret@db.example.test:5432/planner',
      'postgres://planner:secret@127.example.test:5432/planner',
      'postgresql://planner:secret@db.example.test:5432/planner?sslmode=disable',
      'postgresql://planner:secret@db.example.test:5432/planner?sslmode=prefer',
    ]) {
      assert.throws(
        () =>
          createApiConfig({
            ...VALID_PRODUCTION_ENV,
            DATABASE_URL: databaseUrl,
          }),
        /DATABASE_URL must require TLS/,
      )
    }

    for (const sslMode of ['require', 'verify-ca', 'verify-full']) {
      assert.doesNotThrow(() =>
        createApiConfig({
          ...VALID_PRODUCTION_ENV,
          DATABASE_URL: `postgresql://planner:secret@db.example.test:5432/planner?sslmode=${sslMode}`,
        }),
      )
    }

    assert.doesNotThrow(() =>
      createApiConfig({
        ...VALID_PRODUCTION_ENV,
        DATABASE_URL: 'postgres://planner:secret@localhost:5432/planner',
      }),
    )
  })

  void it('keeps disabled auth restricted to development and test runtimes', () => {
    assert.throws(
      () =>
        createApiConfig({
          API_AUTH_MODE: 'disabled',
          NODE_ENV: 'staging',
        }),
      /API_AUTH_MODE=disabled/,
    )
  })

  void it('parses explicit proxy trust and reminder runtime settings', () => {
    const config = createApiConfig({
      NODE_ENV: 'development',
      API_TRUST_PROXY_HOPS: '1',
      API_TASK_REMINDERS_RUNTIME: 'worker',
    })

    assert.deepEqual(config.trustedProxies, ['127.0.0.1', '::1'])
    assert.equal(config.taskRemindersRuntime, 'worker')

    assert.throws(
      () =>
        createApiConfig({
          NODE_ENV: 'development',
          API_TRUST_PROXY_HOPS: 'many',
        }),
      /API_TRUST_PROXY_HOPS/,
    )
    assert.throws(
      () =>
        createApiConfig({
          NODE_ENV: 'development',
          API_TASK_REMINDERS_RUNTIME: 'cron',
        }),
      /API_TASK_REMINDERS_RUNTIME/,
    )
  })

  void it('accepts only explicit proxy IPs or CIDRs and gives them precedence over legacy hops', () => {
    assert.deepEqual(
      createApiConfig({
        NODE_ENV: 'test',
        API_TRUST_PROXY_ADDRESSES:
          '127.0.0.1, ::1, 10.10.0.0/16, 2001:db8::/32',
        API_TRUST_PROXY_HOPS: '9',
      }).trustedProxies,
      ['127.0.0.1', '::1', '10.10.0.0/16', '2001:db8::/32'],
    )
    for (const value of ['', 'false', '0']) {
      assert.equal(
        createApiConfig({
          NODE_ENV: 'test',
          API_TRUST_PROXY_ADDRESSES: value,
          API_TRUST_PROXY_HOPS: '1',
        }).trustedProxies,
        false,
      )
    }
    assert.equal(createApiConfig({ NODE_ENV: 'test' }).trustedProxies, false)
    for (const value of [
      'true',
      '1',
      'proxy.internal',
      '127.0.0.1/33',
      '::1/129',
      '127.0.0.1/',
      '127.0.0.1,,::1',
      '127.0.0.1/8/9',
    ]) {
      assert.throws(
        () =>
          createApiConfig({
            NODE_ENV: 'test',
            API_TRUST_PROXY_ADDRESSES: value,
          }),
        /API_TRUST_PROXY_ADDRESSES/,
      )
    }
    assert.throws(
      () => createApiConfig({ NODE_ENV: 'test', API_TRUST_PROXY_HOPS: '2' }),
      /API_TRUST_PROXY_HOPS/,
    )
  })
})
