import { afterAll, describe, expect, test } from 'vitest'

import {
  BOUNDARY_HEADER,
  callFormFn,
  callGetFn,
  callPostFn,
  endSessionRow,
  LEARNER,
  learnerSession,
  rawSetCookies,
  request,
  sidOf,
  signInLearner,
  withDatabase,
} from './harness'

// Revocation over HTTP (revocable-sessions spec, Testing: the first two
// cases). A copied cookie stops working once its session ends, whatever its
// own expiry says.

const learner = { domain: 'user', userId: LEARNER.id }

/** What the legacy session endpoint reports for an access cookie. */
const sessionFor = async (accessCookie: string) => {
  const response = await request('/routes/auth/session', {
    headers: { cookie: `user_session=${accessCookie}` },
  })
  expect(response.status).toBe(200)
  return response.json()
}

const learnerVid = () =>
  withDatabase(async (db) => {
    const { rows } = await db.query('SELECT vid FROM users WHERE id = $1', [LEARNER.id])
    return String(rows[0].vid)
  })

/** The learner's own password change, through the real form action. */
const changePassword = async (accessCookie: string, current: string, next: string) => {
  const form = new FormData()
  form.set('id', LEARNER.id)
  form.set('vid', await learnerVid())
  form.set('lng', 'en')
  form.set('current_password', current)
  form.set('new_password', next)
  form.set('confirm_password', next)
  form.set('__args', '[null,"__modulus_form__"]')
  return callFormFn(
    'changePasswordFn',
    form,
    { expectedPrincipal: learner },
    `user_session=${accessCookie}`,
    'appSessionMiddleware'
  )
}

const CHANGED_PASSWORD = 'Synthetic-Learner-2'
let passwordChanged = false

// Leave the seeded learner's password as the other files expect it. The
// change ended every session, so this runs in a new one.
afterAll(async () => {
  if (!passwordChanged) return
  const { token } = await learnerSession()
  const response = await changePassword(token, CHANGED_PASSWORD, LEARNER.password)
  expect(await response.text()).toContain('success')
})

describe('revocation over HTTP', () => {
  test('after sign-out, a copied refresh cookie is refused and the access cookie is anonymous', async () => {
    const { session, refresh } = await signInLearner()
    expect((await sessionFor(session))?.user?.id).toBe(LEARNER.id)

    // Sign-out ends the row (Phase 9 wires this into sign-out itself).
    await endSessionRow(sidOf(session))

    const renewal = await callPostFn('renewUserSession', {}, `user_refresh=${refresh}`)
    expect(renewal.status).toBe(200)
    expect(await renewal.text()).toContain('terminal')
    expect(rawSetCookies(renewal).filter((h) => h.startsWith('user_'))).toEqual([])

    expect(await sessionFor(session)).toBeNull()
  })

  test('after a password change, the old access cookies are refused on the next request', async () => {
    // A real sign-in, and the session that changes the password. The seeded
    // learner holds no roles, so a real token can't change its own password;
    // `learnerSession` carries the learner abilities over a live row.
    const { session } = await signInLearner()
    const changer = await learnerSession()
    expect((await sessionFor(session))?.user?.id).toBe(LEARNER.id)

    const change = await changePassword(changer.token, LEARNER.password, CHANGED_PASSWORD)
    expect(change.status).toBe(200)
    expect(await change.text()).toContain('success')
    passwordChanged = true

    expect(await sessionFor(session)).toBeNull()
    expect(await sessionFor(changer.token)).toBeNull()
    const read = await callGetFn(
      'getActivityCodesFn',
      { data: [], context: { expectedPrincipal: learner } },
      `user_session=${session}`
    )
    expect(read.status).toBe(401)
    expect(read.headers.get(BOUNDARY_HEADER)).toBe('unauthorized')
  })
})
