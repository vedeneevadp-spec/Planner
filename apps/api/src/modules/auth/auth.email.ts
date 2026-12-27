import { formatDateOnlyForLocale } from '@planner/contracts'
import nodemailer from 'nodemailer'

import { HttpError } from '../../bootstrap/http-error.js'
import type { InactivityEmail } from '../session/inactivity.poller.js'
import type { PlannerAuthRuntimeConfig } from './auth.model.js'

export interface SendPasswordResetEmailCommand {
  email: string
  resetUrl: string
}

export interface AuthEmailSender {
  sendPasswordResetEmail: (
    command: SendPasswordResetEmailCommand,
  ) => Promise<void>
}

export class NoopAuthEmailSender implements AuthEmailSender {
  constructor(private readonly appEnv: string) {}

  sendEmailVerificationEmail(): Promise<void> {
    return Promise.reject(
      new HttpError(
        503,
        'email_delivery_unavailable',
        'Отправка почты пока недоступна. Попробуйте позже.',
      ),
    )
  }

  sendPasswordResetEmail(
    command: SendPasswordResetEmailCommand,
  ): Promise<void> {
    if (this.appEnv === 'production') {
      console.warn(
        '[auth] SMTP is not configured. Password reset email was not sent.',
      )

      return Promise.resolve()
    }

    console.warn(
      `[auth] SMTP is not configured. Password reset link for ${command.email}: ${command.resetUrl}`,
    )

    return Promise.resolve()
  }
}

export class SmtpAuthEmailSender implements AuthEmailSender {
  private readonly transporter

  constructor(private readonly config: PlannerAuthRuntimeConfig) {
    this.transporter = nodemailer.createTransport({
      auth: config.smtp?.user
        ? {
            pass: config.smtp.password,
            user: config.smtp.user,
          }
        : undefined,
      host: config.smtp?.host,
      port: config.smtp?.port,
      secure: config.smtp?.secure,
    })
  }

  async sendPasswordResetEmail(
    command: SendPasswordResetEmailCommand,
  ): Promise<void> {
    await this.transporter.sendMail({
      from: this.config.emailFrom,
      html: createPasswordResetHtml(command.resetUrl),
      subject: 'Восстановление доступа к Chaotika',
      text: createPasswordResetText(command.resetUrl),
      to: command.email,
    })
  }

  async sendFeedbackReply(
    email: string,
    number: number,
    reply: string,
    messageId: string,
  ): Promise<void> {
    await this.transporter.sendMail({
      messageId: '<feedback-' + messageId + '@chaotika.ru>',
      from: this.config.emailFrom,
      to: { address: email, name: '' },
      subject: 'Хаотика · Ответ на обращение №' + number,
      text: reply + '\n\nКоманда Хаотики',
    })
  }

  async sendInactivityEmail(input: InactivityEmail): Promise<void> {
    await this.transporter.sendMail({
      from: this.config.emailFrom,
      to: input.email,
      ...createInactivityEmail(input, this.config.publicAppUrl),
    })
  }

  async sendEmailVerificationEmail(command: {
    email: string
    code: string
  }): Promise<void> {
    await this.transporter.sendMail({
      from: this.config.emailFrom,
      to: command.email,
      subject: 'Подтверждение почты в Chaotika',
      text: `Ваш код подтверждения: ${command.code}\n\nВведите его в профиле Chaotika в течение 30 минут. Не сообщайте код другим людям. Если вы не запрашивали код, проигнорируйте письмо.`,
      html: `<p>Ваш код подтверждения: <strong>${escapeHtml(command.code)}</strong></p><p>Введите его в профиле Chaotika в течение 30 минут. Не сообщайте код другим людям. Если вы не запрашивали код, проигнорируйте письмо.</p>`,
    })
  }
}

function createInactivityEmail(
  { keepThrough, reminder }: InactivityEmail,
  url: string,
) {
  const date = formatDateOnlyForLocale({ localDate: keepThrough })
  const day = formatDateOnlyForLocale({
    localDate: keepThrough,
    options: { day: 'numeric' },
  })
  const month = formatDateOnlyForLocale({
    localDate: keepThrough,
    options: { month: 'long' },
  })
  const subject = reminder
    ? 'Ещё неделя, чтобы сохранить аккаунт в Хаотике'
    : 'Как сохранить свои планы и заметки в Хаотике'
  const intro = reminder
    ? 'Напоминаем, что у вас есть ещё неделя, чтобы вернуться в Хаотику. Будем рады видеть вас снова, даже если вы заглянете всего на минуту!'
    : 'Вы не заглядывали в Хаотику уже больше трёх месяцев. Если вам ещё пригодятся ваши планы и заметки, у вас есть месяц, чтобы вернуться.'
  const action = 'Чтобы сохранить аккаунт, войдите в Хаотику'
  const deadline = `до конца дня ${date}`
  const zone = '(по московскому времени).'
  const signedIn =
    'Если вы уже вошли, просто откройте приложение с доступом к интернету и дождитесь синхронизации.'
  const details =
    'Если вы не вернётесь, после этой даты мы можем удалить аккаунт и ваши личные данные, включая задачи, заметки и списки покупок.'
  const help = 'Не получается войти или вы не регистрировались в Хаотике?'
  const support = 'support@chaotika.ru'
  const text = [
    'Здравствуйте!',
    intro,
    `${action} ${deadline} ${zone}`,
    `Открыть Хаотику: ${url}`,
    signedIn,
    details,
    `Подробнее об удалении данных: ${url}/delete-account.html`,
    `${help} Напишите нам на ${support} — мы поможем.`,
    'С теплом,\nкоманда Хаотики',
  ].join('\n\n')

  // Keep the layout fluid and the essentials inline for clients that strip <style>.
  const app = escapeHtml(url)
  const displayDeadline = escapeHtml(deadline)
    .replace('до конца', 'до&nbsp;конца')
    .replace(`${day} `, `${day}&nbsp;`)
    .replace(' г.', '&nbsp;г.')
  const paper = reminder ? '#fcecd9' : '#e5f1e9'
  const tab = reminder ? '#f4c18f' : '#a7dfcf'
  const sans = "font-family:'Avenir Next','Trebuchet MS',Arial,sans-serif"
  const serif = "font-family:Georgia,'Times New Roman',serif"
  const link =
    'color:#214e42;text-decoration:underline;text-underline-offset:3px'
  const html = `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(subject)}</title>
  <style>
    @media only screen and (min-width:481px) {
      .page { padding:32px 12px !important }
      .calendar { padding:18px !important }
      .date { padding-left:18px !important }
    }
  </style>
</head>
<body style="margin:0;padding:0;background-color:#f7f2e8">
  <div style="display:none;max-height:0;overflow:hidden;mso-hide:all">${action} ${escapeHtml(deadline)} ${zone}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f7f2e8"
    style="background-image:radial-gradient(ellipse at top left,#fbe5be,transparent 42%),radial-gradient(ellipse at top right,#d8e9dc,transparent 42%)">
    <tr><td class="page" align="center" style="padding:12px 6px">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#fffbf3"
        style="max-width:568px;border:1px solid #e5dfd1;border-radius:28px;box-shadow:0 10px 24px rgba(82,68,37,0.08)">
        <tr><td align="left" style="padding:0 6%;${sans};color:#1f241e;font-size:16px;line-height:25px">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
            <tr>
              <td width="46" style="padding:26px 10px 24px 0">
                <img src="${app}/icons/icon-192.png" alt="" width="46" height="46" style="display:block;border:0">
              </td>
              <td style="${serif};font-size:27px;font-weight:bold;letter-spacing:-1px;color:#1f241e">Chaotika</td>
              <td align="right" valign="top" aria-hidden="true">
                <table role="presentation" cellpadding="0" cellspacing="0" border="0">
                  <tr valign="top" style="font-size:0;line-height:0">
                    <td><div style="width:17px;height:30px;background-color:#c8b8ee;border-radius:0 0 7px 7px">&nbsp;</div></td>
                    <td style="padding:0 5px"><div style="width:17px;height:40px;background-color:#f4c18f;border-radius:0 0 7px 7px">&nbsp;</div></td>
                    <td><div style="width:17px;height:34px;background-color:#a7dfcf;border-radius:0 0 7px 7px">&nbsp;</div></td>
                  </tr>
                </table>
              </td>
            </tr>
          </table>
          <h1 style="margin:0 0 12px;${serif};font-size:30px;line-height:36px;letter-spacing:-0.8px;color:#214e42">Здравствуйте!</h1>
          <p style="margin:0 0 22px">${escapeHtml(intro)}</p>
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${paper}" style="border-radius:18px">
            <tr><td class="calendar" style="padding:14px">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td width="62" aria-hidden="true">
                    <table role="presentation" width="62" cellpadding="0" cellspacing="0" border="0" align="left" bgcolor="#ffffff"
                      style="border-radius:12px;box-shadow:0 2px 4px rgba(31,36,30,0.10)">
                      <tr><td align="center" bgcolor="${tab}" style="border-radius:12px 12px 0 0;${sans};font-size:11px;line-height:22px;letter-spacing:1px;font-weight:bold;color:#1f241e">${escapeHtml(month.slice(0, 3).toUpperCase())}</td></tr>
                      <tr><td align="center" style="${serif};font-size:28px;line-height:40px;color:#1f241e;font-weight:bold">${escapeHtml(day)}</td></tr>
                    </table>
                  </td>
                  <td class="date" style="padding-left:12px;${sans};font-size:16px;line-height:23px;color:#1f241e">
                    ${action} <strong>${displayDeadline}</strong>
                    <span style="display:inline-block;font-size:14px;color:#576056">${zone}</span>
                  </td>
                </tr>
              </table>
            </td></tr>
          </table>
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:16px 0">
            <tr><td align="center" bgcolor="#214e42" style="border-radius:16px">
              <a href="${app}" style="display:block;background-color:#214e42;background-image:linear-gradient(135deg,#214e42,#16372f);border-radius:16px;color:#f7f2e8;text-align:center;text-decoration:none;${sans};font-size:17px;font-weight:bold;line-height:54px">Открыть Хаотику</a>
            </td></tr>
          </table>
          <p style="margin:0 0 20px;font-size:15px;line-height:22px;color:#576056">${signedIn}</p>
          <p style="margin:0 0 6px">${details}</p>
          <a style="${link};font-size:15px" href="${app}/delete-account.html">Подробнее об удалении данных</a>
          <p style="margin:22px 0;color:#214e42;${serif};font-size:18px;line-height:24px"><em>С теплом,</em><br><strong>команда Хаотики</strong></p>
          <p style="margin:0;padding:18px 0 26px;border-top:1px solid #e5dfd1;color:#576056;font-size:14px;line-height:21px">
            ${help} Напишите нам на <a href="mailto:${support}" style="${link}">${support}</a> — мы поможем.
          </p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`
  return { subject, text, html }
}

function createPasswordResetText(resetUrl: string): string {
  return [
    'Вы запросили восстановление доступа к Chaotika.',
    '',
    'Чтобы задать новый пароль, откройте ссылку:',
    resetUrl,
    '',
    'Если вы не запрашивали восстановление, просто проигнорируйте это письмо.',
  ].join('\n')
}

function createPasswordResetHtml(resetUrl: string): string {
  const escapedResetUrl = escapeHtml(resetUrl)

  return [
    '<p>Вы запросили восстановление доступа к Chaotika.</p>',
    `<p><a href="${escapedResetUrl}">Задать новый пароль</a></p>`,
    '<p>Если вы не запрашивали восстановление, просто проигнорируйте это письмо.</p>',
  ].join('')
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}
