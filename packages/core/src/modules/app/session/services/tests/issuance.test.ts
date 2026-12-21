/**
 * Every learner sign-in path issues a revocable session, against the real
 * database: the right origin, remember-me and lifetime, tokens that carry the
 * session's id, and, for the three LTI launches, refusal when an unlink lands
 * between sign-in and issuance (Decision 3 of the revocable-sessions plan).
 *
 * The sign-in services, the launch service and the session service are real.
 * Only outbound effects are faked: the OAuth providers' user-info calls, the
 * welcome email, and the platform's JWKS (a local server).
 */
import assert from 'node:assert/strict'

import {
  CLAIM_AGS_ENDPOINT,
  CLAIM_CUSTOM,
  CLAIM_DEEP_LINKING_SETTINGS,
  CLAIM_DEPLOYMENT_ID,
  CLAIM_MESSAGE_TYPE,
  CLAIM_RESOURCE_LINK,
  CLAIM_ROLES,
  CLAIM_TARGET_LINK_URI,
  CLAIM_VERSION,
} from '@modulus-learning/lti'
import argon2 from 'argon2'
import { eq } from 'drizzle-orm'
import { decodeJwt, SignJWT } from 'jose'
import { v7 as uuidv7 } from 'uuid'
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest'

import {
  activityActivityCode,
  activityCodes,
  enrollment,
  lineitems,
  pendingDeepLinks,
  platforms,
  registrations,
  roles,
  scopes,
  userLogins,
  userSessions,
  users,
} from '@/database/schema/index.js'
import { CoreError, ErrorCodes } from '@/lib/errors.js'
import {
  RegistrationMutations,
  RegistrationQueries,
} from '@/modules/app/registration/repository/index.js'
import { RegistrationService } from '@/modules/app/registration/services/registration.js'
import { UserSessionCommands } from '@/modules/app/session/commands.js'
import { SessionMutations, SessionQueries } from '@/modules/app/session/repository/index.js'
import { GithubSignInService } from '@/modules/app/session/services/github-oauth.js'
import { GoogleSignInService } from '@/modules/app/session/services/google-oauth.js'
import { LtiSignInService } from '@/modules/app/session/services/lti-sign-in.js'
import { PasswordSignInService } from '@/modules/app/session/services/password-sign-in.js'
import { seedActivity, seedUser as seedBareUser } from '@/test-support/fixtures.js'
import {
  createPlatformKeys,
  type PlatformKeys,
  silentLogger,
  startJwksServer,
} from '@/test-support/lti.js'
import { setupTestHarness, type TestHarness } from '@/test-support/pg.js'
import { createSessionKit, type SessionKit, userSessionRow } from '@/test-support/sessions.js'
import type { Config } from '@/config.js'
import type { Mailer } from '@/lib/email/services/mailer.js'
import type { UserTokens } from '@/modules/app/session/schemas.js'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const ISSUER = 'https://canvas.issuance.test'
const CLIENT_ID = 'issuance-client'
const MODULUS_URL = 'https://modulus.issuance.test'
const LTI_SUB = 'canvas-learner-1'
const LTI_EMAIL = 'launch-learner@example.test'
const PASSWORD = 'Correct-Horse-1'

let h: TestHarness
let kit: SessionKit
let keys: PlatformKeys
let jwks: Awaited<ReturnType<typeof startJwksServer>>

beforeAll(async () => {
  h = await setupTestHarness()
  kit = await createSessionKit(h)
  keys = await createPlatformKeys('issuance-key')
  jwks = await startJwksServer(keys.jwk)
})

afterAll(async () => {
  await jwks.close()
  await h.teardown()
})

beforeEach(async () => {
  await h.truncateAll()
  await h.db.insert(roles).values(
    ['everyone', 'learner', 'instructor'].map((machine_name) => ({
      id: uuidv7(),
      name: machine_name,
      machine_name,
    }))
  )
})

const repoDeps = () => ({ logger: silentLogger(), utils: h.utils, db: h.dbManager })
const sessionRepos = () => ({
  queries: new SessionQueries(repoDeps()),
  mutations: new SessionMutations(repoDeps()),
})

/** The session row the access token names, and the token's claims. */
const sessionOf = async (tokens: UserTokens) => {
  const access = decodeJwt(tokens.access.token)
  const refresh = decodeJwt(tokens.refresh.token)
  assert.equal(typeof access.sid, 'string')
  assert.equal(refresh.sid, access.sid)
  const row = await userSessionRow(h, access.sid as string)
  assert.ok(row, 'the session row exists')
  return { row, access, refresh }
}

const assertSession = async (
  tokens: UserTokens,
  expected: { userId: string; origin: string; rememberMe: boolean; lifetimeMs: number }
) => {
  const { row, access, refresh } = await sessionOf(tokens)
  assert.equal(row.user_id, expected.userId)
  assert.equal(row.origin, expected.origin)
  assert.equal(row.remember_me, expected.rememberMe)
  assert.equal(row.generation, 1)
  assert.equal(row.expires_at.getTime() - row.created_at.getTime(), expected.lifetimeMs)
  assert.equal(tokens.remember_me, expected.rememberMe)
  assert.equal(access.origin, expected.origin)
  assert.equal(refresh.gen, 1)
  assert.equal((access.user as { id: string }).id, expected.userId)
}

const seedLearner = async (values: Partial<typeof users.$inferInsert> = {}) => {
  const id = uuidv7()
  await h.db.insert(users).values({
    id,
    full_name: 'Issuance Learner',
    email: `${id}@learners.test`,
    is_enabled: true,
    is_email_verified: true,
    ...values,
  })
  return id
}

describe('password sign-in', () => {
  for (const rememberMe of [true, false]) {
    it(`issues a 30-day password session, remember_me ${rememberMe} from the form`, async () => {
      const email = `${uuidv7()}@learners.test`
      // The column says the opposite, and must not leak into the session.
      const userId = await seedLearner({
        email,
        password: await argon2.hash(PASSWORD),
        remember_me: !rememberMe,
      })
      const service = new PasswordSignInService({
        logger: silentLogger(),
        sessionIssuer: kit.user.issuer,
        ...sessionRepos(),
      })

      const tokens = await service.signInPassword({
        email,
        password: PASSWORD,
        remember_me: rememberMe,
      })

      await assertSession(tokens, { userId, origin: 'password', rememberMe, lifetimeMs: 30 * DAY })
    })
  }
})

describe('OAuth sign-in', () => {
  it('issues a 30-day google session with remember_me from the form', async () => {
    const userId = await seedLearner({ google_id: 'google-1' })
    const service = new GoogleSignInService({
      logger: silentLogger(),
      config: kit.config,
      sessionIssuer: kit.user.issuer,
      sessionStore: kit.user.store,
      ...sessionRepos(),
    })
    Object.assign(service, {
      getGoogleUserInfo: async () => ({
        id: 'google-1',
        email: 'someone@google.test',
        name: 'Google Learner',
        given_name: 'Google',
        family_name: 'Learner',
      }),
    })

    const tokens = await service.signInGoogle({ tokens: {}, remember_me: false })

    await assertSession(tokens, {
      userId,
      origin: 'google',
      rememberMe: false,
      lifetimeMs: 30 * DAY,
    })
  })

  it('issues a 30-day github session with remember_me from the form', async () => {
    const userId = await seedLearner({ github_id: 4242 })
    const service = new GithubSignInService({
      logger: silentLogger(),
      config: kit.config,
      sessionIssuer: kit.user.issuer,
      sessionStore: kit.user.store,
      ...sessionRepos(),
    })
    Object.assign(service, {
      getGithubUserInfo: async () => ({ id: 4242, name: 'GitHub Learner' }),
    })

    const tokens = await service.signInGithub({
      tokens: { access_token: 'token', scope: 'user:email', token_type: 'bearer' },
      remember_me: true,
    })

    await assertSession(tokens, {
      userId,
      origin: 'github',
      rememberMe: true,
      lifetimeMs: 30 * DAY,
    })
  })
})

describe('OAuth account link', () => {
  const GOOGLE_ID = 'google-link-1'
  const GITHUB_ID = 9191

  const providers = {
    google: {
      column: 'google_id' as const,
      linked: GOOGLE_ID,
      signIn: (credentials: { remember_me: boolean; user_id?: string; session_id?: string }) => {
        const service = new GoogleSignInService({
          logger: silentLogger(),
          config: kit.config,
          sessionIssuer: kit.user.issuer,
          sessionStore: kit.user.store,
          ...sessionRepos(),
        })
        Object.assign(service, {
          getGoogleUserInfo: async () => ({
            id: GOOGLE_ID,
            email: 'linked@google.test',
            name: 'Linked Learner',
            given_name: 'Linked',
            family_name: 'Learner',
          }),
        })
        return service.signInGoogle({ tokens: {}, ...credentials })
      },
    },
    github: {
      column: 'github_id' as const,
      linked: GITHUB_ID,
      signIn: (credentials: { remember_me: boolean; user_id?: string; session_id?: string }) => {
        const service = new GithubSignInService({
          logger: silentLogger(),
          config: kit.config,
          sessionIssuer: kit.user.issuer,
          sessionStore: kit.user.store,
          ...sessionRepos(),
        })
        Object.assign(service, {
          getGithubUserInfo: async () => ({ id: GITHUB_ID, name: 'Linked Learner' }),
        })
        return service.signInGithub({
          tokens: { access_token: 'token', scope: 'user:email', token_type: 'bearer' },
          ...credentials,
        })
      },
    },
  }

  /** A learner with no provider linked, signed in with a password session. */
  const signedInLearner = async (rememberMe: boolean) => {
    const userId = await seedLearner()
    const issued = await kit.user.issuer.issue({
      accountId: userId,
      observedVersion: 1,
      origin: 'password',
      rememberMe,
    })
    return { userId, issued }
  }

  const providerColumn = async (userId: string, column: 'google_id' | 'github_id') => {
    const [user] = await h.db.select().from(users).where(eq(users.id, userId))
    return user?.[column]
  }

  const isUnauthorized = (error: unknown) => {
    assert.ok(error instanceof CoreError)
    assert.equal(error.code, ErrorCodes.UNAUTHORIZED)
    return true
  }

  for (const [name, provider] of Object.entries(providers)) {
    for (const rememberMe of [true, false]) {
      it(`${name}: a link keeps the linking session's remember_me ${rememberMe}, not the form's`, async () => {
        const { userId, issued } = await signedInLearner(rememberMe)

        const tokens = await provider.signIn({
          remember_me: !rememberMe,
          user_id: userId,
          session_id: issued.sessionId,
        })

        await assertSession(tokens, { userId, origin: name, rememberMe, lifetimeMs: 30 * DAY })
        assert.equal(await providerColumn(userId, provider.column), provider.linked)
      })
    }

    it(`${name}: a revocation after the host verified the session links nothing`, async () => {
      const { userId, issued } = await signedInLearner(true)
      // A password reset commits between the host's check and core's reads.
      await h.tx.withTransaction(() => kit.user.revoker.endAllSessions(userId))

      await assert.rejects(
        provider.signIn({ remember_me: true, user_id: userId, session_id: issued.sessionId }),
        isUnauthorized
      )

      assert.equal(await providerColumn(userId, provider.column), null)
      assert.equal((await h.db.select().from(userSessions)).length, 1)
    })

    it(`${name}: a signed-out linking session links nothing`, async () => {
      const { userId, issued } = await signedInLearner(true)
      await kit.user.revoker.endSession(issued.tokens.refresh.token)

      await assert.rejects(
        provider.signIn({ remember_me: true, user_id: userId, session_id: issued.sessionId }),
        isUnauthorized
      )
      assert.equal(await providerColumn(userId, provider.column), null)
    })

    it(`${name}: a link without a session id, or with another learner's, links nothing`, async () => {
      const { userId } = await signedInLearner(true)
      const other = await signedInLearner(true)

      for (const session_id of [undefined, other.issued.sessionId]) {
        await assert.rejects(
          provider.signIn({ remember_me: true, user_id: userId, session_id }),
          isUnauthorized
        )
      }
      assert.equal(await providerColumn(userId, provider.column), null)
    })
  }
})

describe('self-registration', () => {
  it('issues a 30-day registration session that is never persistent', async () => {
    const registrationId = uuidv7()
    const email = `${registrationId}@registrants.test`
    await h.db.insert(registrations).values({
      id: registrationId,
      full_name: 'New Learner',
      email,
      agreed_to_terms: true,
      is_email_verified: true,
      verification_code: 'ABC123',
    })
    const service = new RegistrationService({
      logger: silentLogger(),
      config: kit.config,
      mailer: { sendTemplateEmail: async () => {} } as unknown as Mailer,
      session: { sessionIssuer: kit.user.issuer },
      queries: new RegistrationQueries(repoDeps()),
      mutations: new RegistrationMutations(repoDeps()),
    })

    const tokens = await service.register({ id: registrationId, password: PASSWORD })

    const [user] = await h.db.select().from(users).where(eq(users.email, email))
    assert.ok(user)
    await assertSession(tokens, {
      userId: user.id,
      origin: 'registration',
      rememberMe: false,
      lifetimeMs: 30 * DAY,
    })
  })
})

describe('LTI launches', () => {
  const launchConfig = { server: { baseUrl: MODULUS_URL } } as Config

  const seedPlatform = async () => {
    await h.db.insert(platforms).values({
      id: uuidv7(),
      issuer: ISSUER,
      name: 'Canvas',
      client_id: CLIENT_ID,
      authorization_endpoint: `${ISSUER}/auth`,
      token_endpoint: `${ISSUER}/token`,
      jwks_uri: jwks.uri,
      authorization_server: ISSUER,
    })
  }

  /** An activity whose public code resolves, so the launch would enroll. */
  const seedActivityWithCode = async () => {
    const activityUrl = `https://content.issuance.test/${uuidv7()}`
    const activityId = await seedActivity(h.db, activityUrl)
    const instructorId = await seedBareUser(h.db)
    const activityCodeId = uuidv7()
    const code = `code-${activityCodeId}`
    await h.db.insert(activityCodes).values({
      id: activityCodeId,
      code,
      private_code: `private-${activityCodeId}`,
      url_prefix: 'https://content.issuance.test/',
      created_by: instructorId,
    })
    await h.db
      .insert(activityActivityCode)
      .values({ activity_code_id: activityCodeId, activity_id: activityId })
    return { activityUrl, code }
  }

  type LaunchKind = 'start-activity' | 'deep-link' | 'view-dashboard'

  const signLaunch = async (kind: LaunchKind, activity?: { activityUrl: string; code: string }) => {
    const nonce = uuidv7()
    await h.repos.ltiMutations.insertNonce(nonce)
    const deepLink = kind === 'deep-link'
    return await new SignJWT({
      sub: LTI_SUB,
      nonce,
      email: LTI_EMAIL,
      name: 'Launch Learner',
      [CLAIM_VERSION]: '1.3.0',
      [CLAIM_DEPLOYMENT_ID]: 'deployment-1',
      [CLAIM_TARGET_LINK_URI]: `${MODULUS_URL}/routes/lti/launch`,
      [CLAIM_ROLES]: [],
      [CLAIM_MESSAGE_TYPE]: deepLink ? 'LtiDeepLinkingRequest' : 'LtiResourceLinkRequest',
      [CLAIM_RESOURCE_LINK]: { id: 'resource-link-1' },
      ...(kind === 'start-activity'
        ? {
            [CLAIM_AGS_ENDPOINT]: {
              lineitem: `${ISSUER}/lineitems/1`,
              scope: ['https://purl.imsglobal.org/spec/lti-ags/scope/score'],
            },
          }
        : {}),
      ...(deepLink
        ? {
            [CLAIM_DEEP_LINKING_SETTINGS]: {
              deep_link_return_url: `${ISSUER}/deep-link-return`,
              accept_types: ['ltiResourceLink'],
              accept_presentation_document_targets: ['iframe'],
            },
          }
        : {}),
      [CLAIM_CUSTOM]: {
        modulus_launch_type: kind,
        ...(activity
          ? { modulus_activity_code: activity.code, modulus_activity_url: activity.activityUrl }
          : {}),
        'Canvas.term.id': 'term-autumn-2026',
        'Canvas.term.name': 'Autumn 2026',
      },
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'issuance-key' })
      .setIssuer(ISSUER)
      .setAudience(CLIENT_ID)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(keys.privateKey)
  }

  /** The real LTI sign-in, optionally followed by an unlink before issuance. */
  const ltiSignIn = ({ unlinkAfterSignIn = false } = {}) => {
    const real = new LtiSignInService({ logger: silentLogger(), ...sessionRepos() })
    if (!unlinkAfterSignIn) return real
    // The unlink commits after signInLti resolved (and, on the first-link
    // path, linked) the account, and before the launch issues its session.
    return {
      signInLti: async (...args: Parameters<LtiSignInService['signInLti']>) => {
        const result = await real.signInLti(...args)
        await h.db
          .update(users)
          .set({ lti_iss: null, lti_sub: null })
          .where(eq(users.id, result.user.id))
        return result
      },
    } as unknown as LtiSignInService
  }

  const launchService = (opts: { unlinkAfterSignIn?: boolean } = {}) =>
    h.services.makeLtiLaunch({
      config: launchConfig,
      ltiSignInService: ltiSignIn(opts),
      sessionIssuer: kit.user.issuer,
    })

  const launch = async (kind: LaunchKind, opts: { unlinkAfterSignIn?: boolean } = {}) => {
    const activity = kind === 'start-activity' ? await seedActivityWithCode() : undefined
    return launchService(opts).handleLaunch({
      id_token: await signLaunch(kind, activity),
      issuer: ISSUER,
    })
  }

  for (const kind of ['start-activity', 'deep-link', 'view-dashboard'] as const) {
    it(`${kind}: issues a 48-hour lti session that is never persistent`, async () => {
      await seedPlatform()
      const userId = await seedLearner({ lti_iss: ISSUER, lti_sub: LTI_SUB, remember_me: true })

      const response = await launch(kind)

      assert.equal(response.type, kind)
      await assertSession(response.tokens, {
        userId,
        origin: 'lti',
        rememberMe: false,
        lifetimeMs: 2 * DAY,
      })
      const { row, refresh } = await sessionOf(response.tokens)
      // The refresh token's lifetime is capped at the session's deadline.
      assert.equal(refresh.exp, Math.floor(row.expires_at.getTime() / 1000))
    })
  }

  const counts = async () => ({
    sessions: (await h.db.select().from(userSessions)).length,
    enrollments: (await h.db.select().from(enrollment)).length,
    lineItems: (await h.db.select().from(lineitems)).length,
    pendingDeepLinks: (await h.db.select().from(pendingDeepLinks)).length,
  })

  const isUnauthorized = (error: unknown) => {
    assert.ok(error instanceof CoreError)
    assert.equal(error.code, ErrorCodes.UNAUTHORIZED)
    return true
  }

  const paths = {
    'resolve-by-identity': () => seedLearner({ lti_iss: ISSUER, lti_sub: LTI_SUB }),
    'first-link': () => seedLearner({ email: LTI_EMAIL }),
  }

  for (const [path, seed] of Object.entries(paths)) {
    for (const kind of ['start-activity', 'deep-link', 'view-dashboard'] as const) {
      it(`${kind}, ${path} path: an unlink before issuance leaves no session and no launch writes`, async () => {
        await seedPlatform()
        const userId = await seed()

        await assert.rejects(launch(kind, { unlinkAfterSignIn: true }), isUnauthorized)

        // No session, and none of the launch-specific learner writes.
        assert.deepEqual(await counts(), {
          sessions: 0,
          enrollments: 0,
          lineItems: 0,
          pendingDeepLinks: 0,
        })

        // What is not covered, recorded rather than overstated (Finding 3):
        // signInLti's bookkeeping happened, and the activity launch had
        // already upserted the platform scope.
        const logins = await h.db.select().from(userLogins).where(eq(userLogins.user_id, userId))
        assert.deepEqual(
          logins.map((login) => login.outcome),
          ['success']
        )
        const [user] = await h.db.select().from(users).where(eq(users.id, userId))
        assert.ok(user?.last_login)
        const termScopes = await h.db
          .select()
          .from(scopes)
          .where(eq(scopes.external_id, 'term-autumn-2026'))
        assert.equal(termScopes.length, kind === 'start-activity' ? 1 : 0)
      })
    }
  }
})

describe('refreshTokens command', () => {
  const commands = () =>
    new UserSessionCommands({
      utils: h.utils,
      sessionRefresher: kit.user.refresher,
      sessionVerifier: kit.user.verifier,
      sessionRevoker: kit.user.revoker,
    } as unknown as ConstructorParameters<typeof UserSessionCommands>[0])

  it('rotates, and returns the access payload as the session', async () => {
    const userId = await seedLearner()
    const issued = await kit.user.issuer.issue({
      accountId: userId,
      observedVersion: 1,
      origin: 'lti',
      rememberMe: false,
    })

    const result = await commands().refreshTokens(
      { requestId: 'request-1' },
      { refreshToken: issued.tokens.refresh.token }
    )

    assert.ok(result.ok)
    assert.equal(decodeJwt(result.data.tokens.refresh.token).gen, 2)
    assert.equal(result.data.session.sid, issued.sessionId)
    assert.equal(result.data.session.origin, 'lti')
  })

  it('refuses a replay with ERR_UNAUTHORIZED carrying the origin and cause', async () => {
    const strict = await createSessionKit(h, { graceSeconds: 0 })
    const userId = await seedLearner()
    const issued = await strict.user.issuer.issue({
      accountId: userId,
      observedVersion: 1,
      origin: 'lti',
      rememberMe: false,
    })
    const command = new UserSessionCommands({
      utils: h.utils,
      sessionRefresher: strict.user.refresher,
    } as unknown as ConstructorParameters<typeof UserSessionCommands>[0])
    const request = { refreshToken: issued.tokens.refresh.token }
    assert.ok((await command.refreshTokens({ requestId: 'request-1' }, request)).ok)

    const replay = await command.refreshTokens({ requestId: 'request-2' }, request)

    assert.equal(replay.ok, false)
    if (!replay.ok) {
      assert.equal(replay.error.code, ErrorCodes.UNAUTHORIZED)
      assert.deepEqual(replay.error.details, { origin: 'lti', cause: 'replay' })
    }
  })
})
