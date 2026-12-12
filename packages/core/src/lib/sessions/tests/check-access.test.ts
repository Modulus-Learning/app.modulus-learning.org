/**
 * `SessionVerifier.checkAccess` against PostgreSQL: every Access Verification
 * case of the revocable-sessions spec, for both domains where they differ.
 */
import assert from 'node:assert/strict'

import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import { v7 as uuidv7 } from 'uuid'
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest'

import * as schema from '@/database/schema/index.js'
import { adminSessions, adminUsers, userSessions, users } from '@/database/schema/index.js'
import { DBManagerImpl } from '@/lib/db-manager.js'
import { CoreError, ErrorCodes } from '@/lib/errors.js'
import { AdminSessionCommands } from '@/modules/admin/session/commands.js'
import { UserSessionCommands } from '@/modules/app/session/commands.js'
import { UserSessionStore } from '@/modules/app/session/repository/index.js'
import { UserSessionBinding, UserSessionVerifier } from '@/modules/app/session/services/session.js'
import { setupTestHarness, type TestHarness } from '@/test-support/pg.js'
import {
  createRecordingSessionKit,
  createSessionKit,
  type SessionKit,
  seedAdmin,
  seedUser,
} from '@/test-support/sessions.js'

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

const issueUser = async (origin: 'lti' | 'password' = 'password') => {
  const account = await seedUser(h)
  const issued = await kit.user.issuer.issue({
    accountId: account.id,
    observedVersion: account.session_version,
    origin,
    rememberMe: false,
  })
  return { account, issued }
}

const issueAdmin = async () => {
  const account = await seedAdmin(h)
  const issued = await kit.admin.issuer.issue({
    accountId: account.id,
    observedVersion: account.session_version,
    origin: 'password',
    rememberMe: false,
  })
  return { account, issued }
}

describe('checkAccess (learner)', () => {
  it('accepts a live session, with its version', async () => {
    const { account, issued } = await issueUser()

    const result = await kit.user.verifier.checkAccess(issued.tokens.access.token)

    assert.equal(result.status, 'valid')
    assert.equal(result.status === 'valid' && result.session_version, account.session_version)
    assert.equal(result.status === 'valid' && result.payload.sid, issued.sessionId)
    assert.equal(result.status === 'valid' && result.payload.user.id, account.id)
  })

  it('reports an ended session as ended, with its origin', async () => {
    const { issued } = await issueUser('lti')
    await h.db
      .update(userSessions)
      .set({ ended_at: new Date(), end_reason: 'sign_out' })
      .where(eq(userSessions.id, issued.sessionId))

    const result = await kit.user.verifier.checkAccess(issued.tokens.access.token)

    assert.deepEqual(result, { status: 'ended', origin: 'lti' })
  })

  it('reports a session whose version is stale as ended', async () => {
    const { account, issued } = await issueUser()
    await h.db.update(users).set({ session_version: 2 }).where(eq(users.id, account.id))

    const result = await kit.user.verifier.checkAccess(issued.tokens.access.token)

    assert.deepEqual(result, { status: 'ended', origin: 'password' })
  })

  it('reports a session on a disabled account as ended', async () => {
    const { account, issued } = await issueUser()
    await h.db.update(users).set({ is_enabled: false }).where(eq(users.id, account.id))

    const result = await kit.user.verifier.checkAccess(issued.tokens.access.token)

    assert.deepEqual(result, { status: 'ended', origin: 'password' })
  })

  it('reports a session past its absolute deadline as ended', async () => {
    const { issued } = await issueUser()
    await h.db
      .update(userSessions)
      .set({ expires_at: new Date(Date.now() - 1000) })
      .where(eq(userSessions.id, issued.sessionId))

    const result = await kit.user.verifier.checkAccess(issued.tokens.access.token)

    assert.deepEqual(result, { status: 'ended', origin: 'password' })
  })

  it('reports a token naming no session as ended', async () => {
    const { account } = await issueUser()
    const { token } = await kit.jwt.signer.sign(
      {
        typ: 'access',
        dom: 'user',
        sid: uuidv7(),
        origin: 'password',
        user: { id: account.id },
        abilities: [],
      },
      'access'
    )

    assert.deepEqual(await kit.user.verifier.checkAccess(token), {
      status: 'ended',
      origin: 'password',
    })
  })

  it('reports a token naming another account’s session as ended', async () => {
    const { issued } = await issueUser()
    const other = await seedUser(h)
    const { token } = await kit.jwt.signer.sign(
      {
        typ: 'access',
        dom: 'user',
        sid: issued.sessionId,
        origin: 'password',
        user: { id: other.id },
        abilities: [],
      },
      'access'
    )

    assert.equal((await kit.user.verifier.checkAccess(token)).status, 'ended')
  })

  it('reports an expired token as expired, with its origin, without reading the database', async () => {
    const { issued } = await issueUser('lti')
    const reads: string[] = []
    const store = new UserSessionStore({ logger: kit.logger, utils: h.utils, db: h.dbManager })
    const counting = Object.assign(Object.create(store), {
      readForAccess: (sid: string) => {
        reads.push(sid)
        return store.readForAccess(sid)
      },
    }) as UserSessionStore
    const verifier = new UserSessionVerifier({
      logger: kit.logger,
      sessionBinding: new UserSessionBinding({
        config: kit.config,
        jwtSign: kit.jwt.signer,
        jwtVerify: kit.jwt.verifier,
        sessionStore: counting,
      }),
    })
    const { token } = await kit.jwt.signer.sign(
      {
        typ: 'access',
        dom: 'user',
        sid: issued.sessionId,
        origin: 'lti',
        user: { id: issued.session.user.id },
        abilities: [],
      },
      'access',
      { notAfterMs: Date.now() - 1000 }
    )

    assert.deepEqual(await verifier.checkAccess(token), { status: 'expired', origin: 'lti' })
    assert.deepEqual(reads, [])

    await verifier.checkAccess(issued.tokens.access.token)
    assert.deepEqual(reads, [issued.sessionId])
  })

  it('reports a refresh token presented as access as invalid', async () => {
    const { issued } = await issueUser()
    assert.deepEqual(await kit.user.verifier.checkAccess(issued.tokens.refresh.token), {
      status: 'invalid',
    })
  })

  it('reports an admin access token as invalid', async () => {
    const { issued } = await issueAdmin()
    assert.deepEqual(await kit.user.verifier.checkAccess(issued.tokens.access.token), {
      status: 'invalid',
    })
  })

  it('reports a token with a bad signature as invalid', async () => {
    const { issued } = await issueUser()
    const [header, payload] = issued.tokens.access.token.split('.')
    assert.deepEqual(await kit.user.verifier.checkAccess(`${header}.${payload}.AAAA`), {
      status: 'invalid',
    })
  })

  it('reports a validly signed token with a malformed account id as invalid, with no read', async () => {
    const { kit: k, calls } = await createRecordingSessionKit(h)
    const { issued } = await issueUser()
    const admin = await issueAdmin()
    const { token: learner } = await k.jwt.signer.sign(
      {
        typ: 'access',
        dom: 'user',
        sid: issued.sessionId,
        origin: 'password',
        user: { id: 'not-a-uuid' },
        abilities: [],
      },
      'access'
    )
    const { token: adminToken } = await k.jwt.signer.sign(
      {
        typ: 'access',
        dom: 'admin',
        sid: admin.issued.sessionId,
        user: { id: 'not-a-uuid', given_name: null, family_name: null, email: null },
        abilities: [],
        provider: 'admin_session',
      },
      'access'
    )
    calls.length = 0

    assert.deepEqual(await k.user.verifier.checkAccess(learner), { status: 'invalid' })
    assert.deepEqual(await k.admin.verifier.checkAccess(adminToken), { status: 'invalid' })
    assert.deepEqual(calls, [])
  })

  it('reports a database failure as ERR_DATABASE, never as ended', async () => {
    const { issued } = await issueUser()
    const closed = new Pool({ connectionString: process.env.POSTGRES_CONNECTION_STRING })
    await closed.end()
    const verifier = new UserSessionVerifier({
      logger: kit.logger,
      sessionBinding: new UserSessionBinding({
        config: kit.config,
        jwtSign: kit.jwt.signer,
        jwtVerify: kit.jwt.verifier,
        sessionStore: new UserSessionStore({
          logger: kit.logger,
          utils: h.utils,
          db: new DBManagerImpl({ dbPool: drizzle(closed, { schema }) }),
        }),
      }),
    })

    await assert.rejects(verifier.checkAccess(issued.tokens.access.token), (error: unknown) => {
      assert.ok(error instanceof CoreError)
      assert.equal(error.code, ErrorCodes.DATABASE)
      return true
    })

    // And through the command, which the host calls.
    const commands = new UserSessionCommands({
      utils: h.utils,
      sessionVerifier: verifier,
      sessionRevoker: kit.user.revoker,
    } as unknown as ConstructorParameters<typeof UserSessionCommands>[0])
    const result = await commands.checkAccess(
      { requestId: 'request-1' },
      { accessToken: issued.tokens.access.token }
    )
    assert.equal(result.ok, false)
    assert.equal(!result.ok && result.error.code, ErrorCodes.DATABASE)
  })

  it('returns a live result through the command', async () => {
    const { issued } = await issueUser()
    const commands = new UserSessionCommands({
      utils: h.utils,
      sessionVerifier: kit.user.verifier,
      sessionRevoker: kit.user.revoker,
    } as unknown as ConstructorParameters<typeof UserSessionCommands>[0])

    const result = await commands.checkAccess(
      { requestId: 'request-1' },
      { accessToken: issued.tokens.access.token }
    )

    assert.equal(result.ok && result.data.status, 'valid')
  })
})

describe('checkAccess (admin)', () => {
  it('accepts a live session', async () => {
    const { issued } = await issueAdmin()

    const result = await kit.admin.verifier.checkAccess(issued.tokens.access.token)

    assert.equal(result.status, 'valid')
    assert.equal(result.status === 'valid' && result.payload.sid, issued.sessionId)
  })

  it('reports ended, stale, disabled and past-deadline sessions as ended, with no origin', async () => {
    const cases: Array<(sid: string, accountId: string) => Promise<unknown>> = [
      (sid) =>
        h.db
          .update(adminSessions)
          .set({ ended_at: new Date(), end_reason: 'sign_out' })
          .where(eq(adminSessions.id, sid)),
      (_, id) => h.db.update(adminUsers).set({ session_version: 9 }).where(eq(adminUsers.id, id)),
      (_, id) => h.db.update(adminUsers).set({ is_enabled: false }).where(eq(adminUsers.id, id)),
      (sid) =>
        h.db
          .update(adminSessions)
          .set({ expires_at: new Date(Date.now() - 1000) })
          .where(eq(adminSessions.id, sid)),
    ]
    for (const end of cases) {
      const { account, issued } = await issueAdmin()
      await end(issued.sessionId, account.id)
      assert.deepEqual(await kit.admin.verifier.checkAccess(issued.tokens.access.token), {
        status: 'ended',
      })
    }
  })

  it('reports learner access and admin refresh tokens as invalid', async () => {
    const { issued: learner } = await issueUser()
    const { issued: admin } = await issueAdmin()
    assert.deepEqual(await kit.admin.verifier.checkAccess(learner.tokens.access.token), {
      status: 'invalid',
    })
    assert.deepEqual(await kit.admin.verifier.checkAccess(admin.tokens.refresh.token), {
      status: 'invalid',
    })
  })

  it('validates its output through the command', async () => {
    const { issued } = await issueAdmin()
    const commands = new AdminSessionCommands({
      utils: h.utils,
      sessionVerifier: kit.admin.verifier,
      sessionRevoker: kit.admin.revoker,
    } as unknown as ConstructorParameters<typeof AdminSessionCommands>[0])
    await h.db
      .update(adminSessions)
      .set({ ended_at: new Date(), end_reason: 'sign_out' })
      .where(eq(adminSessions.id, issued.sessionId))

    const result = await commands.checkAccess(
      { requestId: 'request-1' },
      { accessToken: issued.tokens.access.token }
    )

    assert.deepEqual(result.ok && result.data, { status: 'ended' })
  })
})
