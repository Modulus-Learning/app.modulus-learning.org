/**
 * The callers of `endAllSessions` against PostgreSQL: every password change,
 * an administrator's reset or disablement, and an administrator's LTI unlink
 * end every live session on the account, atomically with the change that
 * caused it. See "Ending Sessions" in the revocable-sessions spec.
 */
import assert from 'node:assert/strict'

import argon2 from 'argon2'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest'

import { adminSessions, adminUsers, userSessions, users } from '@/database/schema/index.js'
import { AdminAuth, UserAuth } from '@/lib/auth.js'
import { CoreError } from '@/lib/errors.js'
import {
  AdminAccountMutations,
  AdminAccountQueries,
} from '@/modules/admin/account/repository/index.js'
import { AdminAccountService } from '@/modules/admin/account/services/admin-account.js'
import {
  AdminUserMutations,
  AdminUserQueries,
} from '@/modules/admin/admin-users/repository/index.js'
import { AdminUserService } from '@/modules/admin/admin-users/services/admin-users.js'
import { UserMutations, UserQueries } from '@/modules/admin/users/repository/index.js'
import { UserService } from '@/modules/admin/users/services/users.js'
import { AccountMutations, AccountQueries } from '@/modules/app/account/repository/index.js'
import { AccountService } from '@/modules/app/account/services/account.js'
import { SessionMutations, SessionQueries } from '@/modules/app/session/repository/index.js'
import { GithubSignInService } from '@/modules/app/session/services/github-oauth.js'
import { GoogleSignInService } from '@/modules/app/session/services/google-oauth.js'
import { setupTestHarness, type TestHarness } from '@/test-support/pg.js'
import {
  createSessionKit,
  eventsNamed,
  type SessionKit,
  seedAdmin,
  seedUser,
} from '@/test-support/sessions.js'
import type { Mailer } from '@/lib/email/services/mailer.js'
import type { AdminSessionRevoker } from '@/modules/admin/session/services/session.js'
import type { UserSessionRevoker } from '@/modules/app/session/services/session.js'

let h: TestHarness
let kit: SessionKit
let passwordHash: string

const PASSWORD = 'Current-Password-1'
const NEW_PASSWORD = 'Replacement-Password-2'
const ISSUER = 'https://canvas.revocation.test'

beforeAll(async () => {
  h = await setupTestHarness()
  kit = await createSessionKit(h)
  passwordHash = await argon2.hash(PASSWORD)
})

afterAll(async () => {
  await h.teardown()
})

beforeEach(async () => {
  await h.truncateAll()
  kit.events.length = 0
})

const mailer = {} as Mailer
const repoDeps = () => ({ logger: kit.logger, utils: h.utils, db: h.dbManager })

// The services under test, built over the real database and the kit's revokers.
const accountService = (sessionRevoker: UserSessionRevoker = kit.user.revoker) =>
  new AccountService({
    logger: kit.logger,
    tx: h.tx,
    mailer,
    queries: new AccountQueries(repoDeps()),
    mutations: new AccountMutations(repoDeps()),
    session: { sessionRevoker },
  })

const adminAccountService = (sessionRevoker: AdminSessionRevoker = kit.admin.revoker) =>
  new AdminAccountService({
    logger: kit.logger,
    tx: h.tx,
    mailer,
    queries: new AdminAccountQueries(repoDeps()),
    mutations: new AdminAccountMutations(repoDeps()),
    session: { sessionRevoker },
  })

const userService = (
  opts: { sessionRevoker?: UserSessionRevoker; mutations?: UserMutations } = {}
) =>
  new UserService({
    logger: kit.logger,
    tx: h.tx,
    mailer,
    queries: new UserQueries(repoDeps()),
    mutations: opts.mutations ?? new UserMutations(repoDeps()),
    app: { session: { sessionRevoker: opts.sessionRevoker ?? kit.user.revoker } },
  })

const adminUserService = (opts: { mutations?: AdminUserMutations } = {}) =>
  new AdminUserService({
    logger: kit.logger,
    tx: h.tx,
    mailer,
    queries: new AdminUserQueries(repoDeps()),
    mutations: opts.mutations ?? new AdminUserMutations(repoDeps()),
    session: { sessionRevoker: kit.admin.revoker },
  })

const oauthDeps = () => ({
  logger: kit.logger,
  config: kit.config,
  sessionIssuer: kit.user.issuer,
  sessionStore: kit.user.store,
  queries: new SessionQueries(repoDeps()),
  mutations: new SessionMutations(repoDeps()),
})

/** A revoker that does the real work, then fails: its caller must roll back both. */
const failingAfter = <T extends { endAllSessions: (id: string) => Promise<unknown> }>(real: T) =>
  ({
    endAllSessions: async (accountId: string) => {
      await real.endAllSessions(accountId)
      throw new Error('forced failure after revoking')
    },
  }) as unknown as T

const forcedFailure = (error: unknown) =>
  error instanceof Error && /forced failure/.test(error.message)

// Accounts with two live sessions each.

const learnerWithSessions = async (overrides: Partial<typeof users.$inferInsert> = {}) => {
  const account = await seedUser(h, { password: passwordHash, ...overrides })
  const issue = () =>
    kit.user.issuer.issue({
      accountId: account.id,
      observedVersion: account.session_version,
      origin: 'password',
      rememberMe: true,
    })
  const sessions = [await issue(), await issue()]
  return { account, sessions }
}

const adminWithSessions = async (overrides: Partial<typeof adminUsers.$inferInsert> = {}) => {
  const account = await seedAdmin(h, { password: passwordHash, ...overrides })
  const issue = () =>
    kit.admin.issuer.issue({
      accountId: account.id,
      observedVersion: account.session_version,
      origin: 'password',
      rememberMe: true,
    })
  const sessions = [await issue(), await issue()]
  return { account, sessions }
}

const learnerRow = async (id: string) => {
  const [row] = await h.db.select().from(users).where(eq(users.id, id))
  if (row == null) throw new Error('learner row missing')
  return row
}

const adminRow = async (id: string) => {
  const [row] = await h.db.select().from(adminUsers).where(eq(adminUsers.id, id))
  if (row == null) throw new Error('admin row missing')
  return row
}

const learnerSessions = (id: string) =>
  h.db.select().from(userSessions).where(eq(userSessions.user_id, id))

const adminSessionRows = (id: string) =>
  h.db.select().from(adminSessions).where(eq(adminSessions.admin_user_id, id))

/** The version moved on by one, every session ended for revocation, and one event after commit. */
const assertRevoked = async (
  domain: 'user' | 'admin',
  id: string,
  versionBefore: number,
  accessTokens: string[]
) => {
  const row = domain === 'user' ? await learnerRow(id) : await adminRow(id)
  assert.equal(row.session_version, versionBefore + 1, 'session_version incremented once')
  const sessions = domain === 'user' ? await learnerSessions(id) : await adminSessionRows(id)
  assert.equal(sessions.length, 2)
  for (const session of sessions) {
    assert.ok(session.ended_at, 'every session ended')
    assert.equal(session.end_reason, 'account_revoked')
  }
  const verifier = domain === 'user' ? kit.user.verifier : kit.admin.verifier
  for (const token of accessTokens) {
    assert.notEqual((await verifier.checkAccess(token)).status, 'valid')
  }
  const logged = eventsNamed(kit, 'session_all_ended').filter((e) => e.account_id === id)
  assert.equal(logged.length, 1, 'one session_all_ended event')
  assert.equal(logged[0]?.sessions_ended, 2)
}

/** Nothing about the account's sessions changed. */
const assertUntouched = async (domain: 'user' | 'admin', id: string, versionBefore: number) => {
  const row = domain === 'user' ? await learnerRow(id) : await adminRow(id)
  assert.equal(row.session_version, versionBefore, 'session_version unchanged')
  const sessions = domain === 'user' ? await learnerSessions(id) : await adminSessionRows(id)
  for (const session of sessions) {
    assert.equal(session.ended_at, null, 'no session ended')
  }
  assert.deepEqual(
    eventsNamed(kit, 'session_all_ended').filter((e) => e.account_id === id),
    [],
    'no session_all_ended event'
  )
}

const accessTokensOf = (sessions: Array<{ tokens: { access: { token: string } } }>) =>
  sessions.map((s) => s.tokens.access.token)

const updateUserRequest = async (
  id: string,
  change: { password?: string; is_enabled?: boolean }
) => {
  const row = await learnerRow(id)
  return {
    id,
    vid: row.vid,
    full_name: row.full_name ?? 'Test Learner',
    email: row.email ?? '',
    password: change.password ?? '',
    is_enabled: change.is_enabled ?? row.is_enabled,
    roles: ['unchanged-role'],
    previous_roles: ['unchanged-role'],
  }
}

const updateAdminUserRequest = async (
  id: string,
  change: { password?: string; is_enabled?: boolean }
) => {
  const row = await adminRow(id)
  return {
    id,
    vid: row.vid,
    given_name: row.given_name ?? '',
    family_name: row.family_name ?? '',
    email: row.email ?? '',
    password: change.password ?? '',
    is_enabled: change.is_enabled ?? row.is_enabled,
    roles: ['unchanged-role'],
    previous_roles: ['unchanged-role'],
  }
}

const adminActor = () => new AdminAuth(crypto.randomUUID(), ['users:edit', 'admin-users:edit'])

describe('each caller ends every live session with its change', () => {
  it('learner changePassword', async () => {
    const { account, sessions } = await learnerWithSessions()
    const { vid } = await learnerRow(account.id)

    await accountService().changePassword(new UserAuth(account.id, [], 1), {
      id: account.id,
      vid,
      old_password: PASSWORD,
      new_password: NEW_PASSWORD,
    })

    assert.ok(await argon2.verify((await learnerRow(account.id)).password ?? '', NEW_PASSWORD))
    await assertRevoked('user', account.id, account.session_version, accessTokensOf(sessions))
  })

  it('learner setPassword', async () => {
    const { account, sessions } = await learnerWithSessions({ password: null })
    const { vid } = await learnerRow(account.id)

    await accountService().setPassword(new UserAuth(account.id, [], 1), {
      id: account.id,
      vid,
      password: NEW_PASSWORD,
    })

    assert.ok((await learnerRow(account.id)).password)
    await assertRevoked('user', account.id, account.session_version, accessTokensOf(sessions))
  })

  it('admin changePassword', async () => {
    const { account, sessions } = await adminWithSessions()
    const { vid } = await adminRow(account.id)

    await adminAccountService().changePassword(new AdminAuth(account.id, []), {
      id: account.id,
      vid,
      old_password: PASSWORD,
      new_password: NEW_PASSWORD,
    })

    assert.ok(await argon2.verify((await adminRow(account.id)).password ?? '', NEW_PASSWORD))
    await assertRevoked('admin', account.id, account.session_version, accessTokensOf(sessions))
  })

  it("an administrator's learner update with a new password", async () => {
    const { account, sessions } = await learnerWithSessions()

    await userService().updateUser(
      adminActor(),
      await updateUserRequest(account.id, { password: NEW_PASSWORD })
    )

    await assertRevoked('user', account.id, account.session_version, accessTokensOf(sessions))
  })

  it("an administrator's learner update that disables the account", async () => {
    const { account, sessions } = await learnerWithSessions()

    await userService().updateUser(
      adminActor(),
      await updateUserRequest(account.id, { is_enabled: false })
    )

    assert.equal((await learnerRow(account.id)).is_enabled, false)
    await assertRevoked('user', account.id, account.session_version, accessTokensOf(sessions))
  })

  it("an administrator's admin-user update with a new password", async () => {
    const { account, sessions } = await adminWithSessions()

    await adminUserService().updateAdminUser(
      adminActor(),
      await updateAdminUserRequest(account.id, { password: NEW_PASSWORD })
    )

    await assertRevoked('admin', account.id, account.session_version, accessTokensOf(sessions))
  })

  it("an administrator's admin-user update that disables the account", async () => {
    const { account, sessions } = await adminWithSessions()

    await adminUserService().updateAdminUser(
      adminActor(),
      await updateAdminUserRequest(account.id, { is_enabled: false })
    )

    assert.equal((await adminRow(account.id)).is_enabled, false)
    await assertRevoked('admin', account.id, account.session_version, accessTokensOf(sessions))
  })

  it("an administrator's LTI identity unlink", async () => {
    const { account, sessions } = await learnerWithSessions({
      lti_iss: ISSUER,
      lti_sub: 'subject-1',
    })
    const { vid } = await learnerRow(account.id)

    const result = await userService().unlinkLtiIdentity(adminActor(), {
      id: account.id,
      vid,
      lti_iss: ISSUER,
      lti_sub: 'subject-1',
    })

    assert.equal(result.changed, true)
    await assertRevoked('user', account.id, account.session_version, accessTokensOf(sessions))
  })
})

describe('a failure after the account change rolls back both', () => {
  it('learner changePassword', async () => {
    const { account } = await learnerWithSessions()
    const { vid } = await learnerRow(account.id)

    await assert.rejects(
      accountService(failingAfter(kit.user.revoker)).changePassword(
        new UserAuth(account.id, [], 1),
        {
          id: account.id,
          vid,
          old_password: PASSWORD,
          new_password: NEW_PASSWORD,
        }
      ),
      forcedFailure
    )

    assert.equal((await learnerRow(account.id)).password, passwordHash, 'password unchanged')
    await assertUntouched('user', account.id, account.session_version)
  })

  it('learner setPassword', async () => {
    const { account } = await learnerWithSessions({ password: null })
    const { vid } = await learnerRow(account.id)

    await assert.rejects(
      accountService(failingAfter(kit.user.revoker)).setPassword(new UserAuth(account.id, [], 1), {
        id: account.id,
        vid,
        password: NEW_PASSWORD,
      }),
      forcedFailure
    )

    assert.equal((await learnerRow(account.id)).password, null, 'still no password')
    await assertUntouched('user', account.id, account.session_version)
  })

  it('admin changePassword', async () => {
    const { account } = await adminWithSessions()
    const { vid } = await adminRow(account.id)

    await assert.rejects(
      adminAccountService(failingAfter(kit.admin.revoker)).changePassword(
        new AdminAuth(account.id, []),
        { id: account.id, vid, old_password: PASSWORD, new_password: NEW_PASSWORD }
      ),
      forcedFailure
    )

    assert.equal((await adminRow(account.id)).password, passwordHash, 'password unchanged')
    await assertUntouched('admin', account.id, account.session_version)
  })

  it("an administrator's learner disablement", async () => {
    const { account } = await learnerWithSessions()
    // The update runs after the revocation, then fails.
    const real = new UserMutations(repoDeps())
    const mutations = Object.assign(Object.create(real), {
      updateUser: async (...args: Parameters<UserMutations['updateUser']>) => {
        await real.updateUser(...args)
        throw new Error('forced failure after the update')
      },
    }) as UserMutations

    await assert.rejects(
      userService({ mutations }).updateUser(
        adminActor(),
        await updateUserRequest(account.id, { is_enabled: false })
      ),
      forcedFailure
    )

    assert.equal((await learnerRow(account.id)).is_enabled, true, 'still enabled')
    await assertUntouched('user', account.id, account.session_version)
  })

  it("an administrator's admin-user reset", async () => {
    const { account } = await adminWithSessions()
    const real = new AdminUserMutations(repoDeps())
    const mutations = Object.assign(Object.create(real), {
      updateAdminUser: async (...args: Parameters<AdminUserMutations['updateAdminUser']>) => {
        await real.updateAdminUser(...args)
        throw new Error('forced failure after the update')
      },
    }) as AdminUserMutations

    await assert.rejects(
      adminUserService({ mutations }).updateAdminUser(
        adminActor(),
        await updateAdminUserRequest(account.id, { password: NEW_PASSWORD })
      ),
      forcedFailure
    )

    assert.equal((await adminRow(account.id)).password, passwordHash, 'password unchanged')
    await assertUntouched('admin', account.id, account.session_version)
  })

  it("an administrator's LTI identity unlink", async () => {
    const { account } = await learnerWithSessions({ lti_iss: ISSUER, lti_sub: 'subject-1' })
    const { vid } = await learnerRow(account.id)

    await assert.rejects(
      userService({ sessionRevoker: failingAfter(kit.user.revoker) }).unlinkLtiIdentity(
        adminActor(),
        { id: account.id, vid, lti_iss: ISSUER, lti_sub: 'subject-1' }
      ),
      forcedFailure
    )

    const row = await learnerRow(account.id)
    assert.equal(row.lti_sub, 'subject-1', 'still linked')
    assert.equal(row.vid, vid)
    await assertUntouched('user', account.id, account.session_version)
  })
})

describe('changes that end nothing', () => {
  it('an LTI unlink of an already unlinked account', async () => {
    const { account } = await learnerWithSessions()
    const { vid } = await learnerRow(account.id)

    const result = await userService().unlinkLtiIdentity(adminActor(), {
      id: account.id,
      vid,
      lti_iss: null,
      lti_sub: null,
    })

    assert.equal(result.changed, false)
    await assertUntouched('user', account.id, account.session_version)
  })

  it('an LTI unlink refused for a stale vid', async () => {
    const { account } = await learnerWithSessions({ lti_iss: ISSUER, lti_sub: 'subject-1' })
    const { vid } = await learnerRow(account.id)

    await assert.rejects(
      userService().unlinkLtiIdentity(adminActor(), {
        id: account.id,
        vid: vid - 1,
        lti_iss: ISSUER,
        lti_sub: 'subject-1',
      }),
      (error: unknown) => error instanceof CoreError && error.code === 'ERR_VERSION_CONFLICT'
    )

    assert.equal((await learnerRow(account.id)).lti_sub, 'subject-1')
    await assertUntouched('user', account.id, account.session_version)
  })

  it('an LTI unlink refused because the identity changed', async () => {
    const { account } = await learnerWithSessions({ lti_iss: ISSUER, lti_sub: 'subject-1' })
    const { vid } = await learnerRow(account.id)

    await assert.rejects(
      userService().unlinkLtiIdentity(adminActor(), {
        id: account.id,
        vid,
        lti_iss: ISSUER,
        lti_sub: 'an-older-subject',
      }),
      (error: unknown) => error instanceof CoreError && error.code === 'ERR_VERSION_CONFLICT'
    )

    await assertUntouched('user', account.id, account.session_version)
  })

  it("an administrator's learner update with neither a password nor a disablement", async () => {
    const { account } = await learnerWithSessions()

    await userService().updateUser(adminActor(), {
      ...(await updateUserRequest(account.id, {})),
      full_name: 'Renamed Learner',
    })

    assert.equal((await learnerRow(account.id)).full_name, 'Renamed Learner')
    await assertUntouched('user', account.id, account.session_version)
  })

  it("an administrator's admin-user update with neither a password nor a disablement", async () => {
    const { account } = await adminWithSessions()

    await adminUserService().updateAdminUser(adminActor(), {
      ...(await updateAdminUserRequest(account.id, {})),
      given_name: 'Renamed',
    })

    assert.equal((await adminRow(account.id)).given_name, 'Renamed')
    await assertUntouched('admin', account.id, account.session_version)
  })

  it('saving an already-disabled learner does not increment the version again', async () => {
    const { account } = await learnerWithSessions()
    await userService().updateUser(
      adminActor(),
      await updateUserRequest(account.id, { is_enabled: false })
    )
    const disabledVersion = (await learnerRow(account.id)).session_version
    kit.events.length = 0

    await userService().updateUser(adminActor(), {
      ...(await updateUserRequest(account.id, { is_enabled: false })),
      full_name: 'Still Disabled',
    })

    const row = await learnerRow(account.id)
    assert.equal(row.full_name, 'Still Disabled')
    assert.equal(row.session_version, disabledVersion)
    assert.deepEqual(eventsNamed(kit, 'session_all_ended'), [])
  })

  it('saving an already-disabled admin does not increment the version again', async () => {
    const { account } = await adminWithSessions()
    await adminUserService().updateAdminUser(
      adminActor(),
      await updateAdminUserRequest(account.id, { is_enabled: false })
    )
    const disabledVersion = (await adminRow(account.id)).session_version
    kit.events.length = 0

    await adminUserService().updateAdminUser(adminActor(), {
      ...(await updateAdminUserRequest(account.id, { is_enabled: false })),
      given_name: 'Still Disabled',
    })

    assert.equal((await adminRow(account.id)).session_version, disabledVersion)
    assert.deepEqual(eventsNamed(kit, 'session_all_ended'), [])
  })

  it('Google unlink leaves sessions alone', async () => {
    const { account } = await learnerWithSessions({ google_id: 'google-1' })

    await new GoogleSignInService(oauthDeps()).unlinkAccount(new UserAuth(account.id, [], 1))

    assert.equal((await learnerRow(account.id)).google_id, null)
    await assertUntouched('user', account.id, account.session_version)
  })

  it('GitHub unlink leaves sessions alone', async () => {
    const { account } = await learnerWithSessions({ github_id: 4242 })

    await new GithubSignInService(oauthDeps()).unlinkAccount(new UserAuth(account.id, [], 1))

    assert.equal((await learnerRow(account.id)).github_id, null)
    await assertUntouched('user', account.id, account.session_version)
  })
})

describe('after revocation', () => {
  it('re-enabling a learner does not revive its sessions', async () => {
    const { account, sessions } = await learnerWithSessions()
    await userService().updateUser(
      adminActor(),
      await updateUserRequest(account.id, { is_enabled: false })
    )

    await userService().updateUser(
      adminActor(),
      await updateUserRequest(account.id, { is_enabled: true })
    )

    assert.equal((await learnerRow(account.id)).is_enabled, true)
    for (const session of await learnerSessions(account.id)) {
      assert.ok(session.ended_at)
    }
    for (const token of accessTokensOf(sessions)) {
      assert.notEqual((await kit.user.verifier.checkAccess(token)).status, 'valid')
    }
    for (const session of sessions) {
      const refreshed = await kit.user.refresher.refresh(session.tokens.refresh.token)
      assert.equal(refreshed.status, 'refused')
    }
  })

  it('re-enabling an admin does not revive its sessions', async () => {
    const { account, sessions } = await adminWithSessions()
    await adminUserService().updateAdminUser(
      adminActor(),
      await updateAdminUserRequest(account.id, { is_enabled: false })
    )

    await adminUserService().updateAdminUser(
      adminActor(),
      await updateAdminUserRequest(account.id, { is_enabled: true })
    )

    for (const session of await adminSessionRows(account.id)) {
      assert.ok(session.ended_at)
    }
    for (const session of sessions) {
      const refreshed = await kit.admin.refresher.refresh(session.tokens.refresh.token)
      assert.equal(refreshed.status, 'refused')
    }
  })

  it('deleting a learner removes its sessions', async () => {
    const { account } = await learnerWithSessions()

    await userService().deleteUser(adminActor(), { id: account.id })

    assert.deepEqual(await learnerSessions(account.id), [])
  })

  it('deleting an admin removes its sessions', async () => {
    const { account } = await adminWithSessions()

    await adminUserService().deleteAdminUser(adminActor(), { id: account.id })

    assert.deepEqual(await adminSessionRows(account.id), [])
  })
})
