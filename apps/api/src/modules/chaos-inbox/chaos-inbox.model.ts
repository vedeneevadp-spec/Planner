import type {
  ChaosInboxBulkUpdateInput,
  ChaosInboxDeleteQuery,
  ChaosInboxItemRecord,
  ChaosInboxItemUpdateInput,
  ChaosInboxListFilters,
  ChaosInboxListRecordResponse,
  CreateChaosInboxItemsInput,
  WorkspaceGroupRole,
  WorkspaceKind,
  WorkspaceRole,
} from '@planner/contracts'

import type { AuthenticatedRequestContext } from '../../bootstrap/request-auth.js'

export type StoredChaosInboxItemRecord = ChaosInboxItemRecord

export interface ChaosInboxReadContext {
  actorUserId?: string | undefined
  auth: AuthenticatedRequestContext | null
  clientTimeZone?: string | undefined
  groupRole?: WorkspaceGroupRole | null | undefined
  role?: WorkspaceRole | undefined
  workspaceKind?: WorkspaceKind | undefined
  workspaceId: string
}

export interface ChaosInboxWriteContext {
  actorUserId: string
  actorDisplayName: string
  auth: AuthenticatedRequestContext | null
  clientTimeZone?: string | undefined
  groupRole?: WorkspaceGroupRole | null | undefined
  role?: WorkspaceRole | undefined
  workspaceKind?: WorkspaceKind | undefined
  workspaceId: string
}

export interface CreateChaosInboxItemsCommand {
  context: ChaosInboxWriteContext
  input: CreateChaosInboxItemsInput
}

export interface ListChaosInboxItemsCommand {
  context: ChaosInboxReadContext
  filters?:
    | (ChaosInboxListFilters & {
        search?: string | undefined
        includeCompleted?: boolean
      })
    | undefined
}

export interface UpdateChaosInboxItemCommand {
  context: ChaosInboxWriteContext
  id: string
  input: ChaosInboxItemUpdateInput
  requiredKind?: 'shopping'
}

export interface BulkUpdateChaosInboxItemsCommand {
  context: ChaosInboxWriteContext
  input: ChaosInboxBulkUpdateInput
}

export interface DeleteChaosInboxItemCommand extends ChaosInboxDeleteQuery {
  context: ChaosInboxWriteContext
  id: string
}

export interface BulkDeleteChaosInboxItemsCommand {
  context: ChaosInboxWriteContext
  ids: string[]
}

export interface ConvertChaosInboxItemsCommand {
  context: ChaosInboxWriteContext
  ids: string[]
}

export interface ChaosInboxTaskConversionResult {
  inboxItem: StoredChaosInboxItemRecord
  taskId: string
}

export type ChaosInboxListResult = ChaosInboxListRecordResponse
