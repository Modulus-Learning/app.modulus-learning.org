import { and, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm'

import {
  permissions,
  roles,
  roleUser,
  userLogins,
  userSessions,
  users,
} from '@/database/schema/index.js'
import { BaseService, method } from '@/lib/base-service.js'
import type { DBManager } from '@/lib/db-manager.js'
import type { CoreLogger } from '@/lib/logger.js'
import type {
  AccessRead,
  EndReason,
  LockedAccount,
  SessionInsert,
  SessionRow,
  SessionStore,
} from '@/lib/sessions/types.js'
import type { CoreUtils } from '@/lib/utils.js'

export type UserRecord = typeof users.$inferSelect
export type UserInsert = typeof users.$inferInsert
export type RoleRecord = typeof roles.$inferSelect
export type RoleInsert = typeof roles.$inferInsert

export type UserLoginInsert = typeof userLogins.$inferInsert

export class SessionQueries extends BaseService {
  private utils: CoreUtils
  private db: DBManager

  constructor(deps: { logger: CoreLogger; utils: CoreUtils; db: DBManager }) {
    super(deps.logger, 'app', 'session')
    this.utils = deps.utils
    this.db = deps.db
  }

  @method
  async getUser(id: string): Promise<UserRecord | undefined> {
    return await this.db
      .get()
      .query.users.findFirst({ where: eq(users.id, id) })
      .catch(this.utils.wrapDbErrorNew())
  }

  @method
  async findUserByEmail(email: string): Promise<UserRecord | undefined> {
    return await this.db
      .get()
      .query.users.findFirst({ where: eq(users.email, email) })
      .catch(this.utils.wrapDbErrorNew())
  }

  @method
  async findUserByLtiId(lti_iss: string, lti_sub: string): Promise<UserRecord | undefined> {
    return await this.db
      .get()
      .query.users.findFirst({
        where: and(eq(users.lti_iss, lti_iss), eq(users.lti_sub, lti_sub)),
      })
      .catch(this.utils.wrapDbErrorNew())
  }

  @method
  async findUsersByGoogleId(google_id: string): Promise<UserRecord[]> {
    return await this.db
      .get()
      .query.users.findMany({
        where: eq(users.google_id, google_id),
      })
      .catch(this.utils.wrapDbErrorNew())
  }

  @method
  async findUsersByGithubId(github_id: number): Promise<UserRecord[]> {
    return await this.db
      .get()
      .query.users.findMany({
        where: eq(users.github_id, github_id),
      })
      .catch(this.utils.wrapDbErrorNew())
  }

  @method
  async findRoleIdsByMachineName(names: string[]): Promise<string[]> {
    const roleArray = await this.db
      .get()
      .query.roles.findMany({
        where: inArray(roles.machine_name, names),
      })
      .catch(this.utils.wrapDbErrorNew())

    this.utils.assert(roleArray.length === names.length, { message: 'expected roles are missing' })

    return roleArray.map((role) => role.id)
  }

  @method
  async getUserAbilities(user_id: string): Promise<string[]> {
    const result = await this.db
      .get()
      .select({ ability: permissions.ability })
      .from(permissions)
      .innerJoin(roleUser, eq(permissions.role_id, roleUser.role_id))
      .where(eq(roleUser.user_id, user_id))
      .catch(this.utils.wrapDbErrorNew())

    // TODO: Why is ability nullable?
    return result.map((row) => row.ability).filter((ability) => ability != null)
  }
}

export class SessionMutations extends BaseService {
  private utils: CoreUtils
  private db: DBManager

  constructor(deps: { logger: CoreLogger; utils: CoreUtils; db: DBManager }) {
    super(deps.logger, 'app', 'session')
    this.utils = deps.utils
    this.db = deps.db
  }

  @method
  async createUser(data: UserInsert): Promise<UserRecord> {
    const [user] = await this.db
      .get()
      .insert(users)
      .values(data)
      .returning()
      .catch(this.utils.wrapDbErrorNew())

    this.utils.assertExists(user, { message: 'newly created user is null' })

    return user
  }

  @method
  async createLtiUserIfAbsent(data: UserInsert): Promise<UserRecord | undefined> {
    // Concurrency-safe insert for the LTI first-launch path: if a competing
    // launch already inserted a row for this (lti_iss, lti_sub), the partial
    // unique index makes this a no-op and nothing is returned.
    const [user] = await this.db
      .get()
      .insert(users)
      .values(data)
      .onConflictDoNothing({
        target: [users.lti_iss, users.lti_sub],
        where: sql`${users.lti_iss} IS NOT NULL AND ${users.lti_sub} IS NOT NULL`,
      })
      .returning()
      .catch(this.utils.wrapDbErrorNew())

    return user
  }

  @method
  async updateUser(user: UserRecord, data: Partial<UserInsert>): Promise<UserRecord> {
    const [updatedUser] = await this.db
      .get()
      .update(users)
      .set(data)
      .where(eq(users.id, user.id))
      .returning()
      .catch(this.utils.wrapDbErrorNew())

    this.utils.assertExists(updatedUser, { message: 'updated user is null' })

    return updatedUser
  }

  /**
   * Link an LTI identity to an existing account, atomically. The update applies
   * only while the account has no LTI identity, or already has this one, so of
   * two concurrent launches carrying different identities for the same account
   * exactly one links it. Returns nothing when the account is linked to a
   * different identity.
   */
  @method
  async linkLtiIdentity(
    user_id: string,
    lti_iss: string,
    lti_sub: string
  ): Promise<UserRecord | undefined> {
    const [user] = await this.db
      .get()
      .update(users)
      .set({ lti_iss, lti_sub })
      .where(
        and(
          eq(users.id, user_id),
          or(
            isNull(users.lti_iss),
            isNull(users.lti_sub),
            and(eq(users.lti_iss, lti_iss), eq(users.lti_sub, lti_sub))
          )
        )
      )
      .returning()
      .catch(this.utils.wrapDbErrorNew())

    return user
  }

  @method
  async addUserToRoles(user_id: string, roleIds: string[]): Promise<void> {
    await this.db
      .get()
      .insert(roleUser)
      .values(roleIds.map((role_id) => ({ user_id, role_id })))
      .onConflictDoNothing()
      .execute()
      .catch(this.utils.wrapDbErrorNew())
  }

  @method
  async recordLogin(data: UserLoginInsert): Promise<void> {
    await this.db.get().insert(userLogins).values(data).execute().catch(this.utils.wrapDbErrorNew())
  }
}

/** A learner account row as locked for session work, with the claims it signs. */
export type UserLockedAccount = LockedAccount & {
  lti_iss: string | null
  lti_sub: string | null
  full_name: string | null
}

type UserSessionRecord = typeof userSessions.$inferSelect

const toSessionRow = ({ user_id, ...row }: UserSessionRecord): SessionRow => ({
  ...row,
  account_id: user_id,
})

/** Persistence for `user_sessions`, behind the shared session service. */
export class UserSessionStore extends BaseService implements SessionStore<UserLockedAccount> {
  private utils: CoreUtils
  private db: DBManager

  constructor(deps: { logger: CoreLogger; utils: CoreUtils; db: DBManager }) {
    super(deps.logger, 'app', 'session')
    this.utils = deps.utils
    this.db = deps.db
  }

  @method
  async lockAccount(id: string): Promise<UserLockedAccount | undefined> {
    const [account] = await this.db
      .get()
      .select({
        id: users.id,
        is_enabled: users.is_enabled,
        session_version: users.session_version,
        password: users.password,
        lti_iss: users.lti_iss,
        lti_sub: users.lti_sub,
        full_name: users.full_name,
      })
      .from(users)
      .where(eq(users.id, id))
      .for('update')
      .catch(this.utils.wrapDbErrorNew())
    return account
  }

  @method
  async lockSession(id: string): Promise<SessionRow | undefined> {
    const [session] = await this.db
      .get()
      .select()
      .from(userSessions)
      .where(eq(userSessions.id, id))
      .for('update')
      .catch(this.utils.wrapDbErrorNew())
    return session == null ? undefined : toSessionRow(session)
  }

  @method
  async insertSession({ account_id, ...row }: SessionInsert): Promise<void> {
    await this.db
      .get()
      .insert(userSessions)
      .values({ ...row, user_id: account_id })
      .catch(this.utils.wrapDbErrorNew())
  }

  @method
  async advanceGeneration(
    id: string,
    update: { generation: number; rotated_at: Date; refresh_expires_at: Date }
  ): Promise<void> {
    await this.db
      .get()
      .update(userSessions)
      .set({ ...update, grace_used: false })
      .where(eq(userSessions.id, id))
      .catch(this.utils.wrapDbErrorNew())
  }

  @method
  async markGraceUsed(id: string, update: { refresh_expires_at: Date }): Promise<void> {
    await this.db
      .get()
      .update(userSessions)
      .set({ ...update, grace_used: true })
      .where(eq(userSessions.id, id))
      .catch(this.utils.wrapDbErrorNew())
  }

  /**
   * Delete the sessions that have been unusable for longer than the
   * retention: ended before `cutoff`, or never ended but past their absolute
   * or refresh expiry before it (`least(expires_at, refresh_expires_at) <
   * cutoff`). Housekeeping calls it with `cutoff = now - retentionSeconds`.
   * Returns how many rows were deleted.
   */
  @method
  async pruneSessions(cutoff: Date): Promise<number> {
    const deleted = await this.db
      .get()
      .delete(userSessions)
      .where(
        or(
          lt(userSessions.ended_at, cutoff),
          and(
            isNull(userSessions.ended_at),
            or(lt(userSessions.expires_at, cutoff), lt(userSessions.refresh_expires_at, cutoff))
          )
        )
      )
      .returning({ id: userSessions.id })
      .catch(this.utils.wrapDbErrorNew())

    return deleted.length
  }

  @method
  async endSession(id: string, end: { reason: EndReason; at: Date }): Promise<void> {
    await this.db
      .get()
      .update(userSessions)
      .set({ ended_at: end.at, end_reason: end.reason })
      .where(and(eq(userSessions.id, id), isNull(userSessions.ended_at)))
      .catch(this.utils.wrapDbErrorNew())
  }

  @method
  async endLiveSessions(
    accountId: string,
    end: { reason: EndReason; at: Date }
  ): Promise<{ session_version: number; ended: number }> {
    const [account] = await this.db
      .get()
      .update(users)
      .set({ session_version: sql`${users.session_version} + 1` })
      .where(eq(users.id, accountId))
      .returning({ session_version: users.session_version, is_enabled: users.is_enabled })
      .catch(this.utils.wrapDbErrorNew())

    this.utils.assertExists(account, { message: 'account to revoke not found' })

    // A disabled account has no live session, so there is nothing to end.
    if (!account.is_enabled) {
      return { session_version: account.session_version, ended: 0 }
    }

    const ended = await this.db
      .get()
      .update(userSessions)
      .set({ ended_at: end.at, end_reason: end.reason })
      .where(
        and(
          eq(userSessions.user_id, accountId),
          isNull(userSessions.ended_at),
          gt(userSessions.expires_at, end.at),
          eq(userSessions.session_version, account.session_version - 1)
        )
      )
      .returning({ id: userSessions.id })
      .catch(this.utils.wrapDbErrorNew())

    return { session_version: account.session_version, ended: ended.length }
  }

  @method
  async readForAccess(sessionId: string): Promise<AccessRead | undefined> {
    const [row] = await this.db
      .get()
      .select({
        session: userSessions,
        account: { is_enabled: users.is_enabled, session_version: users.session_version },
      })
      .from(userSessions)
      .innerJoin(users, eq(users.id, userSessions.user_id))
      .where(eq(userSessions.id, sessionId))
      .catch(this.utils.wrapDbErrorNew())
    return row == null ? undefined : { session: toSessionRow(row.session), account: row.account }
  }

  @method
  async getAbilities(accountId: string): Promise<string[]> {
    const result = await this.db
      .get()
      .select({ ability: permissions.ability })
      .from(permissions)
      .innerJoin(roleUser, eq(permissions.role_id, roleUser.role_id))
      .where(eq(roleUser.user_id, accountId))
      .catch(this.utils.wrapDbErrorNew())

    return result.map((row) => row.ability).filter((ability) => ability != null)
  }
}
