import assert from 'node:assert/strict'
import { generateKeyPairSync, verify } from 'node:crypto'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { assertStoreContents } from './google-play-artifact.mjs'
import { parseArgs } from './mobile-release-options.mjs'
import {
  authPayload,
  connectRuStore,
  readPublisherKey,
} from './rustore-api.mjs'
import {
  checkApk,
  checkVersions,
  confirmation,
  parseOptions,
  publishRuStore,
  status,
  submitUploadedDraft,
} from './rustore-publish.mjs'

const { privateKey: key, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
})
const credentials = { keyId: '1234', key }
const active = {
  versionId: 11,
  versionStatus: 'ACTIVE',
  versionName: '1.2.3',
  versionCode: 55,
}
const release = {
  versionCode: 56,
  versionName: '1.2.4',
  notes: 'Обновление Хаотики',
  apk: new Blob(['apk']),
  sha256: '4'.repeat(64),
}
const dry = parseOptions(['--dry-run'])
const approved = parseOptions([
  '--publish',
  '--confirm=' + confirmation(release, active.versionId),
])
const draft = {
  versionId: 12,
  versionStatus: 'DRAFT',
  publishType: 'INSTANTLY',
  partialValue: 100,
  whatsNew: release.notes,
  testingType: null,
  packages: [{ verCode: 56, verName: '1.2.4', isMainApk: true, size: 3 }],
}
// Так RuStore возвращает черновик после успешного POST /apk, до /commit.
const uploaded = {
  versionId: 12,
  versionStatus: 'DRAFT',
  versionName: release.versionName,
  versionCode: release.versionCode,
  testingType: null,
  whatsNew: release.notes,
  publishType: 'INSTANTLY',
  partialValue: 100,
}
const draftWithoutPackages = {
  ...draft,
  versionName: null,
  packages: [],
  partialValue: -1,
}
const v1 = '/public/v1/application/ru.chaotika.app/version'
const v2 = '/public/v2/application/ru.chaotika.app/version'
const token = 'sensitive-value'
const ok = (body) => Response.json({ code: 'OK', body })
const list = (content) => ({
  content,
  totalElements: content.length,
  pageNumber: 0,
  totalPages: content.length ? 1 : 0,
})

async function fixture(override = () => undefined) {
  const calls = []
  const logs = []
  const api = await connectRuStore(credentials, async (url, init) => {
    const { origin, pathname, searchParams } = new URL(url)
    assert.equal(origin, 'https://public-api-m.rustore.ru')
    assert.equal(init.redirect, 'error')
    calls.push({ path: pathname, params: searchParams, ...init })
    if (pathname === '/public/auth/') {
      assert.equal(init.headers['Public-Token'], undefined)
      assert.equal(init.method, 'POST')
      const data = JSON.parse(init.body)
      assert.equal(data.keyId, credentials.keyId)
      assert.ok(
        verify(
          'RSA-SHA512',
          Buffer.from(data.keyId + data.timestamp),
          publicKey,
          Buffer.from(data.signature, 'base64'),
        ),
      )
      return ok({ jwe: token })
    }
    assert.equal(init.headers['Public-Token'], token)
    const result = override(calls.at(-1))
    if (result) return result
    if (pathname === v1 && init.method === 'GET') {
      return ok(
        list(searchParams.get('versionStatuses') === 'DRAFT' ? [] : [active]),
      )
    }
    if (pathname === v2 + '/11') return ok(active)
    if (pathname === v2 + '/12') return ok(draft)
    if (pathname === v1) return ok(12)
    return ok(null)
  })
  return {
    api,
    calls,
    logs,
    run: (options = approved, data = release) =>
      publishRuStore(api, data, options, (line) => logs.push(line)),
  }
}

test('ключ читается только из закрытого файла, подпись соответствует keyId + timestamp', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rustore-key-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'test.json')
  const privateKey = key
    .export({ type: 'pkcs8', format: 'der' })
    .toString('base64')
  await writeFile(file, JSON.stringify({ keyId: 1234, privateKey }), {
    mode: 0o600,
  })
  const timestamp = '2026-12-21T11:00:00.000Z'
  const result = authPayload(await readPublisherKey(file), timestamp)
  assert.equal(result.keyId, '1234')
  assert.ok(
    verify(
      'RSA-SHA512',
      Buffer.from('1234' + timestamp),
      publicKey,
      Buffer.from(result.signature, 'base64'),
    ),
  )
  await chmod(file, 0o644)
  await assert.rejects(readPublisherKey(file), /600/)
  await chmod(file, 0o600)
  await writeFile(file, '{"privateKey": ' + token)
  await assert.rejects(
    readPublisherKey(file),
    (err) => !err.message.includes(token) && /keyId/.test(err.message),
  )
})

test('команды изолированы, запись требует подтверждения', () => {
  for (const args of [
    [],
    ['--publish'],
    ['--dry-run', '--publish'],
    ['--status', '--dry-run'],
    ['--status', '--apk=file'],
    ['--publish', '--confirm=abc'],
    ['--status', '--version-id=../42'],
    ['--dry-run', '--version-id=42'],
  ]) {
    assert.throws(() => parseOptions(args))
  }
  assert.equal(
    parseOptions(['--status', '--version-id=11'])['version-id'],
    '11',
  )
})

test('универсальная сборка RuStore изолирована от прямого APK и Google Play', () => {
  const flags = [
    '--build-artifacts=android',
    '--android-format=apk',
    '--require-android-signing',
  ]
  const store = [...flags, '--android-channel=ruStore']
  assert.equal(parseArgs(store).androidChannel, 'ruStore')
  assert.equal(
    parseArgs([...flags, '--android-abi=arm64-v8a']).androidChannel,
    'direct',
  )
  assert.throws(() => parseArgs([...store, '--android-abi=arm64-v8a']))
  assert.throws(() =>
    parseArgs(store.filter((f) => f !== '--require-android-signing')),
  )
  assert.throws(() => parseArgs([...flags, '--android-channel=googlePlay']))
  const apk = {
    apk: true,
    manifest: 'ru.chaotika.app',
    dex: 'MainActivity',
    entries: ['assets/public/index.html'],
  }
  assert.doesNotThrow(() => assertStoreContents(apk))
  for (const bad of [
    { manifest: apk.manifest + ' REQUEST_INSTALL_PACKAGES' },
    { dex: 'PlannerAppUpdatesPlugin' },
    { entries: [...apk.entries, 'assets/NativeAppUpdates-hash.js'] },
    { entries: [] },
  ]) {
    assert.throws(() => assertStoreContents({ ...apk, ...bad }))
  }
})

test('чужая подпись, неверная версия, отладочный или arm64-only APK не допускаются', () => {
  const badging =
    "package: name='ru.chaotika.app' versionCode='56' versionName='1.2.4'\nsdkVersion:'24'\nnative-code: 'arm64-v8a' 'armeabi-v7a' 'x86' 'x86_64'\n"
  const apk = {
    badging,
    bytes: 1024,
    signature:
      'Signer #1 certificate SHA-256 digest: 2e1f24f672741d480091e6756bbb90666e5324eb1d1d8e529fae53007c13bb3d',
  }
  assert.doesNotThrow(() => checkApk(apk, '1.2.4', 56))
  for (const bad of [
    { signature: '' },
    { badging: badging + 'application-debuggable\n' },
    { badging: badging.replace('1.2.4', '1.2.3') },
    { badging: badging.replace('56', '55') },
    { badging: badging.replace(/ 'armeabi.*/, '') },
  ]) {
    assert.throws(() => checkApk({ ...apk, ...bad }, '1.2.4', 56))
  }
})

test('статус и dry-run только авторизуются и читают данные, проверяют оба фильтра черновиков', async () => {
  const { api, run, calls, logs } = await fixture()
  await status(api, undefined, (line) => logs.push(line))
  await status(api, 12, (line) => logs.push(line))
  await run(dry)
  assert.match(logs[0], /ACTIVE/)
  assert.match(logs[1], /DRAFT/)
  assert.ok(logs.at(-1).includes(approved.confirm))
  assert.ok(calls.slice(1).every((c) => c.method === 'GET' && !c.body))
  assert.deepEqual(
    calls
      .filter((c) => c.params.get('versionStatuses') === 'DRAFT')
      .map((c) => c.params.get('filterTestingType'))
      .sort(),
    ['ALL', 'BETA'],
  )
})

test('последовательность публикации, multipart APK, повторная проверка черновика и модерация', async () => {
  const { run, calls, logs } = await fixture()
  await run()
  const [create, upload, check, commit] = calls.slice(-4)
  assert.deepEqual(
    [create.path, upload.path, check.path, commit.path],
    [v1, v1 + '/12/apk', v2 + '/12', v1 + '/12/commit'],
  )
  assert.deepEqual(JSON.parse(create.body), {
    publishType: 'INSTANTLY',
    partialValue: 100,
    whatsNew: release.notes,
  })
  assert.equal(upload.params.get('isMainApk'), 'true')
  assert.equal(upload.headers['Content-Type'], undefined)
  assert.equal(await upload.body.get('file').text(), 'apk')
  assert.equal(commit.params.get('priorityUpdate'), '0')
  assert.equal(commit.method, 'POST')
  assert.equal(commit.body, undefined)
  assert.match(logs.at(-1), /отправлена на модерацию/)
  assert.doesNotMatch(logs.join(' '), /опубликована|sensitive-value/)
})

test('показывает номер сборки из карточки без пакетов и строки в списке', async () => {
  const lines = []
  const api = {
    detail: async () => ({ ...active, packages: [] }),
    listVersions: async () => [],
  }
  await status(api, active.versionId, (line) => lines.push(line))
  assert.match(lines[0], /1\.2\.3 \(55\)/)
})

test('если v2 скрывает APK, сверяет номер версии и сборку черновика по списку v1', async () => {
  let uploadedApk = false
  const { api, run, calls, logs } = await fixture(({ path, method }) => {
    if (path === v1 + '/12/apk') uploadedApk = true
    if (path === v2 + '/12') return ok(draftWithoutPackages)
    if (uploadedApk && path === v1 && method === 'GET')
      return ok(list([active, uploaded]))
  })
  await run()
  assert.deepEqual(
    calls.filter((c) => c.method === 'POST').map((c) => c.path),
    ['/public/auth/', v1, v1 + '/12/apk', v1 + '/12/commit'],
  )
  await status(api, 12, (line) => logs.push(line))
  assert.equal(logs.at(-1), 'RuStore 1.2.4 (56), versionId=12 — DRAFT')
})

test('не отправляет черновик при расхождении v1 с согласованным релизом, даже когда v2 скрывает APK', async () => {
  for (const change of [
    { versionCode: 57 },
    { versionName: '1.2.5' },
    { versionStatus: 'MODERATION' },
    { partialValue: 10 },
    { testingType: 'BETA' },
    { whatsNew: 'другое описание' },
    { publishType: 'MANUAL' },
  ]) {
    const { api, calls } = await fixture(({ path, method }) => {
      if (path === v2 + '/12') return ok(draftWithoutPackages)
      if (path === v1 && method === 'GET')
        return ok(list([active, { ...uploaded, ...change }]))
    })
    await assert.rejects(
      submitUploadedDraft(api, 12, release),
      /Параметры черновика/,
    )
    assert.ok(calls.slice(1).every((c) => c.method === 'GET'))
  }
})

test('после загрузки ждёт подтверждения именно своего ID, не повторяя создание и загрузку', async () => {
  let reads = 0
  const { api, calls } = await fixture(({ path }) => {
    if (path === v2 + '/12') return ok(draftWithoutPackages)
    if (path === v1)
      return ok(list([{ ...uploaded, versionId: ++reads === 1 ? 13 : 12 }]))
  })
  await submitUploadedDraft(api, 12, release, () => {})
  assert.equal(reads, 2)
  assert.deepEqual(
    calls
      .slice(1)
      .filter((c) => c.method === 'POST')
      .map((c) => c.path),
    [v1 + '/12/commit'],
  )
})

test('останавливается при непроверенных версиях, занятом versionCode и незавершённых релизах', () => {
  assert.throws(() => checkVersions([], 56))
  assert.throws(() => checkVersions([active], 55))
  for (const versionCode of [
    'unknown',
    null,
    undefined,
    0,
    -1,
    55.1,
    '1e2',
    true,
  ]) {
    assert.throws(
      () =>
        checkVersions([active, { versionStatus: 'ARCHIVED', versionCode }], 56),
      /Не удалось проверить versionCode/,
    )
  }
  assert.equal(
    checkVersions(
      [active, { versionStatus: 'ARCHIVED', versionCode: '54' }],
      56,
    ),
    active,
  )
  for (const versionStatus of [
    'AUTO_CHECK',
    'TAKEN_FOR_MODERATION',
    'MODERATION',
    'READY_FOR_PUBLICATION',
    'PARTIAL_ACTIVE',
    'DRAFT',
    'UNKNOWN',
  ]) {
    assert.throws(() => checkVersions([active, { versionStatus }], 56))
  }
})

test('не заменяет черновики на следующих страницах, в альфа- и бета-тестах', async () => {
  for (const type of ['RELEASE', 'ALL', 'BETA']) {
    const { run, calls } = await fixture(({ params }) => {
      if (params.get('filterTestingType') !== type) return
      if (type !== 'RELEASE') return ok(list([draft]))
      const pageNumber = Number(params.get('page'))
      return ok({
        ...list(pageNumber ? [draft] : [active]),
        pageNumber,
        totalPages: 2,
        totalElements: 2,
      })
    })
    await assert.rejects(run(), /черновик|незавершённая/)
    assert.ok(calls.slice(1).every((c) => c.method === 'GET'))
  }
})

test('старое подтверждение нельзя использовать после замены APK или заметок', async () => {
  for (const change of [
    { sha256: 'f'.repeat(64) },
    { notes: 'другое описание' },
  ]) {
    const { run, calls } = await fixture()
    await assert.rejects(
      run(approved, { ...release, ...change }),
      /подтверждение/,
    )
    assert.ok(calls.slice(1).every((c) => c.method === 'GET'))
  }
})

test('расхождение данных черновика останавливает отправку без удаления', async () => {
  for (const change of [
    { versionId: 13 },
    { versionStatus: 'ACTIVE' },
    { whatsNew: 'чужое описание' },
    { partialValue: 10 },
    { publishType: 'MANUAL' },
    { testingType: 'BETA' },
    { packages: [{ ...draft.packages[0], verCode: 55 }] },
  ]) {
    const { run, calls } = await fixture(({ path }) =>
      path === v2 + '/12' ? ok({ ...draft, ...change }) : null,
    )
    await assert.rejects(run(), /version-id=12/)
    assert.equal(calls.at(-1).path, v2 + '/12')
  }
})

test('при ошибке создания или загрузки останавливается до отправки на модерацию', async () => {
  for (const step of [v1, v1 + '/12/apk']) {
    const { run, calls } = await fixture(({ path, method }) =>
      path === step && method === 'POST'
        ? Response.json({ code: 'ERROR', message: token })
        : null,
    )
    await assert.rejects(run(), /Проверь npm run mobile:publish:rustore:status/)
    assert.equal(calls.at(-1).path, step)
    assert.equal(
      calls.filter((c) => c.path === step && c.method === 'POST').length,
      1,
    )
  }
})

test('не повторяет запись при потере ответа, ошибке API или 403 и не печатает секреты', async () => {
  for (const fail of [
    () => {
      throw new Error(token)
    },
    () => Response.json({ code: 'ERROR', message: token }),
    () => new Response(token, { status: 403 }),
  ]) {
    const { run, calls, logs } = await fixture(({ path }) =>
      path.endsWith('/commit') ? fail() : null,
    )
    await assert.rejects(
      run(),
      (err) =>
        err.message.includes('version-id=12') && !err.message.includes(token),
    )
    assert.equal(calls.filter((c) => c.path.endsWith('/commit')).length, 1)
    assert.equal(calls.filter((c) => c.method === 'DELETE').length, 0)
    assert.ok(!logs.join(' ').includes(token))
  }
})
