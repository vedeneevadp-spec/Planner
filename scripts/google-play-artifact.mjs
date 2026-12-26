import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

// Существующие команды проверки Google Play продолжают принимать AAB.
export {
  assertStoreContents as assertGooglePlayContents,
  assertStoreArtifact as assertGooglePlayArtifact,
}

export function assertStoreContents({ manifest, dex, entries, apk = false }) {
  if (!manifest.includes('ru.chaotika.app')) {
    throw new Error('Store build has an unexpected package name.')
  }
  if (manifest.includes('REQUEST_INSTALL_PACKAGES')) {
    throw new Error(
      'Store build must not request installation of APK packages.',
    )
  }
  if (dex.includes('PlannerAppUpdate')) {
    throw new Error('Store build must not contain the native APK updater.')
  }
  if (
    entries.some((entry) =>
      /(?:NativeAppUpdates|native-app-updates)/.test(entry),
    )
  ) {
    throw new Error('Store build must not contain the web APK updater.')
  }
  if (
    !entries.includes(
      apk ? 'assets/public/index.html' : 'base/assets/public/index.html',
    )
  ) {
    throw new Error('Store build is missing the application web assets.')
  }
}

export async function assertStoreArtifact(artifactPath, { apkBadging } = {}) {
  const apk = apkBadging !== undefined
  const readZip = async (...args) => {
    const { stdout } = await execFileAsync('unzip', args, {
      maxBuffer: 64 * 1024 * 1024,
    })
    return stdout
  }
  const [manifest, dex, listing] = await Promise.all([
    apk
      ? apkBadging
      : readZip('-p', artifactPath, 'base/manifest/AndroidManifest.xml'),
    readZip('-p', artifactPath, apk ? 'classes*.dex' : 'base/dex/*.dex'),
    readZip('-Z1', artifactPath),
  ])
  assertStoreContents({
    apk,
    manifest,
    dex,
    entries: listing.trim().split('\n'),
  })
}
