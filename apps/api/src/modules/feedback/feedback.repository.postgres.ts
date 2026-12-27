import {
  type FeedbackInput,
  type FeedbackRecord,
  toIsoUtc,
} from '@planner/contracts'
import { type Kysely, sql } from 'kysely'

import { HttpError } from '../../bootstrap/http-error.js'
import {
  withOptionalRls,
  withWriteTransaction,
} from '../../infrastructure/db/rls.js'
import type { DatabaseSchema } from '../../infrastructure/db/schema.js'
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

export class PostgresFeedbackRepository implements FeedbackRepository {
  constructor(private readonly db: Kysely<DatabaseSchema>) {}

  submit(auth: FeedbackAuth, actor: SessionActor, input: FeedbackInput) {
    return withWriteTransaction(this.db, auth, async (trx) => {
      const result = await sql<{
        number: number
      }>`insert into app.feedback (user_id,mutation_id,category,message,diagnostics)
        values (${actor.id},${input.mutationId},${input.category},${input.message},${input.diagnostics ? JSON.stringify(input.diagnostics) : null}::jsonb)
        on conflict (user_id,mutation_id) do nothing returning number`.execute(
        trx,
      )
      if (result.rows[0]) return result.rows[0].number
      // A concurrent insert is visible to a fresh statement after the unique check.
      const existing = await sql<
        Pick<FeedbackRecord, 'number' | 'category' | 'message' | 'diagnostics'>
      >`
        select number,category,message,diagnostics from app.feedback
        where user_id=${actor.id} and mutation_id=${input.mutationId}`.execute(
        trx,
      )
      if (!existing.rows[0]) throw new Error('Feedback receipt missing')
      return checkSubmission(input, existing.rows[0])
    })
  }

  list(auth: FeedbackAuth, before?: number) {
    return withOptionalRls(this.db, auth, async (db) => {
      const result = await sql<
        Omit<
          FeedbackRecord,
          'createdAt' | 'repliedAt' | 'diagnostics' | 'delivery'
        > & {
          delivery: Delivery | null
          created_at: Date
          replied_at: Date | null
          diagnostics: FeedbackInput['diagnostics'] | null
        }
      >`select f.number, f.category, f.message, f.diagnostics, f.delivery, f.created_at, f.reply, f.replied_at, u.display_name as author
        from app.feedback f join app.users u on u.id=f.user_id
        ${before ? sql`where f.number < ${before}` : sql``} order by f.number desc limit ${pageSize + 1}`.execute(
        db,
      )
      return result.rows.map(
        ({ created_at, replied_at, diagnostics, delivery, ...row }) => ({
          ...row,
          delivery: deliveryState(delivery),
          ...(diagnostics ? { diagnostics } : {}),
          createdAt: toIsoUtc(created_at.getTime()),
          repliedAt: replied_at ? toIsoUtc(replied_at.getTime()) : null,
        }),
      )
    })
  }
  // Serialize duplicate requests in this process without keeping a database
  // transaction open during SMTP. The row reservation also covers other workers.
  private readonly sending = new Map<number, Promise<void>>()

  async reply(
    auth: FeedbackAuth,
    number: number,
    reply: string,
    mailer: FeedbackMailer,
    confirmedAttempt?: string,
  ) {
    const pending = this.sending.get(number)
    if (pending) await pending
    const sending = this.send(auth, number, reply, mailer, confirmedAttempt)
    this.sending.set(number, sending)
    try {
      await sending
    } finally {
      if (this.sending.get(number) === sending) this.sending.delete(number)
    }
  }

  private async send(
    auth: FeedbackAuth,
    number: number,
    reply: string,
    mailer: FeedbackMailer,
    confirmedAttempt?: string,
  ) {
    const reservation = await withWriteTransaction(
      this.db,
      auth,
      async (trx) => {
        const selected = await sql<{
          user_id: string
          delivery: Delivery | null
        }>`
        select user_id,delivery from app.feedback where number=${number}
        and reply is null for update`.execute(trx)
        const row = selected.rows[0]
        if (!row) {
          const current = await sql<{
            reply: string | null
          }>`select reply from app.feedback where number=${number}`.execute(trx)
          if (!checkReply(current.rows[0], reply)) return
          throw new HttpError(
            403,
            'owner_required',
            'Ответить может только владелец приложения.',
          )
        }
        const attempt = reserveReply(reply, row.delivery, confirmedAttempt)
        const author = await trx
          .selectFrom('app.users')
          .select('email')
          .where('id', '=', row.user_id)
          .executeTakeFirstOrThrow()
        const saved =
          await sql`update app.feedback set delivery=${JSON.stringify(attempt)}::jsonb
        where number=${number} and reply is null returning number`.execute(trx)
        if (!saved.rows.length)
          throw new HttpError(
            409,
            'feedback_changed',
            'Обновите список обращений.',
          )
        return { attempt, email: author.email }
      },
    )
    if (!reservation) return
    const { attempt, email } = reservation
    await deliverReply(mailer, email, number, attempt, async (result) => {
      await withWriteTransaction(this.db, auth, async (trx) => {
        const pending =
          typeof result === 'object' ? JSON.stringify(result) : null
        const saved = await sql`update app.feedback
          set delivery=${pending}::jsonb,reply=${result === 'sent' ? reply : null},
              replied_at=case when ${result === 'sent'} then now() else null end
          where number=${number} and delivery->>'attemptId'=${attempt.attemptId} and reply is null
          returning number`.execute(trx)
        if (!saved.rows.length)
          throw new HttpError(
            409,
            'feedback_changed',
            'Обновите список обращений.',
          )
      })
    })
  }
}
