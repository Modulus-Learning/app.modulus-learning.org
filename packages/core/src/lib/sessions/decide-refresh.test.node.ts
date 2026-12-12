import assert from 'node:assert/strict'

import { describe, it } from 'vitest'

import { decideRefresh, isSessionLive, type RefreshDecision } from './decide-refresh.js'
import type { AccountLiveness, SessionDomain, SessionRow } from './types.js'

const NOW = Date.UTC(2026, 11, 12, 12, 0, 0)
const ACCOUNT_ID = 'account-1'
const GRACE = 30

const session = (overrides: Partial<SessionRow> = {}): SessionRow => ({
  id: 'session-1',
  account_id: ACCOUNT_ID,
  origin: 'password',
  remember_me: false,
  session_version: 3,
  generation: 5,
  rotated_at: new Date(NOW - 10_000),
  grace_used: false,
  created_at: new Date(NOW - 86_400_000),
  expires_at: new Date(NOW + 86_400_000),
  refresh_expires_at: new Date(NOW + 86_400_000),
  ended_at: null,
  end_reason: null,
  ...overrides,
})

const account = (overrides: Partial<AccountLiveness> = {}): AccountLiveness => ({
  is_enabled: true,
  session_version: 3,
  ...overrides,
})

// `s` and `a` are read with `in`, not defaulted, so a test can pass an
// explicit `undefined` for a missing row.
const decide = (
  opts: {
    domain?: SessionDomain
    accountId?: string
    s?: SessionRow | undefined
    a?: AccountLiveness | undefined
    t?: number
    nowMs?: number
    graceSeconds?: number
  } = {}
): RefreshDecision =>
  decideRefresh({
    domain: opts.domain ?? 'user',
    accountId: opts.accountId ?? ACCOUNT_ID,
    session: 's' in opts ? opts.s : session(),
    account: 'a' in opts ? opts.a : account(),
    t: opts.t ?? 5,
    nowMs: opts.nowMs ?? NOW,
    graceSeconds: opts.graceSeconds ?? GRACE,
  })

const TERMINAL: RefreshDecision = { action: 'terminal' }
const EXPIRED: RefreshDecision = { action: 'terminal', end: 'expired' }
const REPLAY: RefreshDecision = { action: 'terminal', end: 'replay' }

for (const domain of ['user', 'admin'] as const) {
  describe(`decideRefresh (${domain})`, () => {
    it('is terminal with no change when there is no session row', () => {
      assert.deepEqual(decide({ domain, s: undefined }), TERMINAL)
    })

    it('is terminal with no change when the session belongs to another account', () => {
      assert.deepEqual(decide({ domain, accountId: 'account-2' }), TERMINAL)
    })

    it('is terminal with no change when the account is missing', () => {
      assert.deepEqual(decide({ domain, a: undefined }), TERMINAL)
    })

    it('is terminal with no change when the account is disabled', () => {
      assert.deepEqual(decide({ domain, a: account({ is_enabled: false }) }), TERMINAL)
    })

    it('is terminal with no change when the session has ended', () => {
      const s = session({ ended_at: new Date(NOW - 1000), end_reason: 'sign_out' })
      assert.deepEqual(decide({ domain, s }), TERMINAL)
    })

    it('is terminal with no change when the session version is stale', () => {
      assert.deepEqual(decide({ domain, a: account({ session_version: 4 }) }), TERMINAL)
    })

    it('ends an expired session as expired, at and after expires_at', () => {
      const s = session({ expires_at: new Date(NOW) })
      assert.deepEqual(decide({ domain, s }), EXPIRED)
      assert.deepEqual(decide({ domain, s, nowMs: NOW + 1 }), EXPIRED)
    })

    it('checks an ended session before its expiry, so it is not ended twice', () => {
      const s = session({ expires_at: new Date(NOW - 1), ended_at: new Date(NOW - 2) })
      assert.deepEqual(decide({ domain, s }), TERMINAL)
    })

    it('checks expiry before the generation', () => {
      const s = session({ expires_at: new Date(NOW - 1) })
      assert.deepEqual(decide({ domain, s, t: 9 }), EXPIRED)
    })

    it('ends a session presented with a generation from the future as replay', () => {
      assert.deepEqual(decide({ domain, t: 6 }), { ...REPLAY, futureGeneration: true })
    })

    it('rotates the current generation', () => {
      assert.deepEqual(decide({ domain, t: 5 }), { action: 'rotate' })
    })

    it('ends a session presented with an older generation (t < L - 1) as replay', () => {
      assert.deepEqual(decide({ domain, t: 3 }), REPLAY)
    })
  })
}

describe('decideRefresh grace (learner)', () => {
  it('grants grace to the predecessor just inside the window', () => {
    const s = session({ rotated_at: new Date(NOW - (GRACE * 1000 - 1)) })
    assert.deepEqual(decide({ s, t: 4 }), { action: 'grace' })
  })

  it('treats the predecessor at exactly rotated_at + grace as replay', () => {
    const s = session({ rotated_at: new Date(NOW - GRACE * 1000) })
    assert.deepEqual(decide({ s, t: 4 }), REPLAY)
  })

  it('treats the predecessor after the window as replay', () => {
    const s = session({ rotated_at: new Date(NOW - 60_000) })
    assert.deepEqual(decide({ s, t: 4 }), REPLAY)
  })

  it('grants grace only once per generation', () => {
    const s = session({ grace_used: true })
    assert.deepEqual(decide({ s, t: 4 }), REPLAY)
  })

  it('with grace 0, treats a predecessor at the rotation instant as replay', () => {
    const s = session({ rotated_at: new Date(NOW) })
    assert.deepEqual(decide({ s, t: 4, graceSeconds: 0 }), REPLAY)
  })

  it('with grace 0, treats the predecessor as replay when the clock is behind rotated_at', () => {
    // A wall clock stepped back after the rotation: elapsed time is negative.
    const s = session({ rotated_at: new Date(NOW + 5_000) })
    assert.deepEqual(decide({ s, t: 4, graceSeconds: 0 }), REPLAY)
  })

  it('never grants grace before any rotation', () => {
    const s = session({ generation: 2, rotated_at: null })
    assert.deepEqual(decide({ s, t: 1 }), REPLAY)
  })
})

describe('decideRefresh grace (admin)', () => {
  it('treats the predecessor as replay even inside the window', () => {
    const s = session({ rotated_at: new Date(NOW - 1) })
    assert.deepEqual(decide({ domain: 'admin', s, t: 4 }), REPLAY)
  })
})

describe('isSessionLive', () => {
  it('is live while unended, unexpired, current and enabled', () => {
    assert.equal(isSessionLive(session(), account(), NOW), true)
  })

  it('is not live once ended, expired, stale, disabled or without an account', () => {
    assert.equal(isSessionLive(session({ ended_at: new Date(NOW) }), account(), NOW), false)
    assert.equal(isSessionLive(session({ expires_at: new Date(NOW) }), account(), NOW), false)
    assert.equal(isSessionLive(session(), account({ session_version: 4 }), NOW), false)
    assert.equal(isSessionLive(session(), account({ is_enabled: false }), NOW), false)
    assert.equal(isSessionLive(session(), undefined, NOW), false)
  })
})
