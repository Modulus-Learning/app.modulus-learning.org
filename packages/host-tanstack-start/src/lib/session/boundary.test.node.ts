import { describe, expect, test } from 'vitest'

import {
  BOUNDARY_HEADER,
  boundaryDecision,
  boundaryResponse,
  hintFromResponse,
  SESSION_HINT_HEADER,
} from './boundary'
import { type Principal, principalOf } from './principal'

type Session = { user: { id: string } }
const A: Principal = { domain: 'user', userId: 'a' }
const valid = {
  status: 'valid' as const,
  session: { user: { id: 'a' } },
  expiresAtMs: 1,
  sessionVersion: 1,
}

const decide = (
  state: Parameters<typeof boundaryDecision<Session>>[0]['state'],
  expected: Principal | null,
  requiresExpected = true
) =>
  boundaryDecision<Session>({
    state,
    principalOf: (s) => principalOf('user', s),
    expected,
    requiresExpected,
  })

describe('boundaryDecision (runs before the handler)', () => {
  test('a matching principal continues', () => {
    expect(decide(valid, A)).toMatchObject({ action: 'continue', principal: A })
  })

  test('renewable → renew; anonymous → unauthorized', () => {
    expect(decide({ status: 'renewable' }, A)).toEqual({ action: 'renew' })
    expect(decide({ status: 'anonymous' }, A)).toEqual({ action: 'unauthorized' })
  })

  test('an anonymous state with a hint → unauthorized carrying it', () => {
    expect(decide({ status: 'anonymous', hint: { origin: 'lti' } }, A)).toEqual({
      action: 'unauthorized',
      hint: { origin: 'lti' },
    })
  })

  test('unavailable → unavailable, never unauthorized', () => {
    expect(decide({ status: 'unavailable' }, A)).toEqual({ action: 'unavailable' })
    expect(decide({ status: 'unavailable' }, null, false)).toEqual({ action: 'unavailable' })
  })

  test('a different principal → changed (the handler never runs)', () => {
    expect(decide(valid, { domain: 'user', userId: 'b' })).toEqual({ action: 'changed' })
    expect(decide(valid, { domain: 'admin', userId: 'a', sessionId: 's1' })).toEqual({
      action: 'changed',
    })
  })

  test('a missing expected principal → changed when required', () => {
    expect(decide(valid, null)).toEqual({ action: 'changed' })
  })

  test('an SSR-time call (expected not required) continues without one', () => {
    expect(decide(valid, null, false)).toMatchObject({ action: 'continue' })
  })
})

// Admin principals are compared by session (revocable-sessions spec:
// Principals and Cross-Tab Notices).
describe('boundaryDecision for admins', () => {
  type AdminSession = { user: { id: string }; sid: string }
  const adminValid = {
    status: 'valid' as const,
    session: { user: { id: 'a' }, sid: 's1' },
    expiresAtMs: 1,
    sessionVersion: 1,
  }
  const decideAdmin = (expected: Principal | null, requiresExpected = true) =>
    boundaryDecision<AdminSession>({
      state: adminValid,
      principalOf: (s) => principalOf('admin', s),
      expected,
      requiresExpected,
    })

  test('the same admin session continues', () => {
    expect(decideAdmin({ domain: 'admin', userId: 'a', sessionId: 's1' })).toMatchObject({
      action: 'continue',
      principal: { domain: 'admin', userId: 'a', sessionId: 's1' },
    })
  })

  test('an expected principal naming another session of the same admin → changed', () => {
    expect(decideAdmin({ domain: 'admin', userId: 'a', sessionId: 's2' })).toEqual({
      action: 'changed',
    })
  })

  test('an expected admin principal without a sessionId matches nothing → changed', () => {
    expect(decideAdmin({ domain: 'admin', userId: 'a' } as unknown as Principal)).toEqual({
      action: 'changed',
    })
  })

  test('an SSR-time call (handler type ssr) stays exempt', () => {
    expect(decideAdmin(null, false)).toMatchObject({ action: 'continue' })
    expect(decideAdmin({ domain: 'admin', userId: 'a', sessionId: 's2' }, false)).toMatchObject({
      action: 'continue',
    })
  })
})

describe('boundaryResponse', () => {
  test.each([
    ['renew', 401],
    ['changed', 409],
    ['unauthorized', 401],
    ['unavailable', 503],
  ] as const)('%s is marked, %i, no-store', (action, status) => {
    const response = boundaryResponse(action)
    expect(response.status).toBe(status)
    expect(response.headers.get(BOUNDARY_HEADER)).toBe(action)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(response.headers.get(SESSION_HINT_HEADER)).toBeNull()
  })

  test('unauthorized carries the hint header when the hint is known', () => {
    expect(
      boundaryResponse('unauthorized', { origin: 'lti' }).headers.get(SESSION_HINT_HEADER)
    ).toBe('lti')
    expect(
      boundaryResponse('unauthorized', { origin: 'other', cause: 'replay' }).headers.get(
        SESSION_HINT_HEADER
      )
    ).toBe('other')
  })

  test('only unauthorized carries a hint', () => {
    expect(
      boundaryResponse('unavailable', { origin: 'lti' }).headers.get(SESSION_HINT_HEADER)
    ).toBeNull()
  })

  test('hintFromResponse reads lti or other, and nothing else', () => {
    expect(hintFromResponse(boundaryResponse('unauthorized', { origin: 'lti' }))).toEqual({
      origin: 'lti',
    })
    expect(hintFromResponse(boundaryResponse('unauthorized'))).toBeUndefined()
    const forged = new Response(null, { headers: { [SESSION_HINT_HEADER]: 'admin' } })
    expect(hintFromResponse(forged)).toBeUndefined()
  })
})
