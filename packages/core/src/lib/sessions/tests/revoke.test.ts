/**
 * `SessionRevoker` against PostgreSQL: ending one session for sign-out, and
 * the guard that keeps `endAllSessions` inside its caller's transaction.
 */
import assert from 'node:assert/strict'

import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest'

import { adminSessions, adminUsers, userSessions, users } from '@/database/schema/index.js'
import { CoreError, ErrorCodes } from '@/lib/errors.js'
import { setupTestHarness, type TestHarness } from '@/test-support/pg.js'
import {
  adminSessionRow,
  createSessionKit,
  eventsNamed,
  type SessionKit,
  seedAdmin,
  seedUser,
  userSessionRow,
} from '@/test-support/sessions.js'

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

const issueUser = async () => {
  const account = await seedUser(h)
  const issued = await kit.user.issuer.issue({
    accountId: account.id,
    observedVersion: account.session_version,
    origin: 'password',
    rememberMe: true,
  })
  return { account, issued }
}

describe('endSession (learner)', () => {
  it('ends a live session named by its refresh token', async () => {
    const { issued } = await issueUser()

    assert.deepEqual(await kit.user.revoker.endSession(issued.tokens.refresh.token), {
      ended: true,
    })

    const row = await userSessionRow(h, issued.sessionId)
    assert.ok(row?.ended_at)
    assert.equal(row?.end_reason, 'sign_out')
    assert.equal((await kit.user.verifier.checkAccess(issued.tokens.access.token)).status, 'ended')
  })

  it('ends a live session named by its access token', async () => {
    const { issued } = await issueUser()

    assert.deepEqual(await kit.user.revoker.endSession(issued.tokens.access.token), {
      ended: true,
    })
    assert.equal((await userSessionRow(h, issued.sessionId))?.end_reason, 'sign_out')
  })

  it('ignores the expiry of the token it is given', async () => {
    const { account, issued } = await issueUser()
    const { token } = await kit.jwt.signer.sign(
      {
        typ: 'refresh',
        dom: 'user',
        sid: issued.sessionId,
        gen: 1,
        user_id: account.id,
        origin: 'password',
      },
      'refresh',
      { notAfterMs: Date.now() - 1000 }
    )

    assert.deepEqual(await kit.user.revoker.endSession(token), { ended: true })
  })

  it('reports a session that has already ended as { ended: false }, without a write', async () => {
    const { issued } = await issueUser()
    await kit.user.revoker.endSession(issued.tokens.refresh.token)
    const before = await userSessionRow(h, issued.sessionId)

    assert.deepEqual(await kit.user.revoker.endSession(issued.tokens.refresh.token), {
      ended: false,
    })
    assert.deepEqual(await userSessionRow(h, issued.sessionId), before)
  })

  it('reports a session that is no longer live as { ended: false }, without a write', async () => {
    const { account, issued } = await issueUser()
    await h.db.update(users).set({ session_version: 2 }).where(eq(users.id, account.id))
    const before = await userSessionRow(h, issued.sessionId)

    assert.deepEqual(await kit.user.revoker.endSession(issued.tokens.refresh.token), {
      ended: false,
    })
    assert.deepEqual(await userSessionRow(h, issued.sessionId), before)
  })

  it('reports a token with a bad signature as { ended: false }, without a write', async () => {
    const { issued } = await issueUser()
    const [header, payload] = issued.tokens.refresh.token.split('.')
    const before = await userSessionRow(h, issued.sessionId)

    assert.deepEqual(await kit.user.revoker.endSession(`${header}.${payload}.AAAA`), {
      ended: false,
    })
    assert.deepEqual(await userSessionRow(h, issued.sessionId), before)
    assert.equal(before?.ended_at, null)
  })

  it('does not end a learner session with an admin token, or one naming another account', async () => {
    const { issued } = await issueUser()
    const other = await seedUser(h)
    const { token: forged } = await kit.jwt.signer.sign(
      {
        typ: 'refresh',
        dom: 'user',
        sid: issued.sessionId,
        gen: 1,
        user_id: other.id,
        origin: 'password',
      },
      'refresh'
    )
    const admin = await seedAdmin(h)
    const adminIssued = await kit.admin.issuer.issue({
      accountId: admin.id,
      observedVersion: admin.session_version,
      origin: 'password',
      rememberMe: false,
    })

    assert.deepEqual(await kit.user.revoker.endSession(forged), { ended: false })
    assert.deepEqual(await kit.user.revoker.endSession(adminIssued.tokens.refresh.token), {
      ended: false,
    })
    assert.equal((await userSessionRow(h, issued.sessionId))?.ended_at, null)
  })
})

describe('endSession (admin)', () => {
  it('ends a live admin session and refuses a learner token', async () => {
    const admin = await seedAdmin(h)
    const issued = await kit.admin.issuer.issue({
      accountId: admin.id,
      observedVersion: admin.session_version,
      origin: 'password',
      rememberMe: false,
    })
    const { issued: learner } = await issueUser()

    assert.deepEqual(await kit.admin.revoker.endSession(learner.tokens.refresh.token), {
      ended: false,
    })
    assert.deepEqual(await kit.admin.revoker.endSession(issued.tokens.refresh.token), {
      ended: true,
    })
    assert.equal((await adminSessionRow(h, issued.sessionId))?.end_reason, 'sign_out')
  })
})

describe('endAllSessions', () => {
  it('refuses to run outside a transaction', async () => {
    const { account, issued } = await issueUser()

    await assert.rejects(kit.user.revoker.endAllSessions(account.id), (error: unknown) => {
      assert.ok(error instanceof CoreError)
      assert.equal(error.code, ErrorCodes.ASSERTION)
      return true
    })
    assert.equal((await userSessionRow(h, issued.sessionId))?.ended_at, null)
    const [row] = await h.db.select().from(users).where(eq(users.id, account.id))
    assert.equal(row?.session_version, 1)
  })

  it('increments the version and ends every live session, inside a transaction', async () => {
    const { account, issued } = await issueUser()
    const second = await kit.user.issuer.issue({
      accountId: account.id,
      observedVersion: account.session_version,
      origin: 'lti',
      rememberMe: false,
      lti: undefined,
    })
    const other = await issueUser()

    const result = await h.tx.withTransaction(async () => {
      await kit.user.store.lockAccount(account.id)
      return kit.user.revoker.endAllSessions(account.id)
    })

    assert.deepEqual(result, { session_version: 2, ended: 2 })
    for (const sid of [issued.sessionId, second.sessionId]) {
      const row = await userSessionRow(h, sid)
      assert.equal(row?.end_reason, 'account_revoked')
    }
    assert.equal((await userSessionRow(h, other.issued.sessionId))?.ended_at, null)
  })

  it('ends only live sessions: expired and prior-version rows keep their state', async () => {
    const { account, issued: live } = await issueUser()
    const expired = await kit.user.issuer.issue({
      accountId: account.id,
      observedVersion: 1,
      origin: 'lti',
      rememberMe: false,
    })
    const prior = await kit.user.issuer.issue({
      accountId: account.id,
      observedVersion: 1,
      origin: 'password',
      rememberMe: false,
    })
    await h.db
      .update(userSessions)
      .set({ expires_at: new Date(Date.now() - 1000) })
      .where(eq(userSessions.id, expired.sessionId))
    // A row left from before an earlier revocation that did not end it.
    await h.db
      .update(userSessions)
      .set({ session_version: 0 })
      .where(eq(userSessions.id, prior.sessionId))
    const expiredBefore = await userSessionRow(h, expired.sessionId)
    const priorBefore = await userSessionRow(h, prior.sessionId)

    const result = await h.tx.withTransaction(async () => {
      await kit.user.store.lockAccount(account.id)
      return kit.user.revoker.endAllSessions(account.id)
    })

    assert.deepEqual(result, { session_version: 2, ended: 1 })
    assert.equal((await userSessionRow(h, live.sessionId))?.end_reason, 'account_revoked')
    assert.deepEqual(await userSessionRow(h, expired.sessionId), expiredBefore)
    assert.deepEqual(await userSessionRow(h, prior.sessionId), priorBefore)
  })

  it('on a disabled account, increments the version and ends nothing', async () => {
    const { account, issued } = await issueUser()
    await h.db.update(users).set({ is_enabled: false }).where(eq(users.id, account.id))
    const before = await userSessionRow(h, issued.sessionId)

    const result = await h.tx.withTransaction(async () => {
      await kit.user.store.lockAccount(account.id)
      return kit.user.revoker.endAllSessions(account.id)
    })

    assert.deepEqual(result, { session_version: 2, ended: 0 })
    assert.deepEqual(await userSessionRow(h, issued.sessionId), before)
  })

  it('ends a session when called before the caller disables the account (pre-change liveness)', async () => {
    const { account, issued } = await issueUser()

    await h.tx.withTransaction(async () => {
      await kit.user.store.lockAccount(account.id)
      await kit.user.revoker.endAllSessions(account.id)
      // Through the transaction's connection: h.db would wait on our own lock.
      await h.dbManager
        .get()
        .update(users)
        .set({ is_enabled: false })
        .where(eq(users.id, account.id))
    })

    assert.equal((await userSessionRow(h, issued.sessionId))?.end_reason, 'account_revoked')
  })

  it('leaves the reason of a session that had already ended', async () => {
    const { account, issued } = await issueUser()
    await kit.user.revoker.endSession(issued.tokens.refresh.token)

    await h.tx.withTransaction(async () => {
      await kit.user.store.lockAccount(account.id)
      await kit.user.revoker.endAllSessions(account.id)
    })

    assert.equal((await userSessionRow(h, issued.sessionId))?.end_reason, 'sign_out')
  })

  it('works the same for admins', async () => {
    const admin = await seedAdmin(h)
    const issued = await kit.admin.issuer.issue({
      accountId: admin.id,
      observedVersion: admin.session_version,
      origin: 'password',
      rememberMe: false,
    })

    await h.tx.withTransaction(async () => {
      await kit.admin.store.lockAccount(admin.id)
      await kit.admin.revoker.endAllSessions(admin.id)
    })

    assert.equal((await adminSessionRow(h, issued.sessionId))?.end_reason, 'account_revoked')
    const [row] = await h.db.select().from(adminUsers).where(eq(adminUsers.id, admin.id))
    assert.equal(row?.session_version, 2)
  })

  it('for admins, ends only live sessions', async () => {
    const admin = await seedAdmin(h)
    const issue = () =>
      kit.admin.issuer.issue({
        accountId: admin.id,
        observedVersion: 1,
        origin: 'password',
        rememberMe: false,
      })
    const live = await issue()
    const expired = await issue()
    const prior = await issue()
    await h.db
      .update(adminSessions)
      .set({ expires_at: new Date(Date.now() - 1000) })
      .where(eq(adminSessions.id, expired.sessionId))
    await h.db
      .update(adminSessions)
      .set({ session_version: 0 })
      .where(eq(adminSessions.id, prior.sessionId))
    const expiredBefore = await adminSessionRow(h, expired.sessionId)
    const priorBefore = await adminSessionRow(h, prior.sessionId)

    const result = await h.tx.withTransaction(async () => {
      await kit.admin.store.lockAccount(admin.id)
      return kit.admin.revoker.endAllSessions(admin.id)
    })

    assert.deepEqual(result, { session_version: 2, ended: 1 })
    assert.equal((await adminSessionRow(h, live.sessionId))?.end_reason, 'account_revoked')
    assert.deepEqual(await adminSessionRow(h, expired.sessionId), expiredBefore)
    assert.deepEqual(await adminSessionRow(h, prior.sessionId), priorBefore)
  })

  it('rolls back with its caller', async () => {
    const { account, issued } = await issueUser()

    await assert.rejects(
      h.tx.withTransaction(async () => {
        await kit.user.store.lockAccount(account.id)
        await kit.user.revoker.endAllSessions(account.id)
        throw new Error('caller failed after revoking')
      }),
      /caller failed/
    )

    assert.equal((await userSessionRow(h, issued.sessionId))?.ended_at, null)
    const [row] = await h.db.select().from(users).where(eq(users.id, account.id))
    assert.equal(row?.session_version, 1)
    const live = await h.db.select().from(userSessions).where(eq(userSessions.user_id, account.id))
    assert.equal(live.length, 1)
    assert.deepEqual(eventsNamed(kit, 'session_all_ended'), [], 'a rollback logs no event')
  })

  it('logs session_all_ended only once its caller commits', async () => {
    const { account } = await issueUser()
    let duringTransaction = -1

    await h.tx.withTransaction(async () => {
      await kit.user.store.lockAccount(account.id)
      await kit.user.revoker.endAllSessions(account.id)
      duringTransaction = eventsNamed(kit, 'session_all_ended').length
    })

    assert.equal(duringTransaction, 0, 'nothing is logged before the commit')
    const logged = eventsNamed(kit, 'session_all_ended')
    assert.equal(logged.length, 1)
    assert.equal(logged[0]?.account_id, account.id)
    assert.equal(logged[0]?.domain, 'user')
    assert.equal(logged[0]?.reason, 'account_revoked')
    assert.equal(logged[0]?.sessions_ended, 1)
  })

  it('logs nothing when an enclosing transaction rolls back after a savepoint commits', async () => {
    const { account } = await issueUser()

    await assert.rejects(
      h.tx.withTransaction(async () => {
        await h.tx.withTransaction(async () => {
          await kit.user.store.lockAccount(account.id)
          await kit.user.revoker.endAllSessions(account.id)
        })
        throw new Error('outer caller failed')
      }),
      /outer caller failed/
    )

    assert.deepEqual(eventsNamed(kit, 'session_all_ended'), [])
    const [row] = await h.db.select().from(users).where(eq(users.id, account.id))
    assert.equal(row?.session_version, 1)
  })
})
