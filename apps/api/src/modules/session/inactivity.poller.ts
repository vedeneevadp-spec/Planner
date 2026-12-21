import { authEmailSchema } from '@planner/contracts'

import { type InactivityRepository, keepThrough } from './account-inactivity.js'

export interface InactivityEmail {
  email: string
  reminder: boolean
  keepThrough: string
}

interface Sender {
  sendInactivityEmail(input: InactivityEmail): Promise<void>
}

interface Logger {
  error(message: string): void
}

// Send one message per interval. PostgreSQL owns the lease and retry schedule.
// This job has no permission or callback for deleting an account.
export class InactivityPoller {
  private timer: NodeJS.Timeout | null = null
  private activeRun: Promise<void> | null = null

  constructor(
    private readonly repository: InactivityRepository,
    private readonly sender: Sender,
    private readonly logger: Logger,
  ) {}

  start() {
    if (this.timer) return
    this.timer = setInterval(() => void this.runOnce(), 120_000)
    this.timer.unref()
  }

  async stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    await this.activeRun
  }

  runOnce() {
    this.activeRun ??= this.sendNext()
      .catch(() => {
        // Never log a driver or SMTP error containing an address.
        this.logger.error('Не удалось обработать очередь писем о неактивности.')
      })
      .finally(() => {
        this.activeRun = null
      })
    return this.activeRun
  }

  private async sendNext() {
    const notice = await this.repository.claimInactivityNotice()
    if (!notice) return
    const { address, attemptId, firstSentOn, today } = notice
    let accepted = false
    try {
      await this.sender.sendInactivityEmail({
        email: authEmailSchema.parse(address),
        reminder: firstSentOn !== null,
        keepThrough: keepThrough(
          firstSentOn ?? today,
          firstSentOn ? today : null,
        ),
      })
      accepted = true
    } catch {
      this.logger.error(
        'Не удалось отправить письмо о неактивности. Отправка будет повторена.',
      )
    }
    await this.repository.finishInactivityNotice(attemptId, accepted)
  }
}
