/**
 * Admin password sign-in issues a revocable admin session, against the real
 * database: seven days, remember-me from the form, and replacement of the
 * session named by a presented admin refresh cookie.
 */
import assert from 'node:assert/strict'

import argon2 from 'argon2'
import { decodeJwt } from 'jose'
import { v7 as uuidv7 } from 'uuid'
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest'

import { adminUsers } from '@/database/schema/index.js'
import { ErrorCodes } from '@/lib/errors.js'
import { AdminSessionCommands } from '@/modules/admin/session/commands.js'
import {
  AdminSessionMutations,
  AdminSessionQueries,
} from '@/modules/admin/session/repository/index.js'
import { AdminPasswordSignInService } from '@/modules/admin/session/services/password-sign-in.js'
import { silentLogger } from '@/test-support/lti.js'
import { setupTestHarness, type TestHarness } from '@/test-support/pg.js'
import { adminSessionRow, createSessionKit, type SessionKit } from '@/test-support/sessions.js'

const DAY = 86_400_000
const PASSWORD = 'Correct-Horse-1'

let h: TestHarness
let kit: SessionKit

beforeAll(async () => {
  h = await setupTestHarness()
  kit = await createSessionKit(h)
})

afterAll(async () => {
  await h.teardown()
})

beforeEach(async () => {
  await h.truncateAll()
})

const seedAdmin = async (rememberMe = false) => {
  const id = uuidv7()
  const email = `${id}@admins.test`
  await h.db.insert(adminUsers).values({
    id,
    email,
    given_name: 'Issuance',
    family_name: 'Admin',
    password: await argon2.hash(PASSWORD),
    is_enabled: true,
    remember_me: rememberMe,
  })
  return { id, email }
}

const signInService = () => {
  const deps = { logger: silentLogger(), utils: h.utils, db: h.dbManager }
  return new AdminPasswordSignInService({
    logger: deps.logger,
    queries: new AdminSessionQueries(deps),
    mutations: new AdminSessionMutations(deps),
    sessionIssuer: kit.admin.issuer,
  })
}

describe('admin password sign-in', () => {
  for (const rememberMe of [true, false]) {
    it(`issues a 7-day admin session, remember_me ${rememberMe} from the form`, async () => {
      // The column says the opposite, and must not leak into the session.
      const admin = await seedAdmin(!rememberMe)

      const tokens = await signInService().signInPassword({
        email: admin.email,
        password: PASSWORD,
        remember_me: rememberMe,
      })

      const access = decodeJwt(tokens.access.token)
      assert.equal(access.typ, 'access')
      assert.equal(access.dom, 'admin')
      assert.equal(access.provider, 'admin_session')
      const row = await adminSessionRow(h, access.sid as string)
      assert.ok(row)
      assert.equal(row.admin_user_id, admin.id)
      assert.equal(row.origin, 'password')
      assert.equal(row.remember_me, rememberMe)
      assert.equal(tokens.remember_me, rememberMe)
      assert.equal(row.expires_at.getTime() - row.created_at.getTime(), 7 * DAY)
      assert.equal(decodeJwt(tokens.refresh.token).sid, row.id)
    })
  }

  it('ends the session named by a presented admin refresh cookie, as replaced', async () => {
    const admin = await seedAdmin()
    const first = await signInService().signInPassword({
      email: admin.email,
      password: PASSWORD,
      remember_me: false,
    })

    const second = await signInService().signInPassword({
      email: admin.email,
      password: PASSWORD,
      remember_me: false,
      presentedRefreshToken: first.refresh.token,
    })

    const firstRow = await adminSessionRow(h, decodeJwt(first.access.token).sid as string)
    const secondRow = await adminSessionRow(h, decodeJwt(second.access.token).sid as string)
    assert.equal(firstRow?.end_reason, 'replaced')
    assert.equal(secondRow?.ended_at, null)
  })
})

describe('admin refreshTokens command', () => {
  it('rotates, and refuses the predecessor at once with cause replay', async () => {
    const admin = await seedAdmin()
    const tokens = await signInService().signInPassword({
      email: admin.email,
      password: PASSWORD,
      remember_me: false,
    })
    const commands = new AdminSessionCommands({
      utils: h.utils,
      sessionRefresher: kit.admin.refresher,
    } as unknown as ConstructorParameters<typeof AdminSessionCommands>[0])
    const request = { adminRefreshToken: tokens.refresh.token }

    const rotated = await commands.refreshTokens({ requestId: 'request-1' }, request)
    assert.ok(rotated.ok)
    assert.equal(decodeJwt(rotated.data.tokens.refresh.token).gen, 2)
    assert.equal(rotated.data.session.provider, 'admin_session')

    const replay = await commands.refreshTokens({ requestId: 'request-2' }, request)
    assert.equal(replay.ok, false)
    if (!replay.ok) {
      assert.equal(replay.error.code, ErrorCodes.UNAUTHORIZED)
      assert.deepEqual(replay.error.details, { cause: 'replay' })
    }
  })
})
