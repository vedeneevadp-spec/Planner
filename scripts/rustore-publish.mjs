import { createHash } from 'node:crypto'
import { openAsBlob } from 'node:fs'
import { mkdir, rmdir } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

import {
  androidPackage,
  inspectReleaseApk,
  readReleaseApk,
  ruStoreApkPath,
} from './android-release-apk.mjs'
import {
  findVersionProblems,
  readVersionFiles,
  readVersionSources,
} from './app-version.mjs'
import { assertStoreArtifact } from './google-play-artifact.mjs'
import { extractGooglePlayNotes } from './google-play-publish.mjs'
import { connectRuStore, readPublisherKey } from './rustore-api.mjs'

const finished = new Set([
  'ACTIVE',
  'PREVIOUS_ACTIVE',
  'ARCHIVED',
  'REJECTED_BY_MODERATOR',
  'AUTO_CHECK_FAILED',
  'DELETED_DRAFT',
  'REJECTED_BY_SECURITY',
])

export function parseOptions(args) {
  const { values } = parseArgs({
    args,
    options: {
      status: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      publish: { type: 'boolean' },
      apk: { type: 'string' },
      confirm: { type: 'string' },
      'version-id': { type: 'string' },
    },
  })
  if (
    [values.status, values['dry-run'], values.publish].filter(Boolean)
      .length !== 1 ||
    (values.status && values.apk !== undefined) ||
    (!values.status && values['version-id'] !== undefined) ||
    (!values.publish && values.confirm !== undefined)
  ) {
    throw new Error(
      'Выбери один режим RuStore. Для проверки статуса можно передать только --version-id=N.',
    )
  }
  if (values.publish && !/^[a-f0-9]{64}$/.test(values.confirm ?? '')) {
    throw new Error(
      'Нужен --confirm из npm run mobile:publish:rustore:dry-run после подтверждения выпуска.',
    )
  }
  if (
    values['version-id'] !== undefined &&
    !/^[1-9]\d*$/.test(values['version-id'])
  ) {
    throw new Error('Ожидается числовой --version-id=N.')
  }
  return values
}

export function checkApk(info, versionName, versionCode) {
  const actual = inspectReleaseApk(info)
  if (
    actual.versionName !== versionName ||
    actual.versionCode !== versionCode
  ) {
    throw new Error('Версия APK не совпадает с версией проекта.')
  }
  if (
    actual.abis.length &&
    !['arm64-v8a', 'armeabi-v7a', 'x86', 'x86_64'].every((abi) =>
      actual.abis.includes(abi),
    )
  ) {
    throw new Error('Для RuStore нужен универсальный APK без ограничения ABI.')
  }
}

async function prepareRelease(apkPath) {
  const files = await readVersionFiles(process.cwd())
  const versions = readVersionSources(files)
  const problems = findVersionProblems(versions)
  if (problems.length) throw new Error(problems.join('\n'))
  const versionName = versions.packageVersion
  const versionCode = Number(versions.androidVersionCode)
  const notes = extractGooglePlayNotes(files.releaseNotes, versionName)
  const file = apkPath
    ? path.resolve(apkPath)
    : ruStoreApkPath(versionName, versionCode)
  // openAsBlob обнаруживает изменение файла между проверками и отправкой.
  let apk
  try {
    apk = await openAsBlob(file, {
      type: 'application/vnd.android.package-archive',
    })
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    throw new Error(
      `Не найден APK для RuStore ${file}. Проверь путь или собери его через npm run mobile:release:rustore.`,
    )
  }
  const info = await readReleaseApk(file)
  checkApk(info, versionName, versionCode)
  await assertStoreArtifact(file, { apkBadging: info.badging })
  console.log(
    [
      androidPackage + ' ' + versionName + ' (' + versionCode + ')',
      file,
      'SHA-256 ' + info.sha256,
      'Что нового',
      notes,
      'Публикация для всех после одобрения RuStore.',
    ].join('\n'),
  )
  return { versionName, versionCode, notes, apk, sha256: info.sha256 }
}

// Подтверждение относится к конкретным APK, заметкам и активной версии магазина.
export function confirmation(release, activeId) {
  const { versionName, versionCode, sha256, notes } = release
  return createHash('sha256')
    .update(
      JSON.stringify([
        androidPackage,
        versionName,
        versionCode,
        sha256,
        notes,
        activeId,
      ]),
    )
    .digest('hex')
}

function describe(version) {
  const { versionId, versionStatus, versionName, versionCode } = version
  return `RuStore ${versionName ?? '—'} (${versionCode ?? '—'}), versionId=${versionId} — ${versionStatus}`
}

export function checkVersions(versions, nextCode) {
  const active = versions.find((v) => v.versionStatus === 'ACTIVE')
  for (const version of versions) {
    if (!finished.has(version.versionStatus)) {
      throw new Error('Обнаружена незавершённая версия. ' + describe(version))
    }
    if (version.versionStatus === 'DELETED_DRAFT') continue
    const code = Number(version.versionCode)
    if (
      !/^[1-9]\d*$/u.test(String(version.versionCode)) ||
      !Number.isSafeInteger(code)
    ) {
      throw new Error('Не удалось проверить versionCode. ' + describe(version))
    }
    if (code >= nextCode) {
      throw new Error('Нужен больший versionCode. ' + describe(version))
    }
  }
  if (!active) throw new Error('Не найдена активная версия RuStore.')
  return active
}

function checkDraftSettings(draft, id, release) {
  // При полной публикации v1 возвращает 100, а v2 может вернуть -1.
  if (
    draft?.versionId !== id ||
    draft.versionStatus !== 'DRAFT' ||
    draft.publishType !== 'INSTANTLY' ||
    ![100, -1].includes(draft.partialValue ?? 100) ||
    !['PRODUCTION', 'RELEASE'].includes(
      draft.testingType?.toUpperCase() ?? 'PRODUCTION',
    ) ||
    draft.whatsNew?.trim() !== release.notes ||
    (draft.versionName != null && draft.versionName !== release.versionName) ||
    (draft.versionCode != null &&
      Number(draft.versionCode) !== release.versionCode)
  ) {
    throw new Error('Параметры черновика отличаются от согласованных.')
  }
}

async function listedVersion(api, id) {
  return (await api.listVersions()).find((v) => v.versionId === id)
}

async function verifyDraft(api, id, release) {
  // После загрузки пакет может появиться в данных черновика не сразу.
  for (const wait of [0, 1000, 2000, 4000, 8000]) {
    if (wait) await delay(wait)
    const draft = await api.detail(id)
    checkDraftSettings(draft, id, release)
    if (!draft.packages?.length) {
      // До /commit v2 может скрывать APK. В списке релизов v1 уже видны
      // версия и код сборки из загруженного файла именно этого черновика.
      const version = await listedVersion(api, id)
      if (!version) continue
      checkDraftSettings(version, id, release)
      if (version.versionCode == null || version.versionName == null) continue
      return
    }
    const [pkg] = draft.packages
    if (
      draft.packages.length !== 1 ||
      pkg.isMainApk !== true ||
      Number(pkg.verCode) !== release.versionCode ||
      pkg.verName !== release.versionName ||
      (pkg.size != null && Number(pkg.size) !== release.apk.size)
    ) {
      throw new Error('В черновике обнаружен другой APK.')
    }
    return
  }
  throw new Error('RuStore пока не подтвердил обработку APK.')
}

export async function submitUploadedDraft(api, id, release, log = console.log) {
  await verifyDraft(api, id, release)
  await api.submit(id)
  log(
    'Версия отправлена на модерацию. Для проверки публикации используй npm run mobile:publish:rustore:status -- --version-id=' +
      id,
  )
}

export async function publishRuStore(api, release, options, log = console.log) {
  const versions = await api.listVersions()
  const active = checkVersions(versions, release.versionCode)
  log(describe(active))
  const detail = await api.detail(active.versionId)
  if (
    detail?.versionId !== active.versionId ||
    detail.versionStatus !== 'ACTIVE'
  ) {
    throw new Error('Не удалось подтвердить активную версию RuStore.')
  }
  const expected = confirmation(release, active.versionId)
  if (options.publish && options.confirm !== expected) {
    throw new Error(
      'Изменились версия, APK или заметки. Повтори dry-run и подтверждение.',
    )
  }
  // Новый POST может удалить уже существующий черновик. Не повторять запросы записи.
  await api.checkDrafts()
  if (!options.publish) {
    log(
      'Без загрузки и публикации. После согласования используй --confirm=' +
        expected,
    )
    return
  }
  let id
  try {
    id = await api.createDraft(release.notes)
    log('Создан черновик RuStore, versionId=' + id)
    await api.upload(id, release.apk)
    await submitUploadedDraft(api, id, release, log)
  } catch (error) {
    throw new Error(
      error.message +
        '\nПроверь npm run mobile:publish:rustore:status' +
        (id ? ' -- --version-id=' + id : '') +
        ' и RuStore Консоль перед повтором. Скрипт не удаляет черновики.',
    )
  }
}

export async function status(api, id, log = console.log) {
  if (id) {
    const version = await api.detail(Number(id))
    if (version?.versionId !== Number(id) || !version.versionStatus)
      throw new Error('Не удалось подтвердить статус версии.')
    const pkg = version.packages?.[0]
    const listed =
      (version.versionName ?? pkg?.verName) &&
      (pkg?.verCode ?? version.versionCode)
        ? undefined
        : await listedVersion(api, version.versionId)
    log(
      describe({
        ...version,
        versionName: version.versionName ?? pkg?.verName ?? listed?.versionName,
        versionCode: pkg?.verCode ?? version.versionCode ?? listed?.versionCode,
      }),
    )
    return
  }
  const versions = await api.listVersions()
  const ordered = versions.sort((a, b) => b.versionId - a.versionId)
  for (const v of ordered.filter(
    (v, i) =>
      i < 5 || v.versionStatus === 'ACTIVE' || !finished.has(v.versionStatus),
  )) {
    log(describe(v))
  }
  if (!versions.length) log('В RuStore нет релизных версий.')
}

async function main(args) {
  const options = parseOptions(args)
  const release = options.status ? null : await prepareRelease(options.apk)
  const api = await connectRuStore(await readPublisherKey())
  if (options.status) return status(api, options['version-id'])
  if (!options.publish) return publishRuStore(api, release, options)
  const lock = path.resolve('tmp/rustore/publish.lock')
  await mkdir(path.dirname(lock), { recursive: true })
  try {
    await mkdir(lock)
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    throw new Error(
      'Возможна параллельная публикация RuStore. Проверь запущенные процессы и ' +
        lock,
    )
  }
  try {
    await publishRuStore(api, release, options)
  } finally {
    await rmdir(lock)
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await main(process.argv.slice(2)).catch((error) => {
    console.error('[RuStore] ' + error.message)
    process.exitCode = 1
  })
}
