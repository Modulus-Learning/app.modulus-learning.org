import { BaseService, method } from '@/lib/base-service.js'
import { ERR_ASSERTION, ERR_UNAUTHORIZED } from '@/lib/errors.js'
import { decideRefresh } from './decide-refresh.js'
import { PendingSessionEvents } from './events.js'
import { withSessionTransaction } from './transaction.js'
import type { Config } from '@/config.js'
import type { TXManager } from '@/lib/db-manager.js'
import type { CoreLogger } from '@/lib/logger.js'
import type { IssuedTokens, LockedAccount, SessionBinding, SessionOrigin } from './types.js'

/**
 * The public details of a refusal. `origin` is the refresh token's (learners
 * only) and `cause` marks a refusal that ended the session as replay. Never
 * personal data.
 */
export type RefusalDetails = {
  origin?: SessionOrigin
  cause?: 'replay'
}

export type RefreshOutcome<TAccess> =
  | { status: 'issued'; tokens: IssuedTokens; session: TAccess }
  | { status: 'refused'; details: RefusalDetails }

/**
 * The `ERR_UNAUTHORIZED` a refresh command raises for a refusal. Raised only
 * after the refresher's transaction has committed, because a refusal that
 * ends a session is itself a state change.
 */
export const sessionRefusedError = (details: RefusalDetails) =>
  ERR_UNAUTHORIZED({ message: 'session refresh refused', details })

/**
 * `SessionRefresher.refresh`: rotation by session generation. See "Rotation"
 * in the revocable-sessions spec.
 */
export class SessionRefresher<TAccount extends LockedAccount, TAccess> extends BaseService {
  private readonly config: Config
  private readonly tx: TXManager
  private readonly binding: SessionBinding<TAccount, TAccess>

  constructor(deps: {
    logger: CoreLogger
    config: Config
    tx: TXManager
    sessionBinding: SessionBinding<TAccount, TAccess>
  }) {
    super(deps.logger, deps.sessionBinding.domain === 'user' ? 'app' : 'admin', 'session')
    this.config = deps.config
    this.tx = deps.tx
    this.binding = deps.sessionBinding
  }

  /**
   * Returns the refusal as a value rather than throwing it, so that a refusal
   * that ends the session commits first. The caller turns it into an error
   * with `sessionRefusedError`.
   */
  @method
  async refresh(refreshToken: string): Promise<RefreshOutcome<TAccess>> {
    const { binding } = this
    const { store, domain } = binding

    // Steps 1-3 read no database and change no state.
    // 1-2. Signature, aud, iss, typ, dom and claims. Failure: no hint.
    const verified = await binding.verifyRefresh(refreshToken)
    if (verified.status === 'invalid') {
      return { status: 'refused', details: {} }
    }
    const { claims } = verified
    const hint: RefusalDetails = claims.origin === undefined ? {} : { origin: claims.origin }

    // 3. An expired token supplies a recovery hint and nothing else.
    if (verified.status === 'expired') {
      return { status: 'refused', details: hint }
    }

    const events = new PendingSessionEvents(this.logger)

    const outcome = await withSessionTransaction(
      this.tx,
      this.logger,
      async (): Promise<RefreshOutcome<TAccess>> => {
        // 4. Contract 1: the account, then the session.
        const account = await store.lockAccount(claims.accountId)
        const session = await store.lockSession(claims.sid)
        const nowMs = Date.now()

        // 5. The Rotation table.
        const decision = decideRefresh({
          domain,
          accountId: claims.accountId,
          session,
          account,
          t: claims.gen,
          nowMs,
          graceSeconds: this.config.sessions.userRefreshGraceSeconds,
        })

        if (decision.action === 'terminal') {
          if (decision.end === undefined || session == null) {
            return { status: 'refused', details: hint }
          }
          await store.endSession(session.id, { reason: decision.end, at: new Date(nowMs) })
          const event = {
            domain,
            accountId: session.account_id,
            sessionId: session.id,
            generation: session.generation,
            reason: decision.end,
          }
          if (decision.end === 'replay') {
            events.add('replayDetected', event, decision.futureGeneration === true)
          }
          events.add('ended', event)
          return {
            status: 'refused',
            details: decision.end === 'replay' ? { ...hint, cause: 'replay' } : hint,
          }
        }

        // decideRefresh returns rotate or grace only for a live session.
        if (session == null || account == null) {
          throw ERR_ASSERTION({
            message: 'a renewable refresh decision without a session or account',
          }).log(this.logger)
        }

        // 6. Sign at the session's (new) L and record the new refresh expiry.
        const refresh_expires_at = new Date(
          Math.min(nowMs + this.config.jwt.expires.refresh * 1000, session.expires_at.getTime())
        )
        const generation =
          decision.action === 'rotate' ? session.generation + 1 : session.generation

        if (decision.action === 'rotate') {
          await store.advanceGeneration(session.id, {
            generation,
            rotated_at: new Date(nowMs),
            refresh_expires_at,
          })
        } else {
          await store.markGraceUsed(session.id, { refresh_expires_at })
        }

        const abilities = await store.getAbilities(account.id)
        const signed = await binding.signPair({
          account,
          session: {
            id: session.id,
            origin: session.origin,
            generation,
            expires_at: session.expires_at,
            refresh_expires_at,
          },
          abilities,
        })

        events.add(decision.action === 'rotate' ? 'rotated' : 'graceIssued', {
          domain,
          accountId: account.id,
          sessionId: session.id,
          generation,
        })

        return {
          status: 'issued',
          tokens: {
            access: signed.access,
            refresh: signed.refresh,
            remember_me: session.remember_me,
          },
          session: signed.payload,
        }
      }
    )

    events.flush()
    return outcome
  }
}
