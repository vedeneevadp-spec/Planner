import assert from 'node:assert/strict'
import { symlink } from 'node:fs'
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  assertBackupAssetReferences,
  collectFileInventory,
  copyBackupAssetDirectory,
  createDatabaseUrl,
  createDrillDatabaseName,
  createInfrastructureBackupId,
  createInfrastructureBackupManifest,
  createResticRetentionArgs,
  findLatestInfrastructureBackupSet,
  hashFile,
  parseInfrastructureBackupManifest,
  pruneDeployDatabaseBackups,
  pruneLocalInfrastructureBackups,
  readPositiveInteger,
  redactConnectionString,
  resolveBackupConnections,
  verifyInfrastructureBackupSet,
  writeJsonAtomic,
} from './infrastructure-backup-helpers.mjs'
import { withInfrastructureBackupSnapshot } from './infrastructure-backup-snapshot.mjs'
import { withPgToolCredentials } from './pg-tool-credentials.mjs'

test('PostgreSQL tools receive a private password file, never credentials in argv', async () => {
  let passwordFile
  await assert.rejects(
    () =>
      withPgToolCredentials(
        'pg_dump',
        [
          '--file',
          'backup.dump',
          'postgres://backup:p%3Aa%5Css@db.test:5433/planner?sslmode=require',
        ],
        { PGPASSWORD: 'ignored', PATH: '/usr/bin' },
        async (args, env) => {
          assert.equal(
            args.at(-1),
            'postgres://backup@db.test:5433/planner?sslmode=require',
          )
          assert.equal(env.PGPASSWORD, undefined)
          passwordFile = env.PGPASSFILE
          assert.equal((await stat(passwordFile)).mode & 0o777, 0o600)
          assert.equal(
            await readFile(passwordFile, 'utf8'),
            'db.test:5433:planner:backup:p\\:a\\\\ss\n',
          )
          throw new Error('simulated pg_dump failure')
        },
      ),
    /simulated pg_dump failure/,
  )
  await assert.rejects(access(passwordFile), { code: 'ENOENT' })
  await withPgToolCredentials(
    'createdb',
    ['--maintenance-db=postgres://backup@db.test/postgres?password=secret'],
    {},
    (args) => {
      assert.equal(
        args[0],
        '--maintenance-db=postgres://backup@db.test/postgres',
      )
    },
  )
})

test('backup uses one exported database snapshot and refuses a deleted referenced asset', async () => {
  const events = []
  const client = {
    async connect() {
      events.push('connect')
    },
    async end() {
      events.push('end')
    },
    async query(sql) {
      events.push(sql)
      if (sql.includes('pg_export_snapshot'))
        return { rows: [{ snapshot_id: '00000003-00000010-1' }] }
      if (sql.includes('avatar_url'))
        return {
          rows: [{ kind: 'profile', value: '/api/v1/profile-assets/old.png' }],
        }
      return { rows: [] }
    },
  }
  await assert.rejects(
    () =>
      withInfrastructureBackupSnapshot(
        'unused',
        async ({ snapshotId, assetReferences }) => {
          assert.equal(snapshotId, '00000003-00000010-1')
          assert.deepEqual(assetReferences, ['profiles/old.png'])
          // A concurrent profile change removed old.png after the database snapshot.
          assertBackupAssetReferences(assetReferences, [
            { path: 'profiles/new.png' },
          ])
        },
        { client },
      ),
    /missing backup asset: profiles\/old.png/,
  )
  assert.equal(events[1], 'begin isolation level repeatable read read only')
  assert.deepEqual(events.slice(-2), ['rollback', 'end'])
  assert.doesNotThrow(() =>
    assertBackupAssetReferences(
      ['profiles/old.png'],
      [{ path: 'profiles/old.png' }],
    ),
  )
})

test('retention groups timestamp paths together and confines deletion to infrastructure snapshots', () => {
  const args = createResticRetentionArgs({
    keepDaily: 14,
    keepWeekly: 8,
    keepMonthly: 12,
  })
  assert.deepEqual(args.slice(0, 5), [
    'forget',
    '--tag',
    'planner,kind:infrastructure',
    '--group-by',
    'host',
  ])
  assert.equal(args.at(-1), '--prune')
  const dryRun = createResticRetentionArgs({
    keepDaily: 1,
    keepWeekly: 1,
    keepMonthly: 1,
    dryRun: true,
  })
  assert.ok(dryRun.includes('--dry-run'))
  assert.ok(!dryRun.includes('--prune'))
})
import {
  buildBackupAlertEmail,
  buildBackupAlertRequest,
} from './infrastructure-backup-alert.mjs'
import {
  cleanupRestoreDrillResources,
  runRestoreDrillLifecycle,
} from './infrastructure-restore-drill-lifecycle.mjs'

test('builds webhook, Telegram, and email backup failure alerts', () => {
  const common = {
    failedUnit: 'planner-backup.service',
    hostname: 'planner.test',
    occurredAt: '2026-07-31T10:00:00.000Z',
  }
  const webhook = buildBackupAlertRequest({
    ...common,
    env: {
      BACKUP_ALERT_WEBHOOK_URL: 'https://alerts.example.test/planner',
    },
  })
  const telegram = buildBackupAlertRequest({
    ...common,
    env: {
      BACKUP_ALERT_TELEGRAM_BOT_TOKEN: 'secret-token',
      BACKUP_ALERT_TELEGRAM_CHAT_ID: '-100123',
    },
  })

  assert.equal(webhook.targetUrl, 'https://alerts.example.test/planner')
  assert.equal(webhook.payload.event, 'planner_backup_automation_failed')
  assert.equal(
    telegram.targetUrl,
    'https://api.telegram.org/botsecret-token/sendMessage',
  )
  assert.equal(telegram.payload.chat_id, '-100123')
  const email = buildBackupAlertEmail({
    ...common,
    env: {
      AUTH_EMAIL_FROM: 'Chaotika <support@example.test>',
      AUTH_SMTP_HOST: 'smtp.example.test',
      AUTH_SMTP_PASSWORD: 'smtp-secret',
      AUTH_SMTP_PORT: '465',
      AUTH_SMTP_SECURE: 'true',
      AUTH_SMTP_USER: 'support@example.test',
      BACKUP_ALERT_EMAIL_TO: 'operations@example.test',
    },
  })

  assert.equal(email.message.to, 'operations@example.test')
  assert.equal(email.transport.host, 'smtp.example.test')
  assert.equal(email.transport.port, 465)
  assert.equal(email.transport.secure, true)
  assert.throws(
    () =>
      buildBackupAlertRequest({
        ...common,
        env: {
          BACKUP_ALERT_TELEGRAM_BOT_TOKEN: 'secret-token',
        },
      }),
    /Telegram backup alert credentials/,
  )
  assert.throws(
    () =>
      buildBackupAlertEmail({
        ...common,
        env: {
          BACKUP_ALERT_EMAIL_TO: 'operations@example.test',
        },
      }),
    /complete AUTH_SMTP/,
  )
})

test('restore drill validates only active icon asset references', async () => {
  const source = await readFile(
    new URL('./infrastructure-restore-drill.mjs', import.meta.url),
    'utf8',
  )

  assert.match(
    source,
    /from app\.emoji_assets\s+where deleted_at is null\s+and value like/,
  )
})

test('restore drill reports success only after cleanup', async () => {
  const events = []

  const result = await runRestoreDrillLifecycle({
    cleanup: async () => {
      events.push('cleanup')
    },
    execute: async () => {
      events.push('execute')
      return { backupId: 'planner-infra-test' }
    },
    onFailure: async () => {
      events.push('failure')
    },
    onSuccess: async () => {
      events.push('success')
    },
  })

  assert.deepEqual(result, { backupId: 'planner-infra-test' })
  assert.deepEqual(events, ['execute', 'cleanup', 'success'])
})

test('restore drill cleanup failures produce a failed lifecycle result', async () => {
  const events = []
  let reportedError = null

  await assert.rejects(
    () =>
      runRestoreDrillLifecycle({
        cleanup: async () => {
          events.push('cleanup')
          throw new Error('dropdb failed')
        },
        execute: async () => {
          events.push('execute')
          return { backupId: 'planner-infra-test' }
        },
        onFailure: async (error) => {
          events.push('failure')
          reportedError = error
        },
        onSuccess: async () => {
          events.push('success')
        },
      }),
    /dropdb failed/,
  )

  assert.equal(reportedError?.message, 'dropdb failed')
  assert.deepEqual(events, ['execute', 'cleanup', 'failure'])
})

test('restore drill attempts every cleanup step and aggregates failures', async () => {
  const events = []

  await assert.rejects(
    () =>
      cleanupRestoreDrillResources({
        databaseCleanupRequired: true,
        drillRolesCreated: ['authenticated'],
        dropDatabase: async () => {
          events.push('database')
          throw new Error('dropdb failed')
        },
        removeDrillRoles: async () => {
          events.push('roles')
          throw new Error('drop role failed')
        },
        removeTemporaryDirectory: async () => {
          events.push('temporary directory')
        },
      }),
    (error) => {
      assert.ok(error instanceof AggregateError)
      assert.match(error.message, /database: dropdb failed/)
      assert.match(error.message, /roles: drop role failed/)
      return true
    },
  )

  assert.deepEqual(events, ['database', 'roles', 'temporary directory'])
})

test('restore drill preserves execution and cleanup failures in the report', async () => {
  let reportedError = null

  await assert.rejects(
    () =>
      runRestoreDrillLifecycle({
        cleanup: async () => {
          throw new Error('role cleanup failed')
        },
        execute: async () => {
          throw new Error('restore validation failed')
        },
        onFailure: async (error) => {
          reportedError = error
        },
        onSuccess: async () => {
          assert.fail('success must not be reported')
        },
      }),
    /execution failed and cleanup was incomplete/,
  )

  assert.ok(reportedError instanceof AggregateError)
  assert.match(reportedError.message, /restore validation failed/)
  assert.match(reportedError.message, /role cleanup failed/)
})

test('creates stable infrastructure backup identifiers and drill database names', () => {
  const date = new Date('2026-07-29T01:02:03.456Z')

  assert.equal(
    createInfrastructureBackupId(date),
    'planner-infra-2026-07-29T01-02-03-456Z',
  )
  assert.equal(
    createDrillDatabaseName(date, 'ABC-def-123'),
    'planner_restore_drill_20260729010203_abcdef123',
  )
  assert.equal(
    createDatabaseUrl(
      'postgres://user:secret@db.example.test:5432/postgres?sslmode=require',
      'planner_restore_drill_20260729010203_abcdef123',
    ),
    'postgres://user:secret@db.example.test:5432/planner_restore_drill_20260729010203_abcdef123?sslmode=require',
  )
  assert.throws(
    () =>
      createDatabaseUrl(
        'postgres://user:secret@db.example.test/postgres',
        'production',
      ),
    /Unsafe restore drill database name/,
  )
})

test('only pg_dump drops the node-postgres compatibility flag from the backup URL', () => {
  const url =
    'postgres://user:secret@db.example.test/planner?sslmode=require&uselibpqcompat=true'
  const { snapshotUrl, pgDumpUrl } = resolveBackupConnections({
    BACKUP_DATABASE_URL: url,
    MIGRATE_DATABASE_URL: 'postgres://owner@other.test/other',
  })
  assert.equal(snapshotUrl, url)
  assert.equal(
    pgDumpUrl,
    'postgres://user:secret@db.example.test/planner?sslmode=require',
  )
})

test('backup preserves strict TLS parameters for the snapshot and pg_dump', () => {
  const url =
    'postgres://backup@db.example.test/planner?sslmode=verify-full&sslrootcert=%2Fetc%2Fca.pem'
  assert.deepEqual(resolveBackupConnections({ BACKUP_DATABASE_URL: url }), {
    snapshotUrl: url,
    pgDumpUrl: url,
  })
})

test('redacts credentials from connection strings', () => {
  assert.equal(
    redactConnectionString(
      'postgres://user:secret@db.example.test/planner?sslmode=require',
    ),
    'postgres://user:***@db.example.test/planner?sslmode=require',
  )
})

test('collects a deterministic asset inventory and rejects symbolic links', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'planner-backup-assets-'))

  try {
    await mkdir(path.join(root, 'profiles'))
    await writeFile(path.join(root, 'icon.png'), 'icon')
    await writeFile(path.join(root, 'profiles', 'avatar.webp'), 'avatar')

    const inventory = await collectFileInventory(root)

    assert.deepEqual(
      inventory.map((file) => [file.path, file.byteLength]),
      [
        ['icon.png', 4],
        ['profiles/avatar.webp', 6],
      ],
    )
    assert.match(inventory[0]?.sha256 ?? '', /^[a-f0-9]{64}$/)

    await new Promise((resolve, reject) => {
      symlink(
        path.join(root, 'icon.png'),
        path.join(root, 'linked.png'),
        (error) => (error ? reject(error) : resolve()),
      )
    })

    await assert.rejects(
      () => collectFileInventory(root),
      /cannot contain symbolic links/,
    )
  } finally {
    await rm(root, { force: true, recursive: true })
  }
})

test('copies asset snapshots without preserving setgid directory metadata', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'planner-backup-copy-'))
  const source = path.join(root, 'source')
  const destination = path.join(root, 'destination')

  try {
    await mkdir(path.join(source, 'profiles'), { recursive: true })
    await writeFile(path.join(source, 'icon.png'), 'icon')
    await writeFile(path.join(source, 'profiles', 'avatar.webp'), 'avatar')

    await copyBackupAssetDirectory(source, destination)

    assert.equal(
      await readFile(path.join(destination, 'icon.png'), 'utf8'),
      'icon',
    )
    assert.equal(
      await readFile(path.join(destination, 'profiles', 'avatar.webp'), 'utf8'),
      'avatar',
    )
    assert.equal((await stat(destination)).mode & 0o7777, 0o700)
    assert.equal(
      (await stat(path.join(destination, 'profiles'))).mode & 0o7777,
      0o700,
    )
  } finally {
    await rm(root, { force: true, recursive: true })
  }
})

test('verifies checksums and manifest contents for a complete backup set', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'planner-backup-set-'))
  const backupId = 'planner-infra-2026-07-29T01-02-03-456Z'
  const backupSetDirectory = path.join(root, backupId)

  try {
    await mkdir(path.join(backupSetDirectory, 'assets', 'profiles'), {
      recursive: true,
    })
    const dumpPath = path.join(backupSetDirectory, 'postgres.dump')
    const avatarPath = path.join(
      backupSetDirectory,
      'assets',
      'profiles',
      'avatar.webp',
    )

    await writeFile(dumpPath, 'custom postgres dump')
    await writeFile(avatarPath, 'avatar')

    const assetFiles = await collectFileInventory(
      path.join(backupSetDirectory, 'assets'),
    )
    const manifest = createInfrastructureBackupManifest({
      appCommit: 'a'.repeat(40),
      appVersion: '1.0.0',
      assetFiles,
      assetSourceDirectory: '/var/lib/planner/icon-assets',
      assetSourcePresent: true,
      backupId,
      completedAt: '2026-07-29T01:03:00.000Z',
      dumpByteLength: 20,
      dumpSha256: await hashFile(dumpPath),
      host: 'planner.test',
      pgDumpVersion: 'pg_dump (PostgreSQL) 18.0',
      startedAt: '2026-07-29T01:02:03.456Z',
    })

    await writeJsonAtomic(
      path.join(backupSetDirectory, 'manifest.json'),
      manifest,
    )

    const verified = await verifyInfrastructureBackupSet(backupSetDirectory, {
      verifyPgRestore: false,
    })

    assert.equal(verified.manifest.backupId, backupId)
    assert.equal(verified.manifest.assets.fileCount, 1)

    await writeFile(avatarPath, 'changed')

    await assert.rejects(
      () =>
        verifyInfrastructureBackupSet(backupSetDirectory, {
          verifyPgRestore: false,
        }),
      /Asset snapshot does not match/,
    )
  } finally {
    await rm(root, { force: true, recursive: true })
  }
})

test('rejects malformed manifest paths, totals, and checksums', () => {
  const validManifest = createInfrastructureBackupManifest({
    appCommit: 'a'.repeat(40),
    appVersion: '1.0.0',
    assetFiles: [
      {
        byteLength: 1,
        path: 'profiles/avatar.webp',
        sha256: 'b'.repeat(64),
      },
    ],
    assetSourceDirectory: '/var/lib/planner/icon-assets',
    assetSourcePresent: true,
    backupId: 'planner-infra-2026-07-29T01-02-03-456Z',
    completedAt: '2026-07-29T01:03:00.000Z',
    dumpByteLength: 20,
    dumpSha256: 'c'.repeat(64),
    host: 'planner.test',
    pgDumpVersion: 'pg_dump (PostgreSQL) 18.0',
    startedAt: '2026-07-29T01:02:03.456Z',
  })

  assert.throws(
    () =>
      parseInfrastructureBackupManifest({
        ...validManifest,
        assets: {
          ...validManifest.assets,
          files: [
            {
              ...validManifest.assets.files[0],
              path: '../secret',
            },
          ],
        },
      }),
    /safe relative path/,
  )
  assert.throws(
    () =>
      parseInfrastructureBackupManifest({
        ...validManifest,
        postgres: {
          ...validManifest.postgres,
          dumpSha256: 'invalid',
        },
      }),
    /SHA-256/,
  )
  assert.throws(
    () =>
      parseInfrastructureBackupManifest({
        ...validManifest,
        assets: {
          ...validManifest.assets,
          totalBytes: 99,
        },
      }),
    /totals do not match/,
  )
})

test('finds the latest backup and prunes only expired safe backup directories', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'planner-backup-prune-'))
  const oldId = 'planner-infra-2026-06-01T01-02-03-456Z'
  const currentId = 'planner-infra-2026-07-28T01-02-03-456Z'
  const unrelatedDirectory = path.join(root, 'do-not-delete')
  const incompleteDirectory = path.join(
    root,
    '.incomplete-planner-infra-2026-06-01T01-02-03-456Z',
  )

  try {
    await createMinimalBackupSet(root, oldId, '2026-06-01T01:03:00.000Z')
    await createMinimalBackupSet(root, currentId, '2026-07-28T01:03:00.000Z')
    await mkdir(unrelatedDirectory)
    await mkdir(incompleteDirectory)
    await utimes(
      incompleteDirectory,
      new Date('2026-06-01T01:03:00.000Z'),
      new Date('2026-06-01T01:03:00.000Z'),
    )

    const latest = await findLatestInfrastructureBackupSet(root)

    assert.equal(latest.manifest.backupId, currentId)

    const removed = await pruneLocalInfrastructureBackups(root, {
      keepDays: 14,
      now: new Date('2026-07-29T00:00:00.000Z'),
    })

    assert.deepEqual(removed, [
      '.incomplete-planner-infra-2026-06-01T01-02-03-456Z',
      oldId,
    ])
    assert.equal(
      await readFile(path.join(root, currentId, 'postgres.dump'), 'utf8'),
      'dump',
    )
    await access(unrelatedDirectory)
  } finally {
    await rm(root, { force: true, recursive: true })
  }
})

test('prunes only old deploy-time database backups and their sidecars', async () => {
  const root = await mkdtemp(
    path.join(tmpdir(), 'planner-deploy-backup-prune-'),
  )
  const backupFiles = [
    'planner-2026-07-27T01-02-03-456Z.dump',
    'planner-2026-07-28T01-02-03-456Z.dump',
    'planner-2026-07-29T01-02-03-456Z.dump',
  ]

  try {
    for (const fileName of backupFiles) {
      await writeFile(path.join(root, fileName), 'dump')
      await writeFile(path.join(root, `${fileName}.manifest.json`), '{}')
      await writeFile(path.join(root, `${fileName}.sha256`), 'digest')
    }

    await writeFile(path.join(root, 'unrelated.dump'), 'keep')

    const removed = await pruneDeployDatabaseBackups(root, 2)

    assert.deepEqual(removed, [backupFiles[0]])
    await assert.rejects(
      () => access(path.join(root, backupFiles[0])),
      /ENOENT/,
    )
    await access(path.join(root, backupFiles[1]))
    await access(path.join(root, backupFiles[2]))
    await access(path.join(root, 'unrelated.dump'))
  } finally {
    await rm(root, { force: true, recursive: true })
  }
})

test('parses positive retention values', () => {
  assert.equal(readPositiveInteger(undefined, 'KEEP', 14), 14)
  assert.equal(readPositiveInteger('30', 'KEEP', 14), 30)
  assert.throws(() => readPositiveInteger('0', 'KEEP', 14), /positive integer/)
  assert.throws(
    () => readPositiveInteger('1.5', 'KEEP', 14),
    /positive integer/,
  )
})

async function createMinimalBackupSet(root, backupId, completedAt) {
  const backupSetDirectory = path.join(root, backupId)

  await mkdir(path.join(backupSetDirectory, 'assets'), { recursive: true })
  const dumpPath = path.join(backupSetDirectory, 'postgres.dump')

  await writeFile(dumpPath, 'dump')
  await writeJsonAtomic(
    path.join(backupSetDirectory, 'manifest.json'),
    createInfrastructureBackupManifest({
      appCommit: 'a'.repeat(40),
      appVersion: '1.0.0',
      assetFiles: [],
      assetSourceDirectory: '/var/lib/planner/icon-assets',
      assetSourcePresent: true,
      backupId,
      completedAt,
      dumpByteLength: 4,
      dumpSha256: await hashFile(dumpPath),
      host: 'planner.test',
      pgDumpVersion: 'pg_dump (PostgreSQL) 18.0',
      startedAt: completedAt,
    }),
  )
}
