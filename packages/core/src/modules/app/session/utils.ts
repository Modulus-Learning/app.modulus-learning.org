import type { UserRecord } from './repository/index.js'
import type { SignInResult } from './schemas.js'

/**
 * The result of an LTI sign-in. `sessionVersion` must be the version the
 * resolving read saw (see `signInLti`), and `remember_me` is fixed by the
 * caller: it is never copied from `users.remember_me`, which no longer
 * controls sessions.
 */
export const toSignInResult = (
  user: Pick<UserRecord, 'id' | 'full_name'>,
  {
    sessionVersion,
    rememberMe,
    lti,
  }: { sessionVersion: number; rememberMe: boolean; lti: { iss: string; sub: string } }
): SignInResult => {
  return {
    user: {
      id: user.id,
      full_name: user.full_name ?? undefined,
    },
    session_version: sessionVersion,
    origin: 'lti',
    remember_me: rememberMe,
    lti,
  }
}
