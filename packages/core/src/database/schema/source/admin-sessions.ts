import { sql } from 'drizzle-orm'
import { boolean, index, integer, pgTable, timestamp, uuid } from 'drizzle-orm/pg-core'

import { adminUsers } from './admin-users.js'
import { sessionEndReason, sessionOrigin } from './user-sessions.js'

/**
 * Admin sessions: one row per admin sign-in, with the same shape and liveness
 * rule as `user_sessions`. `origin` is always `password`.
 */
export const adminSessions = pgTable(
  'admin_sessions',
  {
    // The session id, `sid`. A UUIDv7.
    id: uuid('id').primaryKey(),
    admin_user_id: uuid('admin_user_id')
      .notNull()
      .references(() => adminUsers.id, { onDelete: 'cascade' }),
    origin: sessionOrigin().notNull(),
    remember_me: boolean('remember_me').notNull(),
    session_version: integer('session_version').notNull(),
    generation: integer('generation').notNull().default(1),
    rotated_at: timestamp('rotated_at', { precision: 6, withTimezone: true }),
    grace_used: boolean('grace_used').notNull().default(false),
    created_at: timestamp('created_at', { precision: 6, withTimezone: true })
      .notNull()
      .defaultNow(),
    expires_at: timestamp('expires_at', { precision: 6, withTimezone: true }).notNull(),
    refresh_expires_at: timestamp('refresh_expires_at', {
      precision: 6,
      withTimezone: true,
    }).notNull(),
    ended_at: timestamp('ended_at', { precision: 6, withTimezone: true }),
    end_reason: sessionEndReason(),
  },
  (table) => [
    index('admin_sessions_live_admin_user_id_idx')
      .on(table.admin_user_id)
      .where(sql`${table.ended_at} IS NULL`),
    index('admin_sessions_ended_at_idx').on(table.ended_at),
    index('admin_sessions_expires_at_idx').on(table.expires_at),
  ]
)
