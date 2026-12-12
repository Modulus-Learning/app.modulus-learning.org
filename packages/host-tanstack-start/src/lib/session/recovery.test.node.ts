import { describe, expect, test } from 'vitest'

import {
  endedParamFor,
  isFramed,
  isRelaunch,
  RECOVERY_MESSAGES,
  type Recovery,
  recoveryFor,
  recoveryFromMessage,
  signInPageRecovery,
} from './recovery'
import type { SessionHint } from './state'

const LTI: SessionHint = { origin: 'lti' }
const OTHER: SessionHint = { origin: 'other' }
const LTI_REPLAY: SessionHint = { origin: 'lti', cause: 'replay' }
const ADMIN_REPLAY: SessionHint = { origin: 'other', cause: 'replay' }

// One case per row of the spec's table (The Recovery Decision).
describe('recoveryFor', () => {
  test.each([undefined, LTI, OTHER, LTI_REPLAY])('user, framed, hint %j → relaunch', (hint) => {
    expect(recoveryFor({ domain: 'user', framed: true, hint })).toBe('relaunch')
  })

  test.each([LTI, LTI_REPLAY])('user, top level, lti hint %j → relaunch with sign-in', (hint) => {
    expect(recoveryFor({ domain: 'user', framed: false, hint })).toBe('relaunch-or-sign-in')
  })

  test.each([OTHER, { origin: 'other', cause: 'replay' } as SessionHint])(
    'user, top level, other hint %j → sign-in',
    (hint) => {
      expect(recoveryFor({ domain: 'user', framed: false, hint })).toBe('sign-in')
    }
  )

  test('user, top level, no hint → sign-in with the relaunch note', () => {
    expect(recoveryFor({ domain: 'user', framed: false })).toBe('sign-in-with-relaunch-note')
  })

  test.each([true, false])(
    'admin, replay (framed: %s) → sign-in explaining the replay',
    (framed) => {
      expect(recoveryFor({ domain: 'admin', framed, hint: ADMIN_REPLAY })).toBe(
        'sign-in-after-replay'
      )
    }
  )

  test.each([
    [undefined, true],
    [undefined, false],
    [OTHER, false],
    [LTI, true],
  ])('admin, otherwise (hint %j, framed %s) → sign-in', (hint, framed) => {
    expect(recoveryFor({ domain: 'admin', framed, hint })).toBe('sign-in')
  })
})

describe('what a recovery carries', () => {
  test('only the two relaunch recoveries show the relaunch view', () => {
    expect(isRelaunch('relaunch')).toBe(true)
    expect(isRelaunch('relaunch-or-sign-in')).toBe(true)
    expect(isRelaunch('sign-in')).toBe(false)
    expect(isRelaunch('sign-in-with-relaunch-note')).toBe(false)
    expect(isRelaunch('sign-in-after-replay')).toBe(false)
  })

  test('the ?ended= value each redirect to sign-in carries', () => {
    expect(endedParamFor('relaunch-or-sign-in')).toBe('lti')
    expect(endedParamFor('sign-in-with-relaunch-note')).toBe('unknown')
    expect(endedParamFor('sign-in-after-replay')).toBe('replay')
    expect(endedParamFor('sign-in')).toBeUndefined()
  })

  test('every message is distinct, so a message names its recovery', () => {
    const recoveries = Object.keys(RECOVERY_MESSAGES) as Recovery[]
    expect(new Set(Object.values(RECOVERY_MESSAGES)).size).toBe(recoveries.length)
    for (const recovery of recoveries) {
      expect(recoveryFromMessage(RECOVERY_MESSAGES[recovery])).toBe(recovery)
    }
    expect(recoveryFromMessage('Unauthenticated')).toBeUndefined()
  })

  test('the replay explanation says why the session ended', () => {
    expect(RECOVERY_MESSAGES['sign-in-after-replay']).toContain('security reasons')
    expect(RECOVERY_MESSAGES['sign-in-with-relaunch-note']).toContain('Came from Canvas?')
  })
})

describe('signInPageRecovery (the sign-in page backstop)', () => {
  test.each([null, 'lti', 'unknown', 'replay', 'other'])(
    'a framed visitor sees relaunch whatever ?ended= says (%j)',
    (ended) => {
      expect(signInPageRecovery({ framed: true, ended })).toBe('relaunch')
    }
  )

  test('at top level, ?ended= replays the layout recovery', () => {
    expect(signInPageRecovery({ framed: false, ended: 'lti' })).toBe('relaunch-or-sign-in')
    expect(signInPageRecovery({ framed: false, ended: 'unknown' })).toBe(
      'sign-in-with-relaunch-note'
    )
  })

  test('a plain visit, or an unknown ?ended=, is an ordinary sign-in', () => {
    expect(signInPageRecovery({ framed: false, ended: null })).toBe('sign-in')
    expect(signInPageRecovery({ framed: false, ended: 'replay' })).toBe('sign-in')
    expect(signInPageRecovery({ framed: false, ended: 'anything' })).toBe('sign-in')
  })
})

test('isFramed is false outside a browser: server code reads Sec-Fetch-Dest instead', () => {
  expect(isFramed()).toBe(false)
})
