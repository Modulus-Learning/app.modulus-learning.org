import { and, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm'

import {
  adminPermissions,
  adminRoleAdminUser,
  adminRoles,
  adminSessions,
  adminUsers,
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

export type AdminUserRecord = typeof adminUsers.$inferSelect
export type AdminUserInsert = typeof adminUsers.$inferInsert
export type AdminRoleRecord = typeof adminRoles.$inferSelect
export type AdminRoleInsert = typeof adminRoles.$inferInsert

export class AdminSessionQueries extends BaseService {
  private db: DBManager
  private utils: CoreUtils

  constructor(deps: {
    logger: CoreLogger
    utils: CoreUtils
    db: DBManager
  }) {
    super(deps.logger, 'admin', 'session')
    this.utils = deps.utils
    this.db = deps.db
  }

  @method
  async getAdminUser(id: string): Promise<AdminUserRecord | undefined> {
    return await this.db
      .get()
      .query.adminUsers.findFirst({ where: eq(adminUsers.id, id) })
      .catch(this.utils.wrapDbErrorNew())
  }

  @method
  async findAdminUserByEmail(email: string): Promise<AdminUserRecord | undefined> {
    return await this.db
      .get()
      .query.adminUsers.findFirst({ where: eq(adminUsers.email, email) })
      .catch(this.utils.wrapDbErrorNew())
  }

  @method
  async findAdminRoleIdsByMachineName(names: string[]): Promise<string[]> {
    const roleArray = await this.db
      .get()
      .query.adminRoles.findMany({
        where: inArray(adminRoles.machine_name, names),
      })
      .catch(this.utils.wrapDbErrorNew())

    this.utils.assert(roleArray.length === names.length, {
      message: 'expected roles are missing',
    })

    return roleArray.map((role) => role.id)
  }

  @method
  async getAdminUserAbilities(admin_user_id: string): Promise<string[]> {
    const result = await this.db
      .get()
      .select({ ability: adminPermissions.ability })
      .from(adminPermissions)
      .innerJoin(
        adminRoleAdminUser,
        eq(adminPermissions.admin_role_id, adminRoleAdminUser.admin_role_id)
      )
      .where(eq(adminRoleAdminUser.admin_user_id, admin_user_id))
      .catch(this.utils.wrapDbErrorNew())

    return result.map((row) => row.ability)
  }
}

export class AdminSessionMutations extends BaseService {
  private db: DBManager
  private utils: CoreUtils

  constructor(deps: {
    logger: CoreLogger
    utils: CoreUtils
    db: DBManager
  }) {
    super(deps.logger, 'admin', 'session')
    this.utils = deps.utils
    this.db = deps.db
  }

  @method
  async updateAdminUser(
    admin_user_id: string,
    data: Partial<AdminUserInsert>
  ): Promise<AdminUserRecord> {
    const [updatedUser] = await this.db
      .get()
      .update(adminUsers)
      .set(data)
      .where(eq(adminUsers.id, admin_user_id))
      .returning()
      .catch(this.utils.wrapDbErrorNew())

    this.utils.assertExists(updatedUser, { message: 'updated admin user is null' })

    return updatedUser
  }
}

/** An admin account row as locked for session work, with the claims it signs. */
export type AdminLockedAccount = LockedAccount & {
  given_name: string | null
  family_name: string | null
  email: string | null
}

type AdminSessionRecord = typeof adminSessions.$inferSelect

const toSessionRow = ({ admin_user_id, ...row }: AdminSessionRecord): SessionRow => ({
  ...row,
  account_id: admin_user_id,
})

/** Persistence for `admin_sessions`, behind the shared session service. */
export class AdminSessionStore extends BaseService implements SessionStore<AdminLockedAccount> {
  private utils: CoreUtils
  private db: DBManager

  constructor(deps: { logger: CoreLogger; utils: CoreUtils; db: DBManager }) {
    super(deps.logger, 'admin', 'session')
    this.utils = deps.utils
    this.db = deps.db
  }

  @method
  async lockAccount(id: string): Promise<AdminLockedAccount | undefined> {
    const [account] = await this.db
      .get()
      .select({
        id: adminUsers.id,
        is_enabled: adminUsers.is_enabled,
        session_version: adminUsers.session_version,
        password: adminUsers.password,
        given_name: adminUsers.given_name,
        family_name: adminUsers.family_name,
        email: adminUsers.email,
      })
      .from(adminUsers)
      .where(eq(adminUsers.id, id))
      .for('update')
      .catch(this.utils.wrapDbErrorNew())
    return account
  }

  @method
  async lockSession(id: string): Promise<SessionRow | undefined> {
    const [session] = await this.db
      .get()
      .select()
      .from(adminSessions)
      .where(eq(adminSessions.id, id))
      .for('update')
      .catch(this.utils.wrapDbErrorNew())
    return session == null ? undefined : toSessionRow(session)
  }

  @method
  async insertSession({ account_id, ...row }: SessionInsert): Promise<void> {
    await this.db
      .get()
      .insert(adminSessions)
      .values({ ...row, admin_user_id: account_id })
      .catch(this.utils.wrapDbErrorNew())
  }

  @method
  async advanceGeneration(
    id: string,
    update: { generation: number; rotated_at: Date; refresh_expires_at: Date }
  ): Promise<void> {
    await this.db
      .get()
      .update(adminSessions)
      .set({ ...update, grace_used: false })
      .where(eq(adminSessions.id, id))
      .catch(this.utils.wrapDbErrorNew())
  }

  @method
  async markGraceUsed(id: string, update: { refresh_expires_at: Date }): Promise<void> {
    await this.db
      .get()
      .update(adminSessions)
      .set({ ...update, grace_used: true })
      .where(eq(adminSessions.id, id))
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
      .delete(adminSessions)
      .where(
        or(
          lt(adminSessions.ended_at, cutoff),
          and(
            isNull(adminSessions.ended_at),
            or(lt(adminSessions.expires_at, cutoff), lt(adminSessions.refresh_expires_at, cutoff))
          )
        )
      )
      .returning({ id: adminSessions.id })
      .catch(this.utils.wrapDbErrorNew())

    return deleted.length
  }

  @method
  async endSession(id: string, end: { reason: EndReason; at: Date }): Promise<void> {
    await this.db
      .get()
      .update(adminSessions)
      .set({ ended_at: end.at, end_reason: end.reason })
      .where(and(eq(adminSessions.id, id), isNull(adminSessions.ended_at)))
      .catch(this.utils.wrapDbErrorNew())
  }

  @method
  async endLiveSessions(
    accountId: string,
    end: { reason: EndReason; at: Date }
  ): Promise<{ session_version: number; ended: number }> {
    const [account] = await this.db
      .get()
      .update(adminUsers)
      .set({ session_version: sql`${adminUsers.session_version} + 1` })
      .where(eq(adminUsers.id, accountId))
      .returning({ session_version: adminUsers.session_version, is_enabled: adminUsers.is_enabled })
      .catch(this.utils.wrapDbErrorNew())

    this.utils.assertExists(account, { message: 'admin account to revoke not found' })

    // A disabled account has no live session, so there is nothing to end.
    if (!account.is_enabled) {
      return { session_version: account.session_version, ended: 0 }
    }

    const ended = await this.db
      .get()
      .update(adminSessions)
      .set({ ended_at: end.at, end_reason: end.reason })
      .where(
        and(
          eq(adminSessions.admin_user_id, accountId),
          isNull(adminSessions.ended_at),
          gt(adminSessions.expires_at, end.at),
          eq(adminSessions.session_version, account.session_version - 1)
        )
      )
      .returning({ id: adminSessions.id })
      .catch(this.utils.wrapDbErrorNew())

    return { session_version: account.session_version, ended: ended.length }
  }

  @method
  async readForAccess(sessionId: string): Promise<AccessRead | undefined> {
    const [row] = await this.db
      .get()
      .select({
        session: adminSessions,
        account: {
          is_enabled: adminUsers.is_enabled,
          session_version: adminUsers.session_version,
        },
      })
      .from(adminSessions)
      .innerJoin(adminUsers, eq(adminUsers.id, adminSessions.admin_user_id))
      .where(eq(adminSessions.id, sessionId))
      .catch(this.utils.wrapDbErrorNew())
    return row == null ? undefined : { session: toSessionRow(row.session), account: row.account }
  }

  @method
  async getAbilities(accountId: string): Promise<string[]> {
    const result = await this.db
      .get()
      .select({ ability: adminPermissions.ability })
      .from(adminPermissions)
      .innerJoin(
        adminRoleAdminUser,
        eq(adminPermissions.admin_role_id, adminRoleAdminUser.admin_role_id)
      )
      .where(eq(adminRoleAdminUser.admin_user_id, accountId))
      .catch(this.utils.wrapDbErrorNew())

    return result.map((row) => row.ability)
  }
}
