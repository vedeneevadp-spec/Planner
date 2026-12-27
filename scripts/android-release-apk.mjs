import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, readdir, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export const androidPackage = 'ru.chaotika.app'
const releaseCertificate =
  '2e1f24f672741d480091e6756bbb90666e5324eb1d1d8e529fae53007c13bb3d'
const maxBytes = 80 * 1024 * 1024

// Gradle перезаписывает app-release.apk при следующей сборке другого канала.
export function ruStoreApkPath(versionName, versionCode) {
  return path.resolve(
    'tmp/rustore',
    `Chaotika-${versionName}-build${versionCode}-rustore.apk`,
  )
}

export function inspectReleaseApk({ badging, signature, bytes }) {
  const pkg = badging.match(
    /package: name='([^']+)' versionCode='(\d+)' versionName='([^']+)'/,
  )
  assert.equal(pkg?.[1], androidPackage, 'Unexpected Android package')
  const versionCode = Number(pkg[2])
  const versionName = pkg[3]
  assert.ok(
    Number.isSafeInteger(versionCode) &&
      versionCode > 0 &&
      versionCode <= 2100000000,
  )
  assert.match(versionName, /^[0-9]+(\.[0-9]+){1,3}$/)
  const minSdk = Number(badging.match(/^sdkVersion:'(\d+)'/m)?.[1])
  assert.ok(
    Number.isInteger(minSdk) && minSdk >= 24 && minSdk <= 100,
    'Missing minSdk',
  )
  assert.ok(
    !/^application-debuggable/m.test(badging),
    'Debug APKs cannot be published',
  )
  const certificates = [
    ...signature.matchAll(/certificate SHA-256 digest: ([a-f0-9]+)/g),
  ].map((match) => match[1])
  assert.deepEqual(
    certificates,
    [releaseCertificate],
    'APK must use the existing Chaotika signing key',
  )
  const abis = [
    ...(badging.match(/^native-code: (.+)$/m)?.[1] ?? '').matchAll(
      /'([^']+)'/g,
    ),
  ].map((match) => match[1])
  assert.ok(
    Number.isSafeInteger(bytes) && bytes > 0 && bytes <= maxBytes,
    'APK exceeds size budget',
  )
  return { versionName, versionCode, minSdk, abis }
}

async function findBuildTools() {
  const sdk =
    process.env.ANDROID_HOME ??
    process.env.MOBILE_ANDROID_SDK ??
    process.env.ANDROID_SDK_ROOT ??
    path.join(os.homedir(), 'Library/Android/sdk')
  const directory = path.join(sdk, 'build-tools')
  const versions = (await readdir(directory))
    .filter((name) => /^\d+\.\d+\.\d+$/.test(name))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
  assert.ok(versions[0], 'Android SDK build tools are required')
  return path.join(directory, versions[0])
}

export async function readReleaseApk(apk) {
  const tools = await findBuildTools()
  const bytes = (await stat(apk)).size
  assert.ok(bytes > 0 && bytes <= maxBytes, 'APK exceeds size budget')
  const run = (tool, extra) =>
    execFileSync(path.join(tools, tool), extra, { encoding: 'utf8' })
  run('zipalign', ['-c', '-P', '16', '4', apk])
  return {
    badging: run('aapt', ['dump', 'badging', apk]),
    signature: run('apksigner', ['verify', '--verbose', '--print-certs', apk]),
    bytes,
    sha256: createHash('sha256')
      .update(await readFile(apk))
      .digest('hex'),
  }
}
