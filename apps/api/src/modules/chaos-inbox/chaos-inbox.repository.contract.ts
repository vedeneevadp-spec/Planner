import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import {
  chaosInboxBulkUpdateInputSchema,
  chaosInboxItemUpdateInputSchema,
  createChaosInboxItemsInputSchema,
  generateUuidV7,
} from '@planner/contracts'

import { hasHttpErrorCode } from '../../testing/repository-contract-assertions.js'
import type { ChaosInboxWriteContext } from './chaos-inbox.model.js'
import type { ChaosInboxRepository } from './chaos-inbox.repository.js'

export interface ChaosInboxRepositoryContractHarness {
  cleanup: () => Promise<void>
  context: ChaosInboxWriteContext
  otherContext: ChaosInboxWriteContext
  repository: ChaosInboxRepository
}

export function defineChaosInboxRepositoryContractSuite(input: {
  createHarness: () => Promise<ChaosInboxRepositoryContractHarness>
  name: string
}): void {
  void describe(input.name, () => {
    void test('сохраняет «Куплено» при смене отметок только до следующего возврата', async () => {
      const { repository, context, cleanup } = await input.createHarness()
      try {
        const [item] = await repository.create({
          context,
          input: createChaosInboxItemsInputSchema.parse({
            items: [{ kind: 'shopping', text: 'Молоко' }],
          }),
        })
        assert.ok(item)
        const update = (patch: unknown) =>
          repository.update({
            context,
            id: item.id,
            input: chaosInboxItemUpdateInputSchema.parse(patch),
          })
        await update({ isFavorite: true })
        await update({ isFavorite: false })
        await update({ priority: 'high' })
        const buy = {
          status: 'archived',
          priority: null,
          expectedVersion: item.version,
          expectedFavorite: false,
          expectedShoppingRevision: item.shoppingRevision,
          shoppingRevision: generateUuidV7(),
        }
        const bought = await update(buy)
        assert.equal(bought.status, 'archived')
        assert.equal(bought.isFavorite, false)
        assert.equal(bought.priority, null)
        assert.equal(bought.shoppingRevision, buy.shoppingRevision)
        await update({ isFavorite: true })
        const back = await update({
          status: 'new',
          shoppingCategory: 'groceries',
          expectedVersion: bought.version,
          expectedFavorite: false,
          expectedShoppingRevision: bought.shoppingRevision,
        })
        assert.equal(back.isFavorite, true)
        assert.equal(back.shoppingCategory, 'groceries')
        assert.equal(back.status, 'new')
        await assert.rejects(
          async () => update(buy),
          (error: unknown) =>
            hasHttpErrorCode(error, 'chaos_inbox_version_conflict'),
        )
        await update({ isFavorite: false })
        const remove = (restoredRevision: string) =>
          repository.remove({
            context,
            id: item.id,
            expectedVersion: back.version - 1,
            restoredRevision,
          })
        await assert.rejects(
          async () => remove(generateUuidV7()),
          (error: unknown) =>
            hasHttpErrorCode(error, 'chaos_inbox_version_conflict'),
        )
        assert.ok(back.shoppingRevision)
        await assert.rejects(
          async () =>
            repository.remove({
              context,
              id: item.id,
              expectedShoppingRevision: bought.shoppingRevision,
              expectedVersion: back.version + 1,
            }),
          (error: unknown) =>
            hasHttpErrorCode(error, 'chaos_inbox_version_conflict'),
        )
        await remove(back.shoppingRevision)
      } finally {
        await cleanup()
      }
    })

    void test('сливает возврат со ссылкой и отметки, но не меняет следующую покупку', async () => {
      const { repository, context, cleanup } = await input.createHarness()
      try {
        const [item] = await repository.create({
          context,
          input: createChaosInboxItemsInputSchema.parse({
            items: [{ kind: 'shopping', text: 'Чай' }],
          }),
        })
        assert.ok(item)
        const update = (patch: unknown) =>
          repository.update({
            context,
            id: item.id,
            input: chaosInboxItemUpdateInputSchema.parse(patch),
          })
        const archived = await update({ status: 'archived' })
        await update({ isFavorite: true })
        const restore = {
          status: 'new',
          expectedVersion: archived.version,
          expectedFavorite: false,
          expectedShoppingRevision: archived.shoppingRevision,
          shoppingRevision: generateUuidV7(),
          productUrl: 'https://shop.example/tea',
          shoppingCategory: 'groceries',
        }
        const active = await update(restore)
        assert.equal(active.isFavorite, true)
        assert.equal(active.productUrl, restore.productUrl)
        assert.equal(active.shoppingCategory, 'groceries')
        assert.equal(active.status, 'new')
        await update({ priority: 'high' })
        const buy = {
          status: 'archived',
          priority: null,
          expectedVersion: active.version,
          expectedFavorite: true,
          expectedShoppingRevision: active.shoppingRevision,
          shoppingRevision: generateUuidV7(),
          productUrl: active.productUrl,
        }
        const bought = await update(buy)
        assert.equal(bought.status, 'archived')
        assert.equal(bought.productUrl, active.productUrl)
        const next = await update({
          status: 'new',
          productUrl: 'https://shop.example/new',
        })
        for (const patch of [restore, buy])
          await assert.rejects(
            async () => update(patch),
            (error: unknown) =>
              hasHttpErrorCode(error, 'chaos_inbox_version_conflict'),
          )
        assert.deepEqual(await repository.getById(context, item.id), next)
      } finally {
        await cleanup()
      }
    })

    void test('удаляет купленное после смены избранного только при совпадении покупки', async () => {
      const { repository, context, cleanup } = await input.createHarness()
      try {
        const [item] = await repository.create({
          context,
          input: createChaosInboxItemsInputSchema.parse({
            items: [{ kind: 'shopping', text: 'Хлеб' }],
          }),
        })
        assert.ok(item)
        const marked = await repository.update({
          context,
          id: item.id,
          input: { isFavorite: true },
        })
        const bought = await repository.update({
          context,
          id: item.id,
          input: {
            status: 'archived',
            expectedVersion: item.version,
            expectedFavorite: false,
            expectedShoppingRevision: item.shoppingRevision,
          },
        })
        assert.equal(bought.version, marked.version + 1)
        await repository.remove({
          context,
          id: item.id,
          expectedShoppingRevision: bought.shoppingRevision,
          expectedVersion: item.version + 1,
        })
        assert.equal(
          (await repository.list({ context })).items.some(
            (row) => row.id === item.id,
          ),
          false,
        )
      } finally {
        await cleanup()
      }
    })

    void test('preserves the product URL and resolves a retried shopping share in the same workspace', async () => {
      const harness = await input.createHarness()
      try {
        const id = generateUuidV7()
        const productUrl = 'https://shop.example/catalog/SKU?color=red'
        const request = createChaosInboxItemsInputSchema.parse({
          items: [{ id, kind: 'shopping', text: 'Термокружка', productUrl }],
        })
        const command = { context: harness.context, input: request }
        const [[created], [replayed]] = await Promise.all([
          harness.repository.create(command),
          harness.repository.create(command),
        ])
        assert.deepEqual(replayed, created)
        assert.equal(created?.productUrl, productUrl)
        assert.equal(
          (await harness.repository.getById(harness.context, id)).productUrl,
          productUrl,
        )
        await assert.rejects(
          async () =>
            harness.repository.create({
              ...command,
              context: harness.otherContext,
            }),
          (error: unknown) =>
            hasHttpErrorCode(error, 'chaos_inbox_id_conflict'),
        )
        const patch = chaosInboxItemUpdateInputSchema.parse({
          productUrl: 'https://shop.example/updated',
        })
        const updated = await harness.repository.update({
          id,
          input: patch,
          context: harness.context,
        })
        assert.equal(updated.productUrl, patch.productUrl)
        assert.equal(
          chaosInboxItemUpdateInputSchema.safeParse({
            productUrl: 'javascript:alert(1)',
          }).success,
          false,
        )
      } finally {
        await harness.cleanup()
      }
    })
    void test('searches shopping before pagination, treats wildcards literally and can include purchases', async () => {
      const harness = await input.createHarness()
      const { repository, context } = harness
      try {
        const [active, bought] = await repository.create({
          context,
          input: createChaosInboxItemsInputSchema.parse({
            items: [
              { text: 'МОЛОКО 100%_готов', kind: 'shopping' },
              { text: 'Молоко для кофе', kind: 'shopping' },
              { text: 'Молоко: заметка', kind: 'note' },
              { text: 'Хлеб', kind: 'shopping' },
            ],
          }),
        })
        assert.ok(active)
        assert.ok(bought)
        await repository.update({
          context,
          id: bought.id,
          input: chaosInboxItemUpdateInputSchema.parse({ status: 'archived' }),
        })
        await repository.create({
          context: harness.otherContext,
          input: createChaosInboxItemsInputSchema.parse({
            items: [{ text: 'Молоко чужое', kind: 'shopping' }],
          }),
        })
        const filters = {
          search: 'молоко',
          kind: 'shopping' as const,
          limit: 1,
          page: 1,
        }
        const first = await repository.list({ context, filters })
        const second = await repository.list({
          context,
          filters: { ...filters, page: 2 },
        })
        assert.equal(first.total, 2)
        assert.deepEqual(
          [...first.items, ...second.items].map((item) => item.id).sort(),
          [active.id, bought.id].sort(),
        )
        assert.deepEqual(
          (
            await repository.list({
              context,
              filters: { ...filters, includeCompleted: false },
            })
          ).items.map((item) => item.id),
          [active.id],
        )
        assert.equal(
          (
            await repository.list({
              context,
              filters: { ...filters, search: '%_' },
            })
          ).total,
          1,
        )
      } finally {
        await harness.cleanup()
      }
    })
    void test('keeps chaos inbox create, list, update, convert, delete, and workspace isolation consistent', async () => {
      const harness = await input.createHarness()

      try {
        const shoppingItemId = generateUuidV7()
        const ideaItemId = generateUuidV7()
        const [shoppingItem] = await harness.repository.create({
          context: harness.context,
          input: createChaosInboxItemsInputSchema.parse({
            items: [
              {
                id: shoppingItemId,
                isFavorite: true,
                kind: 'shopping',
                priority: 'medium',
                shoppingCategory: 'groceries',
                source: 'quick_add',
                text: '  Milk  ',
              },
              {
                id: ideaItemId,
                kind: 'idea',
                source: 'manual',
                text: '  Write proposal  ',
              },
            ],
          }),
        })
        const [otherWorkspaceItem] = await harness.repository.create({
          context: harness.otherContext,
          input: createChaosInboxItemsInputSchema.parse({
            items: [
              {
                kind: 'note',
                text: 'Other workspace note',
              },
            ],
          }),
        })

        assert.ok(shoppingItem)
        assert.equal(shoppingItem.activatedAt !== null, true)
        assert.equal(shoppingItem.completedAt, null)
        assert.equal(shoppingItem.id, shoppingItemId)
        assert.equal(shoppingItem.isFavorite, true)
        assert.equal(shoppingItem.kind, 'shopping')
        assert.equal(shoppingItem.priority, 'medium')
        assert.equal(shoppingItem.shoppingCategory, 'groceries')
        assert.equal(shoppingItem.source, 'quick_add')
        assert.equal(shoppingItem.status, 'new')
        assert.equal(shoppingItem.text, 'Milk')
        assert.equal(shoppingItem.userId, harness.context.actorUserId)
        assert.equal(shoppingItem.version, 1)
        assert.equal(shoppingItem.workspaceId, harness.context.workspaceId)

        const list = await harness.repository.list({
          context: harness.context,
          filters: {
            limit: 50,
            page: 1,
          },
        })

        assert.equal(list.limit, 50)
        assert.equal(list.page, 1)
        assert.equal(list.total, 2)
        assert.deepEqual(
          list.items.map((candidate) => candidate.id).sort(),
          [shoppingItemId, ideaItemId].sort(),
        )
        assert.deepEqual(
          (
            await harness.repository.list({
              context: harness.otherContext,
            })
          ).items.map((candidate) => candidate.id),
          [otherWorkspaceItem!.id],
        )
        await assert.rejects(
          async () => {
            await harness.repository.getById(
              harness.otherContext,
              shoppingItemId,
            )
          },
          (error: unknown) =>
            hasHttpErrorCode(error, 'chaos_inbox_item_not_found'),
        )

        const shoppingOnly = await harness.repository.list({
          context: harness.context,
          filters: {
            kind: 'shopping',
          },
        })

        assert.deepEqual(
          shoppingOnly.items.map((candidate) => candidate.id),
          [shoppingItemId],
        )

        const firstPage = await harness.repository.list({
          context: harness.context,
          filters: {
            limit: 1,
            page: 1,
          },
        })

        assert.equal(firstPage.items.length, 1)
        assert.equal(firstPage.total, 2)

        const updatedShoppingItem = await harness.repository.update({
          context: harness.context,
          id: shoppingItemId,
          input: chaosInboxItemUpdateInputSchema.parse({
            dueDate: '2026-05-30',
            isFavorite: false,
            priority: 'high',
            shoppingCategory: 'household',
            status: 'in_review',
          }),
        })

        assert.equal(updatedShoppingItem.dueDate, '2026-05-30')
        assert.equal(updatedShoppingItem.isFavorite, false)
        assert.equal(updatedShoppingItem.priority, 'high')
        assert.equal(updatedShoppingItem.shoppingCategory, 'household')
        assert.equal(updatedShoppingItem.status, 'in_review')
        assert.equal(updatedShoppingItem.activatedAt !== null, true)
        assert.equal(updatedShoppingItem.completedAt, null)
        assert.equal(updatedShoppingItem.version, shoppingItem.version + 1)
        await assert.rejects(
          async () =>
            harness.repository.update({
              context: harness.context,
              id: shoppingItemId,
              input: chaosInboxItemUpdateInputSchema.parse({
                status: 'archived',
                expectedVersion: shoppingItem.version,
              }),
            }),
          (error: unknown) =>
            hasHttpErrorCode(error, 'chaos_inbox_version_conflict'),
        )
        await assert.rejects(
          async () =>
            harness.repository.remove({
              context: harness.context,
              id: shoppingItemId,
              expectedVersion: shoppingItem.version,
            }),
          (error: unknown) =>
            hasHttpErrorCode(error, 'chaos_inbox_version_conflict'),
        )
        assert.equal(
          (await harness.repository.getById(harness.context, shoppingItemId))
            .version,
          updatedShoppingItem.version,
        )

        const [bulkUpdatedIdea] = await harness.repository.bulkUpdate({
          context: harness.context,
          input: chaosInboxBulkUpdateInputSchema.parse({
            ids: [ideaItemId],
            patch: {
              kind: 'note',
              status: 'archived',
            },
          }),
        })

        assert.equal(bulkUpdatedIdea?.kind, 'note')
        assert.equal(bulkUpdatedIdea?.status, 'archived')
        assert.equal(bulkUpdatedIdea?.completedAt !== null, true)

        const rollbackItemId = generateUuidV7()
        await harness.repository.create({
          context: harness.context,
          input: createChaosInboxItemsInputSchema.parse({
            items: [
              {
                id: rollbackItemId,
                kind: 'task',
                source: 'manual',
                text: 'Atomic bulk rollback',
              },
            ],
          }),
        })

        await assert.rejects(
          harness.repository.convertToTasks({
            context: harness.context,
            ids: [rollbackItemId, generateUuidV7()],
          }),
          (error: unknown) =>
            hasHttpErrorCode(error, 'chaos_inbox_item_not_found'),
        )
        assert.equal(
          (await harness.repository.getById(harness.context, rollbackItemId))
            .convertedTaskId,
          null,
        )

        await harness.repository.remove({
          context: harness.context,
          id: rollbackItemId,
        })

        const [conversion] = await harness.repository.convertToTasks({
          context: harness.context,
          ids: [ideaItemId],
        })
        const converted = conversion!.inboxItem

        assert.equal(converted.kind, 'task')
        assert.equal(converted.status, 'converted')
        assert.equal(converted.completedAt !== null, true)
        assert.equal(converted.convertedTaskId !== null, true)

        const [replayedConversion] = await harness.repository.convertToTasks({
          context: harness.context,
          ids: [ideaItemId],
        })

        assert.equal(replayedConversion?.taskId, conversion?.taskId)
        assert.equal(replayedConversion?.inboxItem.version, converted.version)

        const archived = await harness.repository.update({
          context: harness.context,
          id: shoppingItemId,
          input: { status: 'archived' },
        })
        const restore = () =>
          harness.repository.update({
            context: harness.context,
            id: shoppingItemId,
            input: {
              status: 'new',
              expectedVersion: archived.version,
              shoppingCategory: 'groceries',
            },
          })
        await harness.repository.remove({
          context: harness.context,
          id: shoppingItemId,
        })
        const restored = await restore()
        assert.equal(restored.deletedAt, null)
        assert.equal(restored.status, 'new')
        assert.equal(restored.shoppingCategory, 'groceries')
        assert.equal(restored.version, archived.version + 2)
        await harness.repository.update({
          context: harness.context,
          id: shoppingItemId,
          input: { status: 'archived' },
        })
        await harness.repository.remove({
          context: harness.context,
          id: shoppingItemId,
        })
        await assert.rejects(
          async () => restore(),
          (error: unknown) =>
            hasHttpErrorCode(error, 'chaos_inbox_item_not_found'),
        )
        await assert.rejects(
          async () => {
            await harness.repository.getById(harness.context, shoppingItemId)
          },
          (error: unknown) =>
            hasHttpErrorCode(error, 'chaos_inbox_item_not_found'),
        )

        await harness.repository.bulkRemove({
          context: harness.context,
          ids: [ideaItemId],
        })
        assert.equal(
          (
            await harness.repository.list({
              context: harness.context,
            })
          ).total,
          0,
        )
      } finally {
        await harness.cleanup()
      }
    })
  })
}
