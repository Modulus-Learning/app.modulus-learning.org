import { ERR_UNAUTHORIZED } from '@/lib/errors.js'
import { isSessionLive } from '@/lib/sessions/decide-refresh.js'
import type { CoreLogger } from '@/lib/logger.js'
import type { SessionStore } from '@/lib/sessions/types.js'

/**
 * An OAuth account link's proof of a live session. The host verified the
 * learner's session before calling, but a revocation can commit since then.
 * So the session is read again here, just before the provider id is written:
 * it must still be live, belong to the account being linked, and be at the
 * version the account read saw. Otherwise nothing is linked and no session is
 * issued.
 *
 * Returns the linking session's Remember me, which the new session keeps: a
 * link is not a sign-in, and the browser's Remember me choice was made when
 * the learner signed in.
 *
 * What is left is the gap between this read and the provider write, which run
 * outside the issuer's transaction. The issuer still refuses the session if a
 * revocation lands in that gap, but the link stays.
 */
export const requireLinkSession = async (
  store: Pick<SessionStore<never>, 'readForAccess'>,
  logger: CoreLogger,
  account: { id: string; session_version: number },
  sessionId: string | undefined
): Promise<{ rememberMe: boolean }> => {
  const read = sessionId === undefined ? undefined : await store.readForAccess(sessionId)
  if (
    read == null ||
    read.session.account_id !== account.id ||
    !isSessionLive(read.session, read.account, Date.now()) ||
    read.session.session_version !== account.session_version
  ) {
    logger.warn({ user_id: account.id }, 'account link refused: the linking session is not live')
    throw ERR_UNAUTHORIZED({
      message: 'account link refused: the linking session is not live',
      logLevel: 'silent',
    })
  }
  return { rememberMe: read.session.remember_me }
}
