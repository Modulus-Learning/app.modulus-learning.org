/**
 * `SessionRefresher.refresh` against PostgreSQL: every Refresh case of the
 * revocable-sessions spec. Every case that involves grace sets the window
 * explicitly. Concurrency uses lock barriers and promise barriers, not timing.
 */
import assert from 'node:assert/strict'

import { eq } from 'drizzle-orm'
import { decodeJwt } from 'jose'
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest'

import { adminSessions, userSessions } from '@/database/schema/index.js'
import { type RefreshOutcome, sessionRefusedError } from '@/lib/sessions/refresher.js'
import { deferred } from '@/test-support/async.js'
import { holdLock, waitForLockWaiters } from '@/test-support/locks.js'
import { setupTestHarness, type TestHarness } from '@/test-support/pg.js'
import {
  adminSessionRow,
  createRecordingSessionKit,
  createSessionKit,
  type SessionKit,
  seedAdmin,
  seedUser,
  userSessionRow,
} from '@/test-support/sessions.js'
import type { JWTSigner } from '@/lib/jwt/services.js'
import type { SessionOrigin } from '@/lib/sessions/types.js'

const GRACE_SECONDS = 30

let h: TestHarness
let kit: SessionKit

beforeAll(async () => {
  h = await setupTestHarness()
  kit = await createSessionKit(h, { graceSeconds: GRACE_SECONDS })
})

afterAll(async () => {
  await h.teardown()
})

beforeEach(async () => {
  await h.truncateAll()
})

const issueUser = async (k: SessionKit = kit, origin: SessionOrigin = 'password') => {
  const account = await seedUser(h, { lti_iss: 'https://canvas.test', lti_sub: 'sub-1' })
  const issued = await k.user.issuer.issue({
    accountId: account.id,
    observedVersion: account.session_version,
    origin,
    rememberMe: true,
  })
  return { account, issued, token: issued.tokens.refresh.token }
}

const issueAdmin = async (k: SessionKit = kit) => {
  const account = await seedAdmin(h)
  const issued = await k.admin.issuer.issue({
    accountId: account.id,
    observedVersion: account.session_version,
    origin: 'password',
    rememberMe: false,
  })
  return { account, issued, token: issued.tokens.refresh.token }
}

/** The refresh token of an issued outcome; fails the test otherwise. */
const issuedToken = <T>(outcome: RefreshOutcome<T>): string => {
  assert.equal(outcome.status, 'issued', JSON.stringify(outcome))
  return outcome.status === 'issued' ? outcome.tokens.refresh.token : ''
}

const gen = (token: string) => decodeJwt(token).gen

/** Move the last rotation back in time, past or within the grace window. */
const rotatedAgo = async (sid: string, ms: number) => {
  await h.db
    .update(userSessions)
    .set({ rotated_at: new Date(Date.now() - ms) })
    .where(eq(userSessions.id, sid))
}

describe('refresh: rotation', () => {
  it('advances L and returns a pair at L + 1, carrying the session', async () => {
    const { issued, token } = await issueUser()

    const outcome = await kit.user.refresher.refresh(token)

    const next = issuedToken(outcome)
    assert.equal(gen(next), 2)
    assert.equal(outcome.status === 'issued' && outcome.session.sid, issued.sessionId)
    assert.equal(outcome.status === 'issued' && outcome.tokens.remember_me, true)
    assert.equal(
      decodeJwt(outcome.status === 'issued' ? outcome.tokens.access.token : '').sid,
      issued.sessionId
    )
    const row = await userSessionRow(h, issued.sessionId)
    assert.equal(row?.generation, 2)
    assert.ok(row?.rotated_at)
    assert.equal(row?.grace_used, false)
    assert.equal(decodeJwt(next).exp, Math.floor((row?.refresh_expires_at.getTime() ?? 0) / 1000))
  })

  it('admin: the predecessor is replay at once, and ends the session', async () => {
    const { issued, token } = await issueAdmin()
    issuedToken(await kit.admin.refresher.refresh(token))

    const outcome = await kit.admin.refresher.refresh(token)

    assert.deepEqual(outcome, { status: 'refused', details: { cause: 'replay' } })
    assert.equal((await adminSessionRow(h, issued.sessionId))?.end_reason, 'replay')
  })

  it('learner: the predecessor is replay once the window has passed', async () => {
    const { issued, token } = await issueUser()
    issuedToken(await kit.user.refresher.refresh(token))
    await rotatedAgo(issued.sessionId, GRACE_SECONDS * 1000 + 1)

    const outcome = await kit.user.refresher.refresh(token)

    assert.deepEqual(outcome, {
      status: 'refused',
      details: { origin: 'password', cause: 'replay' },
    })
    assert.equal((await userSessionRow(h, issued.sessionId))?.end_reason, 'replay')
  })

  it('learner: the predecessor is replay once its grace has been used', async () => {
    const { issued, token } = await issueUser()
    issuedToken(await kit.user.refresher.refresh(token))
    issuedToken(await kit.user.refresher.refresh(token)) // grace

    const outcome = await kit.user.refresher.refresh(token)

    assert.equal(outcome.status === 'refused' && outcome.details.cause, 'replay')
    assert.equal((await userSessionRow(h, issued.sessionId))?.end_reason, 'replay')
  })

  it('learner with grace 0: the predecessor is replay immediately', async () => {
    const strict = await createSessionKit(h, { graceSeconds: 0 })
    const { issued, token } = await issueUser(strict)
    issuedToken(await strict.user.refresher.refresh(token))

    const outcome = await strict.user.refresher.refresh(token)

    assert.equal(outcome.status === 'refused' && outcome.details.cause, 'replay')
    assert.equal((await userSessionRow(h, issued.sessionId))?.end_reason, 'replay')
  })

  it('a session whose deadline has passed ends as expired', async () => {
    const { issued, token } = await issueUser()
    await h.db
      .update(userSessions)
      .set({ expires_at: new Date(Date.now() - 1000) })
      .where(eq(userSessions.id, issued.sessionId))

    const outcome = await kit.user.refresher.refresh(token)

    assert.deepEqual(outcome, { status: 'refused', details: { origin: 'password' } })
    assert.equal((await userSessionRow(h, issued.sessionId))?.end_reason, 'expired')
  })

  it('a session with a stale version is refused without a write', async () => {
    const { account, issued, token } = await issueUser()
    await h.pool.query('UPDATE users SET session_version = 2 WHERE id = $1', [account.id])
    const before = await userSessionRow(h, issued.sessionId)

    const outcome = await kit.user.refresher.refresh(token)

    assert.deepEqual(outcome, { status: 'refused', details: { origin: 'password' } })
    assert.deepEqual(await userSessionRow(h, issued.sessionId), before)
  })

  it('a refusal becomes ERR_UNAUTHORIZED carrying its details', () => {
    const error = sessionRefusedError({ origin: 'lti', cause: 'replay' })
    assert.equal(error.code, 'ERR_UNAUTHORIZED')
    assert.deepEqual(error.report().details, { origin: 'lti', cause: 'replay' })
  })
})

describe('refresh: before the database', () => {
  const countingKit = async () => {
    const { kit: k, calls } = await createRecordingSessionKit(h, { graceSeconds: GRACE_SECONDS })
    return { k, calls }
  }

  it('an expired token returns its origin as the hint, with no read and no change', async () => {
    const { k, calls } = await countingKit()
    const { account, issued } = await issueUser(k, 'lti')
    // An LTI session past its deadline: its refresh token expired with it.
    await h.db
      .update(userSessions)
      .set({ expires_at: new Date(Date.now() - 1000) })
      .where(eq(userSessions.id, issued.sessionId))
    const before = await userSessionRow(h, issued.sessionId)
    const { token } = await k.jwt.signer.sign(
      {
        typ: 'refresh',
        dom: 'user',
        sid: issued.sessionId,
        gen: 1,
        user_id: account.id,
        origin: 'lti',
      },
      'refresh',
      { notAfterMs: Date.now() - 1000 }
    )
    calls.length = 0

    const outcome = await k.user.refresher.refresh(token)

    assert.deepEqual(outcome, { status: 'refused', details: { origin: 'lti' } })
    assert.deepEqual(calls, [])
    assert.deepEqual(await userSessionRow(h, issued.sessionId), before)
  })

  it('a bad signature, the wrong typ or dom, or a missing claim gives no hint and no read', async () => {
    const { k, calls } = await countingKit()
    const { account, issued, token } = await issueUser(k)
    const admin = await issueAdmin(k)
    const [header, payload] = token.split('.')
    const { token: missingGen } = await k.jwt.signer.sign(
      {
        typ: 'refresh',
        dom: 'user',
        sid: issued.sessionId,
        user_id: account.id,
        origin: 'password',
      },
      'refresh'
    )
    calls.length = 0

    for (const bad of [
      `${header}.${payload}.AAAA`,
      issued.tokens.access.token,
      admin.token,
      missingGen,
    ]) {
      assert.deepEqual(await k.user.refresher.refresh(bad), { status: 'refused', details: {} })
    }
    assert.deepEqual(calls, [])
    assert.equal((await userSessionRow(h, issued.sessionId))?.generation, 1)
  })

  it('a malformed account id, validly signed, is refused with no hint and no read', async () => {
    const { k, calls } = await countingKit()
    const { issued } = await issueUser(k, 'lti')
    const admin = await issueAdmin(k)
    const learnerClaims = {
      typ: 'refresh',
      dom: 'user',
      sid: issued.sessionId,
      gen: 1,
      user_id: 'not-a-uuid',
      origin: 'lti',
    }
    const adminClaims = {
      typ: 'refresh',
      dom: 'admin',
      sid: admin.issued.sessionId,
      gen: 1,
      admin_user_id: 'not-a-uuid',
    }
    const { token: learner } = await k.jwt.signer.sign(learnerClaims, 'refresh')
    const { token: learnerExpired } = await k.jwt.signer.sign(learnerClaims, 'refresh', {
      notAfterMs: Date.now() - 1000,
    })
    const { token: adminToken } = await k.jwt.signer.sign(adminClaims, 'refresh')
    calls.length = 0

    // No origin hint even for the expired one: its claims do not parse.
    assert.deepEqual(await k.user.refresher.refresh(learner), { status: 'refused', details: {} })
    assert.deepEqual(await k.user.refresher.refresh(learnerExpired), {
      status: 'refused',
      details: {},
    })
    assert.deepEqual(await k.admin.refresher.refresh(adminToken), {
      status: 'refused',
      details: {},
    })
    assert.deepEqual(await k.user.revoker.endSession(learner), { ended: false })
    assert.deepEqual(await k.admin.revoker.endSession(adminToken), { ended: false })
    assert.deepEqual(calls, [])
  })

  it('an account id that is not an RFC 9562 uuid but is valid in PostgreSQL is accepted', async () => {
    const id = '00000000-0000-0000-0000-00000000000a'
    const account = await seedUser(h, { id })
    const issued = await kit.user.issuer.issue({
      accountId: account.id,
      observedVersion: account.session_version,
      origin: 'password',
      rememberMe: false,
    })

    assert.equal(decodeJwt(issued.tokens.refresh.token).user_id, id)
    assert.equal((await kit.user.verifier.checkAccess(issued.tokens.access.token)).status, 'valid')
    assert.equal(gen(issuedToken(await kit.user.refresher.refresh(issued.tokens.refresh.token))), 2)
  })

  it('admin: a learner refresh token gives no hint', async () => {
    const { token } = await issueUser()
    assert.deepEqual(await kit.admin.refresher.refresh(token), { status: 'refused', details: {} })
  })
})

describe('refresh: concurrency', () => {
  it('learner: two concurrent refreshes with one token rotate once and take grace once', async () => {
    const { account, issued, token } = await issueUser()
    const held = await holdLock(h.pool, 'SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [
      account.id,
    ])

    const a = kit.user.refresher.refresh(token)
    const b = kit.user.refresher.refresh(token)
    await waitForLockWaiters(h.pool, 2)
    await held.commit()
    const results = await Promise.all([a, b])

    const tokens = results.map(issuedToken)
    assert.deepEqual(tokens.map(gen), [2, 2])
    const row = await userSessionRow(h, issued.sessionId)
    assert.equal(row?.generation, 2)
    assert.equal(row?.grace_used, true)
    assert.equal(row?.ended_at, null)
  })

  it('admin: two concurrent refreshes with one token rotate once and end the session', async () => {
    const { account, issued, token } = await issueAdmin()
    const held = await holdLock(h.pool, 'SELECT 1 FROM admin_users WHERE id = $1 FOR UPDATE', [
      account.id,
    ])

    const a = kit.admin.refresher.refresh(token)
    const b = kit.admin.refresher.refresh(token)
    await waitForLockWaiters(h.pool, 2)
    await held.commit()
    const results = await Promise.all([a, b])

    assert.deepEqual(results.map((r) => r.status).sort(), ['issued', 'refused'])
    const refused = results.find((r) => r.status === 'refused')
    assert.deepEqual(refused, { status: 'refused', details: { cause: 'replay' } })
    assert.equal((await adminSessionRow(h, issued.sessionId))?.end_reason, 'replay')
  })

  it('revocation first: a refresh waiting on the lock is refused once it commits', async () => {
    const { account, issued, token } = await issueUser()
    const release = deferred()
    const locked = deferred()

    const revocation = h.tx.withTransaction(async () => {
      await kit.user.store.lockAccount(account.id)
      await kit.user.revoker.endAllSessions(account.id)
      locked.resolve()
      await release.promise
    })
    await locked.promise
    const refresh = kit.user.refresher.refresh(token)
    await waitForLockWaiters(h.pool, 1)
    release.resolve()
    await revocation

    assert.deepEqual(await refresh, { status: 'refused', details: { origin: 'password' } })
    assert.equal((await userSessionRow(h, issued.sessionId))?.end_reason, 'account_revoked')
  })

  it('refresh first: the revocation waits, then ends the session the refresh just rotated', async () => {
    const signing = deferred()
    const release = deferred()
    const blocking = await createSessionKit(h, {
      graceSeconds: GRACE_SECONDS,
      jwtSign: (real) =>
        ({
          sign: async (...args: Parameters<JWTSigner['sign']>) => {
            signing.resolve()
            await release.promise
            return real.sign(...args)
          },
        }) as unknown as JWTSigner,
    })
    const { account, issued } = await issueUser(kit)
    // The refresh holds the account and session locks while it signs.
    const refresh = blocking.user.refresher.refresh(issued.tokens.refresh.token)
    await signing.promise

    const revocation = h.tx.withTransaction(async () => {
      await kit.user.store.lockAccount(account.id)
      await kit.user.revoker.endAllSessions(account.id)
    })
    await waitForLockWaiters(h.pool, 1)
    release.resolve()

    const outcome = await refresh
    await revocation

    // The pair was issued before the revocation committed, and the
    // revocation then ended the session it belongs to.
    assert.equal(outcome.status, 'issued')
    assert.equal((await userSessionRow(h, issued.sessionId))?.end_reason, 'account_revoked')
    if (outcome.status === 'issued') {
      assert.equal(
        (await kit.user.verifier.checkAccess(outcome.tokens.access.token)).status,
        'ended'
      )
      assert.equal(
        (await kit.user.refresher.refresh(outcome.tokens.refresh.token)).status,
        'refused'
      )
    }
  })
})

describe('refresh: lost and delayed responses', () => {
  it('learner: a retry within the window after a lost response succeeds once', async () => {
    const { issued, token } = await issueUser()
    issuedToken(await kit.user.refresher.refresh(token)) // response lost

    const retry = issuedToken(await kit.user.refresher.refresh(token))

    // Both pairs share L: no second, independently renewable chain.
    assert.equal(gen(retry), 2)
    const row = await userSessionRow(h, issued.sessionId)
    assert.equal(row?.generation, 2)
    assert.equal(row?.grace_used, true)

    // The same token a second time is replay.
    const again = await kit.user.refresher.refresh(token)
    assert.equal(again.status === 'refused' && again.details.cause, 'replay')
    assert.equal((await userSessionRow(h, issued.sessionId))?.end_reason, 'replay')
  })

  it('learner: whichever grace-sharing token rotates first makes the other stale', async () => {
    const { issued, token } = await issueUser()
    const lost = issuedToken(await kit.user.refresher.refresh(token))
    const retry = issuedToken(await kit.user.refresher.refresh(token))

    issuedToken(await kit.user.refresher.refresh(retry)) // L → 3
    await rotatedAgo(issued.sessionId, GRACE_SECONDS * 1000 + 1)

    const late = await kit.user.refresher.refresh(lost)
    assert.equal(late.status === 'refused' && late.details.cause, 'replay')
  })

  it('admin: a retry after a lost response ends the session', async () => {
    const { issued, token } = await issueAdmin()
    issuedToken(await kit.admin.refresher.refresh(token)) // response lost

    const retry = await kit.admin.refresher.refresh(token)

    assert.deepEqual(retry, { status: 'refused', details: { cause: 'replay' } })
    assert.equal((await adminSessionRow(h, issued.sessionId))?.end_reason, 'replay')
  })

  it('learner: a delayed generation-L response loses after the session moves on (residual risk)', async () => {
    const { issued, token } = await issueUser()
    // Browser A holds generation 1. Elsewhere the session moves to 2 ...
    issuedToken(await kit.user.refresher.refresh(token))
    // ... and A's presentation arrives outside the window.
    await rotatedAgo(issued.sessionId, GRACE_SECONDS * 1000 + 5_000)

    const outcome = await kit.user.refresher.refresh(token)

    assert.equal(outcome.status === 'refused' && outcome.details.cause, 'replay')
    assert.equal((await userSessionRow(h, issued.sessionId))?.end_reason, 'replay')
  })
})

describe('refresh: detection limits (bounded by the absolute lifetime)', () => {
  it('a synchronised attacker taking grace after each rotation is never detected', async () => {
    const { issued, token } = await issueUser()
    let browser = token
    let attacker = token

    for (let i = 0; i < 4; i++) {
      browser = issuedToken(await kit.user.refresher.refresh(browser))
      attacker = issuedToken(await kit.user.refresher.refresh(attacker)) // grace
      assert.equal(gen(attacker), gen(browser))
    }
    assert.equal((await userSessionRow(h, issued.sessionId))?.ended_at, null)

    // Only the absolute lifetime ends it.
    await h.db
      .update(userSessions)
      .set({ expires_at: new Date(Date.now() - 1000) })
      .where(eq(userSessions.id, issued.sessionId))
    assert.equal((await kit.user.refresher.refresh(attacker)).status, 'refused')
    assert.equal((await userSessionRow(h, issued.sessionId))?.end_reason, 'expired')
    assert.equal((await kit.user.refresher.refresh(browser)).status, 'refused')
  })

  it('an attacker rotating alone while the victim is idle continues until the lifetime ends', async () => {
    const { issued, token } = await issueAdmin()
    let attacker = token

    for (let i = 0; i < 4; i++) {
      attacker = issuedToken(await kit.admin.refresher.refresh(attacker))
    }
    assert.equal(gen(attacker), 5)
    assert.equal((await adminSessionRow(h, issued.sessionId))?.ended_at, null)

    await h.db
      .update(adminSessions)
      .set({ expires_at: new Date(Date.now() - 1000) })
      .where(eq(adminSessions.id, issued.sessionId))
    assert.equal((await kit.admin.refresher.refresh(attacker)).status, 'refused')
    assert.equal((await adminSessionRow(h, issued.sessionId))?.end_reason, 'expired')
  })
})

describe('refresh: rollback (Contract 3)', () => {
  const failingKit = () =>
    createSessionKit(h, {
      graceSeconds: GRACE_SECONDS,
      jwtSign: (real) =>
        ({
          sign: async (...args: Parameters<JWTSigner['sign']>) => {
            // Let the issuer sign; fail only refresh-time signing.
            if (failing.on) throw new Error('signer down')
            return real.sign(...args)
          },
        }) as unknown as JWTSigner,
    })
  const failing = { on: false }

  it('a signing failure during rotation leaves L, rotated_at and grace_used unchanged', async () => {
    failing.on = false
    const k = await failingKit()
    const { issued, token } = await issueUser(k)
    const before = await userSessionRow(h, issued.sessionId)

    failing.on = true
    await assert.rejects(k.user.refresher.refresh(token))

    assert.deepEqual(await userSessionRow(h, issued.sessionId), before)
  })

  it('a signing failure during grace leaves grace_used unchanged', async () => {
    failing.on = false
    const k = await failingKit()
    const { issued, token } = await issueUser(k)
    issuedToken(await k.user.refresher.refresh(token))
    const before = await userSessionRow(h, issued.sessionId)

    failing.on = true
    await assert.rejects(k.user.refresher.refresh(token))

    assert.deepEqual(await userSessionRow(h, issued.sessionId), before)
    assert.equal(before?.grace_used, false)
  })
})
