import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  isAllowedEslintToolingVulnerability,
  isAllowedLegacyMinimatchToolingVulnerability,
  isAllowedPicomatchReDoSToolingVulnerability,
  isAllowedPlistBinaryToolingVulnerability,
} from './audit-dev-tooling-policy.mjs'

const exceptionDate = new Date('2026-07-28T00:00:00.000Z')
const packageJson = {
  dependencies: {
    pg: '^8.22.0',
  },
  devDependencies: {
    eslint: '^9.39.5',
    'eslint-plugin-jsx-a11y': '^6.10.2',
  },
}

void describe('dev tooling audit command', () => {
  for (const fixture of [
    {
      name: 'clean result',
      output: { vulnerabilities: {} },
      code: 0,
      passes: true,
    },
    {
      name: 'registry error',
      output: { error: { code: 'EAI_AGAIN' } },
      code: 1,
    },
    {
      name: 'error alongside an empty result',
      output: { error: { code: 'E500' }, vulnerabilities: {} },
      code: 1,
    },
    { name: 'missing result', output: {}, code: 0 },
    { name: 'null result', output: null, code: 0 },
    {
      name: 'array instead of vulnerabilities',
      output: { vulnerabilities: [] },
      code: 0,
    },
    {
      name: 'string instead of vulnerabilities',
      output: { vulnerabilities: '' },
      code: 0,
    },
    { name: 'invalid JSON', output: '{', code: 1 },
    { name: 'empty stdout', output: '', code: 1 },
    {
      name: 'unsuccessful exit with an empty result',
      output: { vulnerabilities: {} },
      code: 1,
    },
    { name: 'unexpected exit code', output: { vulnerabilities: {} }, code: 2 },
    {
      name: 'reported vulnerability',
      output: {
        vulnerabilities: {
          example: { name: 'example', severity: 'high', via: [] },
        },
      },
      code: 1,
    },
  ]) {
    void it(
      `handles ${fixture.name} without a registry request`,
      { skip: process.platform === 'win32' },
      async () => {
        const directory = await mkdtemp(
          join(tmpdir(), 'planner-audit-command-'),
        )
        try {
          const output =
            typeof fixture.output === 'string'
              ? fixture.output
              : JSON.stringify(fixture.output)
          await writeFile(
            join(directory, 'npm'),
            `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(output)}); process.exitCode = ${fixture.code};\n`,
            { mode: 0o700 },
          )
          const result = spawnSync(
            process.execPath,
            [
              fileURLToPath(
                new URL('./audit-dev-tooling.mjs', import.meta.url),
              ),
            ],
            {
              encoding: 'utf8',
              env: {
                ...process.env,
                PATH: `${directory}${delimiter}${process.env.PATH ?? ''}`,
              },
              timeout: 10000,
            },
          )
          assert.ifError(result.error)
          if (fixture.passes) {
            assert.equal(result.status, 0, result.stderr)
            assert.match(result.stdout, /Full npm audit is clean/)
          } else {
            assert.equal(result.status, 1, result.stderr)
            assert.doesNotMatch(result.stdout, /Full npm audit is clean/)
          }
        } finally {
          await rm(directory, { recursive: true, force: true })
        }
      },
    )
  }
})

void describe('plist binary parser advisory scope', () => {
  const reviewedAt = new Date('2026-12-22T00:00:00.000Z')

  function fixture() {
    const packages = {}
    const vulnerabilities = {}
    function add(name, version, via) {
      const path = `node_modules/${name}`
      packages[path] = { dev: true, version }
      vulnerabilities[name] = { name, severity: 'high', nodes: [path], via }
    }
    add('plist', '3.1.0', [
      {
        name: 'plist',
        severity: 'high',
        url: 'https://github.com/advisories/GHSA-rwwr-mcmf-whxp',
      },
    ])
    add('native-run', '2.0.3', ['plist'])
    add('simple-plist', '1.3.1', ['plist'])
    add('xcode', '3.0.1', ['simple-plist'])
    add('@capacitor/cli', '8.5.2', ['native-run', 'plist', 'xcode'])
    return { vulnerabilities, packages }
  }

  function accepts(data, name = '@capacitor/cli', now = reviewedAt) {
    return isAllowedPlistBinaryToolingVulnerability(
      data.vulnerabilities[name],
      { vulnerabilities: data.vulnerabilities },
      { packages: data.packages },
      now,
    )
  }

  void it('accepts the XML-only plist and its reviewed dev tooling chains', () => {
    const data = fixture()
    for (const name of Object.keys(data.vulnerabilities)) {
      assert.equal(accepts(data, name), true, name)
    }
  })

  void it('rejects a runtime dependency or an unreviewed installation', () => {
    for (const path of Object.keys(fixture().packages)) {
      const data = fixture()
      delete data.packages[path].dev
      assert.equal(accepts(data), false, path)
    }
    const nested = fixture()
    const path = 'node_modules/native-run/node_modules/plist'
    nested.vulnerabilities.plist.nodes.push(path)
    nested.packages[path] = { dev: true, version: '3.1.0' }
    assert.equal(accepts(nested), false)
    const other = fixture()
    other.packages['node_modules/other'] = { dev: true, version: '1.0.0' }
    other.vulnerabilities.other = {
      name: 'other',
      severity: 'high',
      nodes: ['node_modules/other'],
      via: ['plist'],
    }
    assert.equal(accepts(other, 'other'), false)
    other.vulnerabilities.xcode.via = ['other']
    assert.equal(accepts(other), false)
  })

  void it('fails closed on changed versions, advisory, severity or chain', () => {
    for (const version of ['3.1.1', '5.0.0']) {
      const data = fixture()
      data.packages['node_modules/plist'].version = version
      assert.equal(accepts(data), false, version)
    }
    const advisory = fixture()
    advisory.vulnerabilities.plist.via[0].url += '-other'
    assert.equal(accepts(advisory), false)
    const extra = fixture()
    extra.vulnerabilities.plist.via.push({ name: 'plist', severity: 'high' })
    assert.equal(accepts(extra), false)
    const critical = fixture()
    critical.vulnerabilities.xcode.severity = 'critical'
    assert.equal(accepts(critical), false)
    const changed = fixture()
    changed.vulnerabilities.xcode.via = ['plist']
    assert.equal(accepts(changed), false)
  })

  void it('expires and rejects an invalid review date', () => {
    for (const date of ['2027-01-21', 'invalid']) {
      assert.equal(accepts(fixture(), 'plist', new Date(date)), false)
    }
  })
})

void describe('dev tooling audit policy', () => {
  void it('allows the exact dev-only ESLint node', () => {
    assert.equal(
      isAllowedEslintToolingVulnerability(
        {
          name: 'eslint',
          nodes: ['node_modules/eslint'],
          severity: 'high',
          via: ['@eslint/config-array', '@eslint/eslintrc', 'minimatch'],
        },
        packageJson,
        exceptionDate,
      ),
      true,
    )
  })

  void it('rejects an unexpected dependency path', () => {
    assert.equal(
      isAllowedEslintToolingVulnerability(
        {
          name: 'brace-expansion',
          nodes: ['node_modules/brace-expansion'],
          severity: 'high',
          via: [
            {
              url: 'https://github.com/advisories/GHSA-mh99-v99m-4gvg',
            },
          ],
        },
        packageJson,
        exceptionDate,
      ),
      false,
    )
  })

  void it('rejects the exception when ESLint is a runtime dependency', () => {
    assert.equal(
      isAllowedEslintToolingVulnerability(
        {
          name: 'eslint',
          nodes: ['node_modules/eslint'],
          severity: 'high',
          via: ['@eslint/config-array', '@eslint/eslintrc', 'minimatch'],
        },
        {
          dependencies: {
            eslint: '^9.39.5',
          },
        },
        exceptionDate,
      ),
      false,
    )
  })

  void it('rejects critical vulnerabilities', () => {
    assert.equal(
      isAllowedEslintToolingVulnerability(
        {
          name: 'eslint',
          nodes: ['node_modules/eslint'],
          severity: 'critical',
          via: ['@eslint/config-array', '@eslint/eslintrc', 'minimatch'],
        },
        packageJson,
        exceptionDate,
      ),
      false,
    )
  })

  void it('rejects the exception after its expiry', () => {
    assert.equal(
      isAllowedEslintToolingVulnerability(
        {
          name: 'eslint',
          nodes: ['node_modules/eslint'],
          severity: 'high',
          via: ['@eslint/config-array', '@eslint/eslintrc', 'minimatch'],
        },
        packageJson,
        new Date('2026-08-31T00:00:00.000Z'),
      ),
      false,
    )
  })

  void it('rejects a changed advisory chain', () => {
    assert.equal(
      isAllowedEslintToolingVulnerability(
        {
          name: 'brace-expansion',
          nodes: [
            'node_modules/@eslint/config-array/node_modules/brace-expansion',
          ],
          severity: 'high',
          via: [
            {
              url: 'https://github.com/advisories/GHSA-unexpected',
            },
          ],
        },
        packageJson,
        exceptionDate,
      ),
      false,
    )
  })
})

void describe('legacy minimatch advisory scope', () => {
  const reviewedAt = new Date('2026-11-02T00:00:00.000Z')
  const minimatchPath = 'node_modules/eslint/node_modules/minimatch'

  function fixture() {
    return {
      audit: {
        vulnerabilities: {
          minimatch: {
            name: 'minimatch',
            severity: 'moderate',
            nodes: [minimatchPath],
            via: [
              {
                name: 'minimatch',
                severity: 'moderate',
                url: 'https://github.com/advisories/GHSA-g3hv-75wg-m249',
              },
            ],
          },
          eslint: {
            name: 'eslint',
            severity: 'moderate',
            nodes: ['node_modules/eslint'],
            via: ['minimatch', 'eslint-utils'],
          },
          'eslint-utils': {
            name: 'eslint-utils',
            severity: 'moderate',
            nodes: ['node_modules/eslint-utils'],
            via: ['eslint'],
          },
        },
      },
      lock: {
        packages: {
          [minimatchPath]: { version: '3.1.5', dev: true },
          'node_modules/eslint': { version: '9.39.5', dev: true },
          'node_modules/eslint-utils': { version: '4.9.0', dev: true },
        },
      },
    }
  }

  function accepts({ audit, lock }, name = 'eslint', at = reviewedAt) {
    return isAllowedLegacyMinimatchToolingVulnerability(
      audit.vulnerabilities[name],
      audit,
      lock,
      at,
    )
  }

  void it('accepts the reviewed dev-only advisory and its cyclic parent chain', () => {
    const data = fixture()
    for (const name of Object.keys(data.audit.vulnerabilities)) {
      assert.equal(accepts(data, name), true)
    }
  })

  void it('rejects runtime nodes anywhere in the chain', () => {
    for (const path of [minimatchPath, 'node_modules/eslint-utils']) {
      const data = fixture()
      delete data.lock.packages[path].dev
      assert.equal(accepts(data), false)
    }
  })

  void it('rejects unreviewed versions and dependency paths', () => {
    const data = fixture()
    data.lock.packages[minimatchPath].version = '10.2.5'
    assert.equal(accepts(data), false)

    data.lock.packages[minimatchPath].version = '3.1.5'
    data.audit.vulnerabilities.minimatch.nodes.push('node_modules/minimatch')
    data.lock.packages['node_modules/minimatch'] = {
      version: '3.1.5',
      dev: true,
    }
    assert.equal(accepts(data), false)
  })

  void it('rejects a different or additional advisory', () => {
    const data = fixture()
    const advisory = data.audit.vulnerabilities.minimatch.via[0]
    advisory.url = 'https://github.com/advisories/GHSA-unreviewed'
    assert.equal(accepts(data), false)

    const extra = fixture()
    extra.audit.vulnerabilities.eslint.via.push(advisory)
    assert.equal(accepts(extra), false)
  })

  void it('rejects increased severity at any level', () => {
    for (const name of Object.keys(fixture().audit.vulnerabilities)) {
      const data = fixture()
      data.audit.vulnerabilities[name].severity = 'high'
      assert.equal(accepts(data), false)
    }
  })

  void it('rejects missing lockfile entries and missing audit references', () => {
    const data = fixture()
    delete data.lock.packages[minimatchPath]
    assert.equal(accepts(data), false)

    const missing = fixture()
    delete missing.audit.vulnerabilities.minimatch
    assert.equal(accepts(missing), false)
  })

  void it('rejects empty chains and cycles without the reviewed advisory', () => {
    const data = fixture()
    data.audit.vulnerabilities.eslint.via = ['eslint-utils']
    assert.equal(accepts(data), false)
    data.audit.vulnerabilities.eslint.via = []
    assert.equal(accepts(data), false)
  })

  void it('expires automatically and rejects an invalid review date', () => {
    assert.equal(accepts(fixture(), 'eslint', new Date('2026-12-02')), false)
    assert.equal(accepts(fixture(), 'eslint', new Date('invalid')), false)
  })
})

void describe('picomatch ReDoS advisory scope', () => {
  const reviewedAt = new Date('2026-11-18T00:00:00.000Z')
  const picomatchPath = 'node_modules/picomatch'

  function fixture() {
    return {
      audit: {
        vulnerabilities: {
          picomatch: {
            name: 'picomatch',
            severity: 'high',
            nodes: [picomatchPath],
            via: [
              {
                name: 'picomatch',
                severity: 'high',
                url: 'https://github.com/advisories/GHSA-fc5q-39xc-vjpf',
              },
            ],
          },
          fdir: {
            name: 'fdir',
            severity: 'high',
            nodes: ['node_modules/fdir'],
            via: ['picomatch'],
          },
          tinyglobby: {
            name: 'tinyglobby',
            severity: 'high',
            nodes: ['node_modules/tinyglobby'],
            via: ['fdir', 'picomatch'],
          },
          vite: {
            name: 'vite',
            severity: 'high',
            nodes: ['node_modules/vite'],
            via: ['picomatch', 'tinyglobby'],
          },
        },
      },
      lock: {
        packages: {
          [picomatchPath]: { version: '4.0.7', dev: true },
          'node_modules/fdir': { version: '6.5.0', dev: true },
          'node_modules/tinyglobby': { version: '0.2.17', dev: true },
          'node_modules/vite': { version: '8.1.6', dev: true },
        },
      },
    }
  }

  function accepts({ audit, lock }, name = 'vite', at = reviewedAt) {
    return isAllowedPicomatchReDoSToolingVulnerability(
      audit.vulnerabilities[name],
      audit,
      lock,
      at,
    )
  }

  void it('accepts the reviewed dev-only advisory and every parent chain', () => {
    const data = fixture()
    for (const name of Object.keys(data.audit.vulnerabilities)) {
      assert.equal(accepts(data, name), true)
    }
  })

  void it('rejects runtime nodes anywhere in the chain', () => {
    for (const path of [picomatchPath, 'node_modules/tinyglobby']) {
      const data = fixture()
      delete data.lock.packages[path].dev
      assert.equal(accepts(data), false)
    }
  })

  void it('rejects other picomatch versions and copies', () => {
    const data = fixture()
    data.lock.packages[picomatchPath].version = '4.0.6'
    assert.equal(accepts(data), false)

    const nested = fixture()
    const nestedPath = 'node_modules/vite/node_modules/picomatch'
    nested.audit.vulnerabilities.picomatch.nodes.push(nestedPath)
    nested.lock.packages[nestedPath] = { version: '4.0.7', dev: true }
    assert.equal(accepts(nested), false)
  })

  void it('rejects a different or additional advisory', () => {
    const data = fixture()
    data.audit.vulnerabilities.picomatch.via[0].url =
      'https://github.com/advisories/GHSA-unreviewed'
    assert.equal(accepts(data), false)

    const extra = fixture()
    extra.audit.vulnerabilities.vite.via.push({
      name: 'vite',
      severity: 'high',
      url: 'https://github.com/advisories/GHSA-unreviewed',
    })
    assert.equal(accepts(extra), false)
  })

  void it('rejects a changed severity at any level', () => {
    for (const name of Object.keys(fixture().audit.vulnerabilities)) {
      for (const severity of ['moderate', 'critical']) {
        const data = fixture()
        data.audit.vulnerabilities[name].severity = severity
        assert.equal(accepts(data), false)
      }
    }
  })

  void it('does not cover the legacy minimatch review or vice versa', () => {
    const data = fixture()
    assert.equal(
      isAllowedLegacyMinimatchToolingVulnerability(
        data.audit.vulnerabilities.vite,
        data.audit,
        data.lock,
        reviewedAt,
      ),
      false,
    )
  })

  void it('expires automatically and rejects an invalid review date', () => {
    assert.equal(accepts(fixture(), 'vite', new Date('2026-12-18')), false)
    assert.equal(accepts(fixture(), 'vite', new Date('invalid')), false)
  })
})
