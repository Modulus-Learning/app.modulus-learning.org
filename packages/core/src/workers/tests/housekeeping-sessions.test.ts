/**
 * Session cleanup against PostgreSQL. A session row is pruned only once it
 * has been unusable for longer than the retention: ended before the cutoff,
 * or never ended but past its absolute or refresh expiry before it. Live rows,
 * recently ended rows, and rows that lapsed within the retention all survive.
 */
import assert from 'node:assert/strict'

import { eq } from 'drizzle-orm'
import { v7 as uuidv7 } from 'uuid'
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest'

import { adminSessions, userSessions } from '@/database/schema/index.js'
import { setupTestHarness, type TestHarness } from '@/test-support/pg.js'
import { createSessionKit, type SessionKit, seedAdmin, seedUser } from '@/test-support/sessions.js'
import { type HousekeepingMutations, startHousekeepingWorker } from '../housekeeping.js'

let h: TestHarness
let kit: SessionKit

beforeAll(async () => {
  h = await setupTestHarness()
  kit = await createSessionKit(h)
})

afterAll(async () => {
  await h.teardown()
})

beforeEach(async () => {
  await h.truncateAll()
  kit.events.length = 0
})

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const RETENTION = 7 * DAY

type Timing = { ended_at?: Date; expires_at: Date; refresh_expires_at: Date }

/**
 * The row set, relative to a cutoff. `prune` says whether a row is unusable
 * for longer than the retention, so the pass should delete it.
 */
const cases = (cutoff: number): Array<{ name: string; prune: boolean; timing: Timing }> => {
  const at = (offset: number) => new Date(cutoff + offset)
  const future = at(RETENTION + 30 * DAY)
  return [
    { name: 'live', prune: false, timing: { expires_at: future, refresh_expires_at: future } },
    {
      name: 'ended before the cutoff',
      prune: true,
      timing: { ended_at: at(-HOUR), expires_at: future, refresh_expires_at: future },
    },
    {
      name: 'ended exactly at the cutoff',
      prune: false,
      timing: { ended_at: at(0), expires_at: future, refresh_expires_at: future },
    },
    {
      name: 'ended after the cutoff (within the retention)',
      prune: false,
      timing: { ended_at: at(HOUR), expires_at: future, refresh_expires_at: future },
    },
    {
      name: 'ended recently, though both expiries passed long ago',
      prune: false,
      timing: {
        ended_at: at(RETENTION - HOUR),
        expires_at: at(-DAY),
        refresh_expires_at: at(-DAY),
      },
    },
    {
      name: 'never ended, absolute expiry before the cutoff',
      prune: true,
      timing: { expires_at: at(-HOUR), refresh_expires_at: at(-2 * HOUR) },
    },
    {
      name: 'never ended, refresh expiry before the cutoff, absolute expiry still ahead',
      prune: true,
      timing: { expires_at: future, refresh_expires_at: at(-HOUR) },
    },
    {
      name: 'never ended, refresh expiry within the retention',
      prune: false,
      timing: { expires_at: future, refresh_expires_at: at(HOUR) },
    },
    {
      name: 'never ended, absolute expiry within the retention',
      prune: false,
      timing: { expires_at: at(HOUR), refresh_expires_at: at(HOUR) },
    },
    {
      name: 'never ended, refresh expiry exactly at the cutoff',
      prune: false,
      timing: { expires_at: future, refresh_expires_at: at(0) },
    },
  ]
}

const sessionValues = (timing: Timing) => ({
  id: uuidv7(),
  origin: 'password' as const,
  remember_me: true,
  session_version: 1,
  created_at: new Date(timing.expires_at.getTime() - 60 * DAY),
  expires_at: timing.expires_at,
  refresh_expires_at: timing.refresh_expires_at,
  ended_at: timing.ended_at ?? null,
  end_reason: timing.ended_at == null ? null : ('sign_out' as const),
})

/** Seed the case rows for a learner and an admin. Returns the ids by case name. */
const seedCases = async (cutoff: number) => {
  const learner = await seedUser(h)
  const admin = await seedAdmin(h)
  const ids: Array<{ name: string; prune: boolean; userId: string; adminId: string }> = []
  for (const { name, prune, timing } of cases(cutoff)) {
    const user = sessionValues(timing)
    const adm = sessionValues(timing)
    await h.db.insert(userSessions).values({ ...user, user_id: learner.id })
    await h.db.insert(adminSessions).values({ ...adm, admin_user_id: admin.id })
    ids.push({ name, prune, userId: user.id, adminId: adm.id })
  }
  return ids
}

const userSessionExists = async (id: string) =>
  (await h.db.select().from(userSessions).where(eq(userSessions.id, id))).length === 1

const adminSessionExists = async (id: string) =>
  (await h.db.select().from(adminSessions).where(eq(adminSessions.id, id))).length === 1

const expectedPruned = (ids: Array<{ prune: boolean }>) => ids.filter((c) => c.prune).length

describe('pruneSessions', () => {
  it('deletes only the rows unusable since before the cutoff (learner)', async () => {
    const cutoff = Date.now() - RETENTION
    const ids = await seedCases(cutoff)

    const pruned = await kit.user.store.pruneSessions(new Date(cutoff))

    assert.equal(pruned, expectedPruned(ids))
    for (const { name, prune, userId } of ids) {
      assert.equal(await userSessionExists(userId), !prune, name)
    }
  })

  it('deletes only the rows unusable since before the cutoff (admin)', async () => {
    const cutoff = Date.now() - RETENTION
    const ids = await seedCases(cutoff)

    const pruned = await kit.admin.store.pruneSessions(new Date(cutoff))

    assert.equal(pruned, expectedPruned(ids))
    for (const { name, prune, adminId } of ids) {
      assert.equal(await adminSessionExists(adminId), !prune, name)
    }
  })

  it('leaves the other table alone', async () => {
    const cutoff = Date.now() - RETENTION
    const ids = await seedCases(cutoff)

    await kit.user.store.pruneSessions(new Date(cutoff))

    for (const { adminId } of ids) {
      assert.equal(await adminSessionExists(adminId), true)
    }
  })

  it('deletes nothing when every row is usable or recently unusable', async () => {
    const account = await seedUser(h)
    const issued = await kit.user.issuer.issue({
      accountId: account.id,
      observedVersion: account.session_version,
      origin: 'password',
      rememberMe: true,
    })
    await kit.user.revoker.endSession(issued.tokens.refresh.token)

    assert.equal(await kit.user.store.pruneSessions(new Date(Date.now() - RETENTION)), 0)
    assert.equal(await userSessionExists(issued.sessionId), true)
  })
})

describe('the housekeeping pass', () => {
  /** Mutations for the other tables, which this test doesn't exercise. */
  const otherTables = {
    agentAuth: { pruneExpiredAuthCodes: async () => 0 },
    lti: { pruneExpiredNonces: async () => 0, pruneExpiredDeepLinks: async () => 0 },
    registration: { pruneRegistrations: async () => 0 },
    account: { pruneEmailChangeRequests: async () => 0 },
  }

  const passComplete = () =>
    kit.events.find((entry) => entry.msg === 'housekeeping: pass complete') as
      | { pruned: Record<string, number> }
      | undefined

  const waitForPass = async () => {
    const deadline = Date.now() + 10_000
    while (passComplete() == null) {
      if (Date.now() > deadline) throw new Error('housekeeping pass did not complete')
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    return passComplete() as { pruned: Record<string, number> }
  }

  it('prunes both session tables with cutoff = now - retention', async () => {
    // The rows are placed relative to the cutoff the pass will compute. A
    // margin of an hour either side of it absorbs the time the pass takes.
    const ids = await seedCases(Date.now() - RETENTION)
    const boundary = new Set([
      'ended exactly at the cutoff',
      'never ended, refresh expiry exactly at the cutoff',
    ])

    const stop = startHousekeepingWorker({
      logger: kit.logger,
      intervalMs: HOUR,
      sessionRetentionMs: RETENTION,
      mutations: {
        ...otherTables,
        userSessions: kit.user.store,
        adminSessions: kit.admin.store,
      } as unknown as HousekeepingMutations,
    })
    try {
      const pass = await waitForPass()

      // The exact-cutoff rows sit a few milliseconds before the pass's own
      // cutoff, so the pass prunes them; the store test covers the boundary.
      const pruned = ids.filter((c) => c.prune || boundary.has(c.name)).length
      assert.equal(pass.pruned.user_sessions, pruned)
      assert.equal(pass.pruned.admin_sessions, pruned)
      for (const { name, prune, userId, adminId } of ids) {
        if (boundary.has(name)) continue
        assert.equal(await userSessionExists(userId), !prune, `learner: ${name}`)
        assert.equal(await adminSessionExists(adminId), !prune, `admin: ${name}`)
      }
    } finally {
      await stop()
    }
  })

  it('a failed session prune is logged and does not stop the rest of the pass', async () => {
    const stop = startHousekeepingWorker({
      logger: kit.logger,
      intervalMs: HOUR,
      sessionRetentionMs: RETENTION,
      mutations: {
        ...otherTables,
        userSessions: {
          pruneSessions: async () => {
            throw new Error('prune failed')
          },
        },
        adminSessions: kit.admin.store,
      } as unknown as HousekeepingMutations,
    })
    try {
      const pass = await waitForPass()

      assert.equal('user_sessions' in pass.pruned, false)
      assert.equal(pass.pruned.admin_sessions, 0)
      assert.ok(
        kit.events.some(
          (entry) => entry.msg === 'housekeeping: prune failed' && entry.table === 'user_sessions'
        )
      )
    } finally {
      await stop()
    }
  })
})
