import { describe, expect, test } from 'vitest'

import { type Principal, principalOf, samePrincipal } from './principal'

// Revocable-sessions spec: Principals and Cross-Tab Notices.

const learner = (userId: string): Principal => ({ domain: 'user', userId })
const admin = (userId: string, sessionId: string): Principal => ({
  domain: 'admin',
  userId,
  sessionId,
})

describe('principalOf', () => {
  test('a learner principal is the user; its sid is not part of it', () => {
    expect(principalOf('user', { user: { id: 'u1' }, sid: 's1' })).toEqual(learner('u1'))
  })

  test('an admin principal carries the access token sid', () => {
    expect(principalOf('admin', { user: { id: 'a1' }, sid: 's1' })).toEqual(admin('a1', 's1'))
  })

  test('an admin payload without sid gives a principal that matches nothing', () => {
    const principal = principalOf('admin', { user: { id: 'a1' } })
    expect(samePrincipal(principal, principal)).toBe(false)
  })
})

describe('samePrincipal', () => {
  test('a learner relaunch as the same user is not a change, whatever its session', () => {
    const before = principalOf('user', { user: { id: 'u1' }, sid: 's1' })
    const after = principalOf('user', { user: { id: 'u1' }, sid: 's2' })
    expect(samePrincipal(before, after)).toBe(true)
  })

  test('a different learner is a change', () => {
    expect(samePrincipal(learner('u1'), learner('u2'))).toBe(false)
  })

  test('a second admin session, even as the same admin, is a change', () => {
    expect(samePrincipal(admin('a1', 's1'), admin('a1', 's2'))).toBe(false)
  })

  test('the same admin session is not', () => {
    expect(samePrincipal(admin('a1', 's1'), admin('a1', 's1'))).toBe(true)
  })

  test('an admin principal without sessionId matches nothing, on either side', () => {
    const missing = { domain: 'admin', userId: 'a1' } as unknown as Principal
    expect(samePrincipal(missing, admin('a1', 's1'))).toBe(false)
    expect(samePrincipal(admin('a1', 's1'), missing)).toBe(false)
    expect(samePrincipal(missing, missing)).toBe(false)
    expect(samePrincipal(admin('a1', ''), admin('a1', ''))).toBe(false)
  })

  test('domains never match each other, and null matches nothing', () => {
    expect(samePrincipal(learner('x'), admin('x', 's1'))).toBe(false)
    expect(samePrincipal(null, learner('u1'))).toBe(false)
    expect(samePrincipal(learner('u1'), undefined)).toBe(false)
  })
})
