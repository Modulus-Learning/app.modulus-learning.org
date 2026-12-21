/**
 * Sign-out, sign-in and the password-change step (revocable-sessions spec:
 * Sign-Out, Admin Sign-In, Password Changes), with core and Start's cookie
 * helpers mocked. Session cookies are configured `SameSite=None; Secure`, as
 * inside the Canvas frame, so every deletion must carry those attributes.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  cookies: {} as Record<string, string | undefined>,
  setCookie: vi.fn(),
  endSession: { user: vi.fn(), admin: vi.fn() },
  signIn: { user: vi.fn(), admin: vi.fn() },
  getCoreCommands: vi.fn(),
}))

vi.mock('@tanstack/react-start/server', () => ({
  getCookie: (name: string) => mocks.cookies[name],
  setCookie: mocks.setCookie,
  getRequestHeader: () => undefined,
}))
vi.mock('@/config', () => {
  const setting = (name: string, sameSite: 'none' | 'lax', httpOnly = true) => ({
    name,
    sameSite,
    httpOnly,
    secure: sameSite === 'none',
  })
  return {
    getServerConfig: () => ({
      cookies: {
        userSession: setting('user_session', 'none'),
        userRefresh: setting('user_refresh', 'none'),
        adminSession: setting('admin_session', 'lax'),
        adminRefresh: setting('admin_refresh', 'lax'),
        flash: setting('flash', 'none', false),
      },
    }),
  }
})
vi.mock('@/lib/core/start-adapter', () => ({
  getCoreCommands: mocks.getCoreCommands,
  getCoreRequestContext: () => ({ requestId: 'r1' }),
}))

import { ServerRedirect } from '@/lib/server-request'
import {
  signInAdmin,
  signInAfterPasswordChange,
  signInUser,
  signOutDomain,
} from './password-sign-in.server'

const fakeJwt = (payload: object) =>
  [{ alg: 'none' }, payload]
    .map((part) => Buffer.from(JSON.stringify(part)).toString('base64url'))
    .concat('sig')
    .join('.')

const tokens = (payload: object) => ({
  access: { token: fakeJwt(payload), expiration_in_ms: Date.now() + 60_000 },
  refresh: { token: 'refresh-token', expiration_in_ms: Date.now() + 120_000 },
  remember_me: false,
})

const deletions = () =>
  mocks.setCookie.mock.calls
    .filter(([, value]) => value === '')
    .map(([name, , options]) => ({ name, ...options }))

beforeEach(() => {
  vi.clearAllMocks()
  mocks.cookies = {}
  mocks.getCoreCommands.mockResolvedValue({
    app: { session: { endSession: mocks.endSession.user, signInPassword: mocks.signIn.user } },
    admin: { session: { endSession: mocks.endSession.admin, signInPassword: mocks.signIn.admin } },
  })
})

describe('signOutDomain', () => {
  const learnerDeletions = [
    {
      name: 'user_session',
      path: '/',
      sameSite: 'none',
      secure: true,
      httpOnly: true,
      expires: new Date(0),
      maxAge: 0,
    },
    {
      name: 'user_refresh',
      path: '/',
      sameSite: 'none',
      secure: true,
      httpOnly: true,
      expires: new Date(0),
      maxAge: 0,
    },
  ]

  test('presents the refresh cookie, then the access cookie, clears both cookies, confirmed', async () => {
    mocks.cookies = { user_session: 'access', user_refresh: 'refresh' }
    mocks.endSession.user
      .mockResolvedValueOnce({ ok: true, data: { ended: true } })
      .mockResolvedValueOnce({ ok: true, data: { ended: false } })

    expect(await signOutDomain('user')).toEqual({ redirectTo: '/', confirmed: true })
    expect(mocks.endSession.user.mock.calls.map(([, request]) => request)).toEqual([
      { token: 'refresh' },
      { token: 'access' },
    ])
    expect(deletions()).toEqual(learnerDeletions)
  })

  test('uses the access cookie when there is no refresh cookie', async () => {
    mocks.cookies = { admin_session: 'access' }
    mocks.endSession.admin.mockResolvedValue({ ok: true, data: { ended: false } })

    expect(await signOutDomain('admin')).toEqual({ redirectTo: '/', confirmed: true })
    expect(mocks.endSession.admin).toHaveBeenCalledWith(expect.anything(), { token: 'access' })
    expect(deletions().map((d) => [d.name, d.sameSite, d.secure])).toEqual([
      ['admin_session', 'lax', false],
      ['admin_refresh', 'lax', false],
    ])
  })

  test.each([
    ['ended nothing', { ok: true, data: { ended: false } }],
    ['was refused', { ok: false, error: { code: 'ERR_UNAUTHORIZED' } }],
  ])('falls back to the access cookie when the refresh cookie %s', async (_label, first) => {
    mocks.cookies = { user_session: 'access', user_refresh: 'stale-refresh' }
    mocks.endSession.user
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce({ ok: true, data: { ended: true } })

    expect(await signOutDomain('user')).toEqual({ redirectTo: '/', confirmed: true })
    expect(mocks.endSession.user.mock.calls.map(([, request]) => request)).toEqual([
      { token: 'stale-refresh' },
      { token: 'access' },
    ])
    expect(deletions()).toEqual(learnerDeletions)
  })

  test.each([
    ['user', { user_session: 'access-a', user_refresh: 'refresh-b' }],
    ['admin', { admin_session: 'access-a', admin_refresh: 'refresh-b' }],
  ] as const)(
    'a %s refresh cookie naming another live session also ends the access cookie session',
    async (domain, cookies) => {
      mocks.cookies = cookies
      mocks.endSession[domain].mockResolvedValue({ ok: true, data: { ended: true } })

      expect(await signOutDomain(domain)).toEqual({ redirectTo: '/', confirmed: true })
      expect(mocks.endSession[domain].mock.calls.map(([, request]) => request)).toEqual([
        { token: 'refresh-b' },
        { token: 'access-a' },
      ])
    }
  )

  test('an outage on the access cookie is unconfirmed', async () => {
    mocks.cookies = { user_session: 'access', user_refresh: 'refresh' }
    mocks.endSession.user
      .mockResolvedValueOnce({ ok: true, data: { ended: true } })
      .mockResolvedValueOnce({ ok: false, error: { code: 'ERR_DATABASE' } })

    expect(await signOutDomain('user')).toEqual({
      redirectTo: '/?signed_out=unconfirmed',
      confirmed: false,
    })
    expect(deletions()).toEqual(learnerDeletions)
  })

  test('an outage on the refresh cookie is unconfirmed, without trying the access cookie', async () => {
    mocks.cookies = { user_session: 'access', user_refresh: 'refresh' }
    mocks.endSession.user.mockResolvedValue({ ok: false, error: { code: 'ERR_DATABASE' } })

    expect(await signOutDomain('user')).toEqual({
      redirectTo: '/?signed_out=unconfirmed',
      confirmed: false,
    })
    expect(mocks.endSession.user).toHaveBeenCalledOnce()
  })

  test('no session cookie: nothing to end, cookies still cleared, confirmed', async () => {
    expect(await signOutDomain('user')).toEqual({ redirectTo: '/', confirmed: true })
    expect(mocks.getCoreCommands).not.toHaveBeenCalled()
    expect(deletions()).toEqual(learnerDeletions)
  })

  test.each([
    ['ERR_DATABASE', async () => ({ ok: false, error: { code: 'ERR_DATABASE' } })],
    ['ERR_UNHANDLED', async () => ({ ok: false, error: { code: 'ERR_UNHANDLED' } })],
    [
      'a throw',
      async () => {
        throw new Error('connection refused')
      },
    ],
  ])('%s: unconfirmed, redirected with the notice, cookies still cleared', async (_label, end) => {
    mocks.cookies = { user_refresh: 'refresh' }
    mocks.endSession.user.mockImplementation(end)

    expect(await signOutDomain('user')).toEqual({
      redirectTo: '/?signed_out=unconfirmed',
      confirmed: false,
    })
    expect(deletions()).toEqual(learnerDeletions)
  })

  test('another refusal (nothing left to end) is still confirmed', async () => {
    mocks.cookies = { user_refresh: 'refresh' }
    mocks.endSession.user.mockResolvedValue({ ok: false, error: { code: 'ERR_UNAUTHORIZED' } })

    expect(await signOutDomain('user')).toEqual({ redirectTo: '/', confirmed: true })
  })
})

describe('sign-in', () => {
  const credentials = (fields: Record<string, string>) => {
    const form = new FormData()
    for (const [key, value] of Object.entries(fields)) form.set(key, value)
    return form
  }

  test('an admin sign-in presents the admin refresh cookie and returns the new session principal', async () => {
    mocks.cookies = { admin_refresh: 'earlier-admin-refresh' }
    mocks.signIn.admin.mockResolvedValue({
      ok: true,
      data: tokens({ user: { id: 'a1' }, sid: 's2' }),
    })

    const outcome = await signInAdmin(
      credentials({ email: 'a@example.test', password: 'Synthetic-Pass-1' })
    )

    expect(mocks.signIn.admin).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ presentedRefreshToken: 'earlier-admin-refresh' })
    )
    expect(outcome.principal).toEqual({ domain: 'admin', userId: 'a1', sessionId: 's2' })
  })

  test('an admin sign-in without a refresh cookie presents nothing', async () => {
    mocks.signIn.admin.mockResolvedValue({
      ok: true,
      data: tokens({ user: { id: 'a1' }, sid: 's2' }),
    })

    await signInAdmin(credentials({ email: 'a@example.test', password: 'Synthetic-Pass-1' }))

    expect(mocks.signIn.admin.mock.calls[0]?.[1]).not.toHaveProperty('presentedRefreshToken')
  })

  test('a learner sign-in presents nothing, even with an admin refresh cookie, and returns the user principal', async () => {
    mocks.cookies = { admin_refresh: 'admin-refresh', user_refresh: 'user-refresh' }
    mocks.signIn.user.mockResolvedValue({
      ok: true,
      data: tokens({ user: { id: 'u1' }, sid: 's9' }),
    })

    const outcome = await signInUser(
      credentials({ email: 'u@example.test', password: 'Synthetic-Pass-1', callback_url: '' })
    )

    expect(mocks.signIn.user.mock.calls[0]?.[1]).not.toHaveProperty('presentedRefreshToken')
    expect(outcome.principal).toEqual({ domain: 'user', userId: 'u1' })
  })
})

describe('signInAfterPasswordChange', () => {
  // Checkpoint 9 review: `lng` comes from the form, and the URL reaches
  // `window.location.assign`. Only a configured locale becomes a prefix.
  test.each(['/evil.test', '\\evil.test', '//evil.test', 'evil.test', 'fr', '', 'es/../..'])(
    'a malformed or unknown locale (%j) falls back to the same-origin default',
    (lng) => {
      let thrown: unknown
      try {
        signInAfterPasswordChange('user', lng)
      } catch (error) {
        thrown = error
      }
      const url = (thrown as ServerRedirect).url
      expect(url).toBe('/sign-in?ended=password')
      expect(new URL(url, 'https://modulus.test').origin).toBe('https://modulus.test')
    }
  )

  test.each([
    ['user', 'en', '/sign-in?ended=password', 'user_session'],
    ['user', 'es', '/es/sign-in?ended=password', 'user_session'],
    ['admin', 'en', '/admin/sign-in?ended=password', 'admin_session'],
  ] as const)('%s (%s): clears the cookies and redirects to %s', (domain, lng, url, cookie) => {
    let thrown: unknown
    try {
      signInAfterPasswordChange(domain, lng)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ServerRedirect)
    expect((thrown as ServerRedirect).url).toBe(url)
    expect(deletions().map((d) => d.name)).toContain(cookie)
    expect(deletions()).toHaveLength(2)
  })
})
