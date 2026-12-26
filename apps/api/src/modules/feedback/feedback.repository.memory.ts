import {
  type FeedbackInput,
  type FeedbackRecord,
  getCurrentInstantMs,
  toIsoUtc,
} from '@planner/contracts'

import type { SessionActor } from '../session/session.model.js'
import {
  checkReply,
  checkSubmission,
  deliverReply,
  type Delivery,
  deliveryState,
  type FeedbackAuth,
  type FeedbackMailer,
  type FeedbackRepository,
  pageSize,
  reserveReply,
} from './feedback.repository.js'

export class MemoryFeedbackRepository implements FeedbackRepository {
  private nextNumber = 1
  private entries: {
    actor: SessionActor
    mutationId: string
    item: FeedbackRecord
    delivery?: Delivery | undefined
  }[] = []
  private readonly sending = new Map<number, Promise<void>>()

  removeUser(id: string) {
    this.entries = this.entries.filter((e) => e.actor.id !== id)
  }

  submit(_auth: FeedbackAuth, actor: SessionActor, input: FeedbackInput) {
    const { mutationId, ...content } = input
    const saved = this.entries.find(
      (e) => e.actor.id === actor.id && e.mutationId === mutationId,
    )
    if (saved) return Promise.resolve(checkSubmission(input, saved.item))
    const number = this.nextNumber++
    this.entries.push({
      actor,
      mutationId,
      item: {
        ...content,
        number,
        author: actor.displayName,
        createdAt: toIsoUtc(getCurrentInstantMs()),
        reply: null,
        repliedAt: null,
      },
    })
    return Promise.resolve(number)
  }

  list(_auth: FeedbackAuth, before?: number) {
    return Promise.resolve(
      this.entries
        .filter((e) => !before || e.item.number < before)
        .slice(-(pageSize + 1))
        .reverse()
        .map((e) => ({ ...e.item, delivery: deliveryState(e.delivery) })),
    )
  }

  async reply(
    _auth: FeedbackAuth,
    number: number,
    reply: string,
    mailer: FeedbackMailer,
    confirmedAttempt?: string,
  ) {
    const entry = this.entries.find((e) => e.item.number === number)
    const pending = this.sending.get(number)
    if (pending) await pending
    if (!checkReply(entry?.item, reply) || !entry) return
    const attempt = reserveReply(reply, entry.delivery, confirmedAttempt)
    entry.delivery = attempt
    const sending = deliverReply(
      mailer,
      entry.actor.email,
      number,
      attempt,
      (result) => {
        entry.delivery = typeof result === 'object' ? result : undefined
        if (result === 'sent') {
          entry.item.reply = reply
          entry.item.repliedAt = toIsoUtc(getCurrentInstantMs())
        }
        return Promise.resolve()
      },
    )
    this.sending.set(number, sending)
    try {
      await sending
    } finally {
      this.sending.delete(number)
    }
  }
}
