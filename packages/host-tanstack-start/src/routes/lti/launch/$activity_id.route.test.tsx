import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import {
  type CapturedRouteOptions,
  mountRoute,
  unmountRoute,
} from '@/lib/session/fixtures/mount-route'
import { SESSION_UNAVAILABLE_MESSAGE } from '@/lib/session/replay'

const mocks = vi.hoisted(() => ({
  getUserSessionFn: vi.fn(),
  getActivityLaunchViewFn: vi.fn(),
}))

// `createFileRoute(path)(options)` hands back the module's own options, which
// the test mounts in a memory router.
vi.mock('@tanstack/react-router', async (importActual) => ({
  ...(await importActual<typeof import('@tanstack/react-router')>()),
  createFileRoute: () => (options: CapturedRouteOptions) => options,
}))
vi.mock('@/modules/app/session/session-state', () => ({ getUserSessionFn: mocks.getUserSessionFn }))
vi.mock('@/modules/app/activity/activity-launch-view-fn', () => ({
  getActivityLaunchViewFn: mocks.getActivityLaunchViewFn,
}))

import { createRoute } from './$activity_id.route'

const activityId = '019c2d8e-9f01-7a4e-9c2f-2b7c1d9a5e11'
const scopeId = '019c2d8e-842a-7715-a323-a7e31427db2d'
const options = createRoute('/lti/launch/$activity_id' as never) as unknown as CapturedRouteOptions
const mount = () =>
  mountRoute(options, '/lti/launch/$activity_id', `/lti/launch/${activityId}?scope_id=${scopeId}`)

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
  mocks.getActivityLaunchViewFn.mockResolvedValue({ status: 'needs_user' })
})

describe('LTI launch route during a session outage', () => {
  test('an unavailable snapshot renders retry, not needs_user', async () => {
    mocks.getUserSessionFn.mockResolvedValue(snapshot({ unavailable: true }))

    expect(await mount()).toContain(RETRY)
  })

  test('the launch view rejecting with the outage (as Start sends it) renders retry', async () => {
    mocks.getUserSessionFn.mockResolvedValue(snapshot({}))
    mocks.getActivityLaunchViewFn.mockRejectedValue(new Error(SESSION_UNAVAILABLE_MESSAGE))

    expect(await mount()).toContain(RETRY)
  })

  test('an anonymous visitor still reaches the page (which shows needs_user)', async () => {
    mocks.getUserSessionFn.mockResolvedValue(snapshot({}))

    const text = await mount()
    expect(text).toContain('page')
    expect(text).not.toContain(RETRY)
  })
})
