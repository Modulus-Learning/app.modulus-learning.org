/**
 * Every session reader outside the session middleware handles an outage
 * explicitly (revocable-sessions spec: Outages Outside the Session
 * Middleware; plan Phase 6.3). One outage case per reader, with the session
 * state mocked to `unavailable`.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  userState: vi.fn(),
  adminState: vi.fn(),
  requestHeaders: {} as Record<string, string | undefined>,
  getCoreCommands: vi.fn(),
}))

// No Start compiler here: a server function is its handler.
vi.mock('@tanstack/react-start', () => {
  const builder = () => {
    const chain = {
      middleware: () => chain,
      validator: () => chain,
      handler: (fn: (opts?: unknown) => unknown) => fn,
    }
    return chain
  }
  return { createServerFn: builder, createMiddleware: builder }
})
vi.mock('@/lib/server-fn', () => ({
  frontendSurfaceMiddleware: {},
  adminSurfaceMiddleware: {},
}))
vi.mock('@tanstack/react-start/server', () => ({
  getRequestHeader: (name: string) => mocks.requestHeaders[name],
  getCookie: vi.fn(),
  setCookie: vi.fn(),
}))
vi.mock('@/lib/session/context', () => ({
  getUserSessionState: mocks.userState,
  getAdminSessionState: mocks.adminState,
}))
vi.mock('@/lib/core/instance', () => ({
  getCoreCommands: mocks.getCoreCommands,
  toUserRequestContext: (session: unknown, sessionVersion: number, requestId: string) => ({
    session,
    sessionVersion,
    requestId,
  }),
  toAdminRequestContext: (session: unknown, requestId: string) => ({ session, requestId }),
}))
vi.mock('@/lib/server-logger', () => ({
  getServerLogger: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn() }),
}))

import { getCoreAdminRequestContext, getCoreUserRequestContext } from '@/lib/core/start-adapter'
import { getAdminSessionFn } from '@/modules/admin/session/session-state'
import { listActivityCodesFn } from '@/modules/app/activities/activity-codes-fn'
import { getActivityLaunchViewFn } from '@/modules/app/activity/activity-launch-view-fn'
import { getUserSessionFn } from '@/modules/app/session/session-state'
import { handlers as sessionEndpoint } from '@/server-routes/auth/session'
import { handlers as deepLinkActivities } from '@/server-routes/lti/deep-link/activities'
import { SessionUnavailableError } from './replay'
import { isSessionUnavailable } from './route-guard'

const session = { user: { id: '01900000-0000-7000-8000-000000000001' } }
const valid = { status: 'valid', session, expiresAtMs: 1, sessionVersion: 1 }

beforeEach(() => {
  vi.clearAllMocks()
  mocks.requestHeaders = {}
  mocks.userState.mockResolvedValue({ status: 'unavailable' })
  mocks.adminState.mockResolvedValue({ status: 'unavailable' })
})

describe('the request-context getters', () => {
  test('throw SessionUnavailableError during an outage', async () => {
    await expect(getCoreUserRequestContext()).rejects.toBeInstanceOf(SessionUnavailableError)
    await expect(getCoreAdminRequestContext()).rejects.toBeInstanceOf(SessionUnavailableError)
  })

  test('still return undefined for no session, and a context for a live one', async () => {
    mocks.userState.mockResolvedValue({ status: 'anonymous', hint: { origin: 'lti' } })
    expect(await getCoreUserRequestContext()).toBeUndefined()
    mocks.userState.mockResolvedValue(valid)
    expect(await getCoreUserRequestContext()).toMatchObject({ session, sessionVersion: 1 })
  })
})

describe('the session snapshots', () => {
  test('learner: unavailable is reported, not read as signed out', async () => {
    expect(await getUserSessionFn()).toEqual({
      session: null,
      renewable: false,
      unavailable: true,
      framed: false,
    })
  })

  test('admin: unavailable is reported, not read as signed out', async () => {
    expect(await getAdminSessionFn()).toEqual({
      session: null,
      renewable: false,
      unavailable: true,
      framed: false,
    })
  })

  test.each(['password', 'google', 'github', 'registration'])(
    'learner: a valid %s session reaches the browser as origin other',
    async (origin) => {
      mocks.userState.mockResolvedValue({ ...valid, session: { ...session, origin } })
      const snapshot = await getUserSessionFn()
      expect(snapshot.session).toEqual({ ...session, origin: 'other' })
      expect(JSON.stringify(snapshot)).not.toContain(origin)
    }
  )

  test('carry the hint, and framed from Sec-Fetch-Dest: iframe', async () => {
    mocks.userState.mockResolvedValue({ status: 'anonymous', hint: { origin: 'lti' } })
    mocks.requestHeaders = { 'sec-fetch-dest': 'iframe' }
    expect(await getUserSessionFn()).toEqual({
      session: null,
      renewable: false,
      unavailable: false,
      hint: { origin: 'lti' },
      framed: true,
    })
    mocks.requestHeaders = { 'sec-fetch-dest': 'document' }
    expect((await getUserSessionFn()).framed).toBe(false)
  })
})

describe('surface-only server functions', () => {
  test('listActivityCodesFn lets the outage propagate (not "Unauthenticated")', async () => {
    const error = await (listActivityCodesFn as () => Promise<unknown>)().catch((e) => e)
    expect(isSessionUnavailable(error)).toBe(true)
    expect(mocks.getCoreCommands).not.toHaveBeenCalled()
  })

  test('getActivityLaunchViewFn lets the outage propagate (not needs_user)', async () => {
    const call = getActivityLaunchViewFn as unknown as (opts: {
      data: { activity_id: string; scope_id: string }
    }) => Promise<unknown>
    const error = await call({ data: { activity_id: 'a', scope_id: 's' } }).catch((e) => e)
    expect(isSessionUnavailable(error)).toBe(true)
    expect(mocks.getCoreCommands).not.toHaveBeenCalled()
  })
})

describe('server routes', () => {
  test('the legacy session endpoint answers 503, no-store, with no body', async () => {
    const response = await sessionEndpoint.GET()
    expect(response.status).toBe(503)
    expect(response.headers.get('Cache-Control')).toContain('no-store')
    expect(await response.text()).toBe('')
  })

  test.each(['password', 'google', 'github', 'registration'])(
    'the legacy session endpoint never shows a raw %s origin',
    async (origin) => {
      mocks.userState.mockResolvedValue({ ...valid, session: { ...session, origin } })
      const response = await sessionEndpoint.GET()
      const body = await response.json()
      expect(body.origin).toBe('other')
      expect(JSON.stringify(body)).not.toContain(origin)
    }
  )

  test('the legacy session endpoint keeps an lti origin', async () => {
    mocks.userState.mockResolvedValue({ ...valid, session: { ...session, origin: 'lti' } })
    expect((await (await sessionEndpoint.GET()).json()).origin).toBe('lti')
  })

  test('the legacy session endpoint still answers null for no session', async () => {
    mocks.userState.mockResolvedValue({ status: 'anonymous' })
    const response = await sessionEndpoint.GET()
    expect(response.status).toBe(200)
    expect(await response.json()).toBeNull()
  })

  test('the deep-link activities route answers 503, not 401', async () => {
    const response = await deepLinkActivities.GET({
      request: new Request('https://gradebook.test/routes/lti/deep-link/activities?id=x'),
    })
    expect(response.status).toBe(503)
    expect(mocks.getCoreCommands).not.toHaveBeenCalled()
  })

  test('the deep-link activities route still answers 401 for no session', async () => {
    mocks.userState.mockResolvedValue({ status: 'anonymous' })
    const response = await deepLinkActivities.GET({
      request: new Request('https://gradebook.test/routes/lti/deep-link/activities?id=x'),
    })
    expect(response.status).toBe(401)
  })
})
