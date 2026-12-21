import { describe, expect, test } from 'vitest'

import {
  ADMIN,
  adminToken,
  adminWithPrincipal,
  BOUNDARY_HEADER,
  callFormFn,
  callGetFn,
  LEARNER,
  learnerToken,
} from './harness'

// Remote server-function calls (review R1): a call from the browser must name
// the page's expected principal, for reads and mutations alike. A missing or
// different principal is answered with the `changed` boundary signal before
// the handler runs; malformed arguments are refused with a 400.

const learner = { domain: 'user', userId: LEARNER.id }

describe('native GET read, called remotely', () => {
  test('with the session principal → 200', async () => {
    const response = await callGetFn(
      'getActivityCodesFn',
      { data: [], context: { expectedPrincipal: learner } },
      `user_session=${await learnerToken()}`
    )
    expect(response.status).toBe(200)
    expect(response.headers.get(BOUNDARY_HEADER)).toBeNull()
  })

  test('without an expected principal → 409 changed', async () => {
    const response = await callGetFn(
      'getActivityCodesFn',
      { data: [] },
      `user_session=${await learnerToken()}`
    )
    expect(response.status).toBe(409)
    expect(response.headers.get(BOUNDARY_HEADER)).toBe('changed')
  })

  test('naming a different user → 409 changed', async () => {
    const response = await callGetFn(
      'getActivityCodesFn',
      { data: [], context: { expectedPrincipal: { domain: 'user', userId: ADMIN.id } } },
      `user_session=${await learnerToken()}`
    )
    expect(response.status).toBe(409)
    expect(response.headers.get(BOUNDARY_HEADER)).toBe('changed')
  })

  test('with no session → 401, marked unauthorized, not renew', async () => {
    const response = await callGetFn('getActivityCodesFn', {
      data: [],
      context: { expectedPrincipal: learner },
    })
    expect(response.status).toBe(401)
    // Every boundary answer is marked; a missing session is `unauthorized`,
    // never `renew`, and carries no hint when nothing names its origin.
    expect(response.headers.get(BOUNDARY_HEADER)).toBe('unauthorized')
    expect(response.headers.get('x-modulus-session-hint')).toBeNull()
  })

  test('with malformed arguments → 400', async () => {
    const admin = await adminWithPrincipal()
    const response = await callGetFn(
      'listUsersFn',
      { data: { not: 'an argument list' }, context: { expectedPrincipal: admin.principal } },
      `admin_session=${admin.token}`
    )
    expect(response.status).toBe(400)
  })

  const listUsers = (expectedPrincipal: unknown, token: string) =>
    callGetFn(
      'listUsersFn',
      {
        data: [
          'en',
          { page: 1, page_size: 10, order: 'created_at', desc: true, role: 'all', query: '' },
        ],
        context: { expectedPrincipal },
      },
      `admin_session=${token}`
    )

  test('an admin read whose principal names this session → 200', async () => {
    const admin = await adminWithPrincipal()
    const response = await listUsers(admin.principal, admin.token)
    expect(response.status).toBe(200)
    expect(response.headers.get(BOUNDARY_HEADER)).toBeNull()
  })

  // A page rendered for one admin session, calling with another session of the
  // same admin (a second sign-in in another tab): a change, before the handler.
  test('an admin read under a second session of the same admin → 409 changed', async () => {
    const page = await adminWithPrincipal()
    const other = await adminWithPrincipal()
    const response = await listUsers(page.principal, other.token)
    expect(response.status).toBe(409)
    expect(response.headers.get(BOUNDARY_HEADER)).toBe('changed')
  })

  test('an admin principal without a session id → 409 changed', async () => {
    const response = await listUsers({ domain: 'admin', userId: ADMIN.id }, await adminToken())
    expect(response.status).toBe(409)
    expect(response.headers.get(BOUNDARY_HEADER)).toBe('changed')
  })
})

describe('native POST mutation, called remotely', () => {
  // `createActivityCode` (learner) and `createRole` (admin): form actions whose
  // arguments travel as one FormData envelope (see `@/lib/server-action`).
  const envelope = (fields: Record<string, string>, args = '[null,"__modulus_form__"]') => {
    const form = new FormData()
    for (const [name, value] of Object.entries(fields)) form.set(name, value)
    form.set('__args', args)
    return form
  }
  const createActivityCode = () => envelope({ name: 'Forged code', description: 'forged' })

  test('without an expected principal → 409 changed', async () => {
    const response = await callFormFn(
      'createActivityCodeFn',
      createActivityCode(),
      undefined,
      `user_session=${await learnerToken()}`
    )
    expect(response.status).toBe(409)
    expect(response.headers.get(BOUNDARY_HEADER)).toBe('changed')
  })

  test('naming a different user → 409 changed', async () => {
    const response = await callFormFn(
      'createActivityCodeFn',
      createActivityCode(),
      { expectedPrincipal: { domain: 'user', userId: ADMIN.id } },
      `user_session=${await learnerToken()}`
    )
    expect(response.status).toBe(409)
    expect(response.headers.get(BOUNDARY_HEADER)).toBe('changed')
  })

  test('a malformed envelope → 400', async () => {
    const response = await callFormFn(
      'createActivityCodeFn',
      envelope({ name: 'x' }, '{'),
      { expectedPrincipal: learner },
      `user_session=${await learnerToken()}`
    )
    expect(response.status).toBe(400)
  })

  test('an admin mutation with only a learner session → 401', async () => {
    const response = await callFormFn(
      'createRoleFn',
      envelope({ name: 'Forged', machine_name: 'forged' }),
      { expectedPrincipal: learner },
      `user_session=${await learnerToken()}`
    )
    expect(response.status).toBe(401)
  })

  test('an admin mutation with the admin principal runs and ends with its redirect', async () => {
    const admin = await adminWithPrincipal()
    const response = await callFormFn(
      'createRoleFn',
      envelope({
        name: 'Session Suite Role',
        machine_name: 'session_suite_role',
        description: 'created by the session suite',
      }),
      { expectedPrincipal: admin.principal },
      `admin_session=${admin.token}`
    )
    expect(response.status).toBe(200)
    const body = await response.text()
    expect(body).toContain('redirect')
    expect(body).toContain('/admin/roles')
  })

  test('a learner mutation with only an admin session → 401', async () => {
    const response = await callFormFn(
      'createActivityCodeFn',
      createActivityCode(),
      { expectedPrincipal: (await adminWithPrincipal()).principal },
      `admin_session=${await adminToken()}`
    )
    expect(response.status).toBe(401)
  })
})

describe('CSRF origin fallback (no Sec-Fetch-Site)', () => {
  // Start checks `Sec-Fetch-Site` first; without it, `Origin` must equal the
  // configured public origin (the fixture's https://modulus.test), not the
  // proxied request URL.
  const call = async (origin: string) => {
    const { serverFnId, request } = await import('./harness')
    const response = await request(`/_serverFn/${serverFnId('getUserSessionFn')}`, {
      headers: { 'x-tsr-serverFn': 'true', origin },
    })
    return response.status
  }

  test('the configured public origin is allowed', async () => {
    expect(await call('https://modulus.test')).toBe(200)
  })

  test('any other origin is refused', async () => {
    expect(await call('http://127.0.0.1')).toBe(403)
  })
})
