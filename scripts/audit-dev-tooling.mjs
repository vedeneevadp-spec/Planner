import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import process from 'node:process'

import {
  getDevToolingAuditExceptionSummary,
  isAllowedEslintToolingVulnerability,
  isAllowedLegacyMinimatchToolingVulnerability,
  isAllowedPicomatchReDoSToolingVulnerability,
  isAllowedPlistBinaryToolingVulnerability,
} from './audit-dev-tooling-policy.mjs'
import { assertValidNpmAuditResult } from './audit-prod-policy.mjs'

const allowedVulnerabilityNames = new Set([
  '@capacitor/assets',
  '@capacitor/cli',
  'tar',
])
const allowedNodePrefixes = [
  'node_modules/@capacitor/assets',
  'node_modules/@capacitor/assets/node_modules/@capacitor/cli',
  'node_modules/@capacitor/assets/node_modules/tar',
]
const packageJson = JSON.parse(
  await readFile(new URL('../package.json', import.meta.url), 'utf8'),
)
const packageLock = JSON.parse(
  await readFile(new URL('../package-lock.json', import.meta.url), 'utf8'),
)
const audit = await runNpmAudit()
const vulnerabilities = Object.values(audit.vulnerabilities ?? {})

if (vulnerabilities.length === 0) {
  console.log('Full npm audit is clean.')
  process.exit(0)
}

const unexpected = vulnerabilities.filter(
  (vulnerability) =>
    !isAllowedDevToolingVulnerability(vulnerability) &&
    !isAllowedEslintToolingVulnerability(vulnerability, packageJson) &&
    !isAllowedLegacyMinimatchToolingVulnerability(
      vulnerability,
      audit,
      packageLock,
    ) &&
    !isAllowedPicomatchReDoSToolingVulnerability(
      vulnerability,
      audit,
      packageLock,
    ) &&
    !isAllowedPlistBinaryToolingVulnerability(
      vulnerability,
      audit,
      packageLock,
    ),
)

if (unexpected.length > 0) {
  console.error('Unexpected npm audit vulnerabilities:')
  for (const vulnerability of unexpected) {
    console.error(
      `- ${vulnerability.name} (${vulnerability.severity}) via ${formatVia(vulnerability.via)}`,
    )
  }
  process.exit(1)
}

const critical = vulnerabilities.filter(
  (vulnerability) => vulnerability.severity === 'critical',
)

if (critical.length > 0) {
  console.error('Critical npm audit vulnerabilities are not allowed.')
  for (const vulnerability of critical) {
    console.error(`- ${vulnerability.name}`)
  }
  process.exit(1)
}

assertCapacitorAssetsIsDevOnly()

const reviews = getDevToolingAuditExceptionSummary()

console.log(
  [
    `Reviewed dev-only audit findings: ${vulnerabilities.map(({ name }) => name).join(', ')}.`,
    'Production npm audit has no exceptions.',
    ...(audit.vulnerabilities.minimatch
      ? [
          `Legacy minimatch 3.1.5 review expires at ${reviews.legacyMinimatchExpiresAt}.`,
        ]
      : []),
    ...(audit.vulnerabilities.picomatch
      ? [
          `picomatch 4.0.7 ReDoS review expires at ${reviews.picomatchReDoSExpiresAt}.`,
        ]
      : []),
    ...(audit.vulnerabilities.plist
      ? [
          `plist 3.1.0 XML-only review (GHSA-rwwr-mcmf-whxp) expires at ${reviews.plistBinaryExpiresAt}.`,
        ]
      : []),
  ].join(' '),
)

async function runNpmAudit() {
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const { code, stdout } = await collect(npmBin, ['audit', '--json'])
  let audit

  try {
    audit = JSON.parse(stdout)
  } catch (error) {
    throw new Error(`Failed to parse npm audit JSON: ${formatError(error)}`)
  }

  assertValidNpmAuditResult(audit)
  // npm exits with 1 for reported vulnerabilities, including reviewed exceptions.
  if (
    code !== 0 &&
    (code !== 1 || Object.keys(audit.vulnerabilities).length === 0)
  ) {
    throw new Error(`npm audit failed with exit code ${code ?? 'unknown'}.`)
  }
  return audit
}

function assertCapacitorAssetsIsDevOnly() {
  if (packageJson.dependencies?.['@capacitor/assets']) {
    throw new Error('@capacitor/assets must not be a production dependency.')
  }

  if (
    !packageJson.devDependencies?.['@capacitor/assets'] &&
    !isCapacitorAssetsPinnedNpxScript(packageJson.scripts?.['mobile:assets'])
  ) {
    throw new Error(
      '@capacitor/assets must be a devDependency or a pinned npx script.',
    )
  }
}

function isCapacitorAssetsPinnedNpxScript(value) {
  return (
    typeof value === 'string' &&
    /\bnpx\s+--yes\s+@capacitor\/assets@\d+\.\d+\.\d+\s+generate\b/.test(value)
  )
}

function isAllowedDevToolingVulnerability(vulnerability) {
  if (!allowedVulnerabilityNames.has(vulnerability.name)) {
    return false
  }

  if (vulnerability.fixAvailable) {
    return false
  }

  return (vulnerability.nodes ?? []).every((node) =>
    allowedNodePrefixes.includes(node),
  )
}

function formatVia(via) {
  return (via ?? [])
    .map((entry) => (typeof entry === 'string' ? entry : entry.name))
    .join(', ')
}

async function collect(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.once('error', reject)
    child.once('close', (code) => {
      if (stdout.trim()) {
        resolve({ code, stderr, stdout })
        return
      }

      reject(
        new Error(
          `${command} ${args.join(' ')} failed with exit code ${code ?? 'unknown'}\n${stderr}`,
        ),
      )
    })
  })
}

function formatError(error) {
  return error instanceof Error ? error.message : String(error)
}
