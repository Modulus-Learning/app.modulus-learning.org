import { describe, expect, test } from 'vitest'

import {
  argumentList,
  requireSession,
  requiresExpectedPrincipal,
  surfaceGate,
} from './server-fn-guards'

describe('surfaceGate', () => {
  test('all-in-one serves both surfaces', () => {
    expect(surfaceGate('all-in-one', 'frontend')).toBeNull()
    expect(surfaceGate('all-in-one', 'admin')).toBeNull()
  })

  test('a single-surface mode serves only its own surface', () => {
    expect(surfaceGate('frontend', 'frontend')).toBeNull()
    expect(surfaceGate('admin', 'admin')).toBeNull()
    expect(surfaceGate('frontend', 'admin')?.status).toBe(404)
    expect(surfaceGate('admin', 'frontend')?.status).toBe(404)
  })
})

describe('requireSession', () => {
  test('continues only for a valid session', () => {
    expect(
      requireSession({ status: 'valid', session: {}, expiresAtMs: 1, sessionVersion: 1 })
    ).toBeNull()
    expect(requireSession({ status: 'renewable' })?.status).toBe(401)
    expect(requireSession({ status: 'anonymous' })?.status).toBe(401)
  })

  test('an outage is the marked 503, never a 401', () => {
    const response = requireSession({ status: 'unavailable' })
    expect(response?.status).toBe(503)
    expect(response?.headers.get('x-modulus-auth-boundary')).toBe('unavailable')
  })
})

describe('argumentList', () => {
  const twoArgs = argumentList<[string, number]>(2)

  test('passes an argument array through', () => {
    expect(twoArgs(['en', 3])).toEqual(['en', 3])
  })

  test.each([
    ['a non-array', { locale: 'en' }],
    ['null', null],
    ['too many arguments', ['en', 3, 'extra']],
  ])('refuses %s with a 400', (_label, data) => {
    let thrown: unknown
    try {
      twoArgs(data)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(Response)
    expect((thrown as Response).status).toBe(400)
  })
})

describe('requiresExpectedPrincipal', () => {
  test('a remote server-function call must name its principal', () => {
    expect(requiresExpectedPrincipal('serverFn')).toBe(true)
  })

  test('so must a call from a route handler, or with no request scope', () => {
    expect(requiresExpectedPrincipal('handler')).toBe(true)
    expect(requiresExpectedPrincipal(undefined)).toBe(true)
  })

  test('an in-process call during a page render is exempt', () => {
    expect(requiresExpectedPrincipal('ssr')).toBe(false)
  })
})
