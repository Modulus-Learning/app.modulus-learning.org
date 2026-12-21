import { BaseService, method } from '@/lib/base-service.js'
import { afterCommit, inTransaction, type TXManager } from '@/lib/db-manager.js'
import { ERR_ASSERTION } from '@/lib/errors.js'
import { isSessionLive } from './decide-refresh.js'
import { PendingSessionEvents, sessionEvents } from './events.js'
import { withSessionTransaction } from './transaction.js'
import type { CoreLogger } from '@/lib/logger.js'
import type { EndReason, LockedAccount, SessionBinding } from './types.js'

/**
 * `SessionRevoker`: ending one session (sign-out) or every session on an
 * account. See "Ending Sessions" in the revocable-sessions spec.
 */
export class SessionRevoker<TAccount extends LockedAccount, TAccess> extends BaseService {
  private readonly tx: TXManager
  private readonly binding: SessionBinding<TAccount, TAccess>

  constructor(deps: {
    logger: CoreLogger
    tx: TXManager
    sessionBinding: SessionBinding<TAccount, TAccess>
  }) {
    super(deps.logger, deps.sessionBinding.domain === 'user' ? 'app' : 'admin', 'session')
    this.tx = deps.tx
    this.binding = deps.sessionBinding
  }

  /**
   * End the session a refresh or access token names. The signature is
   * verified and the expiry ignored. `{ ended: false }` -- the token named
   * nothing live, or failed verification -- is success too, and writes
   * nothing. A database failure is `ERR_DATABASE`.
   */
  @method
  async endSession(token: string): Promise<{ ended: boolean }> {
    const { store, domain } = this.binding

    const verified = await this.binding.verifyEither(token)
    if (verified.status === 'invalid') {
      return { ended: false }
    }
    const { claims } = verified

    const events = new PendingSessionEvents(this.logger)

    const ended = await withSessionTransaction(this.tx, this.logger, async () => {
      const account = await store.lockAccount(claims.accountId)
      const session = await store.lockSession(claims.sid)
      const nowMs = Date.now()

      if (
        session == null ||
        session.account_id !== claims.accountId ||
        !isSessionLive(session, account, nowMs)
      ) {
        return false
      }

      await store.endSession(session.id, { reason: 'sign_out', at: new Date(nowMs) })
      events.add('ended', {
        domain,
        accountId: session.account_id,
        sessionId: session.id,
        generation: session.generation,
        reason: 'sign_out',
      })
      return true
    })

    events.flush()
    return { ended }
  }

  /**
   * Increment the account's `session_version` and end every live session on
   * it (see `SessionStore.endLiveSessions` for what counts as live, and why a
   * caller disabling the account calls this first). Runs inside the caller's
   * transaction, after the caller has locked the account row, so the
   * revocation commits or rolls back with the account change that caused it.
   * The `session_all_ended` event is logged only after that commit.
   */
  @method
  async endAllSessions(
    accountId: string,
    reason: EndReason = 'account_revoked'
  ): Promise<{ session_version: number; ended: number }> {
    if (!inTransaction()) {
      throw ERR_ASSERTION({
        message: "endAllSessions must run inside the caller's transaction",
      }).log(this.logger)
    }

    const result = await this.binding.store.endLiveSessions(accountId, {
      reason,
      at: new Date(),
    })

    // Logged once the caller's transaction commits, and never if it rolls
    // back: the caller owns the transaction.
    const fields = { domain: this.binding.domain, accountId, reason, ended: result.ended }
    afterCommit(() => sessionEvents.allEnded(this.logger, fields))

    return result
  }
}
