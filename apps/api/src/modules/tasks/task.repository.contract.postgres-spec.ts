import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'

import { sql } from 'kysely'

import {
  createDatabaseConnection,
  type DatabaseConnection,
  destroyDatabaseConnection,
} from '../../infrastructure/db/client.js'
import { createDatabaseConfig } from '../../infrastructure/db/config.js'
import {
  cleanupRepositoryContractUsers,
  createRepositoryContractAuthContext,
  seedRepositoryContractProject,
  seedRepositoryContractWorkspace,
} from '../../testing/repository-contract-fixtures.js'
import {
  createTaskInput,
  defineTaskRepositoryContractSuite,
} from './task.repository.contract.js'
import { PostgresTaskRepository } from './task.repository.postgres.js'
import { TaskService } from './task.service.js'

let connection: DatabaseConnection

void before(() => {
  connection = createDatabaseConnection(createDatabaseConfig())
})

void after(async () => {
  if (connection) {
    await destroyDatabaseConnection(connection)
  }
})

const fixtures = {
  async createHarness() {
    const actorUserId = randomUUID()
    const trackedUserIds = new Set([actorUserId])

    await cleanupRepositoryContractUsers(connection, [...trackedUserIds])

    const personal = await seedRepositoryContractWorkspace(connection, {
      displayName: 'Contract Task User',
      email: `contract-task-${actorUserId}@example.test`,
      groupRole: null,
      kind: 'personal',
      role: 'owner',
      userId: actorUserId,
      workspaceName: 'Contract Personal',
    })
    const shared = await seedRepositoryContractWorkspace(connection, {
      displayName: personal.displayName,
      email: personal.email,
      groupRole: 'group_admin',
      kind: 'shared',
      role: 'owner',
      userId: actorUserId,
      workspaceName: 'Contract Shared',
    })
    const personalWorkspace = {
      id: personal.workspaceId,
      name: personal.workspaceName,
    }
    const authContext = shouldRunPoolerWriteFallbackContracts()
      ? createRepositoryContractAuthContext({
          email: personal.email,
          userId: actorUserId,
        })
      : null
    const personalContext = {
      actorDisplayName: personal.displayName,
      actorUserId,
      auth: authContext,
      groupRole: null,
      personalWorkspace,
      role: 'owner' as const,
      workspaceId: personal.workspaceId,
      workspaceKind: 'personal' as const,
      workspaceName: personal.workspaceName,
    }
    const sharedContext = {
      ...personalContext,
      groupRole: 'group_admin' as const,
      role: 'owner' as const,
      workspaceId: shared.workspaceId,
      workspaceKind: 'shared' as const,
      workspaceName: shared.workspaceName,
    }
    const projectId = await seedRepositoryContractProject(connection, {
      actorUserId,
      title: 'Contract Project',
      workspaceId: personal.workspaceId,
    })

    return {
      async secondMember(groupRole: 'group_admin' | 'member' = 'group_admin') {
        const userId = randomUUID()
        const role = groupRole === 'member' ? 'user' : 'admin'
        trackedUserIds.add(userId)
        const member = await seedRepositoryContractWorkspace(connection, {
          userId,
          workspaceId: shared.workspaceId,
          kind: 'shared',
          role,
          groupRole,
          workspaceName: shared.workspaceName,
        })
        // Both readers use the production RLS path, including the copy owner.
        personalContext.auth = createRepositoryContractAuthContext({
          email: personal.email,
          userId: actorUserId,
        })
        sharedContext.auth = personalContext.auth
        return {
          ...sharedContext,
          actorDisplayName: member.displayName,
          actorUserId: userId,
          auth: createRepositoryContractAuthContext({
            userId,
            email: member.email,
          }),
          personalWorkspace: null,
          groupRole,
          role,
        } as const
      },
      async removeMember(userId: string) {
        // Профиль всё ещё виден владельцу через другую группу.
        const other = await seedRepositoryContractWorkspace(connection, {
          userId: actorUserId,
          email: personal.email,
          displayName: personal.displayName,
          kind: 'shared',
          groupRole: 'group_admin',
        })
        await seedRepositoryContractWorkspace(connection, {
          userId,
          workspaceId: other.workspaceId,
          kind: 'shared',
          role: 'user',
          groupRole: 'member',
        })
        await connection.db
          .updateTable('app.workspace_members')
          .set({ deleted_at: sql`now()` })
          .where('workspace_id', '=', shared.workspaceId)
          .where('user_id', '=', userId)
          .returning('id')
          .executeTakeFirstOrThrow()
      },
      cleanup: () =>
        cleanupRepositoryContractUsers(connection, [...trackedUserIds]),
      personalContext,
      personalWorkspace,
      projectId,
      repository: new PostgresTaskRepository(connection.db),
      async removeOccurrenceLink(taskId: string) {
        await connection.db
          .updateTable('app.tasks')
          .set({ metadata: sql`metadata - 'taskOccurrence'` })
          .where('workspace_id', '=', personalContext.workspaceId)
          .where('id', '=', taskId)
          .returning('id')
          .executeTakeFirstOrThrow()
      },
      sharedContext,
      transferPersonalContext: personalContext,
    }
  },
  name: 'PostgresTaskRepository contract',
}

defineTaskRepositoryContractSuite(fixtures)

for (const mode of [
  'newer-copy',
  'revoked-access',
  'deleted-newer-copy',
  'deleted-revoked-access',
]) {
  void test(
    'отложенный статус не перезаписывает личную задачу — ' + mode,
    async () => {
      const h = await fixtures.createHarness()
      const { sharedContext: team, personalContext: owner, repository } = h
      const service = new TaskService(repository)
      try {
        const member = await h.secondMember()
        const root = await service.createTask(team, createTaskInput())
        const copy = await service.copyTaskToPersonal(
          team,
          root.id,
          root.version,
        )
        const closed = await service.setTaskStatus(
          member,
          root.id,
          'done',
          root.version,
        )
        const deleted = mode.startsWith('deleted-')
        if (deleted) await service.removeTask(member, root.id, closed.version)
        // No owner sync yet. A shared member cannot read even a known copy ID.
        const hidden = await repository.findById(
          { ...member, workspaceId: owner.workspaceId },
          copy.id,
        )
        assert.equal(hidden, null)
        const pending = await repository.findById(owner, copy.id)
        assert.equal(pending?.status, 'todo')
        const edited = mode.endsWith('newer-copy')
        if (edited) {
          await service.setTaskSchedule(
            owner,
            copy.id,
            {
              plannedDate: '2099-04-04',
              plannedStartTime: null,
              plannedEndTime: null,
            },
            copy.version,
          )
        } else {
          await connection.pool.query(
            'delete from app.workspace_members where workspace_id = $1 and user_id = $2',
            [team.workspaceId, owner.actorUserId],
          )
        }
        const current = await service.getTask(owner, copy.id)
        assert.equal(current.status, 'todo')
        assert.equal(current.plannedDate, edited ? '2099-04-04' : null)
        // An inaccessible source and a visible tombstone have distinct meanings.
        assert.equal(
          current.linkedTask?.id,
          deleted && edited ? undefined : root.id,
        )
        assert.equal(
          (await service.getTask(owner, copy.id)).version,
          current.version,
        )
      } finally {
        await h.cleanup()
      }
    },
  )
}

function shouldRunPoolerWriteFallbackContracts(): boolean {
  return process.env.API_DB_WRITE_FALLBACK === 'pooler'
}
