// The revocable-session services over the integration database, with seams
// for the failures the tests inject: a signer that throws or waits, and a
// store whose writes fail.

import { pino } from 'pino'
import { v7 as uuidv7 } from 'uuid'

import { adminSessions, adminUsers, userSessions, users } from '@/database/schema/index.js'
import { createCoreLogger } from '@/lib/logger.js'
import {
  type AdminLockedAccount,
  AdminSessionStore,
} from '@/modules/admin/session/repository/index.js'
import {
  AdminSessionBinding,
  AdminSessionIssuer,
  AdminSessionRefresher,
  AdminSessionRevoker,
  AdminSessionVerifier,
} from '@/modules/admin/session/services/session.js'
import { type UserLockedAccount, UserSessionStore } from '@/modules/app/session/repository/index.js'
import {
  UserSessionBinding,
  UserSessionIssuer,
  UserSessionRefresher,
  UserSessionRevoker,
  UserSessionVerifier,
} from '@/modules/app/session/services/session.js'
import { createTestJwt, type TestJwt } from './jwt.js'
import type { Config } from '@/config.js'
import type { JWTSigner } from '@/lib/jwt/services.js'
import type { SessionStore } from '@/lib/sessions/types.js'
import type { TestHarness } from './pg.js'

export const SESSION_SETTINGS: Config['sessions'] = {
  userLtiMaxAgeSeconds: 172_800,
  userMaxAgeSeconds: 2_592_000,
  adminMaxAgeSeconds: 604_800,
  userRefreshGraceSeconds: 30,
  retentionSeconds: 604_800,
}

export type SessionKitOptions = {
  /** Learner grace window. Set explicitly by every grace test. */
  graceSeconds?: number
  /** Replace the signer, e.g. with one that throws or waits on a barrier. */
  jwtSign?: (real: JWTSigner) => JWTSigner
  /** Wrap the learner store. */
  userStore?: (real: UserSessionStore) => SessionStore<UserLockedAccount>
  /** Wrap the admin store. */
  adminStore?: (real: AdminSessionStore) => SessionStore<AdminLockedAccount>
}

export type SessionKit = Awaited<ReturnType<typeof createSessionKit>>

/** A captured log entry, with the core logger's `extra` fields lifted to the top. */
export type LoggedEntry = Record<string, unknown>

export const createSessionKit = async (h: TestHarness, opts: SessionKitOptions = {}) => {
  const jwt: TestJwt = await createTestJwt()
  // Everything at info and above is kept in memory, never printed, so tests
  // can assert which session events were logged and when.
  const events: LoggedEntry[] = []
  const logger = createCoreLogger({
    pinoLogger: pino(
      { level: 'info' },
      {
        write: (chunk: string) => {
          const entry = JSON.parse(chunk)
          events.push({ ...entry, ...(entry.extra ?? {}) })
        },
      }
    ),
  })
  const config = {
    jwt: jwt.config,
    sessions: { ...SESSION_SETTINGS, userRefreshGraceSeconds: opts.graceSeconds ?? 30 },
  } as unknown as Config
  const jwtSign = opts.jwtSign ? opts.jwtSign(jwt.signer) : jwt.signer
  const deps = { logger, utils: h.utils, db: h.dbManager }

  const realUserStore = new UserSessionStore(deps)
  const userBinding = new UserSessionBinding({
    config,
    jwtSign,
    jwtVerify: jwt.verifier,
    sessionStore: (opts.userStore?.(realUserStore) ?? realUserStore) as UserSessionStore,
  })
  const userDeps = { logger, config, tx: h.tx, sessionBinding: userBinding }

  const realAdminStore = new AdminSessionStore(deps)
  const adminBinding = new AdminSessionBinding({
    config,
    jwtSign,
    jwtVerify: jwt.verifier,
    sessionStore: (opts.adminStore?.(realAdminStore) ?? realAdminStore) as AdminSessionStore,
  })
  const adminDeps = { logger, config, tx: h.tx, sessionBinding: adminBinding }

  return {
    jwt,
    config,
    logger,
    events,
    user: {
      binding: userBinding,
      store: realUserStore,
      issuer: new UserSessionIssuer(userDeps),
      refresher: new UserSessionRefresher(userDeps),
      revoker: new UserSessionRevoker(userDeps),
      verifier: new UserSessionVerifier(userDeps),
    },
    admin: {
      binding: adminBinding,
      store: realAdminStore,
      issuer: new AdminSessionIssuer(adminDeps),
      refresher: new AdminSessionRefresher(adminDeps),
      revoker: new AdminSessionRevoker(adminDeps),
      verifier: new AdminSessionVerifier(adminDeps),
    },
  }
}

/** The session events of one kind the kit has captured, e.g. `session_all_ended`. */
export const eventsNamed = (kit: SessionKit, name: string): LoggedEntry[] =>
  kit.events.filter((entry) => entry.event === name)

/** Wrap a store so every call it receives is recorded by name. */
const recording = <T extends object>(real: T, calls: string[]): T =>
  new Proxy(real, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (typeof value !== 'function') return value
      return (...args: unknown[]) => {
        calls.push(String(prop))
        return value.apply(target, args)
      }
    },
  })

/**
 * A kit whose learner and admin stores record every call, for asserting that
 * a path refuses a token before it touches the database. Clear `calls` after
 * setting up and before the call under test.
 */
export const createRecordingSessionKit = async (
  h: TestHarness,
  opts: Omit<SessionKitOptions, 'userStore' | 'adminStore'> = {}
) => {
  const calls: string[] = []
  const kit = await createSessionKit(h, {
    ...opts,
    userStore: (real) => recording(real, calls),
    adminStore: (real) => recording(real, calls),
  })
  return { kit, calls }
}

export type SeededAccount = { id: string; password: string; session_version: number }

/** An enabled learner with a password hash (an opaque string to this layer). */
export const seedUser = async (
  h: TestHarness,
  overrides: Partial<typeof users.$inferInsert> = {}
): Promise<SeededAccount> => {
  const id = uuidv7()
  const [row] = await h.db
    .insert(users)
    .values({
      id,
      email: `${id}@learners.test`,
      full_name: 'Test Learner',
      password: `hash-${id}`,
      is_enabled: true,
      ...overrides,
    })
    .returning()
  if (row == null) throw new Error('seedUser: no row')
  return { id: row.id, password: row.password ?? '', session_version: row.session_version }
}

/** An enabled admin with a password hash. */
export const seedAdmin = async (
  h: TestHarness,
  overrides: Partial<typeof adminUsers.$inferInsert> = {}
): Promise<SeededAccount> => {
  const id = uuidv7()
  const [row] = await h.db
    .insert(adminUsers)
    .values({
      id,
      email: `${id}@admins.test`,
      given_name: 'Test',
      family_name: 'Admin',
      password: `hash-${id}`,
      is_enabled: true,
      ...overrides,
    })
    .returning()
  if (row == null) throw new Error('seedAdmin: no row')
  return { id: row.id, password: row.password ?? '', session_version: row.session_version }
}

/** The learner session row, read directly. */
export const userSessionRow = async (h: TestHarness, id: string) => {
  const rows = await h.db.select().from(userSessions)
  return rows.find((row) => row.id === id)
}

/** The admin session row, read directly. */
export const adminSessionRow = async (h: TestHarness, id: string) => {
  const rows = await h.db.select().from(adminSessions)
  return rows.find((row) => row.id === id)
}

export const countUserSessions = async (h: TestHarness) =>
  (await h.db.select().from(userSessions)).length

export const countAdminSessions = async (h: TestHarness) =>
  (await h.db.select().from(adminSessions)).length
