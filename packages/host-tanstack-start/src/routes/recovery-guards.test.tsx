/**
 * The recovery decision in the real route guards (revocable-sessions spec:
 * The Recovery Decision; plan Phase 8). Each route module's own `beforeLoad`
 * or `loader` runs in a memory router, in the browser (client navigation), so
 * framing comes from `isFramed()`. A framed learner never reaches sign-in, an
 * ended LTI session at top level is sent to the relaunch view, and an outage
 * always shows the retry view.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import {
  type CapturedRouteOptions,
  mountRouteWithRouter,
  unmountRoute,
} from '@/lib/session/fixtures/mount-route'

const mocks = vi.hoisted(() => ({
  framed: false,
  getUserSessionFn: vi.fn(),
  getAdminSessionFn: vi.fn(),
  renewInBrowser: vi.fn(),
  startActivityFn: vi.fn(),
}))

vi.mock('@tanstack/react-router', async (importActual) => ({
  ...(await importActual<typeof import('@tanstack/react-router')>()),
  createFileRoute: () => (options: CapturedRouteOptions) => options,
}))
vi.mock('@/lib/session/recovery', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/session/recovery')>()),
  isFramed: () => mocks.framed,
}))
vi.mock('@/modules/app/session/session-state', () => ({ getUserSessionFn: mocks.getUserSessionFn }))
vi.mock('@/modules/admin/session/session-state', () => ({
  getAdminSessionFn: mocks.getAdminSessionFn,
}))
vi.mock('@/lib/session/browser-renewal', () => ({ renewInBrowser: mocks.renewInBrowser }))
vi.mock('@/modules/app/activity/start-activity-fn', () => ({
  startActivityFn: mocks.startActivityFn,
}))

import { createRoute as adminAuthedRoute } from './$lng/_admin/admin/_authed/route.route'
import { createRoute as authRoute } from './$lng/_auth/route.route'
import { createRoute as startActivityRoute } from './$lng/_forms/start-activity/$.route'

const options = (route: unknown) => route as CapturedRouteOptions
const RETRY = "We couldn't restore your session"
const RELAUNCH = 'Please relaunch the activity from'

const snapshot = (fields: object) => ({
  session: null,
  renewable: false,
  unavailable: false,
  framed: false,
  ...fields,
})

afterEach(unmountRoute)
beforeEach(() => {
  vi.clearAllMocks()
  mocks.framed = false
})

describe('learner layout (_auth)', () => {
  const mount = () =>
    mountRouteWithRouter(
      options(authRoute('/$lng/_auth' as never)),
      '/$lng/dashboard',
      '/en/dashboard'
    )

  test.each([undefined, { origin: 'lti' }, { origin: 'other' }])(
    'a framed visitor without a session (hint %j) sees relaunch, never sign-in',
    async (hint) => {
      mocks.framed = true
      mocks.getUserSessionFn.mockResolvedValue(snapshot(hint == null ? {} : { hint }))

      const { text, router } = await mount()

      expect(text()).toContain(RELAUNCH)
      expect(text()).not.toContain('learner sign-in')
      expect(router.state.location.pathname).toBe('/en/dashboard')
    }
  )

  test('an ended LTI session at top level goes to sign-in with ended=lti', async () => {
    mocks.getUserSessionFn.mockResolvedValue(snapshot({ hint: { origin: 'lti' } }))

    const { router } = await mount()

    expect(router.state.location.pathname).toBe('/sign-in')
    expect(router.state.location.search).toMatchObject({ ended: 'lti' })
  })

  test('an ended non-LTI session at top level goes to plain sign-in', async () => {
    mocks.getUserSessionFn.mockResolvedValue(snapshot({ hint: { origin: 'other' } }))

    const { router, text } = await mount()

    expect(text()).toContain('learner sign-in')
    expect(router.state.location.search).not.toHaveProperty('ended')
  })

  test('no session and no hint at top level goes to sign-in with the relaunch note', async () => {
    mocks.getUserSessionFn.mockResolvedValue(snapshot({}))

    const { router } = await mount()

    expect(router.state.location.search).toMatchObject({ ended: 'unknown' })
  })

  test.each([false, true])('an outage always shows retry (framed: %s)', async (framed) => {
    mocks.framed = framed
    mocks.getUserSessionFn.mockResolvedValue(snapshot({ unavailable: true }))

    const { text, router } = await mount()

    expect(text()).toContain(RETRY)
    expect(router.state.location.pathname).toBe('/en/dashboard')
  })

  test('a terminal renewal in a frame shows relaunch, with the renewal hint', async () => {
    mocks.framed = true
    mocks.getUserSessionFn.mockResolvedValue(snapshot({ renewable: true }))
    mocks.renewInBrowser.mockResolvedValue({ status: 'terminal', hint: { origin: 'other' } })

    const { text } = await mount()

    expect(text()).toContain(RELAUNCH)
  })
})

describe('admin layout (_authed)', () => {
  const mount = () =>
    mountRouteWithRouter(
      options(adminAuthedRoute('/$lng/_admin/admin/_authed' as never)),
      '/$lng/admin/users',
      '/en/admin/users'
    )

  test('an admin replay goes to admin sign-in with ended=replay', async () => {
    mocks.getAdminSessionFn.mockResolvedValue(
      snapshot({ hint: { origin: 'other', cause: 'replay' } })
    )

    const { router, text } = await mount()

    expect(text()).toContain('admin sign-in')
    expect(router.state.location.search).toMatchObject({ ended: 'replay' })
  })

  test.each([undefined, { origin: 'other' }])(
    'any other admin end goes to plain admin sign-in (hint %j), framed or not',
    async (hint) => {
      mocks.framed = true
      mocks.getAdminSessionFn.mockResolvedValue(snapshot(hint == null ? {} : { hint }))

      const { router, text } = await mount()

      expect(text()).toContain('admin sign-in')
      expect(router.state.location.search).not.toHaveProperty('ended')
    }
  )
})

describe('non-LTI launch (start-activity)', () => {
  const mount = () =>
    mountRouteWithRouter(
      options(startActivityRoute('/$lng/_forms/start-activity/$' as never)),
      '/start-activity/$',
      '/start-activity/session-code/https%3A/content.test/activity'
    )

  test('an ended LTI session shows relaunch', async () => {
    mocks.getUserSessionFn.mockResolvedValue(snapshot({ hint: { origin: 'lti' } }))

    const { text } = await mount()

    expect(text()).toContain(RELAUNCH)
    expect(mocks.startActivityFn).not.toHaveBeenCalled()
  })

  test.each([undefined, { origin: 'other' }])(
    'other hints and no hint keep needs_user (hint %j)',
    async (hint) => {
      mocks.getUserSessionFn.mockResolvedValue(snapshot(hint == null ? {} : { hint }))

      const { text } = await mount()

      expect(text()).toContain('page')
      expect(text()).not.toContain(RELAUNCH)
      expect(mocks.startActivityFn).not.toHaveBeenCalled()
    }
  )
})
