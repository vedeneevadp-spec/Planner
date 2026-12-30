import { type Kysely, sql, type Transaction } from 'kysely'

import type { AuthenticatedRequestContext } from '../../bootstrap/request-auth.js'
import type { DatabaseSchema } from './schema.js'

export type DatabaseExecutor =
  Kysely<DatabaseSchema> | Transaction<DatabaseSchema>

export type RlsStrategy =
  'claims_only' | 'disabled' | 'session_connection' | 'transaction_local'

let hasLoggedSessionConnectionRlsMode = false

interface OptionalRlsOptions {
  readOnlySnapshot?: boolean
  /** SQL functions that identify the caller still need claims with RLS disabled. */
  requireClaims?: boolean
}

export async function withOptionalRls<T>(
  db: Kysely<DatabaseSchema>,
  authContext: AuthenticatedRequestContext | null | undefined,
  callback: (executor: DatabaseExecutor) => Promise<T>,
  actorUserIdOverride?: string,
  options: OptionalRlsOptions = {},
): Promise<T> {
  if (!authContext) {
    if (options.readOnlySnapshot) {
      return db
        .transaction()
        .setIsolationLevel('repeatable read')
        .setAccessMode('read only')
        .execute(callback)
    }

    return callback(db)
  }

  const strategy = resolveRlsStrategy()

  if (strategy === 'disabled' && !options.requireClaims) {
    if (options.readOnlySnapshot) {
      return db
        .transaction()
        .setIsolationLevel('repeatable read')
        .setAccessMode('read only')
        .execute(callback)
    }

    return callback(db)
  }

  if (strategy === 'claims_only' || strategy === 'disabled') {
    const transaction = db.transaction()
    const snapshot = options.readOnlySnapshot
      ? transaction
          .setIsolationLevel('repeatable read')
          .setAccessMode('read only')
      : transaction

    return snapshot.execute(async (trx) => {
      await applyTransactionLocalClaimsContext(
        trx,
        authContext,
        actorUserIdOverride,
      )

      return callback(trx)
    })
  }

  if (strategy === 'session_connection') {
    return db.connection().execute(async (connection) => {
      logSessionConnectionRlsMode()
      await applySessionRlsContext(connection, authContext, actorUserIdOverride)

      try {
        if (options.readOnlySnapshot) {
          return await connection
            .transaction()
            .setIsolationLevel('repeatable read')
            .setAccessMode('read only')
            .execute(callback)
        }

        return await callback(connection)
      } finally {
        await clearSessionRlsContext(connection)
      }
    })
  }

  const transaction = db.transaction()
  const snapshot = options.readOnlySnapshot
    ? transaction
        .setIsolationLevel('repeatable read')
        .setAccessMode('read only')
    : transaction

  return snapshot.execute(async (trx) => {
    await applyTransactionLocalRlsContext(trx, authContext, actorUserIdOverride)

    return callback(trx)
  })
}

export async function withWriteTransaction<T>(
  db: Kysely<DatabaseSchema>,
  authContext: AuthenticatedRequestContext | null | undefined,
  callback: (trx: Transaction<DatabaseSchema>) => Promise<T>,
  actorUserIdOverride?: string,
): Promise<T> {
  const strategy = authContext ? resolveRlsStrategy() : 'disabled'

  if (strategy === 'disabled') {
    return db.transaction().execute(callback)
  }

  const resolvedAuthContext = authContext

  if (!resolvedAuthContext) {
    return db.transaction().execute(callback)
  }

  if (strategy === 'claims_only') {
    return db.transaction().execute(async (trx) => {
      await applyTransactionLocalClaimsContext(
        trx,
        resolvedAuthContext,
        actorUserIdOverride,
      )

      return callback(trx)
    })
  }

  if (strategy === 'session_connection') {
    return db.connection().execute(async (connection) => {
      logSessionConnectionRlsMode()
      await applySessionRlsContext(
        connection,
        resolvedAuthContext,
        actorUserIdOverride,
      )

      try {
        return await connection
          .transaction()
          .execute(async (trx) => callback(trx))
      } finally {
        await clearSessionRlsContext(connection)
      }
    })
  }

  return db.transaction().execute(async (trx) => {
    await applyTransactionLocalRlsContext(
      trx,
      resolvedAuthContext,
      actorUserIdOverride,
    )

    return callback(trx)
  })
}

function resolveRlsStrategy(): RlsStrategy {
  return resolveRlsStrategyForEnvironment(process.env)
}

export function resolveRlsStrategyForEnvironment(
  env: NodeJS.ProcessEnv,
): RlsStrategy {
  const explicitMode = env.API_DB_RLS_MODE?.trim().toLowerCase()

  if (explicitMode === 'enabled' || explicitMode === 'transaction_local') {
    return 'transaction_local'
  }

  if (explicitMode === 'claims_only') {
    return 'claims_only'
  }

  if (explicitMode === 'session_connection') {
    return 'session_connection'
  }

  if (explicitMode === 'disabled') {
    return 'disabled'
  }

  return 'transaction_local'
}

function logSessionConnectionRlsMode(): void {
  if (hasLoggedSessionConnectionRlsMode) {
    return
  }

  hasLoggedSessionConnectionRlsMode = true
  console.warn('[db] Using session-connection Postgres RLS context.')
}

async function applyTransactionLocalRlsContext(
  executor: DatabaseExecutor,
  authContext: AuthenticatedRequestContext,
  actorUserIdOverride?: string,
): Promise<void> {
  await applyTransactionLocalClaimsContext(
    executor,
    authContext,
    actorUserIdOverride,
  )

  await sql`
    set local role authenticated
  `.execute(executor)
}

async function applyTransactionLocalClaimsContext(
  executor: DatabaseExecutor,
  authContext: AuthenticatedRequestContext,
  actorUserIdOverride?: string,
): Promise<void> {
  await sql`
    select set_config(
      'request.jwt.claims',
      ${JSON.stringify(buildEffectiveClaims(authContext, actorUserIdOverride))},
      true
    )
  `.execute(executor)
  // Lock scopes before row locks. Restore takes the exclusive form of this
  // lock; triggers still validate the epoch on every actual protected write.
  for (const workspaceId of Object.keys(authContext.writeEpochs ?? {}).sort()) {
    await sql`select pg_advisory_xact_lock_shared(hashtextextended(${workspaceId}::text, 7334202607))`.execute(
      executor,
    )
  }
}

async function applySessionRlsContext(
  executor: Kysely<DatabaseSchema>,
  authContext: AuthenticatedRequestContext,
  actorUserIdOverride?: string,
): Promise<void> {
  await sql`
    select set_config(
      'request.jwt.claims',
      ${JSON.stringify(buildEffectiveClaims(authContext, actorUserIdOverride))},
      false
    )
  `.execute(executor)

  await sql`
    set role authenticated
  `.execute(executor)
}

async function clearSessionRlsContext(
  executor: Kysely<DatabaseSchema>,
): Promise<void> {
  try {
    await sql`
      reset role
    `.execute(executor)
    await sql`
      select set_config('request.jwt.claims', '{}', false)
    `.execute(executor)
  } catch (error) {
    console.warn('[db] Failed to clear session Postgres RLS context.', error)
  }
}

function buildEffectiveClaims(
  authContext: AuthenticatedRequestContext,
  actorUserIdOverride?: string,
): Record<string, unknown> {
  const effectiveActorUserId = actorUserIdOverride ?? authContext.claims.sub

  return {
    ...authContext.claims.payload,
    ...(authContext.claims.email ? { email: authContext.claims.email } : {}),
    ...(effectiveActorUserId !== authContext.claims.sub
      ? { auth_sub: authContext.claims.sub }
      : {}),
    role: authContext.claims.role,
    sub: effectiveActorUserId,
    planner_write_epochs: authContext.writeEpochs ?? {},
    planner_integration_issued_at: authContext.integrationIssuedAt ?? null,
  }
}
