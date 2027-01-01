import type { ChaosInboxDeleteQuery } from '@planner/contracts'

import { HttpError } from '../../bootstrap/http-error.js'
import { canWriteWorkspaceContent } from '../../shared/workspace-access.js'
import type {
  BulkDeleteChaosInboxItemsCommand,
  BulkUpdateChaosInboxItemsCommand,
  ChaosInboxReadContext,
  ChaosInboxWriteContext,
  CreateChaosInboxItemsCommand,
  ListChaosInboxItemsCommand,
  UpdateChaosInboxItemCommand,
} from './chaos-inbox.model.js'
import type { ChaosInboxRepository } from './chaos-inbox.repository.js'

export class ChaosInboxService {
  constructor(private readonly repository: ChaosInboxRepository) {}

  listItems(
    context: ChaosInboxReadContext,
    filters?: ListChaosInboxItemsCommand['filters'],
  ) {
    return this.repository.list({ context, filters })
  }

  createItems(
    context: ChaosInboxWriteContext,
    input: CreateChaosInboxItemsCommand['input'],
  ) {
    assertCanWriteChaosInbox(context)

    return this.repository.create({ context, input })
  }

  async getShoppingItem(context: ChaosInboxReadContext, id: string) {
    const item = await this.repository.getById(context, id)
    if (item.kind !== 'shopping') {
      throw new HttpError(404, 'shopping_item_not_found', 'Покупка не найдена.')
    }
    return item
  }

  updateShoppingItem(
    context: ChaosInboxWriteContext,
    id: string,
    input: UpdateChaosInboxItemCommand['input'],
  ) {
    assertCanWriteChaosInbox(context)
    return this.repository.update({
      context,
      id,
      input,
      requiredKind: 'shopping',
    })
  }

  updateItem(
    context: ChaosInboxWriteContext,
    id: string,
    input: UpdateChaosInboxItemCommand['input'],
  ) {
    assertCanWriteChaosInbox(context)

    return this.repository.update({ context, id, input })
  }

  bulkUpdate(
    context: ChaosInboxWriteContext,
    input: BulkUpdateChaosInboxItemsCommand['input'],
  ) {
    assertCanWriteChaosInbox(context)

    return this.repository.bulkUpdate({ context, input })
  }

  removeItem(
    context: ChaosInboxWriteContext,
    id: string,
    query: ChaosInboxDeleteQuery = {},
  ) {
    assertCanWriteChaosInbox(context)

    return this.repository.remove({ context, id, ...query })
  }

  bulkRemove(
    context: ChaosInboxWriteContext,
    ids: BulkDeleteChaosInboxItemsCommand['ids'],
  ) {
    assertCanWriteChaosInbox(context)

    return this.repository.bulkRemove({ context, ids })
  }

  async convertToTask(context: ChaosInboxWriteContext, id: string) {
    assertCanWriteChaosInbox(context)

    const [conversion] = await this.repository.convertToTasks({
      context,
      ids: [id],
    })

    if (!conversion) {
      throw new Error('Chaos inbox conversion did not return a result.')
    }

    return conversion
  }

  async bulkConvertToTasks(context: ChaosInboxWriteContext, ids: string[]) {
    assertCanWriteChaosInbox(context)

    return this.repository.convertToTasks({ context, ids })
  }
}

function assertCanWriteChaosInbox(context: ChaosInboxWriteContext): void {
  if (!canWriteWorkspaceContent(context)) {
    throw new HttpError(
      403,
      'workspace_write_forbidden',
      'The current workspace access cannot write chaos inbox.',
    )
  }
}
