import { createPrivateKey, sign } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { androidPackage } from './android-release-apk.mjs'

const keyPath = path.join(
  os.homedir(),
  '.config/chaotika/rustore-publisher.json',
)
const api = 'https://public-api-m.rustore.ru/public'
const versions = '/v1/application/' + androidPackage + '/version'

export async function readPublisherKey(file = keyPath) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = await handle.stat()
    if (
      !info.isFile() ||
      info.uid !== process.getuid() ||
      (info.mode & 0o077) !== 0
    ) {
      throw new Error('Проверь владельца и установи права 600 для ' + file)
    }
    try {
      const { keyId, privateKey } = JSON.parse(await handle.readFile('utf8'))
      if (!String(keyId ?? '').trim() || !privateKey?.trim()) throw new Error()
      const key = createPrivateKey({
        key: Buffer.from(privateKey.trim(), 'base64'),
        format: 'der',
        type: 'pkcs8',
      })
      if (key.asymmetricKeyType !== 'rsa') throw new Error()
      return { keyId: String(keyId).trim(), key }
    } catch {
      // Ошибки разбора JSON и ключа могут содержать фрагменты секрета.
      throw new Error('Заполни keyId и privateKey (Base64) в ' + file)
    }
  } finally {
    await handle.close()
  }
}

export function authPayload(
  { keyId, key },
  timestamp = new Date().toISOString(),
) {
  const signature = sign(
    'RSA-SHA512',
    Buffer.from(keyId + timestamp),
    key,
  ).toString('base64')
  return { keyId, timestamp, signature }
}

function positiveId(id) {
  if (!Number.isSafeInteger(id) || id < 1)
    throw new Error('Некорректный versionId RuStore.')
  return id
}

export async function connectRuStore(credentials, fetchImpl = fetch) {
  let token
  async function request(operation, route, body) {
    const multipart = body instanceof FormData
    const headers = { Accept: 'application/json' }
    if (token) headers['Public-Token'] = token
    if (body && !multipart) headers['Content-Type'] = 'application/json'
    let response, data
    try {
      response = await fetchImpl(api + route, {
        method: body === undefined ? 'GET' : 'POST',
        headers,
        body: multipart ? body : body ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(multipart ? 300_000 : 30_000),
      })
      data = await response.json().catch(() => null)
    } catch (error) {
      const code = error.cause?.code
      const reason =
        code === 'SELF_SIGNED_CERT_IN_CHAIN'
          ? 'Проверь системные сертификаты и --use-system-ca.'
          : 'Ошибка сети или таймаут.'
      throw new Error(operation + '. ' + reason)
    }
    // Не выводим сырые ответы API, токен, данные карточки или комментарий модератору.
    if (!response.ok || data?.code !== 'OK') {
      const advice =
        {
          401: 'Проверь ID, приватный ключ и время на компьютере.',
          403: 'Проверь доступ к приложению и этому методу.',
          429: 'Достигнут лимит запросов.',
        }[response.status] ??
        'Проверь состояние версии и требования в RuStore Консоли.'
      throw new Error(operation + ' (HTTP ' + response.status + '). ' + advice)
    }
    return data.body
  }

  const auth = await request(
    'Авторизация RuStore',
    '/auth/',
    authPayload(credentials),
  )
  if (typeof auth?.jwe !== 'string' || !auth.jwe.trim())
    throw new Error('RuStore не вернул токен.')
  token = auth.jwe

  return {
    async listVersions() {
      const items = []
      for (let page = 0; ; page++) {
        const result = await request(
          'Список версий',
          versions + '?filterTestingType=RELEASE&size=100&page=' + page,
        )
        if (
          !Array.isArray(result?.content) ||
          result.pageNumber !== page ||
          !Number.isSafeInteger(result.totalPages) ||
          result.totalPages < 0
        ) {
          throw new Error('Не удалось проверить все версии RuStore.')
        }
        items.push(...result.content)
        if (page + 1 >= result.totalPages) return items
      }
    },
    async checkDrafts() {
      // ALL в v1 охватывает release и alpha. Для бета-версий есть отдельный фильтр.
      for (const type of ['BETA', 'ALL']) {
        const result = await request(
          'Проверка черновиков',
          versions + '?versionStatuses=DRAFT&filterTestingType=' + type,
        )
        if (
          !Array.isArray(result?.content) ||
          result.totalElements !== 0 ||
          result.content.length
        ) {
          throw new Error(
            'Нельзя исключить существующий черновик RuStore (' +
              type +
              '). Создание новой версии остановлено.',
          )
        }
      }
    },
    detail(id) {
      return request(
        'Данные версии',
        '/v2/application/' + androidPackage + '/version/' + positiveId(id),
      )
    },
    async createDraft(notes) {
      const result = await request('Создание черновика', versions, {
        whatsNew: notes,
        publishType: 'INSTANTLY',
        partialValue: 100,
      })
      return positiveId(result?.versionId ?? result)
    },
    upload(id, apk) {
      const form = new FormData()
      form.set('file', apk, 'app-release.apk')
      return request(
        'Загрузка APK',
        versions + '/' + positiveId(id) + '/apk?isMainApk=true',
        form,
      )
    },
    submit(id) {
      return request(
        'Отправка на модерацию',
        versions + '/' + positiveId(id) + '/commit?priorityUpdate=0',
        null,
      )
    },
  }
}
