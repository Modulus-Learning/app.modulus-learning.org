import { afterAll, describe, expect, test } from 'vitest'

import {
  ADMIN,
  BOUNDARY_HEADER,
  callFormFn,
  callGetFn,
  callPostFn,
  cookieAttributes,
  cookieValue,
  endSessionRow,
  expiredLearnerSession,
  LEARNER,
  learnerSession,
  learnerToken,
  rawSetCookies,
  request,
  setCookieNamed,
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
  expect(await response.text()).toContain('/sign-in?ended=password')
})

/** A session row's end, as the database records it. */
const sessionEnd = (table: 'user_sessions' | 'admin_sessions', sid: string) =>
  withDatabase(async (db) => {
    const { rows } = await db.query(`SELECT ended_at, end_reason FROM ${table} WHERE id = $1`, [
      sid,
    ])
    return rows[0] as { ended_at: Date | null; end_reason: string | null }
  })

/**
 * The deletion `Set-Cookie` for `name`, checked against the fixture's learner
 * cookie settings (`SameSite=None; Secure; HttpOnly`, as inside the Canvas
 * frame): the same attributes as the write, an empty value, already expired.
 */
const expectFramedDeletion = (response: Response, name: string) => {
  const header = setCookieNamed(response, name)
  expect(header, `${name} deletion`).toBeDefined()
  expect(cookieValue(header as string)).toBe('')
  expect(cookieAttributes(header as string)).toEqual(
    expect.arrayContaining(['path=/', 'samesite=none', 'secure', 'httponly', 'max-age=0'])
  )
}

describe('revocation over HTTP', () => {
  test('after sign-out, a copied refresh cookie is refused and the access cookie is anonymous', async () => {
    const { session, refresh } = await signInLearner()
    expect((await sessionFor(session))?.user?.id).toBe(LEARNER.id)

    // The real sign-out server function: core ends the row, the cookies are
    // deleted with the attributes they were written with.
    const signOut = await callPostFn(
      'signOutUserFn',
      {},
      `user_session=${session}; user_refresh=${refresh}`
    )
    expect(signOut.status).toBe(200)
    const outcome = await signOut.text()
    expect(outcome).toContain('confirmed')
    expect(outcome).not.toContain('signed_out')
    expectFramedDeletion(signOut, 'user_session')
    expectFramedDeletion(signOut, 'user_refresh')
    expect(await sessionEnd('user_sessions', sidOf(session))).toMatchObject({
      end_reason: 'sign_out',
    })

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
    passwordChanged = true
    // The changer's own session ended with the rest: its cookies are deleted
    // and the browser is sent to sign-in with the message.
    expect(await change.text()).toContain('/sign-in?ended=password')
    expectFramedDeletion(change, 'user_session')
    expectFramedDeletion(change, 'user_refresh')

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

describe('sign-out and sign-in over HTTP', () => {
  // An unconfirmed sign-out: core can't end the row (a trigger makes the
  // database refuse this one row's update), so core answers ERR_DATABASE. The
  // cookies are still deleted, and the browser is sent to the notice.
  test('an unconfirmed sign-out still deletes the cookies and redirects to /?signed_out=unconfirmed', async () => {
    // A live session over the access cookie alone: sign-out presents it when
    // there is no refresh cookie. (The password test above changed the
    // learner's password, so a real sign-in waits for its `afterAll`.)
    const { token, sid } = await learnerSession()
    await withDatabase((db) =>
      db.query(`
        CREATE FUNCTION session_suite_refuse_end() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'session suite: refused'; END $$;
        CREATE TRIGGER session_suite_refuse_end BEFORE UPDATE ON user_sessions
          FOR EACH ROW WHEN (OLD.id = '${sid}') EXECUTE FUNCTION session_suite_refuse_end();
      `)
    )
    try {
      const signOut = await callPostFn('signOutUserFn', {}, `user_session=${token}`)
      expect(signOut.status).toBe(200)
      expect(await signOut.text()).toContain('/?signed_out=unconfirmed')
      expectFramedDeletion(signOut, 'user_session')
      expectFramedDeletion(signOut, 'user_refresh')
      expect(await sessionEnd('user_sessions', sid)).toMatchObject({ ended_at: null })
    } finally {
      await withDatabase((db) =>
        db.query(`
          DROP TRIGGER IF EXISTS session_suite_refuse_end ON user_sessions;
          DROP FUNCTION IF EXISTS session_suite_refuse_end();
        `)
      )
    }
  })

  test('an admin sign-in with an existing admin refresh cookie ends the earlier session', async () => {
    const signInAdmin = (cookie?: string) => {
      const form = new FormData()
      form.set('email', ADMIN.email)
      form.set('password', ADMIN.password)
      return callFormFn('signInAdminFn', form, undefined, cookie)
    }
    const first = await signInAdmin()
    const firstAccess = cookieValue(setCookieNamed(first, 'admin_session') as string)
    const firstRefresh = cookieValue(setCookieNamed(first, 'admin_refresh') as string)

    const second = await signInAdmin(`admin_refresh=${firstRefresh}`)
    const secondAccess = cookieValue(setCookieNamed(second, 'admin_session') as string)

    expect(sidOf(secondAccess)).not.toBe(sidOf(firstAccess))
    expect(await sessionEnd('admin_sessions', sidOf(firstAccess))).toMatchObject({
      end_reason: 'replaced',
    })
    expect(await sessionEnd('admin_sessions', sidOf(secondAccess))).toMatchObject({
      ended_at: null,
    })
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

  // The bootstrap returns to the page with `_renewed=1`. A signed-in render
  // drops it, so a reload after a later expiry renews again instead of
  // reading as a renewal that failed to stick.
  test('back from the bootstrap and signed in: the same URL without the marker', async () => {
    const response = await request('/dashboard?tab=1&_renewed=1', {
      headers: { cookie: `user_session=${await learnerToken()}` },
    })

    expect([302, 307]).toContain(response.status)
    expect(response.headers.get('location')).toBe('/dashboard?tab=1')
  })

  test('back from the bootstrap and still expired at top level: sign-in with the relaunch note, no second bootstrap', async () => {
    const { refresh } = await expiredLearnerSession('lti')

    const response = await request('/dashboard?_renewed=1', {
      headers: { cookie: `user_refresh=${refresh}` },
    })

    expect([302, 307]).toContain(response.status)
    expect(response.headers.get('location')).toBe('/sign-in?callbackUrl=%2Fdashboard&ended=unknown')
  })

  test('back from the bootstrap and still expired inside the Canvas frame: relaunch, not a sign-in the frame cannot show', async () => {
    const { refresh } = await expiredLearnerSession('lti')

    const response = await request('/dashboard?_renewed=1', {
      headers: { cookie: `user_refresh=${refresh}`, 'sec-fetch-dest': 'iframe' },
    })
    const html = await response.text()

    expect(response.headers.get('location')).toBeNull()
    expect(html).toContain(RELAUNCH)
    expect(html).not.toContain('callbackUrl')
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
