import { beforeEach, describe, expect, test, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  cookies: {} as Record<string, string | undefined>,
  getCoreCommands: vi.fn(),
  userCheck: vi.fn(),
  adminCheck: vi.fn(),
  logError: vi.fn(),
}))

vi.mock('@tanstack/react-start/server', () => ({
  getCookie: (name: string) => mocks.cookies[name],
}))
vi.mock('@/config', () => ({
  getServerConfig: () => ({
    cookies: {
      userSession: { name: 'user_session' },
      userRefresh: { name: 'user_refresh' },
      adminSession: { name: 'admin_session' },
      adminRefresh: { name: 'admin_refresh' },
    },
  }),
}))
vi.mock('@/lib/core/instance', () => ({ getCoreCommands: mocks.getCoreCommands }))
vi.mock('@/lib/server-logger', () => ({
  getServerLogger: () => ({ error: mocks.logError, warn: vi.fn(), info: vi.fn() }),
}))

import { getAdminSessionState, getUserSessionState } from './context'

const payload = { typ: 'access', dom: 'user', sid: 's1', user: { id: 'u1' }, abilities: [] }

beforeEach(() => {
  vi.clearAllMocks()
  mocks.cookies = {}
  mocks.getCoreCommands.mockResolvedValue({
    app: { session: { checkAccess: mocks.userCheck } },
    admin: { session: { checkAccess: mocks.adminCheck } },
  })
})

describe('getUserSessionState (core checkAccess)', () => {
  test('no access cookie: no core call, renewable or anonymous by the refresh cookie', async () => {
    mocks.cookies = { user_refresh: 'refresh' }
    expect(await getUserSessionState()).toEqual({ status: 'renewable' })
    mocks.cookies = {}
    expect(await getUserSessionState()).toEqual({ status: 'anonymous' })
    expect(mocks.userCheck).not.toHaveBeenCalled()
  })

  test('passes the access cookie to checkAccess and classifies a live session', async () => {
    mocks.cookies = { user_session: 'access-token' }
    mocks.userCheck.mockResolvedValue({
      ok: true,
      data: { status: 'valid', payload, expires_at_ms: 1_000, session_version: 3 },
    })

    expect(await getUserSessionState()).toEqual({
      status: 'valid',
      session: payload,
      expiresAtMs: 1_000,
      sessionVersion: 3,
    })
    expect(mocks.userCheck).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: expect.any(String) }),
      {
        accessToken: 'access-token',
      }
    )
  })

  test('an ended session is anonymous with its hint, even with a refresh cookie', async () => {
    mocks.cookies = { user_session: 'access-token', user_refresh: 'refresh' }
    mocks.userCheck.mockResolvedValue({ ok: true, data: { status: 'ended', origin: 'lti' } })

    expect(await getUserSessionState()).toEqual({ status: 'anonymous', hint: { origin: 'lti' } })
  })

  test.each([
    ['ERR_DATABASE', 'ERR_DATABASE'],
    ['an unexpected code', 'ERR_SOMETHING_ELSE'],
  ])('a checkAccess error (%s) is unavailable, never anonymous', async (_label, code) => {
    mocks.cookies = { user_session: 'access-token' }
    mocks.userCheck.mockResolvedValue({ ok: false, error: { code, message: 'x' } })

    expect(await getUserSessionState()).toEqual({ status: 'unavailable' })
  })

  test('a thrown error (core failing to start) is unavailable, and is logged', async () => {
    mocks.cookies = { user_session: 'access-token' }
    mocks.getCoreCommands.mockRejectedValue(new Error('pool exhausted'))

    expect(await getUserSessionState()).toEqual({ status: 'unavailable' })
    expect(mocks.logError).toHaveBeenCalledOnce()
  })
})

describe('getAdminSessionState (core checkAccess)', () => {
  test('uses the admin command and cookies', async () => {
    mocks.cookies = { admin_session: 'admin-access' }
    mocks.adminCheck.mockResolvedValue({ ok: true, data: { status: 'ended' } })

    expect(await getAdminSessionState()).toEqual({
      status: 'anonymous',
      hint: { origin: 'other' },
    })
    expect(mocks.adminCheck).toHaveBeenCalledWith(expect.anything(), {
      accessToken: 'admin-access',
    })
    expect(mocks.userCheck).not.toHaveBeenCalled()
  })

  test('an admin checkAccess error is unavailable', async () => {
    mocks.cookies = { admin_session: 'admin-access', admin_refresh: 'refresh' }
    mocks.adminCheck.mockResolvedValue({ ok: false, error: { code: 'ERR_DATABASE' } })

    expect(await getAdminSessionState()).toEqual({ status: 'unavailable' })
  })
})
