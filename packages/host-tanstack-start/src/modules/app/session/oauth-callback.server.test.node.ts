import { beforeEach, describe, expect, test, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getCookie: vi.fn(),
  setCookie: vi.fn(),
  getCoreCommands: vi.fn(),
  getCoreRequestContext: vi.fn(),
  getServerConfig: vi.fn(),
  getUserSessionState: vi.fn(),
  signInGithub: vi.fn(),
  signInGoogle: vi.fn(),
  getToken: vi.fn(),
  generateAuthUrl: vi.fn(),
}))

vi.mock('@/config', () => ({ getServerConfig: mocks.getServerConfig }))
vi.mock('@tanstack/react-start/server', () => ({
  getCookie: mocks.getCookie,
  setCookie: mocks.setCookie,
}))
vi.mock('@/lib/core/start-adapter', () => ({
  getCoreCommands: mocks.getCoreCommands,
  getCoreRequestContext: mocks.getCoreRequestContext,
  getCoreUserRequestContext: vi.fn(),
}))
vi.mock('@/lib/server-logger', () => ({
  getServerLogger: () => ({ error: vi.fn(), warn: vi.fn() }),
}))
vi.mock('@/lib/session/context', () => ({ getUserSessionState: mocks.getUserSessionState }))
vi.mock('googleapis', () => ({
  google: {
    auth: {
      OAuth2: class {
        getToken = mocks.getToken
        generateAuthUrl = mocks.generateAuthUrl
      },
    },
  },
}))

import { handleGithubCallback, handleGoogleCallback } from './oauth-callback.server'
import { githubAuthorizeUrl, googleAuthorizeUrl } from './oauth-start.server'
import { decodeOAuthStateCookie, encodeOAuthStateCookie, rememberMeFromForm } from './oauth-state'

const COOKIES = {
  userSession: { name: 'user_session', sameSite: 'lax', httpOnly: true, secure: true },
  userRefresh: { name: 'user_refresh', sameSite: 'lax', httpOnly: true, secure: true },
}
const OAUTH = {
  github: {
    client_id: 'github-client',
    client_secret: 'github-secret',
    auth_url: 'https://github.test/login/oauth/authorize',
    access_token_url: 'https://github.test/login/oauth/access_token',
    return_url: 'https://gradebook.test/routes/oauth/github',
  },
  google: {
    client_id: 'google-client',
    client_secret: 'google-secret',
    return_url: 'https://gradebook.test/routes/oauth/google',
  },
}
const TOKENS = {
  access: { token: 'access', expiration_in_ms: 60_000 },
  refresh: { token: 'refresh', expiration_in_ms: 120_000 },
  remember_me: false,
}
const CSRF = '0123456789abcdef0123456789abcdef'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getServerConfig.mockReturnValue({ cookies: COOKIES, oauth: OAUTH })
  mocks.getCoreRequestContext.mockReturnValue({ requestId: 'request-1' })
  mocks.getUserSessionState.mockResolvedValue({ status: 'none' })
  mocks.getCoreCommands.mockResolvedValue({
    app: { session: { signInGithub: mocks.signInGithub, signInGoogle: mocks.signInGoogle } },
  })
  mocks.signInGithub.mockResolvedValue({ ok: true, data: TOKENS })
  mocks.signInGoogle.mockResolvedValue({ ok: true, data: TOKENS })
  mocks.getToken.mockResolvedValue({
    tokens: {
      access_token: 'google-access',
      scope:
        'https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/userinfo.email openid',
    },
  })
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({ access_token: 'github-access', scope: 'read:user', token_type: 'bearer' })
    )
  )
})

const githubCallback = (state: string) =>
  handleGithubCallback(
    new Request(
      `https://gradebook.test/routes/oauth/github?code=code-1&state=${state}&source=/sign-in`
    )
  )

const googleCallback = (csrfToken: string) => {
  const state = Buffer.from(JSON.stringify({ source: '/sign-in', csrfToken })).toString('base64')
  return handleGoogleCallback(
    new Request(
      `https://gradebook.test/routes/oauth/google?code=code-1&state=${encodeURIComponent(state)}`
    )
  )
}

describe('the OAuth state cookie', () => {
  test('round-trips the CSRF value and the Remember me choice', () => {
    expect(decodeOAuthStateCookie(encodeOAuthStateCookie(CSRF, true))).toEqual({
      csrf: CSRF,
      rememberMe: true,
    })
    expect(decodeOAuthStateCookie(encodeOAuthStateCookie(CSRF, false))).toEqual({
      csrf: CSRF,
      rememberMe: false,
    })
  })

  test('reads a cookie without the choice as false', () => {
    expect(decodeOAuthStateCookie(CSRF)).toEqual({ csrf: CSRF, rememberMe: false })
  })

  test('reads a missing cookie as absent', () => {
    expect(decodeOAuthStateCookie(undefined)).toBeUndefined()
    expect(decodeOAuthStateCookie('')).toBeUndefined()
  })

  test('takes the form field as true only when it says so', () => {
    expect(rememberMeFromForm('true')).toBe(true)
    expect(rememberMeFromForm('false')).toBe(false)
    expect(rememberMeFromForm('on')).toBe(false)
    expect(rememberMeFromForm(null)).toBe(false)
  })
})

describe('OAuth start', () => {
  test('github: writes the choice into the state cookie, not the provider URL', () => {
    const url = new URL(githubAuthorizeUrl('/sign-in', '/dashboard', true))

    const [name, value] = mocks.setCookie.mock.calls[0] ?? []
    expect(name).toBe('oauth-github-state')
    const cookie = decodeOAuthStateCookie(value)
    expect(cookie?.rememberMe).toBe(true)
    expect(url.searchParams.get('state')).toBe(cookie?.csrf)
    expect(url.href).not.toMatch(/remember/i)
  })

  test('google: writes the choice into the state cookie, not the provider URL', () => {
    mocks.generateAuthUrl.mockImplementation(
      (options: { state: string }) =>
        `https://accounts.google.test/auth?state=${encodeURIComponent(options.state)}`
    )

    const url = new URL(googleAuthorizeUrl('/sign-in', '/dashboard', false))

    const [name, value] = mocks.setCookie.mock.calls[0] ?? []
    expect(name).toBe('oauth-google-state')
    const cookie = decodeOAuthStateCookie(value)
    expect(cookie?.rememberMe).toBe(false)
    const state = JSON.parse(
      Buffer.from(url.searchParams.get('state') ?? '', 'base64').toString('utf-8')
    )
    expect(state.csrfToken).toBe(cookie?.csrf)
    expect(Object.keys(state).sort()).toEqual(['callbackUrl', 'csrfToken', 'source'])
  })
})

describe('OAuth callback', () => {
  describe.each([
    ['github', githubCallback, mocks.signInGithub],
    ['google', googleCallback, mocks.signInGoogle],
  ] as const)('%s', (_provider, callback, signIn) => {
    test.each([
      ['true', encodeOAuthStateCookie(CSRF, true), true],
      ['false', encodeOAuthStateCookie(CSRF, false), false],
      ['missing', CSRF, false],
    ])('passes remember_me %s from the state cookie to core', async (_label, cookie, expected) => {
      mocks.getCookie.mockReturnValue(cookie)

      const response = await callback(CSRF)

      expect(response.status).toBe(307)
      expect(signIn).toHaveBeenCalledTimes(1)
      expect(signIn.mock.calls[0]?.[1]).toMatchObject({ remember_me: expected })
    })

    test('checks the CSRF value alone, so the whole cookie value is no state', async () => {
      const cookie = encodeOAuthStateCookie(CSRF, true)
      mocks.getCookie.mockReturnValue(cookie)

      const response = await callback(cookie)

      expect(response.headers.get('location')).toMatch(/error=oauth_error/)
      expect(signIn).not.toHaveBeenCalled()
    })
  })
})

describe('OAuth callback during a session outage', () => {
  test.each([
    ['github', githubCallback, '/sign-in?error=unavailable&source=github'],
    ['google', googleCallback, '/sign-in?error=unavailable&source=google'],
  ] as const)(
    '%s: nothing is linked, created or signed in',
    async (_provider, callback, location) => {
      mocks.getCookie.mockReturnValue(encodeOAuthStateCookie(CSRF, true))
      mocks.getUserSessionState.mockResolvedValue({ status: 'unavailable' })

      const response = await callback(CSRF)

      expect(response.status).toBe(307)
      expect(
        new URL(response.headers.get('location') ?? '').pathname +
          new URL(response.headers.get('location') ?? '').search
      ).toBe(location)
      expect(mocks.getCoreCommands).not.toHaveBeenCalled()
      expect(mocks.signInGithub).not.toHaveBeenCalled()
      expect(mocks.signInGoogle).not.toHaveBeenCalled()
      expect(mocks.setCookie).not.toHaveBeenCalled()
    }
  )
})

describe('OAuth callback source', () => {
  const OFF_SITE = ['https://evil.test/login', '//evil.test/login', '/\\evil.test/login']
  const returnedTo = (response: Response) => {
    const url = new URL(response.headers.get('location') ?? '')
    return { origin: url.origin, path: url.pathname + url.search }
  }

  test.each(OFF_SITE)('github: a provider error never redirects off-site (%s)', async (source) => {
    const response = await handleGithubCallback(
      new Request(
        `https://gradebook.test/routes/oauth/github?error=access_denied&source=${encodeURIComponent(source)}`
      )
    )

    expect(response.status).toBe(307)
    expect(returnedTo(response)).toEqual({
      origin: 'https://gradebook.test',
      path: '/?error=oauth_error',
    })
  })

  test.each(OFF_SITE)('google: a provider error never redirects off-site (%s)', async (source) => {
    const state = Buffer.from(JSON.stringify({ source, csrfToken: CSRF })).toString('base64')
    const response = await handleGoogleCallback(
      new Request(
        `https://gradebook.test/routes/oauth/google?error=access_denied&state=${encodeURIComponent(state)}`
      )
    )

    expect(response.status).toBe(307)
    expect(returnedTo(response)).toEqual({
      origin: 'https://gradebook.test',
      path: '/?error=oauth_error',
    })
  })

  test('a same-origin source is kept', async () => {
    const response = await handleGithubCallback(
      new Request('https://gradebook.test/routes/oauth/github?error=access_denied&source=/sign-in')
    )

    expect(returnedTo(response).path).toBe('/sign-in?error=oauth_error')
  })
})

describe('OAuth account link', () => {
  const SESSION = {
    sid: '0193f5a0-0000-7000-8000-000000000001',
    user: { id: '0193f5a0-0000-7000-8000-0000000000aa' },
  }

  test.each([
    ['github', githubCallback, mocks.signInGithub],
    ['google', googleCallback, mocks.signInGoogle],
  ] as const)(
    '%s: a verified learner session sends its user and session ids to core',
    async (_provider, callback, signIn) => {
      mocks.getCookie.mockReturnValue(encodeOAuthStateCookie(CSRF, false))
      mocks.getUserSessionState.mockResolvedValue({
        status: 'valid',
        session: SESSION,
        expiresAtMs: 0,
        sessionVersion: 3,
      })

      await callback(CSRF)

      expect(signIn.mock.calls[0]?.[1]).toMatchObject({
        user_id: SESSION.user.id,
        session_id: SESSION.sid,
      })
    }
  )

  test.each([
    ['github', githubCallback, mocks.signInGithub],
    ['google', googleCallback, mocks.signInGoogle],
  ] as const)(
    '%s: without a session, no link is requested',
    async (_provider, callback, signIn) => {
      mocks.getCookie.mockReturnValue(encodeOAuthStateCookie(CSRF, true))

      await callback(CSRF)

      const credentials = signIn.mock.calls[0]?.[1] as Record<string, unknown>
      expect(credentials).not.toHaveProperty('user_id')
      expect(credentials).not.toHaveProperty('session_id')
    }
  )
})

describe('OAuth callback state check', () => {
  const encodeState = (value: unknown) =>
    encodeURIComponent(Buffer.from(JSON.stringify(value)).toString('base64'))

  // Nothing may happen past the check: no code exchange, no core command
  // (sign-in or account link), no session cookie.
  const expectRefusedBeforeExchange = (response: Response) => {
    expect(response.status).toBe(307)
    expect(response.headers.get('location')).toMatch(
      /error=oauth_error|^https:\/\/gradebook\.test\/$/
    )
    expect(fetch).not.toHaveBeenCalled()
    expect(mocks.getToken).not.toHaveBeenCalled()
    expect(mocks.getCoreCommands).not.toHaveBeenCalled()
    expect(mocks.signInGithub).not.toHaveBeenCalled()
    expect(mocks.signInGoogle).not.toHaveBeenCalled()
    expect(mocks.setCookie).not.toHaveBeenCalled()
  }

  describe('github', () => {
    const callback = (query: string) =>
      handleGithubCallback(
        new Request(`https://gradebook.test/routes/oauth/github?source=/sign-in&${query}`)
      )

    test.each([
      ['no cookie and no state', undefined, 'code=code-1'],
      ['an empty cookie and an empty state', '', 'code=code-1&state='],
      ['a cookie with an empty nonce and an empty state', ':1', 'code=code-1&state='],
      ['a valid cookie and no state', encodeOAuthStateCookie(CSRF, true), 'code=code-1'],
      [
        'a valid cookie and an empty state',
        encodeOAuthStateCookie(CSRF, true),
        'code=code-1&state=',
      ],
      [
        'a valid cookie and a different state',
        encodeOAuthStateCookie(CSRF, true),
        `code=code-1&state=${'f'.repeat(32)}`,
      ],
      [
        'a valid cookie and a shorter state',
        encodeOAuthStateCookie(CSRF, true),
        `code=code-1&state=${CSRF.slice(1)}`,
      ],
      ['no cookie, no state and no code', undefined, ''],
    ])('refuses %s', async (_label, cookie, query) => {
      mocks.getCookie.mockReturnValue(cookie)
      expectRefusedBeforeExchange(await callback(query))
    })

    test('accepts a legacy nonce-only cookie, with Remember me false', async () => {
      mocks.getCookie.mockReturnValue(CSRF)
      const response = await callback(`code=code-1&state=${CSRF}`)
      expect(response.status).toBe(307)
      expect(mocks.signInGithub.mock.calls[0]?.[1]).toMatchObject({ remember_me: false })
    })
  })

  describe('google', () => {
    const callback = (state: string) =>
      handleGoogleCallback(
        new Request(`https://gradebook.test/routes/oauth/google?code=code-1&state=${state}`)
      )

    test.each([
      ['state without a csrfToken and no cookie', undefined, encodeState({ source: '/sign-in' })],
      [
        'an empty csrfToken and a cookie with an empty nonce',
        ':0',
        encodeState({ source: '/sign-in', csrfToken: '' }),
      ],
      [
        'a csrfToken that is not a string',
        encodeOAuthStateCookie(CSRF, true),
        encodeState({ source: '/sign-in', csrfToken: 12345 }),
      ],
      [
        'a source that is not a string',
        encodeOAuthStateCookie(CSRF, true),
        encodeState({ source: { href: '/x' }, csrfToken: CSRF }),
      ],
      [
        'state that is not JSON',
        encodeOAuthStateCookie(CSRF, true),
        encodeURIComponent(Buffer.from('not-json').toString('base64')),
      ],
      ['state that is JSON null', encodeOAuthStateCookie(CSRF, true), encodeState(null)],
      [
        'a valid csrfToken and no cookie',
        undefined,
        encodeState({ source: '/sign-in', csrfToken: CSRF }),
      ],
      [
        'a valid csrfToken and an empty cookie',
        '',
        encodeState({ source: '/sign-in', csrfToken: CSRF }),
      ],
      [
        'a valid csrfToken and a different cookie nonce',
        encodeOAuthStateCookie('f'.repeat(32), true),
        encodeState({ source: '/sign-in', csrfToken: CSRF }),
      ],
    ])('refuses %s', async (_label, cookie, state) => {
      mocks.getCookie.mockReturnValue(cookie)
      expectRefusedBeforeExchange(await callback(state))
    })

    test('accepts a legacy nonce-only cookie, with Remember me false', async () => {
      mocks.getCookie.mockReturnValue(CSRF)
      const response = await callback(encodeState({ source: '/sign-in', csrfToken: CSRF }))
      expect(response.status).toBe(307)
      expect(mocks.signInGoogle.mock.calls[0]?.[1]).toMatchObject({ remember_me: false })
    })
  })
})
