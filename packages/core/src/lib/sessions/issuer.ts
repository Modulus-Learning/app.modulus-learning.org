import { v7 as uuidv7 } from 'uuid'

import { BaseService, method } from '@/lib/base-service.js'
import { ERR_UNAUTHORIZED } from '@/lib/errors.js'
import { isSessionLive } from './decide-refresh.js'
import { PendingSessionEvents } from './events.js'
import { withSessionTransaction } from './transaction.js'
import type { Config } from '@/config.js'
import type { TXManager } from '@/lib/db-manager.js'
import type { CoreLogger } from '@/lib/logger.js'
import type {
  IssuedTokens,
  LockedAccount,
  SessionBinding,
  SessionOrigin,
  TokenClaims,
} from './types.js'

/**
 * What a sign-in path observed before taking any lock. Every value comes from
 * the read that established the account's identity, never from a later read
 * or a write that returned the row.
 */
export type IssueRequest = {
  accountId: string
  /** The account's `session_version` as the identity read saw it. */
  observedVersion: number
  origin: SessionOrigin
  rememberMe: boolean
  /** Password sign-in: the stored hash the password was verified against. */
  verifiedPasswordHash?: string
  /** LTI launch: the identity the launch resolved. */
  lti?: { iss: string; sub: string }
  /**
   * Admin sign-in: the admin refresh cookie, if the browser sent one. Its
   * session is ended as `replaced`. Ignored for learners, whose sign-in never
   * ends the session it replaces.
   */
  presentedRefreshToken?: string
}

export type IssuedSession<TAccess> = {
  tokens: IssuedTokens
  /** The access token's payload. */
  session: TAccess
  sessionId: string
  sessionVersion: number
}

/**
 * `SessionIssuer.issue`: the only way a session and its first token pair are
 * created. See "Issuing a Session" in the revocable-sessions spec.
 */
export class SessionIssuer<TAccount extends LockedAccount, TAccess> extends BaseService {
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

  @method
  async issue(request: IssueRequest): Promise<IssuedSession<TAccess>> {
    const { binding } = this
    const { store, domain } = binding

    // Verified before the transaction: a signature check needs no lock, and a
    // token that fails it names nothing to replace.
    const replaced = await this.replacementTarget(request)

    const events = new PendingSessionEvents(this.logger)

    const issued = await withSessionTransaction(this.tx, this.logger, async () => {
      // Contract 1: accounts first, in ascending id order when there are two.
      const accountIds = [...new Set([request.accountId, replaced?.accountId])]
        .filter((id): id is string => id !== undefined)
        .sort()
      const accounts = new Map<string, TAccount | undefined>()
      for (const id of accountIds) {
        accounts.set(id, await store.lockAccount(id))
      }

      const account = this.revalidate(accounts.get(request.accountId), request)
      const nowMs = Date.now()

      if (replaced !== undefined) {
        const previous = await store.lockSession(replaced.sid)
        if (
          previous != null &&
          previous.account_id === replaced.accountId &&
          isSessionLive(previous, accounts.get(replaced.accountId), nowMs)
        ) {
          // A failure here rolls the whole sign-in back.
          await store.endSession(previous.id, { reason: 'replaced', at: new Date(nowMs) })
          events.add('ended', {
            domain,
            accountId: previous.account_id,
            sessionId: previous.id,
            generation: previous.generation,
            reason: 'replaced',
          })
        }
      }

      const expiresAtMs = nowMs + binding.lifetimeSeconds(request.origin) * 1000
      const session = {
        id: uuidv7(),
        origin: request.origin,
        generation: 1,
        expires_at: new Date(expiresAtMs),
        refresh_expires_at: new Date(
          Math.min(nowMs + this.config.jwt.expires.refresh * 1000, expiresAtMs)
        ),
      }

      await store.insertSession({
        id: session.id,
        account_id: account.id,
        origin: session.origin,
        remember_me: request.rememberMe,
        session_version: account.session_version,
        created_at: new Date(nowMs),
        expires_at: session.expires_at,
        refresh_expires_at: session.refresh_expires_at,
      })

      const abilities = await store.getAbilities(account.id)
      // Contract 3: signed inside the transaction, returned only after commit.
      const signed = await binding.signPair({ account, session, abilities })

      events.add('created', {
        domain,
        accountId: account.id,
        sessionId: session.id,
        generation: session.generation,
      })

      return {
        tokens: { access: signed.access, refresh: signed.refresh, remember_me: request.rememberMe },
        session: signed.payload,
        sessionId: session.id,
        sessionVersion: account.session_version,
      }
    })

    events.flush()
    return issued
  }

  /** The admin session a presented refresh cookie names, expiry ignored. */
  private async replacementTarget(request: IssueRequest): Promise<TokenClaims | undefined> {
    if (this.binding.domain !== 'admin' || request.presentedRefreshToken === undefined) {
      return undefined
    }
    const verified = await this.binding.verifyRefresh(request.presentedRefreshToken)
    return verified.status === 'invalid' ? undefined : verified.claims
  }

  /**
   * Contract 2: what was checked before the lock is checked again under it.
   * Any mismatch refuses the sign-in and changes nothing.
   */
  private revalidate(account: TAccount | undefined, request: IssueRequest): TAccount {
    const refuse = (message: string): never => {
      throw ERR_UNAUTHORIZED({
        message,
        logExtra: { domain: this.binding.domain, account_id: request.accountId },
      }).log(this.logger)
    }

    if (account == null) return refuse('session issue refused: account not found')
    if (!account.is_enabled) return refuse('session issue refused: account disabled')
    if (account.session_version !== request.observedVersion) {
      return refuse('session issue refused: session version changed')
    }
    if (
      request.verifiedPasswordHash !== undefined &&
      account.password !== request.verifiedPasswordHash
    ) {
      return refuse('session issue refused: password changed')
    }
    if (
      request.lti !== undefined &&
      (account.lti_iss !== request.lti.iss || account.lti_sub !== request.lti.sub)
    ) {
      return refuse('session issue refused: lti identity changed')
    }
    return account
  }
}
