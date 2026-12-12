import { sql } from 'drizzle-orm'
import { boolean, index, integer, pgEnum, pgTable, timestamp, uuid } from 'drizzle-orm/pg-core'

import { users } from './users.js'

/** How a session was created. Admin sessions are always `password`. */
export const sessionOrigin = pgEnum('session_origin', [
  'lti',
  'password',
  'google',
  'github',
  'registration',
])

/** Why a session ended. */
export const sessionEndReason = pgEnum('session_end_reason', [
  'sign_out',
  'replay',
  'account_revoked',
  'replaced',
  'expired',
])

/**
 * Learner and instructor sessions: one row per sign-in. Not to be confused
 * with `user_logins`, the insert-only audit log of sign-in attempts.
 *
 * A session is live while `ended_at` is null, `now < expires_at`, its
 * `session_version` equals the account's, and the account exists and is
 * enabled.
 */
export const userSessions = pgTable(
  'user_sessions',
  {
    // The session id, `sid`. A UUIDv7.
    id: uuid('id').primaryKey(),
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    origin: sessionOrigin().notNull(),
    // Whether the refresh cookie persists past the browser session.
    remember_me: boolean('remember_me').notNull(),
    // The account's session version when the session was created.
    session_version: integer('session_version').notNull(),
    // The current refresh generation, L.
    generation: integer('generation').notNull().default(1),
    // When L last advanced. Null until the first rotation.
    rotated_at: timestamp('rotated_at', { precision: 6, withTimezone: true }),
    // Whether generation L has used its grace issuance.
    grace_used: boolean('grace_used').notNull().default(false),
    created_at: timestamp('created_at', { precision: 6, withTimezone: true })
      .notNull()
      .defaultNow(),
    // The absolute deadline: created_at plus the lifetime for the origin.
    expires_at: timestamp('expires_at', { precision: 6, withTimezone: true }).notNull(),
    // Expiry of the most recently issued refresh token. Used only for cleanup.
    refresh_expires_at: timestamp('refresh_expires_at', {
      precision: 6,
      withTimezone: true,
    }).notNull(),
    ended_at: timestamp('ended_at', { precision: 6, withTimezone: true }),
    end_reason: sessionEndReason(),
  },
  (table) => [
    index('user_sessions_live_user_id_idx').on(table.user_id).where(sql`${table.ended_at} IS NULL`),
    index('user_sessions_ended_at_idx').on(table.ended_at),
    index('user_sessions_expires_at_idx').on(table.expires_at),
  ]
)
