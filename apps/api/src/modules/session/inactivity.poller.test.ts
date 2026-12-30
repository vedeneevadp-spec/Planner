import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { InactivityEmail } from './inactivity.poller.js'
import { InactivityPoller } from './inactivity.poller.js'
import { createAuthenticatedSessionContext } from './session.repository.contract.js'
import { MemorySessionRepository } from './session.repository.memory.js'

async function fixture() {
  let now = Date.parse('2025-09-30T12:00Z')
  const repository = new MemorySessionRepository(() => now)
  const owner = await repository.resolve({
    actorUserId: undefined,
    auth: null,
    workspaceId: undefined,
  })
  const reader = (await repository.listAdminUsers(owner))[1]!
  const state = async () =>
    (await repository.listAdminUsers(owner)).find(
      (user) => user.id === reader.id,
    )?.inactivity
  const emails: InactivityEmail[] = []
  const errors: string[] = []
  let fail = false
  const poller = new InactivityPoller(
    repository,
    {
      sendInactivityEmail(input) {
        if (fail) return Promise.reject(new Error(input.email))
        emails.push(input)
        return Promise.resolve()
      },
    },
    { error: (message) => errors.push(message) },
  )
  return {
    reader,
    repository,
    owner,
    emails,
    errors,
    poller,
    state,
    visit: () =>
      repository.resolve(
        createAuthenticatedSessionContext({
          userId: reader.id,
          email: reader.email,
        }),
      ),
    run: async (date: string, reject = false) => {
      now = Date.parse(date + 'T12:00Z')
      fail = reject
      await Promise.all([poller.runOnce(), poller.runOnce()])
    },
  }
}

void test('первый фильтр открывается после двух полных месяцев без ранней отправки', async () => {
  const { reader, owner, repository, run, visit, emails } = await fixture()
  const member = async () =>
    (await repository.listAdminUsers(owner)).find(
      (user) => user.id === reader.id,
    )
  await run('2025-11-30')
  assert.equal((await member())?.firstNoticePreview, false)
  await run('2025-12-01')
  assert.equal((await member())?.firstNoticePreview, true)
  assert.equal((await member())?.inactivity, null)
  await run('2025-12-30')
  assert.equal((await member())?.firstNoticePreview, true)
  assert.equal(emails.length, 0)
  await visit()
  assert.equal((await member())?.firstNoticePreview, false)
})

void test('legacy accounts get a full calendar month, two distinct notices and only a manual flag', async () => {
  const { run, state, emails, reader, repository, owner } = await fixture()
  await run('2025-12-30')
  assert.equal(emails.length, 0)
  await run('2026-01-31')
  assert.deepEqual(emails, [
    { email: reader.email, reminder: false, keepThrough: '2026-02-28' },
  ])
  const first = await state()
  assert.equal(first?.stage, 'waiting')
  assert.ok(first.cycleId)
  assert.throws(
    () => repository.deleteUserAccount(owner, null, reader.id, first.cycleId!),
    { code: 'inactivity_changed' },
  )
  await run('2026-02-20')
  assert.equal(emails.length, 1)
  await run('2026-02-21')
  assert.deepEqual(emails[1], {
    email: reader.email,
    reminder: true,
    keepThrough: '2026-02-28',
  })
  await run('2026-02-28')
  assert.equal((await state())?.stage, 'reminded')
  await run('2026-03-01')
  assert.equal((await state())?.stage, 'ready')
  await run('2026-09-15')
  assert.equal((await state())?.stage, 'ready')
  assert.equal(emails.length, 2)
  await repository.deleteUserAccount(owner, null, reader.id, first.cycleId)
  assert.equal(await state(), undefined)
})

void test('manual deletion after the first email prevents the reminder and retries', async () => {
  const { run, state, emails, reader, repository, owner } = await fixture()
  await run('2026-01-31')
  assert.equal((await state())?.stage, 'waiting')
  await repository.deleteUserAccount(owner, null, reader.id)
  await run('2026-02-21')
  await run('2026-07-01')
  assert.equal(await state(), undefined)
  assert.deepEqual(emails, [
    { email: reader.email, reminder: false, keepThrough: '2026-02-28' },
  ])
})

void test('manual deletion clears a failed attempt before the next retry', async () => {
  const { run, state, emails, reader, repository, owner } = await fixture()
  await run('2026-01-01', true)
  assert.equal((await state())?.deliveryFailed, true)
  await repository.deleteUserAccount(owner, null, reader.id)
  await run('2026-01-03')
  assert.equal(emails.length, 0)
  assert.equal(await state(), undefined)
})

void test('deletion between claiming the reminder and starting SMTP prevents delivery', async () => {
  const { run, emails, reader, repository, owner } = await fixture()
  await run('2026-01-31')
  // The memory repository reserves the attempt synchronously. Delete before
  // the poller resumes from awaiting the claim.
  const reminder = run('2026-02-21')
  await repository.deleteUserAccount(owner, null, reader.id)
  await reminder
  assert.equal(emails.length, 1)
  assert.equal(emails[0]?.reminder, false)
})

void test('the owner can delete a reminded account before the deadline', async () => {
  const { run, state, reader, repository, owner } = await fixture()
  await run('2026-01-31')
  await run('2026-02-21')
  assert.equal((await state())?.stage, 'reminded')
  await repository.deleteUserAccount(owner, null, reader.id)
  assert.equal(await state(), undefined)
})

void test('rejected SMTP does not count and a late reminder extends the deadline', async () => {
  const { run, errors, state, emails, reader } = await fixture()
  await run('2026-01-01', true)
  assert.equal((await state())?.deliveryFailed, true)
  assert.equal((await state())?.firstSentOn, null)
  await run('2026-01-01')
  assert.equal(emails.length, 0)
  await run('2026-01-09')
  assert.equal((await state())?.keepThrough, '2026-02-09')
  await run('2026-02-14', true)
  assert.equal((await state())?.stage, 'waiting')
  assert.equal((await state())?.reminderSentOn, null)
  await run('2026-02-16')
  assert.equal((await state())?.keepThrough, '2026-02-23')
  assert.equal(emails[1]?.keepThrough, '2026-02-23')
  await run('2026-02-23')
  assert.equal((await state())?.stage, 'reminded')
  await run('2026-02-24')
  assert.equal((await state())?.stage, 'ready')
  assert.equal(errors.length, 2)
  assert.ok(!errors.join('').includes(reader.email))
})

void test('manual exception lasts until new activity, a return clears even a ready flag', async () => {
  const { run, state, emails, reader, repository, owner, visit } =
    await fixture()
  await run('2026-01-15')
  await repository.cancelInactivity(owner, null, reader.id)
  await run('2026-07-11')
  assert.equal((await state())?.stage, 'cancelled')
  assert.equal(emails.length, 1)
  await visit()
  assert.equal(await state(), null)
  await run('2026-10-12')
  await run('2026-11-05')
  await run('2026-11-13')
  const ready = await state()
  assert.equal(ready?.stage, 'ready')
  assert.ok(ready.cycleId)
  await visit()
  assert.equal(await state(), null)
  assert.throws(
    () => repository.deleteUserAccount(owner, null, reader.id, ready.cycleId!),
    { code: 'inactivity_changed' },
  )
  await run('2027-02-14')
  await visit()
  await run('2027-03-12')
  assert.equal(await state(), null)
  assert.equal(emails.length, 4)
})

void test('a lone shared workspace owner gets both notices while the global owner gets none', async () => {
  const { visit, run, repository, emails, state } = await fixture()
  const reader = await visit()
  await repository.createSharedWorkspace(reader, { name: 'Дом' })
  await run('2025-12-30')
  assert.equal(emails.length, 0)
  await run('2025-12-31')
  assert.equal((await state())?.stage, 'waiting')
  await run('2026-01-23')
  assert.equal(emails.length, 1)
  await run('2026-01-24')
  assert.equal((await state())?.stage, 'reminded')
  await run('2026-02-01')
  assert.equal((await state())?.stage, 'ready')
  assert.deepEqual(emails, [
    { email: reader.actor.email, reminder: false, keepThrough: '2026-01-31' },
    { email: reader.actor.email, reminder: true, keepThrough: '2026-01-31' },
  ])
})
