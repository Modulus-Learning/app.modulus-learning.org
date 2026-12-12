import { describe, expect, test } from 'vitest'

import { classifySession, toSessionHint } from './state'

const session = { user: { id: 'u1' }, abilities: [] }

// One test per row of the spec's Session States table.
describe('classifySession', () => {
  test('no access cookie: renewable with a refresh cookie, anonymous (no hint) without', () => {
    expect(classifySession(null, true)).toEqual({ status: 'renewable' })
    expect(classifySession(null, false)).toEqual({ status: 'anonymous' })
  })

  test('valid → valid, carrying the expiry and the session version', () => {
    expect(
      classifySession(
        { status: 'valid', payload: session, expires_at_ms: 123, session_version: 4 },
        false
      )
    ).toEqual({ status: 'valid', session, expiresAtMs: 123, sessionVersion: 4 })
  })

  test('expired with a refresh cookie → renewable', () => {
    expect(classifySession({ status: 'expired', origin: 'lti' }, true)).toEqual({
      status: 'renewable',
    })
  })

  test('expired without a refresh cookie → anonymous with the hint', () => {
    expect(classifySession({ status: 'expired', origin: 'lti' }, false)).toEqual({
      status: 'anonymous',
      hint: { origin: 'lti' },
    })
    expect(classifySession({ status: 'expired', origin: 'password' }, false)).toEqual({
      status: 'anonymous',
      hint: { origin: 'other' },
    })
  })

  test('ended → anonymous with the hint, never renewable even with a refresh cookie', () => {
    expect(classifySession({ status: 'ended', origin: 'lti' }, true)).toEqual({
      status: 'anonymous',
      hint: { origin: 'lti' },
    })
    expect(classifySession({ status: 'ended', origin: 'google' }, true)).toEqual({
      status: 'anonymous',
      hint: { origin: 'other' },
    })
  })

  test('an admin ended or expired token (no origin) → the `other` hint', () => {
    expect(classifySession({ status: 'ended' }, true)).toEqual({
      status: 'anonymous',
      hint: { origin: 'other' },
    })
    expect(classifySession({ status: 'expired' }, false)).toEqual({
      status: 'anonymous',
      hint: { origin: 'other' },
    })
  })

  test('invalid → anonymous without a hint, never renewable', () => {
    expect(classifySession({ status: 'invalid' }, true)).toEqual({ status: 'anonymous' })
  })

  test('a checkAccess error → unavailable, whatever the cookies', () => {
    expect(classifySession({ status: 'error' }, true)).toEqual({ status: 'unavailable' })
    expect(classifySession({ status: 'error' }, false)).toEqual({ status: 'unavailable' })
  })
})

describe('toSessionHint', () => {
  test('collapses origin to lti or other, and keeps only a replay cause', () => {
    expect(toSessionHint({ origin: 'lti' })).toEqual({ origin: 'lti' })
    expect(toSessionHint({ origin: 'registration' })).toEqual({ origin: 'other' })
    expect(toSessionHint({ origin: 'lti', cause: 'replay' })).toEqual({
      origin: 'lti',
      cause: 'replay',
    })
    expect(toSessionHint({ cause: 'replay' })).toEqual({ origin: 'other', cause: 'replay' })
    expect(toSessionHint({ cause: 'something-else', extra: 'dropped' })).toEqual({
      origin: 'other',
    })
  })

  test('reads missing or malformed details as the `other` hint', () => {
    expect(toSessionHint(undefined)).toEqual({ origin: 'other' })
    expect(toSessionHint(null)).toEqual({ origin: 'other' })
    expect(toSessionHint('lti')).toEqual({ origin: 'other' })
  })
})
