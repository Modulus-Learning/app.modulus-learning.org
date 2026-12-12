import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import {
  type CapturedRouteOptions,
  mountRoute,
  unmountRoute,
} from '@/lib/session/fixtures/mount-route'
import { SESSION_UNAVAILABLE_MESSAGE, SessionUnavailableError } from '@/lib/session/replay'

const mocks = vi.hoisted(() => ({
  getUserSessionFn: vi.fn(),
  listActivityCodesFn: vi.fn(),
  renewInBrowser: vi.fn(),
}))

// `createFileRoute(path)(options)` hands back the module's own options, which
// the test mounts in a memory router.
vi.mock('@tanstack/react-router', async (importActual) => ({
  ...(await importActual<typeof import('@tanstack/react-router')>()),
  createFileRoute: () => (options: CapturedRouteOptions) => options,
}))
vi.mock('@/modules/app/session/session-state', () => ({ getUserSessionFn: mocks.getUserSessionFn }))
vi.mock('@/modules/app/activities/activity-codes-fn', () => ({
  listActivityCodesFn: mocks.listActivityCodesFn,
}))
vi.mock('@/lib/session/browser-renewal', () => ({ renewInBrowser: mocks.renewInBrowser }))
const framing = vi.hoisted(() => ({ framed: false }))
vi.mock('@/lib/session/recovery', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/session/recovery')>()),
  isFramed: () => framing.framed,
}))

import { createRoute } from './deep-link.route'

const options = createRoute('/lti/deep-link' as never) as unknown as CapturedRouteOptions
const mount = () => mountRoute(options, '/lti/deep-link', '/lti/deep-link?id=launch-1')

const RETRY = "We couldn't restore your session"
const snapshot = (fields: object) => ({
  session: null,
  renewable: false,
  unavailable: false,
  framed: true,
  ...fields,
})

afterEach(unmountRoute)
beforeEach(() => {
  vi.clearAllMocks()
  framing.framed = false
})

describe('LTI deep-link route during a session outage', () => {
  test('an unavailable snapshot renders retry, not "Unauthenticated"', async () => {
    mocks.getUserSessionFn.mockResolvedValue(snapshot({ unavailable: true, renewable: true }))

    const text = await mount()

    expect(text).toContain(RETRY)
    expect(text).not.toContain('Unauthenticated')
    expect(mocks.renewInBrowser).not.toHaveBeenCalled()
    expect(mocks.listActivityCodesFn).not.toHaveBeenCalled()
  })

  test.each([
    ['SessionUnavailableError', new SessionUnavailableError()],
    ['the error Start sends across the wire', new Error(SESSION_UNAVAILABLE_MESSAGE)],
  ])('listActivityCodesFn rejecting with %s renders retry', async (_label, error) => {
    mocks.getUserSessionFn.mockResolvedValue(snapshot({ session: { user: { id: 'u1' } } }))
    mocks.listActivityCodesFn.mockRejectedValue(error)

    const text = await mount()

    expect(text).toContain(RETRY)
    expect(text).not.toContain('Unauthenticated')
  })

  test('a live session still shows the page', async () => {
    mocks.getUserSessionFn.mockResolvedValue(snapshot({ session: { user: { id: 'u1' } } }))
    mocks.listActivityCodesFn.mockResolvedValue({ activity_codes: [] })

    expect(await mount()).toContain('page')
  })
})

describe('LTI deep-link route without a session', () => {
  test.each([undefined, { origin: 'lti' }, { origin: 'other' }])(
    'framed (hint %j) → the relaunch view, not "Unauthenticated"',
    async (hint) => {
      framing.framed = true
      mocks.getUserSessionFn.mockResolvedValue(snapshot(hint == null ? {} : { hint }))

      const text = await mount()

      expect(text).toContain('Please relaunch the activity from')
      expect(text).not.toContain('Unauthenticated')
      expect(mocks.listActivityCodesFn).not.toHaveBeenCalled()
    }
  )
})
