import { pgEnum } from 'drizzle-orm/pg-core'

/**
 * Enums shared by `user_sessions` and `admin_sessions`.
 */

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
