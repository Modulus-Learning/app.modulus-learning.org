import { afterAll, describe, expect, test } from 'vitest'

import {
  BOUNDARY_HEADER,
  callFormFn,
  callGetFn,
  callPostFn,
  endSessionRow,
  expiredLearnerSession,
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
// own expiry says. The last describe follows such a learner to the recovery
// the spec's table chooses (plan Phase 8).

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

const RELAUNCH = 'Please relaunch the activity from'

describe('recovery over HTTP', () => {
  test('a revoked session inside the Canvas frame renders relaunch, not a redirect to sign-in', async () => {
    const { token, sid } = await learnerSession()
    await endSessionRow(sid)

    const response = await request('/dashboard', {
      headers: { cookie: `user_session=${token}`, 'sec-fetch-dest': 'iframe' },
    })
    const html = await response.text()

    expect(response.headers.get('location')).toBeNull()
    expect(html).toContain(RELAUNCH)
    expect(html).not.toContain('callbackUrl')
  })

  // Checkpoint 8 review: the sign-in page's server HTML follows the request's
  // own framing, not only the protected layouts'.
  test('a direct sign-in request inside the Canvas frame renders relaunch, without the form', async () => {
    // A plain visit: no `?ended=`, so only the request's framing can choose
    // relaunch (with `ended=lti`, top level would show relaunch too).
    const response = await request('/sign-in', { headers: { 'sec-fetch-dest': 'iframe' } })
    const html = await response.text()

    expect(response.status).toBe(200)
    expect(html).toContain(RELAUNCH)
    expect(html).not.toContain('name="password"')
  })

  test('the same sign-in request at top level renders the form', async () => {
    const response = await request('/sign-in', { headers: { 'sec-fetch-dest': 'document' } })
    const html = await response.text()

    expect(response.status).toBe(200)
    expect(html).toContain('name="password"')
    expect(html).not.toContain(RELAUNCH)
  })

  test('the same revoked session at top level is sent to sign-in', async () => {
    const { token, sid } = await learnerSession()
    await endSessionRow(sid)

    const response = await request('/dashboard', { headers: { cookie: `user_session=${token}` } })

    expect([302, 307]).toContain(response.status)
    expect(response.headers.get('location')).toMatch(/^\/sign-in\?callbackUrl=%2Fdashboard/)
  })

  test('an expired LTI session with only its refresh cookie: the page sends it to renewal', async () => {
    const { refresh } = await expiredLearnerSession('lti')

    const response = await request('/dashboard', { headers: { cookie: `user_refresh=${refresh}` } })

    expect([302, 307]).toContain(response.status)
    expect(response.headers.get('location')).toMatch(/^\/auth\/renew\?/)
  })

  // The browser half, what this outcome renders at top level, is the jsdom
  // case in host-tanstack-start's `session-bootstrap.test.tsx`: relaunch with
  // a sign-in link.
  test('renewal answers terminal with the lti hint and sets no cookie', async () => {
    const { sid, refresh } = await expiredLearnerSession('lti')
    const row = () =>
      withDatabase(async (db) => {
        const { rows } = await db.query(
          'SELECT generation, ended_at, end_reason FROM user_sessions WHERE id = $1',
          [sid]
        )
        return rows[0]
      })
    const before = await row()

    const renewal = await callPostFn('renewUserSession', {}, `user_refresh=${refresh}`)
    const body = await renewal.text()

    expect(renewal.status).toBe(200)
    expect(body).toContain('terminal')
    expect(body).toContain('lti')
    expect(rawSetCookies(renewal).filter((h) => h.startsWith('user_'))).toEqual([])
    // An expired token supplies the hint and nothing else: the row is untouched.
    expect(await row()).toEqual(before)
    expect(before).toMatchObject({ generation: 1, ended_at: null })
  })
})
