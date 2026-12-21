import { afterEach, describe, expect, test } from 'vitest'

import { mountRoute, mountRouteWithRouter, unmountRoute } from './fixtures/mount-route'
import { RECOVERY_MESSAGES } from './recovery'
import {
  SESSION_RENEWAL_RETRY_MESSAGE,
  SESSION_UNAVAILABLE_MESSAGE,
  SessionEndedError,
  SessionUnavailableError,
} from './replay'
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
    // A failed renewal is a retry, never recovery (Checkpoint 6 review).
    ['a transient SessionEndedError', new SessionEndedError('transient')],
    ['a plain Error carrying its message', new Error(SESSION_RENEWAL_RETRY_MESSAGE)],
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

describe('SessionGuardError for an ended session', () => {
  const RELAUNCH = 'Please relaunch the activity from'
  const renderEnded = async (error: unknown) => {
    const mounted = await mountRouteWithRouter(
      {
        loader: async () => {
          throw error
        },
        errorComponent: SessionGuardError,
      },
      '/guarded',
      '/guarded?x=1'
    )
    const link = document.querySelector('main a')
    return { text: mounted.text(), href: link?.getAttribute('href') ?? null }
  }

  test.each([
    ['the class', new SessionEndedError('terminal', undefined, 'user', 'relaunch')],
    ['the message Start sends', new Error(RECOVERY_MESSAGES.relaunch)],
  ])('relaunch (%s) → the relaunch view, no sign-in link', async (_label, error) => {
    const { text, href } = await renderEnded(error)
    expect(text).toContain(RELAUNCH)
    expect(href).toBeNull()
  })

  test('relaunch-or-sign-in → the relaunch view with a link back to sign-in', async () => {
    const { text, href } = await renderEnded(
      new SessionEndedError('terminal', { origin: 'lti' }, 'user', 'relaunch-or-sign-in')
    )
    expect(text).toContain(RELAUNCH)
    expect(href).toBe('/sign-in?callbackUrl=%2Fguarded%3Fx%3D1')
  })

  test('an admin replay → the explanation and admin sign-in with ended=replay', async () => {
    const { text, href } = await renderEnded(
      new SessionEndedError('terminal', { origin: 'other', cause: 'replay' }, 'admin')
    )
    expect(text).toContain(RECOVERY_MESSAGES['sign-in-after-replay'])
    expect(href).toBe('/admin/sign-in?callbackUrl=%2Fguarded%3Fx%3D1&ended=replay')
  })

  test('a learner with no hint, by message → the note and sign-in with ended=unknown', async () => {
    const { text, href } = await renderEnded(
      new Error(RECOVERY_MESSAGES['sign-in-with-relaunch-note'])
    )
    expect(text).toContain('Came from Canvas?')
    expect(href).toBe('/sign-in?callbackUrl=%2Fguarded%3Fx%3D1&ended=unknown')
  })

  test("a terminal SessionEndedError's message is its recovery's", () => {
    expect(new SessionEndedError('terminal', { origin: 'other' }, 'user').message).toBe(
      RECOVERY_MESSAGES['sign-in']
    )
    expect(
      new SessionEndedError('terminal', { origin: 'other', cause: 'replay' }, 'admin').recovery
    ).toBe('sign-in-after-replay')
    expect(new SessionEndedError('transient').recovery).toBeUndefined()
  })
})
