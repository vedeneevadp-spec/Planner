import { randomUUID } from 'node:crypto'

import { defineTaskRepositoryContractSuite } from './task.repository.contract.js'
import { MemoryTaskRepository } from './task.repository.memory.js'

defineTaskRepositoryContractSuite({
  createHarness() {
    const actorUserId = randomUUID()
    const personalWorkspace = {
      id: randomUUID(),
      name: 'Contract Personal',
    }
    const personalContext = {
      actorDisplayName: 'Contract User',
      actorUserId,
      auth: null,
      groupRole: null,
      personalWorkspace,
      role: 'owner' as const,
      workspaceId: personalWorkspace.id,
      workspaceKind: 'personal' as const,
      workspaceName: personalWorkspace.name,
    }
    const sharedContext = {
      ...personalContext,
      groupRole: 'group_admin' as const,
      personalWorkspace,
      role: 'owner' as const,
      workspaceId: randomUUID(),
      workspaceKind: 'shared' as const,
      workspaceName: 'Contract Shared',
    }

    const members = new Map<string, string>([
      [actorUserId, sharedContext.actorDisplayName],
    ])
    return Promise.resolve({
      cleanup: () => Promise.resolve(),
      removeMember: (userId) => {
        members.delete(userId)
        return Promise.resolve()
      },
      secondMember: (groupRole = 'group_admin') => {
        const id = randomUUID()
        const actorDisplayName = 'Contract Member'
        members.set(id, actorDisplayName)
        return Promise.resolve({
          ...sharedContext,
          actorUserId: id,
          actorDisplayName,
          groupRole,
          role: groupRole === 'member' ? 'user' : 'admin',
          personalWorkspace: null,
        })
      },
      personalContext,
      personalWorkspace,
      projectId: randomUUID(),
      repository: new MemoryTaskRepository((context, id) =>
        context.workspaceId === sharedContext.workspaceId
          ? members.get(id)
          : undefined,
      ),
      sharedContext,
      transferPersonalContext: personalContext,
    })
  },
  name: 'MemoryTaskRepository contract',
})
