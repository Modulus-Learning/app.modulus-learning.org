import type { AccountLiveness, EndReason, SessionDomain, SessionRow } from './types.js'

/**
 * A session is live while it hasn't ended, its absolute deadline hasn't
 * passed, its version equals the account's, and the account exists and is
 * enabled.
 */
export const isSessionLive = (
  session: Pick<SessionRow, 'ended_at' | 'expires_at' | 'session_version'>,
  account: AccountLiveness | undefined,
  nowMs: number
): boolean =>
  session.ended_at == null &&
  nowMs < session.expires_at.getTime() &&
  account?.is_enabled === true &&
  session.session_version === account.session_version

export type RefreshDecision =
  | { action: 'rotate' }
  | { action: 'grace' }
  | {
      action: 'terminal'
      /** Set when the refusal ends the session. */
      end?: Extract<EndReason, 'expired' | 'replay'>
      /** *t > L*: a forged token or a restored database. Logged as an error. */
      futureGeneration?: true
    }

/**
 * The Rotation table of the revocable-sessions spec, applied in order. The
 * first matching row decides. Pure: the caller holds the account and session
 * locks, applies the state change, and signs.
 */
export const decideRefresh = ({
  domain,
  accountId,
  session,
  account,
  t,
  nowMs,
  graceSeconds,
}: {
  domain: SessionDomain
  /** The account the refresh token names. */
  accountId: string
  session: SessionRow | undefined
  account: AccountLiveness | undefined
  /** The refresh token's generation. */
  t: number
  nowMs: number
  /** Learner grace window. Ignored for admins, who are strict. */
  graceSeconds: number
}): RefreshDecision => {
  if (session == null || session.account_id !== accountId) {
    return { action: 'terminal' }
  }
  if (account == null || !account.is_enabled) {
    return { action: 'terminal' }
  }
  if (session.ended_at != null || session.session_version !== account.session_version) {
    return { action: 'terminal' }
  }
  if (nowMs >= session.expires_at.getTime()) {
    return { action: 'terminal', end: 'expired' }
  }

  const L = session.generation
  if (t > L) {
    return { action: 'terminal', end: 'replay', futureGeneration: true }
  }
  if (t === L) {
    return { action: 'rotate' }
  }
  if (
    t === L - 1 &&
    domain === 'user' &&
    session.rotated_at != null &&
    !session.grace_used &&
    // A grace of 0 is strict mode and grants nothing, whatever the clocks say.
    // It is checked on its own, so a wall clock stepped back behind
    // rotated_at cannot make the elapsed time negative and pass the test below.
    graceSeconds > 0 &&
    // At exactly rotated_at + grace the predecessor is replay.
    nowMs - session.rotated_at.getTime() < graceSeconds * 1000
  ) {
    return { action: 'grace' }
  }
  return { action: 'terminal', end: 'replay' }
}
