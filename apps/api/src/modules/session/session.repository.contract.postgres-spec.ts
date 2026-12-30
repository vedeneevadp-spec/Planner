import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'

import { generateUuidV7 } from '@planner/contracts'

import {
  createDatabaseConnection,
  type DatabaseConnection,
  destroyDatabaseConnection,
} from '../../infrastructure/db/client.js'
import { createDatabaseConfig } from '../../infrastructure/db/config.js'
import {
  createSessionAuthContext,
  defineSessionRepositoryContractSuite,
} from './session.repository.contract.js'
import { PostgresSessionRepository } from './session.repository.postgres.js'

let connection: DatabaseConnection

void before(() => {
  connection = createDatabaseConnection(createDatabaseConfig())
})

void after(async () => {
  if (connection) {
    await destroyDatabaseConnection(connection)
  }
})

defineSessionRepositoryContractSuite({
  async createHarness() {
    const repository = new PostgresSessionRepository(connection.db)
    const trackedUserIds = new Set<string>()
    const ownerUserId = randomUUID()
    const memberUserId = randomUUID()

    trackedUserIds.add(ownerUserId)
    trackedUserIds.add(memberUserId)
    await cleanupUsers([...trackedUserIds])

    await seedUserSession({
      appRole: 'user',
      email: `contract-owner-${ownerUserId}@example.test`,
      userId: ownerUserId,
    })
    await seedUserSession({
      appRole: 'user',
      email: `contract-member-${memberUserId}@example.test`,
      userId: memberUserId,
    })

    const ownerSession = await repository.resolve({
      actorUserId: ownerUserId,
      auth: null,
      workspaceId: undefined,
    })
    const memberSession = await repository.resolve({
      actorUserId: memberUserId,
      auth: null,
      workspaceId: undefined,
    })
    const immutableOwnerUserId =
      await resolveImmutableOwnerUserId(trackedUserIds)

    return {
      cleanup: () => cleanupUsers([...trackedUserIds]),
      createAuthenticatedSession: async (input) => {
        trackedUserIds.add(input.userId)

        await seedUserSession({
          appRole: 'user',
          email: input.email,
          userId: input.userId,
        })

        return repository.resolve({
          actorUserId: input.userId,
          auth: null,
          workspaceId: input.workspaceId,
        })
      },
      immutableOwnerUserId,
      makeMemberInactive: async (days = 120) => {
        await connection.pool.query(
          "update app.users set created_at = now() - $2::int * interval '1 day' where id = $1",
          [memberUserId, days],
        )
      },
      memberSession,
      ownerSession,
      repository,
      resolveActorSession: (input) =>
        repository.resolve({
          actorUserId: input.userId,
          auth: null,
          workspaceId: input.workspaceId,
        }),
    }
  },
  name: 'PostgresSessionRepository contract',
})

void test('PostgresSessionRepository isolates users created in the same millisecond and preserves legacy workspaces', async () => {
  const repository = new PostgresSessionRepository(connection.db)
  const timestamp = Date.now()
  const legacyUserId = generateUuidV7(timestamp)
  const newUserIds = [generateUuidV7(timestamp), generateUuidV7(timestamp)]
  const userIds = [legacyUserId, ...newUserIds]
  const emailFor = (userId: string) =>
    `contract-bootstrap-${userId}@example.test`
  const resolveUser = (userId: string, workspaceId?: string) =>
    repository.resolve({
      actorUserId: undefined,
      auth: createSessionAuthContext({ email: emailFor(userId), userId }),
      workspaceId,
    })

  try {
    await seedUserSession({
      appRole: 'user',
      email: emailFor(legacyUserId),
      userId: legacyUserId,
    })
    const legacyWorkspaceId = await resolvePersonalWorkspaceId(legacyUserId)
    const legacySlug = `personal-${legacyUserId.replaceAll('-', '').slice(0, 12)}`
    await connection.pool.query(
      'update app.workspaces set slug = $1 where id = $2',
      [legacySlug, legacyWorkspaceId],
    )
    for (const userId of newUserIds) {
      await connection.pool.query(
        `insert into app.users (id, email, display_name, app_role, locale, timezone)
         values ($1, $2, 'Workspace bootstrap test', 'user', 'en-US', 'UTC')`,
        [userId, emailFor(userId)],
      )
    }

    const sessions = await Promise.all(
      userIds.map((userId) => resolveUser(userId)),
    )
    assert.equal(
      new Set(sessions.map((session) => session.workspaceId)).size,
      3,
    )
    assert.equal(sessions[0]?.workspaceId, legacyWorkspaceId)
    for (const session of sessions) {
      assert.equal(session.workspace.kind, 'personal')
      assert.equal(session.role, 'owner')
      assert.equal(
        (await resolveUser(session.actorUserId)).workspaceId,
        session.workspaceId,
      )
    }
    await assert.rejects(resolveUser(newUserIds[0]!, legacyWorkspaceId), {
      code: 'workspace_access_denied',
      statusCode: 403,
    })
    const legacyWorkspace = await connection.pool.query<{ slug: string }>(
      'select slug from app.workspaces where id = $1',
      [legacyWorkspaceId],
    )
    assert.equal(legacyWorkspace.rows[0]?.slug, legacySlug)
  } finally {
    await cleanupUsers(userIds)
  }
})

void test('PostgresSessionRepository exposes admin user metrics under runtime RLS', async () => {
  const repository = new PostgresSessionRepository(connection.db)
  const memberUserId = randomUUID()
  const memberEmail = `contract-admin-metrics-member-${memberUserId}@example.test`
  const taskId = randomUUID()
  const refreshTokenId = randomUUID()
  const refreshSessionId = randomUUID()
  const lastSeenAt = new Date('2026-05-24T01:02:03.000Z')
  const owner = await resolveOwnerUser()
  const cleanupUserIds = owner.seeded
    ? [owner.id, memberUserId]
    : [memberUserId]

  try {
    await seedUserSession({
      appRole: 'user',
      email: memberEmail,
      userId: memberUserId,
    })

    const memberWorkspaceId = await resolvePersonalWorkspaceId(memberUserId)
    await connection.pool.query(
      `
        insert into app.tasks (
          id,
          workspace_id,
          title,
          description,
          created_by,
          updated_by
        )
        values ($1, $2, 'RLS hidden member task', '', $3, $3)
      `,
      [taskId, memberWorkspaceId, memberUserId],
    )
    await connection.pool.query(
      `
        insert into app.auth_refresh_tokens (
          id,
          user_id,
          token_hash,
          session_id,
          expires_at,
          created_at,
          last_used_at
        )
        values ($1, $2, $3, $4, '2099-01-01T00:00:00Z', $5, $5)
      `,
      [
        refreshTokenId,
        memberUserId,
        `contract-admin-metrics-token-${refreshTokenId}`,
        refreshSessionId,
        lastSeenAt,
      ],
    )

    const ownerSession = await repository.resolve({
      actorUserId: owner.id,
      auth: null,
      workspaceId: undefined,
    })
    const users = await repository.listAdminUsers(
      ownerSession,
      createSessionAuthContext({
        email: owner.email,
        userId: owner.id,
      }),
    )
    const member = users.find((user) => user.id === memberUserId)

    assert.ok(member)
    assert.equal(member.taskCount, 1)
    assert.equal(member.lastSeenAt, lastSeenAt.toISOString())
  } finally {
    await cleanupUsers(cleanupUserIds)
  }
})

void test('PostgresSessionRepository permanently deletes self-owned data and anonymizes shared references', async () => {
  const repository = new PostgresSessionRepository(connection.db)
  const targetUserId = randomUUID()
  const hostUserId = randomUUID()
  const targetEmail = `contract-delete-target-${targetUserId}@example.test`
  const hostEmail = `contract-delete-host-${hostUserId}@example.test`
  const sharedTaskId = randomUUID()

  try {
    await seedUserSession({
      appRole: 'user',
      email: targetEmail,
      userId: targetUserId,
    })
    await seedUserSession({
      appRole: 'user',
      email: hostEmail,
      userId: hostUserId,
    })

    const targetSession = await repository.resolve({
      actorUserId: targetUserId,
      auth: null,
      workspaceId: undefined,
    })
    const hostWorkspaceId = await resolvePersonalWorkspaceId(hostUserId)

    await connection.pool.query(
      `
        insert into app.tasks (
          id,
          workspace_id,
          title,
          description,
          created_by,
          updated_by
        )
        values ($1, $2, 'Shared reference survives', '', $3, $3)
      `,
      [sharedTaskId, hostWorkspaceId, targetUserId],
    )
    await connection.pool.query(
      `
        insert into app.mcp_audit_logs (user_id, tool_name)
        values ($1, 'contract-delete-test')
      `,
      [targetUserId],
    )

    await repository.deleteUserAccount(
      targetSession,
      createSessionAuthContext({
        email: targetEmail,
        userId: targetUserId,
      }),
      targetUserId,
    )

    const result = await connection.pool.query<{
      auditCount: number
      targetUserCount: number
      targetWorkspaceCount: number
      taskCreatedBy: string | null
      taskUpdatedBy: string | null
    }>(
      `
        select
          (select count(*)::int from app.mcp_audit_logs where user_id = $1) as "auditCount",
          (select count(*)::int from app.users where id = $1) as "targetUserCount",
          (select count(*)::int from app.workspaces where owner_user_id = $1) as "targetWorkspaceCount",
          (select created_by from app.tasks where id = $2) as "taskCreatedBy",
          (select updated_by from app.tasks where id = $2) as "taskUpdatedBy"
      `,
      [targetUserId, sharedTaskId],
    )

    assert.deepEqual(result.rows[0], {
      auditCount: 0,
      targetUserCount: 0,
      targetWorkspaceCount: 0,
      taskCreatedBy: null,
      taskUpdatedBy: null,
    })
  } finally {
    await cleanupUsers([targetUserId, hostUserId])
  }
})

void test('owner deletion under runtime RLS removes the pending reminder with the account', async () => {
  const repository = new PostgresSessionRepository(connection.db)
  const targetUserId = randomUUID()
  const targetEmail = `contract-admin-delete-${targetUserId}@example.test`
  const owner = await resolveOwnerUser()
  const cleanupUserIds = owner.seeded
    ? [owner.id, targetUserId]
    : [targetUserId]

  try {
    await seedUserSession({
      appRole: 'user',
      email: targetEmail,
      userId: targetUserId,
    })

    const ownerSession = await repository.resolve({
      actorUserId: owner.id,
      auth: null,
      workspaceId: undefined,
    })

    const attempt = randomUUID()
    await connection.pool.query(
      `with inactive as (
        update app.users set created_at = now() - interval '6 months'
        where id = $1 returning id, created_at
      )
      insert into app.account_inactivity(user_id, activity_at, first_sent_on, attempt_id, retry_at)
      select id, created_at, current_date - 28, $2, now() + interval '30 minutes' from inactive`,
      [targetUserId, attempt],
    )
    const users = await repository.listAdminUsers(ownerSession)
    assert.equal(
      users.find((user) => user.id === targetUserId)?.inactivity?.stage,
      'waiting',
    )
    let starts = 0
    const start = () => {
      starts += 1
      return undefined
    }
    await repository.withPendingInactivityNotice(attempt, start)
    assert.equal(starts, 1)

    await repository.deleteUserAccount(
      ownerSession,
      createSessionAuthContext({
        email: owner.email,
        userId: owner.id,
      }),
      targetUserId,
    )

    await repository.withPendingInactivityNotice(attempt, start)
    assert.equal(starts, 1)
    await repository.finishInactivityNotice(attempt, false)
    const result = await connection.pool.query(
      `select exists(select from app.users where id = $1) as account,
              exists(select from app.account_inactivity where user_id = $1) as notice`,
      [targetUserId],
    )

    assert.deepEqual(result.rows[0], { account: false, notice: false })
  } finally {
    await cleanupUsers(cleanupUserIds)
  }
})

void test('PostgresSessionRepository keeps session lifecycle working under runtime RLS', async () => {
  const repository = new PostgresSessionRepository(connection.db)
  const ownerUserId = randomUUID()
  const inviteeUserId = randomUUID()
  const ownerEmail = `contract-runtime-owner-${ownerUserId}@example.test`
  const inviteeEmail = `contract-runtime-invitee-${inviteeUserId}@example.test`
  const ownerAuth = createSessionAuthContext({
    email: ownerEmail,
    userId: ownerUserId,
  })
  const inviteeAuth = createSessionAuthContext({
    email: inviteeEmail,
    userId: inviteeUserId,
  })

  try {
    await seedUserSession({
      appRole: 'user',
      email: ownerEmail,
      userId: ownerUserId,
    })
    await seedUserSession({
      appRole: 'user',
      email: inviteeEmail,
      userId: inviteeUserId,
    })
    // This scenario exercises an invitation after mailbox ownership was proven.
    await connection.pool.query(
      'update app.users set email_verified_at = now() where id = $1',
      [inviteeUserId],
    )

    const ownerSession = await repository.resolve({
      actorUserId: undefined,
      auth: ownerAuth,
      workspaceId: undefined,
    })
    const sharedWorkspace = await repository.createSharedWorkspace(
      ownerSession,
      { name: 'Runtime RLS Workspace' },
      ownerAuth,
    )
    const ownerSharedSession = await repository.resolve({
      actorUserId: undefined,
      auth: ownerAuth,
      workspaceId: sharedWorkspace.id,
    })

    await repository.updateSharedWorkspace(
      ownerSharedSession,
      { name: 'Runtime RLS Renamed' },
      ownerAuth,
    )
    const invitation = await repository.createWorkspaceInvitation(
      ownerSharedSession,
      { email: inviteeEmail, groupRole: 'member' },
      ownerAuth,
    )
    const inviteeSession = await repository.resolve({
      actorUserId: undefined,
      auth: inviteeAuth,
      workspaceId: undefined,
    })

    assert.deepEqual(
      (
        await repository.listReceivedWorkspaceInvitations(
          inviteeSession,
          inviteeAuth,
        )
      ).map((candidate) => candidate.id),
      [invitation.id],
    )

    await repository.acceptWorkspaceInvitation(
      inviteeSession,
      invitation.id,
      inviteeAuth,
    )

    const inviteeSharedSession = await repository.resolve({
      actorUserId: undefined,
      auth: inviteeAuth,
      workspaceId: sharedWorkspace.id,
    })
    const participants = await repository.listWorkspaceUsers(
      inviteeSharedSession,
      inviteeAuth,
    )
    assert.deepEqual(
      participants.map(({ id, email }) => ({ id, email })),
      [
        { id: ownerUserId, email: '' },
        { id: inviteeUserId, email: inviteeEmail },
      ],
    )
    const other = await repository.createSharedWorkspace(
      ownerSession,
      { name: 'Another workspace' },
      ownerAuth,
    )
    assert.deepEqual(
      await repository.listWorkspaceUsers(
        { ...inviteeSharedSession, workspaceId: other.id },
        inviteeAuth,
      ),
      [],
    )
    const profile = await repository.updateUserProfile(
      inviteeSharedSession,
      { avatarUrl: null, displayName: 'Runtime Invitee' },
      inviteeAuth,
    )

    assert.equal(profile.displayName, 'Runtime Invitee')

    await repository.leaveSharedWorkspace(inviteeSharedSession, inviteeAuth)
    assert.deepEqual(
      await repository.listWorkspaceUsers(inviteeSharedSession, inviteeAuth),
      [],
    )
    await repository.deleteSharedWorkspace(ownerSharedSession, ownerAuth)
  } finally {
    await cleanupUsers([ownerUserId, inviteeUserId])
  }
})

void test('PostgresSessionRepository updates user preferences under runtime RLS', async () => {
  const repository = new PostgresSessionRepository(connection.db)
  const userId = randomUUID()
  const email = `contract-preferences-${userId}@example.test`

  try {
    await seedUserSession({
      appRole: 'user',
      email,
      userId,
    })

    const session = await repository.resolve({
      actorUserId: userId,
      auth: null,
      workspaceId: undefined,
    })
    const preferences = await repository.updateUserPreferences(
      session,
      createSessionAuthContext({
        email,
        userId,
      }),
      {
        energyMode: 'minimum',
        sharedTaskAssignedNotificationsEnabled: false,
        sharedTaskCreatedNotificationsEnabled: false,
        sharedTaskReadyForReviewNotificationsEnabled: false,
      },
    )
    const updatedSession = await repository.resolve({
      actorUserId: userId,
      auth: null,
      workspaceId: undefined,
    })

    assert.deepEqual(preferences, {
      calendarViewMode: 'week',
      defaultTimeZone: null,
      energyMode: 'minimum',
      lastSeenTimeZone: null,
      sharedTaskAssignedNotificationsEnabled: false,
      sharedTaskCreatedNotificationsEnabled: false,
      sharedTaskReadyForReviewNotificationsEnabled: false,
      timeZoneMode: 'device',
    })
    assert.equal(updatedSession.userPreferences.energyMode, 'minimum')
    assert.equal(
      updatedSession.userPreferences
        .sharedTaskReadyForReviewNotificationsEnabled,
      false,
    )
  } finally {
    await cleanupUsers([userId])
  }
})

void test('PostgresSessionRepository updates workspace settings under runtime RLS', async () => {
  const repository = new PostgresSessionRepository(connection.db)
  const userId = randomUUID()
  const email = `contract-workspace-settings-${userId}@example.test`

  try {
    await seedUserSession({
      appRole: 'admin',
      email,
      userId,
    })

    const session = await repository.resolve({
      actorUserId: userId,
      auth: null,
      workspaceId: undefined,
    })
    const settings = await repository.updateWorkspaceSettings(
      session,
      createSessionAuthContext({
        email,
        userId,
      }),
      {
        taskCompletionConfettiEnabled: false,
      },
    )
    const updatedSession = await repository.resolve({
      actorUserId: userId,
      auth: null,
      workspaceId: session.workspaceId,
    })

    assert.deepEqual(settings, {
      defaultTimeZone: null,
      taskCompletionConfettiEnabled: false,
    })
    assert.deepEqual(updatedSession.workspaceSettings, settings)
  } finally {
    await cleanupUsers([userId])
  }
})

async function seedUserSession(input: {
  appRole: 'owner' | 'admin' | 'test' | 'user' | 'guest'
  email: string
  userId: string
}): Promise<void> {
  const workspaceId = randomUUID()
  const membershipId = randomUUID()
  const slug = `contract-${input.userId.replaceAll('-', '').slice(0, 24)}`

  await connection.pool.query(
    `
      insert into app.users (
        id,
        email,
        display_name,
        app_role,
        locale,
        timezone
      )
      values ($1, $2, $3, $4::app.app_role, 'en-US', 'UTC')
      on conflict (id) do update
      set
        email = excluded.email,
        display_name = excluded.display_name,
        app_role = excluded.app_role,
        deleted_at = null
    `,
    [
      input.userId,
      input.email,
      input.email.split('@')[0] ?? 'contract-user',
      input.appRole,
    ],
  )
  await connection.pool.query(
    `
      insert into app.workspaces (
        id,
        owner_user_id,
        name,
        slug,
        kind,
        description,
        task_completion_confetti_enabled
      )
      values ($1, $2, $3, $4, 'personal', '', true)
      on conflict (id) do nothing
    `,
    [workspaceId, input.userId, `${input.email} Workspace`, slug],
  )
  await connection.pool.query(
    `
      insert into app.workspace_members (
        id,
        workspace_id,
        user_id,
        role,
        group_role
      )
      values ($1, $2, $3, 'owner', null)
      on conflict (workspace_id, user_id) do update
      set
        deleted_at = null,
        role = 'owner',
        group_role = null
    `,
    [membershipId, workspaceId, input.userId],
  )
}

async function resolveImmutableOwnerUserId(
  trackedUserIds: Set<string>,
): Promise<string> {
  const existingOwner = await connection.pool.query<{ id: string }>(
    `
      select id
      from app.users
      where app_role = 'owner'
        and deleted_at is null
      order by created_at asc
      limit 1
    `,
  )

  if (existingOwner.rows[0]?.id) {
    return existingOwner.rows[0].id
  }

  const ownerUserId = randomUUID()

  trackedUserIds.add(ownerUserId)
  await seedUserSession({
    appRole: 'owner',
    email: `contract-immutable-owner-${ownerUserId}@example.test`,
    userId: ownerUserId,
  })

  return ownerUserId
}

async function resolveOwnerUser(): Promise<{
  email: string
  id: string
  seeded: boolean
}> {
  const existingOwner = await connection.pool.query<{
    email: string
    id: string
  }>(
    `
      select id, email
      from app.users
      where app_role = 'owner'
        and deleted_at is null
      order by created_at asc
      limit 1
    `,
  )

  if (existingOwner.rows[0]) {
    return {
      email: existingOwner.rows[0].email,
      id: existingOwner.rows[0].id,
      seeded: false,
    }
  }

  const ownerUserId = randomUUID()
  const ownerEmail = `contract-admin-metrics-owner-${ownerUserId}@example.test`

  await seedUserSession({
    appRole: 'owner',
    email: ownerEmail,
    userId: ownerUserId,
  })

  return {
    email: ownerEmail,
    id: ownerUserId,
    seeded: true,
  }
}

async function resolvePersonalWorkspaceId(userId: string): Promise<string> {
  const workspace = await connection.pool.query<{ id: string }>(
    `
      select workspace.id
      from app.workspaces as workspace
      where workspace.owner_user_id = $1
        and workspace.kind = 'personal'
        and workspace.deleted_at is null
      order by workspace.created_at asc
      limit 1
    `,
    [userId],
  )

  const workspaceId = workspace.rows[0]?.id

  if (!workspaceId) {
    throw new Error(`Failed to resolve personal workspace for ${userId}.`)
  }

  return workspaceId
}

async function cleanupUsers(userIds: string[]): Promise<void> {
  if (userIds.length === 0) {
    return
  }

  await connection.pool.query(
    `
      delete from app.workspace_invitations
      where workspace_id in (
        select id
        from app.workspaces
        where owner_user_id = any($1::uuid[])
      )
        or invited_by = any($1::uuid[])
        or accepted_by = any($1::uuid[])
        or declined_by = any($1::uuid[])
    `,
    [userIds],
  )
  await connection.pool.query(
    `
      delete from app.workspace_members
      where user_id = any($1::uuid[])
        or workspace_id in (
          select id
          from app.workspaces
          where owner_user_id = any($1::uuid[])
        )
    `,
    [userIds],
  )
  await connection.pool.query(
    `
      delete from app.workspaces
      where owner_user_id = any($1::uuid[])
    `,
    [userIds],
  )
  await connection.pool.query(
    `
      delete from app.users
      where id = any($1::uuid[])
    `,
    [userIds],
  )
}

void test('inactivity delivery for a lone shared workspace owner under runtime RLS requires two accepted emails', async () => {
  const client = await connection.pool.connect()
  const id = randomUUID()
  const address = `inactivity-${id}@example.test`
  const claim = async () => {
    await client.query('set local role authenticated')
    const result = await client.query<{
      address: string
      attempt_id: string
      first_sent_on: string | null
    }>('select * from app.claim_inactivity_notice()')
    await client.query('reset role')
    return result.rows[0]
  }
  const state = async () =>
    (
      await client.query<{
        stage: string
        due: boolean
        failed: boolean
        first_sent_on: string | null
        days: number
      }>(
        `select *, keep_through - (now() at time zone 'Europe/Moscow')::date as days
       from app.inactivity_state($1)`,
        [id],
      )
    ).rows[0]

  try {
    await client.query('begin')
    await client.query(
      `insert into app.users(id, email, display_name, created_at)
      values ($1,$2,'Dormant account','1900-01-01')`,
      [id, address],
    )
    await client.query(
      `with space as (
        insert into app.workspaces(owner_user_id, name, slug, kind)
        values ($1,'Solo',$2,'shared') returning id, owner_user_id
      )
      insert into app.workspace_members(workspace_id, user_id, role, group_role)
      select id, owner_user_id, 'owner', 'group_admin' from space`,
      [id, `solo-${id}`],
    )
    assert.equal((await state())?.stage, 'queued')
    const first = await claim()
    assert.equal(first?.address, address)
    assert.equal(first.first_sent_on, null)
    assert.equal((await state())?.due, false)
    await client.query('set local role authenticated')
    const locked = await client.query<{ pending: boolean }>(
      'select app.lock_inactivity_notice($1) as pending',
      [first.attempt_id],
    )
    assert.equal(locked.rows[0]?.pending, true)
    await client.query('reset role')
    await client.query('select app.finish_inactivity_notice($1, false)', [
      first.attempt_id,
    ])
    assert.equal((await state())?.first_sent_on, null)
    assert.equal((await state())?.failed, true)
    assert.equal((await state())?.due, false)
    await client.query(
      'update app.account_inactivity set retry_at = now() where user_id = $1',
      [id],
    )
    const retry = await claim()
    assert.equal(retry?.address, address)
    await client.query('select app.finish_inactivity_notice($1, true)', [
      first.attempt_id,
    ])
    assert.equal((await state())?.first_sent_on, null)
    await client.query('set local role authenticated')
    await client.query('select app.finish_inactivity_notice($1, true)', [
      retry.attempt_id,
    ])
    await client.query('reset role')
    assert.equal((await state())?.stage, 'waiting')
    assert.equal((await state())?.due, false)
    assert.ok((await state())!.days >= 28)
    await client.query(
      'update app.account_inactivity set first_sent_on = first_sent_on - 45 where user_id = $1',
      [id],
    )
    assert.equal((await state())?.stage, 'waiting')
    assert.equal((await state())?.due, true)
    const second = await claim()
    assert.equal(second?.address, address)
    assert.ok(second.first_sent_on)
    await client.query('select app.finish_inactivity_notice($1, true)', [
      second.attempt_id,
    ])
    assert.equal((await state())?.stage, 'reminded')
    assert.equal((await state())?.days, 7)
    await client.query(
      'update app.account_inactivity set reminder_sent_on = reminder_sent_on - 7 where user_id = $1',
      [id],
    )
    assert.equal((await state())?.stage, 'reminded')
    await client.query(
      'update app.account_inactivity set reminder_sent_on = reminder_sent_on - 1 where user_id = $1',
      [id],
    )
    assert.equal((await state())?.stage, 'ready')
    assert.equal((await state())?.due, false)

    await client.query('set local role authenticated')
    await client.query("select set_config('request.jwt.claims', $1, true)", [
      JSON.stringify({ sub: id }),
    ])
    const privateState = await client.query(
      'select app.admin_inactivity($1) as status, app.cancel_inactivity($1) as cancelled',
      [id],
    )
    assert.deepEqual(privateState.rows[0], { status: null, cancelled: false })
    await client.query('savepoint before_lock')
    await assert.rejects(
      client.query('select app.lock_inactivity_notice($1)', [first.attempt_id]),
      { code: '42501' },
    )
    await client.query('rollback to savepoint before_lock')
    await assert.rejects(
      client.query('select * from app.claim_inactivity_notice()'),
      { code: '42501' },
    )
  } finally {
    await client.query('rollback')
    client.release()
  }
})

void test('owner review honours cancellations and invalidates stale confirmations on activity', async () => {
  const repository = new PostgresSessionRepository(connection.db)
  const owner = await resolveOwnerUser()
  const session = await repository.resolve({
    actorUserId: owner.id,
    auth: null,
    workspaceId: undefined,
  })
  const auth = createSessionAuthContext({
    userId: owner.id,
    email: owner.email,
  })
  const id = randomUUID()
  const email = `inactivity-guard-${id}@example.test`
  const read = async () =>
    (await repository.listAdminUsers(session, auth)).find(
      (user) => user.id === id,
    )?.inactivity
  try {
    await seedUserSession({ userId: id, email, appRole: 'user' })
    const workspaceId = await resolvePersonalWorkspaceId(id)
    await connection.pool.query(
      `update app.users set created_at = now() - interval '8 months' where id = $1`,
      [id],
    )
    assert.equal((await read())?.stage, 'queued')
    await connection.pool.query(
      `update app.workspaces set kind = 'shared' where id = $1`,
      [workspaceId],
    )
    assert.equal((await read())?.stage, 'queued')
    await connection.pool.query(
      `update app.workspaces set kind = 'personal' where id = $1`,
      [workspaceId],
    )
    await repository.cancelInactivity(session, auth, id)
    assert.equal((await read())?.stage, 'cancelled')
    await connection.pool.query(
      `update app.account_inactivity set cancelled_at = null,
        first_sent_on = current_date - 50, reminder_sent_on = current_date - 15
        where user_id = $1`,
      [id],
    )
    const ready = await read()
    assert.equal(ready?.stage, 'ready')
    assert.ok(ready.cycleId)
    await assert.rejects(repository.deleteUserAccount(session, auth, id), {
      code: 'inactivity_changed',
    })
    await connection.pool.query(
      `insert into app.mcp_oauth_tokens(user_id,access_token_hash,expires_at,last_used_at)
      values($1,$2,now()+interval '1 hour',now())`,
      [id, randomUUID()],
    )
    assert.equal(await read(), null)
    await assert.rejects(
      repository.deleteUserAccount(session, auth, id, ready.cycleId),
      { code: 'inactivity_changed' },
    )
    await connection.pool.query(
      'delete from app.mcp_oauth_tokens where user_id = $1',
      [id],
    )
    await connection.pool.query(
      `insert into app.api_keys(id,user_id,workspace_id,name,prefix,token_hash,scopes,expires_at,last_used_at)
      values($1,$2,$3,'test','test',$4,array['tasks:read'],now()+interval '1 hour',now())`,
      [
        randomUUID(),
        id,
        workspaceId,
        (randomUUID() + randomUUID()).replaceAll('-', ''),
      ],
    )
    assert.equal(await read(), null)
    await connection.pool.query('delete from app.api_keys where user_id = $1', [
      id,
    ])
    await repository.resolve({
      actorUserId: undefined,
      auth: createSessionAuthContext({ userId: id, email }),
      workspaceId: workspaceId,
    })
    assert.equal(await read(), null)
    await assert.rejects(
      repository.deleteUserAccount(session, auth, id, ready.cycleId),
      { code: 'inactivity_changed' },
    )
    await connection.pool.query(
      'delete from app.account_visits where user_id = $1',
      [id],
    )
    await connection.pool.query(
      `insert into app.auth_refresh_tokens(user_id,token_hash,session_id,expires_at)
      values($1,$2,$3,now()+interval '1 hour')`,
      [id, randomUUID(), randomUUID()],
    )
    assert.equal(await read(), null)
    await assert.rejects(
      repository.deleteUserAccount(session, auth, id, ready.cycleId),
      { code: 'inactivity_changed' },
    )
  } finally {
    await cleanupUsers(owner.seeded ? [id, owner.id] : [id])
  }
})

void test('обратная связь изолирована по отправителю, ответ владельца идемпотентен', async () => {
  const owner = await resolveOwnerUser()
  const userId = randomUUID()
  const email = 'feedback-' + userId + '@example.test'
  const other = randomUUID()
  const repository = new PostgresSessionRepository(connection.db)
  const auth = createSessionAuthContext({ email, userId })
  const ownerAuth = createSessionAuthContext({
    email: owner.email,
    userId: owner.id,
  })
  const otherAuth = createSessionAuthContext({
    email: other + '@example.test',
    userId: other,
  })
  const message = 'Проверка ' + userId
  try {
    await seedUserSession({ appRole: 'user', email, userId })
    await seedUserSession({
      appRole: 'admin',
      userId: other,
      email: otherAuth.claims.email!,
    })
    const { actor } = await repository.resolve({
      auth,
      actorUserId: undefined,
      workspaceId: undefined,
    })
    const input = {
      category: 'error',
      mutationId: generateUuidV7(),
      message,
      diagnostics: { platform: 'Android', version: '1.2.4', screen: 'Сегодня' },
    } as const
    const repo = repository.feedback
    const number = await repo.submit(auth, actor, input)
    assert.equal(await repo.submit(auth, actor, input), number)
    await assert.rejects(
      repo.submit(auth, actor, { ...input, message: 'замена' }),
      { code: 'feedback_changed' },
    )
    assert.equal(
      (await repo.list(otherAuth)).some((e) => e.message === message),
      false,
    )
    assert.equal(
      (await repo.list(ownerAuth)).filter((e) => e.message === message).length,
      1,
    )
    const delivered: string[] = []
    const sender = {
      sendFeedbackReply(to: string, n: number, text: string) {
        delivered.push([to, n, text].join(' '))
        return Promise.resolve()
      },
    }
    await assert.rejects(repo.reply(otherAuth, number, 'Привет', sender))
    assert.deepEqual(delivered, [])
    await assert.rejects(
      repo.reply(ownerAuth, number, 'Ответ', {
        sendFeedbackReply() {
          return Promise.reject(
            Object.assign(new Error('offline'), { responseCode: 451 }),
          )
        },
      }),
      { code: 'feedback_mail_failed' },
    )
    assert.equal(
      (await repo.list(ownerAuth)).find((e) => e.number === number)?.reply,
      null,
    )
    await Promise.all([
      repo.reply(ownerAuth, number, 'Ответ', sender),
      repo.reply(ownerAuth, number, 'Ответ', sender),
    ])
    assert.deepEqual(delivered, [email + ' ' + number + ' Ответ'])
    assert.equal(
      (await repo.list(ownerAuth)).find((e) => e.number === number)?.reply,
      'Ответ',
    )
    await assert.rejects(repo.reply(ownerAuth, number, 'Иной ответ', sender), {
      code: 'feedback_answered',
    })
    const uncertain = await repo.submit(auth, actor, {
      ...input,
      mutationId: generateUuidV7(),
    })
    const ids: string[] = []
    const lost = {
      sendFeedbackReply(_to: string, _n: number, _text: string, id: string) {
        ids.push(id)
        if (ids.length === 1)
          return Promise.reject(
            new Error('SMTP connection closed before acknowledgement'),
          )
        return Promise.resolve()
      },
    }
    await assert.rejects(repo.reply(ownerAuth, uncertain, 'Текст', lost), {
      code: 'feedback_mail_uncertain',
    })
    const restarted = new PostgresSessionRepository(connection.db).feedback
    const saved = (await restarted.list(ownerAuth)).find(
      (e) => e.number === uncertain,
    )?.delivery
    assert.equal(saved?.status, 'uncertain')
    assert.equal(saved?.text, 'Текст')
    await assert.rejects(restarted.reply(ownerAuth, uncertain, 'Текст', lost), {
      code: 'feedback_unconfirmed',
    })
    await assert.rejects(
      restarted.reply(ownerAuth, uncertain, 'Текст', lost, generateUuidV7()),
      { code: 'feedback_unconfirmed' },
    )
    await assert.rejects(
      restarted.reply(ownerAuth, uncertain, 'Правка', lost, saved?.attemptId),
      { code: 'feedback_unconfirmed' },
    )
    assert.equal(ids.length, 1)
    await assert.rejects(
      restarted.reply(
        ownerAuth,
        uncertain,
        'Текст',
        {
          sendFeedbackReply: () =>
            Promise.reject(
              Object.assign(new Error('SMTP'), { responseCode: 451 }),
            ),
        },
        saved?.attemptId,
      ),
      { code: 'feedback_retry_rejected' },
    )
    const after = (await repo.list(ownerAuth)).find(
      (e) => e.number === uncertain,
    )?.delivery
    assert.equal(after?.status, 'uncertain')
    assert.equal(after?.retryOutcome, 'rejected')
    assert.notEqual(after?.attemptId, saved?.attemptId)
    await assert.rejects(
      restarted.reply(ownerAuth, uncertain, 'Текст', lost, saved?.attemptId),
      { code: 'feedback_unconfirmed' },
    )
    await restarted.reply(ownerAuth, uncertain, 'Текст', lost, after?.attemptId)
    assert.equal(ids.length, 2)
    assert.equal(ids[0], ids[1])
    const resolved = (await repo.list(ownerAuth)).find(
      (e) => e.number === uncertain,
    )
    assert.equal(resolved?.delivery, undefined)
    assert.equal(resolved?.reply, 'Текст')
  } finally {
    await cleanupUsers([userId, other, ...(owner.seeded ? [owner.id] : [])])
  }
})
