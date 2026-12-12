/**
 * `SessionIssuer.issue` against PostgreSQL: the session row and tokens it
 * creates, revalidation under the account lock (Contract 2), admin
 * replacement with ascending lock order (Contract 1), and rollback
 * (Contract 3). Concurrency uses lock barriers, not timing.
 */
import assert from 'node:assert/strict'

import { decodeJwt } from 'jose'
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest'

import { CoreError, ErrorCodes } from '@/lib/errors.js'
import { holdLock, waitForLockWaiters } from '@/test-support/locks.js'
import { setupTestHarness, type TestHarness } from '@/test-support/pg.js'
import {
  adminSessionRow,
  countAdminSessions,
  countUserSessions,
  createSessionKit,
  type SessionKit,
  seedAdmin,
  seedUser,
  userSessionRow,
} from '@/test-support/sessions.js'
import type { JWTSigner } from '@/lib/jwt/services.js'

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
})

const DAY = 86_400_000

const isUnauthorized = (error: unknown) => {
  assert.ok(error instanceof CoreError)
  assert.equal(error.code, ErrorCodes.UNAUTHORIZED)
  return true
}

describe('issue (learner)', () => {
  it('creates a session at generation 1 and returns tokens carrying its sid', async () => {
    const account = await seedUser(h)
    const before = Date.now()

    const issued = await kit.user.issuer.issue({
      accountId: account.id,
      observedVersion: account.session_version,
      origin: 'password',
      rememberMe: true,
    })

    const row = await userSessionRow(h, issued.sessionId)
    assert.ok(row)
    assert.equal(row.user_id, account.id)
    assert.equal(row.origin, 'password')
    assert.equal(row.remember_me, true)
    assert.equal(row.session_version, 1)
    assert.equal(row.generation, 1)
    assert.equal(row.rotated_at, null)
    assert.equal(row.grace_used, false)
    assert.equal(row.ended_at, null)
    const lifetime = row.expires_at.getTime() - row.created_at.getTime()
    assert.equal(lifetime, 30 * DAY)
    assert.ok(row.created_at.getTime() >= before)

    const access = decodeJwt(issued.tokens.access.token)
    const refresh = decodeJwt(issued.tokens.refresh.token)
    assert.equal(access.typ, 'access')
    assert.equal(access.dom, 'user')
    assert.equal(access.sid, issued.sessionId)
    assert.equal(access.origin, 'password')
    assert.equal(refresh.typ, 'refresh')
    assert.equal(refresh.dom, 'user')
    assert.equal(refresh.sid, issued.sessionId)
    assert.equal(refresh.gen, 1)
    assert.equal(refresh.origin, 'password')
    assert.equal(refresh.user_id, account.id)
    assert.equal(issued.tokens.remember_me, true)
    assert.equal(issued.sessionVersion, 1)
    // The refresh lifetime (30 days) is capped at the session's deadline.
    assert.equal(refresh.exp, Math.floor(row.refresh_expires_at.getTime() / 1000))
    assert.ok(row.refresh_expires_at.getTime() <= row.expires_at.getTime())
  })

  it('gives an LTI session 48 hours, and caps its refresh token there', async () => {
    const account = await seedUser(h, { lti_iss: 'https://canvas.test', lti_sub: 'sub-1' })

    const issued = await kit.user.issuer.issue({
      accountId: account.id,
      observedVersion: account.session_version,
      origin: 'lti',
      rememberMe: false,
      lti: { iss: 'https://canvas.test', sub: 'sub-1' },
    })

    const row = await userSessionRow(h, issued.sessionId)
    assert.ok(row)
    assert.equal(row.expires_at.getTime() - row.created_at.getTime(), 2 * DAY)
    assert.equal(row.refresh_expires_at.getTime(), row.expires_at.getTime())
    assert.equal(
      decodeJwt(issued.tokens.refresh.token).exp,
      Math.floor(row.expires_at.getTime() / 1000)
    )
    assert.equal(row.remember_me, false)
  })

  it('refuses a disabled account and creates no session', async () => {
    const account = await seedUser(h, { is_enabled: false })

    await assert.rejects(
      kit.user.issuer.issue({
        accountId: account.id,
        observedVersion: 1,
        origin: 'password',
        rememberMe: false,
      }),
      isUnauthorized
    )
    assert.equal(await countUserSessions(h), 0)
  })

  it('refuses when the session version changed since the identity read', async () => {
    const account = await seedUser(h, { session_version: 2 })

    await assert.rejects(
      kit.user.issuer.issue({
        accountId: account.id,
        observedVersion: 1,
        origin: 'password',
        rememberMe: false,
      }),
      isUnauthorized
    )
    assert.equal(await countUserSessions(h), 0)
  })

  it('refuses a missing account', async () => {
    await assert.rejects(
      kit.user.issuer.issue({
        accountId: '01900000-0000-7000-8000-000000000999',
        observedVersion: 1,
        origin: 'password',
        rememberMe: false,
      }),
      isUnauthorized
    )
  })

  it('refuses an LTI launch whose identity no longer belongs to the account', async () => {
    const account = await seedUser(h, { lti_iss: 'https://canvas.test', lti_sub: 'sub-2' })

    await assert.rejects(
      kit.user.issuer.issue({
        accountId: account.id,
        observedVersion: account.session_version,
        origin: 'lti',
        rememberMe: false,
        lti: { iss: 'https://canvas.test', sub: 'sub-1' },
      }),
      isUnauthorized
    )
    assert.equal(await countUserSessions(h), 0)
  })

  it('refuses a sign-in that overlapped a password change, under the lock', async () => {
    const account = await seedUser(h)
    // The concurrent change holds the account row while sign-in waits.
    const change = await holdLock(
      h.pool,
      `UPDATE users SET password = 'hash-new', session_version = session_version + 1
       WHERE id = $1`,
      [account.id]
    )

    // Sign-in verified the old password before taking the lock.
    const signIn = kit.user.issuer.issue({
      accountId: account.id,
      observedVersion: account.session_version,
      origin: 'password',
      rememberMe: false,
      verifiedPasswordHash: account.password,
    })
    await waitForLockWaiters(h.pool, 1)
    await change.commit()

    await assert.rejects(signIn, isUnauthorized)
    assert.equal(await countUserSessions(h), 0)
  })

  it('refuses a password sign-in whose hash changed even if the version did not', async () => {
    const account = await seedUser(h)
    const change = await holdLock(h.pool, `UPDATE users SET password = 'hash-new' WHERE id = $1`, [
      account.id,
    ])

    const signIn = kit.user.issuer.issue({
      accountId: account.id,
      observedVersion: account.session_version,
      origin: 'password',
      rememberMe: false,
      verifiedPasswordHash: account.password,
    })
    await waitForLockWaiters(h.pool, 1)
    await change.commit()

    await assert.rejects(signIn, isUnauthorized)
    assert.equal(await countUserSessions(h), 0)
  })

  it('leaves the earlier session live, and ignores a presented refresh token', async () => {
    const account = await seedUser(h)
    const first = await kit.user.issuer.issue({
      accountId: account.id,
      observedVersion: 1,
      origin: 'password',
      rememberMe: false,
    })

    const second = await kit.user.issuer.issue({
      accountId: account.id,
      observedVersion: 1,
      origin: 'lti',
      rememberMe: false,
      presentedRefreshToken: first.tokens.refresh.token,
    })

    assert.notEqual(second.sessionId, first.sessionId)
    assert.equal((await userSessionRow(h, first.sessionId))?.ended_at, null)
    assert.equal((await kit.user.verifier.checkAccess(first.tokens.access.token)).status, 'valid')
  })

  it('rolls back when signing fails, so no session row survives (Contract 3)', async () => {
    const failing = await createSessionKit(h, {
      jwtSign: () =>
        ({
          sign: async () => {
            throw new Error('signer down')
          },
        }) as unknown as JWTSigner,
    })
    const account = await seedUser(h)

    await assert.rejects(
      failing.user.issuer.issue({
        accountId: account.id,
        observedVersion: 1,
        origin: 'password',
        rememberMe: false,
      })
    )
    assert.equal(await countUserSessions(h), 0)
  })
})

describe('issue (admin)', () => {
  const signIn = (accountId: string, presentedRefreshToken?: string) =>
    kit.admin.issuer.issue({
      accountId,
      observedVersion: 1,
      origin: 'password',
      rememberMe: false,
      presentedRefreshToken,
    })

  it('gives an admin session 7 days', async () => {
    const admin = await seedAdmin(h)

    const issued = await signIn(admin.id)

    const row = await adminSessionRow(h, issued.sessionId)
    assert.ok(row)
    assert.equal(row.expires_at.getTime() - row.created_at.getTime(), 7 * DAY)
    assert.equal(row.origin, 'password')
    const access = decodeJwt(issued.tokens.access.token)
    assert.equal(access.typ, 'access')
    assert.equal(access.dom, 'admin')
    assert.equal(access.sid, issued.sessionId)
    assert.equal(access.provider, 'admin_session')
    assert.equal(access.origin, undefined)
    const refresh = decodeJwt(issued.tokens.refresh.token)
    assert.equal(refresh.admin_user_id, admin.id)
    assert.equal(refresh.origin, undefined)
  })

  it('ends the session it replaces, for the same admin', async () => {
    const admin = await seedAdmin(h)
    const first = await signIn(admin.id)

    const second = await signIn(admin.id, first.tokens.refresh.token)

    assert.equal((await adminSessionRow(h, first.sessionId))?.end_reason, 'replaced')
    assert.equal((await adminSessionRow(h, second.sessionId))?.ended_at, null)
  })

  it('ends the session it replaces even when the presented token has expired', async () => {
    const admin = await seedAdmin(h)
    const first = await signIn(admin.id)
    const { token: expired } = await kit.jwt.signer.sign(
      { typ: 'refresh', dom: 'admin', sid: first.sessionId, gen: 1, admin_user_id: admin.id },
      'refresh',
      { notAfterMs: Date.now() - 1000 }
    )

    await signIn(admin.id, expired)

    assert.equal((await adminSessionRow(h, first.sessionId))?.end_reason, 'replaced')
  })

  it('ends the session it replaces across two admin accounts, in either id order', async () => {
    const [low, high] = [await seedAdmin(h), await seedAdmin(h)].sort((a, b) =>
      a.id < b.id ? -1 : 1
    )
    assert.ok(low && high)

    const highSession = await signIn(high.id)
    await signIn(low.id, highSession.tokens.refresh.token)
    assert.equal((await adminSessionRow(h, highSession.sessionId))?.end_reason, 'replaced')

    const lowSession = await signIn(low.id)
    await signIn(high.id, lowSession.tokens.refresh.token)
    assert.equal((await adminSessionRow(h, lowSession.sessionId))?.end_reason, 'replaced')
  })

  it('serialises crossing replacements without deadlock (ascending lock order)', async () => {
    const [a, b] = [await seedAdmin(h), await seedAdmin(h)]
    assert.ok(a && b)
    const aSession = await signIn(a.id)
    const bSession = await signIn(b.id)
    // Hold both accounts so the two sign-ins queue, then release together.
    const held = await holdLock(
      h.pool,
      'SELECT 1 FROM admin_users WHERE id IN ($1, $2) FOR UPDATE',
      [a.id, b.id]
    )

    // a presents b's cookie and b presents a's: both lock {a, b}.
    const first = signIn(a.id, bSession.tokens.refresh.token)
    const second = signIn(b.id, aSession.tokens.refresh.token)
    await waitForLockWaiters(h.pool, 2)
    await held.commit()

    const results = await Promise.allSettled([first, second])
    assert.deepEqual(
      results.map((r) => r.status),
      ['fulfilled', 'fulfilled']
    )
    assert.equal((await adminSessionRow(h, aSession.sessionId))?.end_reason, 'replaced')
    assert.equal((await adminSessionRow(h, bSession.sessionId))?.end_reason, 'replaced')
  })

  it('rolls the sign-in back when ending the replaced session fails', async () => {
    const failing = await createSessionKit(h, {
      adminStore: (real) =>
        Object.assign(Object.create(real), {
          endSession: async () => {
            throw new Error('end failed')
          },
        }),
    })
    const admin = await seedAdmin(h)
    const first = await signIn(admin.id)

    await assert.rejects(
      failing.admin.issuer.issue({
        accountId: admin.id,
        observedVersion: 1,
        origin: 'password',
        rememberMe: false,
        presentedRefreshToken: first.tokens.refresh.token,
      })
    )

    assert.equal(await countAdminSessions(h), 1)
    assert.equal((await adminSessionRow(h, first.sessionId))?.ended_at, null)
  })

  it('ignores a presented token with a bad signature', async () => {
    const admin = await seedAdmin(h)
    const first = await signIn(admin.id)
    const [header, payload] = first.tokens.refresh.token.split('.')

    await signIn(admin.id, `${header}.${payload}.AAAA`)

    assert.equal((await adminSessionRow(h, first.sessionId))?.ended_at, null)
  })
})
