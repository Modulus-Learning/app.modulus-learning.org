/**
 * Agent tokens and authorization codes are bound to the account's session
 * version (revocable-sessions spec: Agent Tokens). An account-wide revocation
 * advances `users.session_version`, so a code authorized before it can't be
 * exchanged after it, and an open activity tab's token fails at its next
 * renewal. Real codes, real tokens and a real verifier over PostgreSQL.
 */
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'

import { eq, sql } from 'drizzle-orm'
import { pino } from 'pino'
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest'

import { DEFAULT_SCOPE_ID, users } from '@/database/schema/index.js'
import { AgentAuth, UserAuth } from '@/lib/auth.js'
import { type CoreError, ErrorCodes } from '@/lib/errors.js'
import { createCoreLogger } from '@/lib/logger.js'
import { createTestJwt, type TestJwt } from '@/test-support/jwt.js'
import { setupTestHarness, type TestHarness } from '@/test-support/pg.js'
import { seedUser } from '@/test-support/sessions.js'
import { AgentTokenIssuer } from '../token-issuer.js'
import { TokenRefreshService } from '../token-refresh.js'
import { AgentTokenVerifier } from '../token-verifier.js'
import type { Config } from '@/config.js'

const ACTIVITY_URL = 'https://content.session-version.test/activity'

let h: TestHarness
let jwt: TestJwt
let issuer: AgentTokenIssuer
let verifier: AgentTokenVerifier
let refresher: TokenRefreshService

beforeAll(async () => {
  h = await setupTestHarness()
  jwt = await createTestJwt()
  // Renewal is due immediately, so every refresh below reaches the user check.
  issuer = new AgentTokenIssuer({
    jwtSign: jwt.signer,
    config: { jwt: { agent: { renewAfterSeconds: 0 } } } as Config,
  })
  verifier = new AgentTokenVerifier({ jwtVerify: jwt.verifier })
  refresher = new TokenRefreshService({
    logger: createCoreLogger({ pinoLogger: pino({ level: 'silent' }) }),
    queries: h.repos.agentAuthQueries,
    tokenIssuer: issuer,
  })
})

afterAll(async () => {
  await h.teardown()
})

beforeEach(async () => {
  await h.truncateAll()
})

const agentAuthService = () =>
  h.services.makeAgentAuth({
    config: { server: { baseUrl: 'https://modulus.test' } } as Config,
    tokenIssuer: issuer,
  })

/** What an account-wide revocation does to the account. */
const revoke = (userId: string) =>
  h.db
    .update(users)
    .set({ session_version: sql`${users.session_version} + 1` })
    .where(eq(users.id, userId))

/** Authorizes a code for `userId` under the given verified session version. */
const authorize = async (userId: string, sessionVersion: number) => {
  const verifierString = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifierString, 'utf8').digest('base64url')
  const service = agentAuthService()
  const { code } = await service.createAuthCode(new UserAuth(userId, [], sessionVersion), {
    client_id: ACTIVITY_URL,
    redirect_uri: ACTIVITY_URL,
    code_challenge: challenge,
    scope_id: DEFAULT_SCOPE_ID,
  })
  return () =>
    service.claimAuthCode({
      code,
      client_id: ACTIVITY_URL,
      redirect_uri: ACTIVITY_URL,
      code_verifier: verifierString,
    })
}

/** Verifies an agent token and builds the `AgentAuth` the host would. */
const agentAuthOf = async (token: string) => {
  const result = await verifier.verifyAccessToken(token)
  assert.equal(result.status, 'valid')
  if (result.status !== 'valid') throw new Error('unreachable')
  const { user, activity_id, scope_id, renew_after, sv } = result.payload
  return new AgentAuth(user.id, activity_id, scope_id, renew_after, sv)
}

const unauthorized = (message: string) => (error: CoreError) => {
  assert.equal(error.code, ErrorCodes.UNAUTHORIZED)
  assert.equal(error.message, message)
  return true
}

describe('authorization code exchange', () => {
  it("without a revocation, exchanges, and the token's sv is the code's", async () => {
    const learner = await seedUser(h)
    const exchange = await authorize(learner.id, learner.session_version)

    const { access_token } = await exchange()

    const auth = await agentAuthOf(access_token)
    assert.equal(auth.sv, learner.session_version)
    assert.equal(auth.user_id, learner.id)
  })

  it('refuses a code created before a revocation once the revocation has committed', async () => {
    const learner = await seedUser(h)
    const exchange = await authorize(learner.id, learner.session_version)

    await revoke(learner.id)

    await assert.rejects(exchange(), unauthorized('Session version changed'))
  })

  it("stores the verified session's version, not a later read of the account", async () => {
    // The host verified the session at version 1; a revocation committed
    // before the code was written. The code still names version 1, so the
    // exchange refuses it.
    const learner = await seedUser(h)
    await revoke(learner.id)
    const exchange = await authorize(learner.id, learner.session_version)

    await assert.rejects(exchange(), unauthorized('Session version changed'))
  })
})

describe('agent token renewal', () => {
  it('renews without a version change, carrying the same sv', async () => {
    const learner = await seedUser(h)
    const { access_token } = await (await authorize(learner.id, learner.session_version))()

    const renewed = await refresher.refreshToken(await agentAuthOf(access_token))

    assert.ok(renewed != null)
    assert.equal((await agentAuthOf(renewed)).sv, learner.session_version)
  })

  it('refuses renewal after the version changes', async () => {
    const learner = await seedUser(h)
    const { access_token } = await (await authorize(learner.id, learner.session_version))()
    const auth = await agentAuthOf(access_token)

    await revoke(learner.id)

    await assert.rejects(refresher.refreshToken(auth), unauthorized('session version changed'))
  })

  it('rejects a token without sv at verification', async () => {
    const learner = await seedUser(h)
    const { token } = await jwt.signer.sign(
      {
        typ: 'agent',
        user: { id: learner.id },
        activity_id: 'activity',
        scope_id: DEFAULT_SCOPE_ID,
        renew_after: 0,
      },
      'agent'
    )

    const result = await verifier.verifyAccessToken(token)

    assert.notEqual(result.status, 'valid')
  })
})
