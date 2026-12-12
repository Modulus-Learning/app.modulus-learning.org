import { describe, expect, test, vi } from 'vitest'

import { SESSION_UNAVAILABLE_MESSAGE, SessionUnavailableError } from './replay'
import {
  isSessionUnavailable,
  requireAvailable,
  resolveGuardedSession,
  SessionRenewalUnavailable,
  type SessionSnapshot,
  sessionSnapshot,
} from './route-guard'
import type { RenewalOutcome } from './renewal'

const principal = { domain: 'user' as const, userId: 'u1' }
const session = { user: { id: 'u1' } }

type Snapshot = SessionSnapshot<typeof session>
const snap = (fields: Partial<Snapshot>): Snapshot => ({
  session: null,
  renewable: false,
  unavailable: false,
  framed: false,
  ...fields,
})

const run = (
  snapshots: Array<Partial<Snapshot>>,
  outcome: RenewalOutcome,
  isServer = false,
  framed?: () => boolean
) => {
  const queue = snapshots.map(snap)
  const load = vi.fn(async () => queue.shift() ?? snap({}))
  const renew = vi.fn(async () => outcome)
  return {
    load,
    renew,
    decision: resolveGuardedSession({ domain: 'user', load, renew, isServer, framed }),
  }
}

describe('resolveGuardedSession', () => {
  test('a valid session continues without renewing', async () => {
    const { decision, renew } = run([{ session, renewable: false }], { status: 'terminal' })
    expect(await decision).toEqual({ kind: 'session', session })
    expect(renew).not.toHaveBeenCalled()
  })

  test('no session and nothing to renew → anonymous', async () => {
    const { decision, renew } = run([{ session: null, renewable: false }], { status: 'terminal' })
    expect(await decision).toEqual({ kind: 'anonymous', framed: false })
    expect(renew).not.toHaveBeenCalled()
  })

  test('renewable on a server render → ssr-recovery, no renewal attempted', async () => {
    const { decision, renew } = run(
      [{ session: null, renewable: true }],
      { status: 'terminal' },
      true
    )
    expect(await decision).toEqual({ kind: 'ssr-recovery' })
    expect(renew).not.toHaveBeenCalled()
  })

  test('renewable in the browser, renewed → reloads and continues', async () => {
    const { decision, load } = run(
      [
        { session: null, renewable: true },
        { session, renewable: false },
      ],
      { status: 'renewed', principal }
    )
    expect(await decision).toEqual({ kind: 'session', session })
    expect(load).toHaveBeenCalledTimes(2)
  })

  test('renewable in the browser, terminal → anonymous', async () => {
    const { decision } = run([{ session: null, renewable: true }], { status: 'terminal' })
    expect(await decision).toEqual({ kind: 'anonymous', framed: false })
  })

  test('renewable in the browser, transient → SessionRenewalUnavailable, renewed once', async () => {
    const { decision, renew } = run([{ session: null, renewable: true }], { status: 'transient' })
    await expect(decision).rejects.toBeInstanceOf(SessionRenewalUnavailable)
    expect(renew).toHaveBeenCalledOnce()
  })

  test.each([true, false])(
    'an unavailable snapshot throws the retry error, without renewing (isServer: %s)',
    async (isServer) => {
      const { decision, renew } = run(
        [{ unavailable: true, renewable: true }],
        { status: 'terminal' },
        isServer
      )
      await expect(decision).rejects.toBeInstanceOf(SessionRenewalUnavailable)
      expect(renew).not.toHaveBeenCalled()
    }
  )

  test('an anonymous snapshot carries its hint', async () => {
    const { decision } = run([{ hint: { origin: 'lti' } }], { status: 'terminal' })
    expect(await decision).toEqual({ kind: 'anonymous', hint: { origin: 'lti' }, framed: false })
  })

  test("a terminal renewal during client navigation returns the renewal's hint, not the snapshot's", async () => {
    const { decision, load } = run([{ renewable: true, hint: { origin: 'lti' } }], {
      status: 'terminal',
      hint: { origin: 'other', cause: 'replay' },
    })
    expect(await decision).toEqual({
      kind: 'anonymous',
      framed: false,
      hint: { origin: 'other', cause: 'replay' },
    })
    expect(load).toHaveBeenCalledOnce()
  })

  test('an outage reported by the reload after a renewal throws the retry error', async () => {
    const { decision } = run([{ renewable: true }, { unavailable: true }], {
      status: 'renewed',
      principal,
    })
    await expect(decision).rejects.toBeInstanceOf(SessionRenewalUnavailable)
  })
})

describe('resolveGuardedSession framing for the recovery decision', () => {
  test("a server render takes the snapshot's framing (Sec-Fetch-Dest), not the browser check", async () => {
    const browserCheck = vi.fn(() => false)
    const { decision } = run([{ framed: true }], { status: 'terminal' }, true, browserCheck)
    expect(await decision).toEqual({ kind: 'anonymous', framed: true })
    expect(browserCheck).not.toHaveBeenCalled()
  })

  test("client navigation takes the browser's framing: the snapshot came from a plain fetch", async () => {
    const { decision } = run([{ framed: false }], { status: 'terminal' }, false, () => true)
    expect(await decision).toEqual({ kind: 'anonymous', framed: true })
  })

  test('a terminal renewal in the browser carries the browser framing and the renewal hint', async () => {
    const { decision } = run(
      [{ renewable: true }],
      { status: 'terminal', hint: { origin: 'lti' } },
      false,
      () => true
    )
    expect(await decision).toEqual({ kind: 'anonymous', hint: { origin: 'lti' }, framed: true })
  })
})

describe('sessionSnapshot', () => {
  test('presents each state to a layout', () => {
    const valid = { status: 'valid' as const, session, expiresAtMs: 1, sessionVersion: 2 }
    expect(sessionSnapshot(valid, true)).toEqual(snap({ session, framed: true }))
    expect(sessionSnapshot({ status: 'renewable' }, false)).toEqual(snap({ renewable: true }))
    expect(sessionSnapshot({ status: 'anonymous', hint: { origin: 'lti' } }, false)).toEqual(
      snap({ hint: { origin: 'lti' } })
    )
    expect(sessionSnapshot({ status: 'anonymous' }, false)).toEqual(snap({}))
    expect(sessionSnapshot({ status: 'unavailable' }, false)).toEqual(snap({ unavailable: true }))
  })

  test("projects a learner session's raw origin to lti or other", () => {
    const learner = (origin: string) => ({
      status: 'valid' as const,
      session: { user: { id: 'u1' }, origin },
      expiresAtMs: 1,
      sessionVersion: 1,
    })
    for (const origin of ['password', 'google', 'github', 'registration']) {
      expect(sessionSnapshot(learner(origin), false).session).toEqual({
        user: { id: 'u1' },
        origin: 'other',
      })
    }
    expect(sessionSnapshot(learner('lti'), true).session).toEqual({
      user: { id: 'u1' },
      origin: 'lti',
    })
  })
})

describe('requireAvailable', () => {
  test('passes an available snapshot through and throws SessionUnavailableError otherwise', () => {
    expect(requireAvailable(snap({ session }))).toEqual(snap({ session }))
    expect(() => requireAvailable(snap({ unavailable: true }))).toThrow(SessionUnavailableError)
  })
})

describe('isSessionUnavailable', () => {
  // Start's ShallowErrorPlugin turns a server-side error into `new Error(message)`.
  const shallow = (error: Error) => new Error(error.message)

  test('recognises both errors by class, and after Start reduced them to their message', () => {
    for (const error of [
      new SessionUnavailableError(),
      new SessionRenewalUnavailable('user'),
      new SessionRenewalUnavailable('admin'),
    ]) {
      expect(isSessionUnavailable(error)).toBe(true)
      expect(isSessionUnavailable(shallow(error))).toBe(true)
    }
    expect(new SessionUnavailableError().message).toBe(SESSION_UNAVAILABLE_MESSAGE)
  })

  test('nothing else is a session outage', () => {
    expect(isSessionUnavailable(new Error('Unauthenticated'))).toBe(false)
    expect(isSessionUnavailable(new Response(null, { status: 503 }))).toBe(false)
    expect(isSessionUnavailable(undefined)).toBe(false)
  })
})
