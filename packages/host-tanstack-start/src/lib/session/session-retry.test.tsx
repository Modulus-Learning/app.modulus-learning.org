import { afterEach, describe, expect, test } from 'vitest'

import { mountRoute, unmountRoute } from './fixtures/mount-route'
import { SESSION_UNAVAILABLE_MESSAGE, SessionUnavailableError } from './replay'
import { SessionRenewalUnavailable } from './route-guard'
import { SessionGuardError } from './session-retry'

afterEach(unmountRoute)

const RETRY = "We couldn't restore your session"

const renderFailure = (error: unknown) =>
  mountRoute(
    {
      loader: async () => {
        throw error
      },
      errorComponent: SessionGuardError,
    },
    '/guarded',
    '/guarded'
  )

describe('SessionGuardError', () => {
  test.each([
    ['SessionUnavailableError', new SessionUnavailableError()],
    ['SessionRenewalUnavailable', new SessionRenewalUnavailable('user')],
    // Start's ShallowErrorPlugin sends only the message across the wire.
    ['a plain Error carrying the outage message', new Error(SESSION_UNAVAILABLE_MESSAGE)],
    [
      'a plain Error carrying the renewal message',
      new Error(new SessionRenewalUnavailable('admin').message),
    ],
  ])('renders the retry view for %s', async (_label, error) => {
    const text = await renderFailure(error)
    expect(text).toContain(RETRY)
    expect(text).toContain('Try again')
    expect(text).not.toContain('page')
  })

  test('renders the default error view for anything else', async () => {
    const text = await renderFailure(new Error('Unauthenticated'))
    expect(text).not.toContain(RETRY)
  })
})
