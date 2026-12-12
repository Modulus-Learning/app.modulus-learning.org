import { BaseService, method } from '@/lib/base-service.js'
import { isSessionLive } from './decide-refresh.js'
import type { CoreLogger } from '@/lib/logger.js'
import type { LockedAccount, SessionBinding, SessionOrigin } from './types.js'

type OriginHint = { origin?: SessionOrigin }

export type AccessCheck<TAccess> =
  | { status: 'valid'; payload: TAccess; expires_at_ms: number; session_version: number }
  | ({ status: 'ended' } & OriginHint)
  | ({ status: 'expired' } & OriginHint)
  | { status: 'invalid' }

/**
 * `SessionVerifier.checkAccess`: an access token is accepted only while its
 * session is live. See "Access Verification" in the revocable-sessions spec.
 */
export class SessionVerifier<TAccount extends LockedAccount, TAccess> extends BaseService {
  private readonly binding: SessionBinding<TAccount, TAccess>

  constructor(deps: { logger: CoreLogger; sessionBinding: SessionBinding<TAccount, TAccess> }) {
    super(deps.logger, deps.sessionBinding.domain === 'user' ? 'app' : 'admin', 'session')
    this.binding = deps.sessionBinding
  }

  /**
   * Signature, `typ` and `dom` first, with no database read. A valid token
   * then costs one indexed read. A database failure propagates as
   * `ERR_DATABASE`, never as `ended`.
   */
  @method
  async checkAccess(accessToken: string): Promise<AccessCheck<TAccess>> {
    const verified = await this.binding.verifyAccess(accessToken)

    if (verified.status === 'invalid') {
      return { status: 'invalid' }
    }

    const hint: OriginHint =
      verified.claims.origin === undefined ? {} : { origin: verified.claims.origin }

    if (verified.status === 'expired') {
      return { status: 'expired', ...hint }
    }

    const read = await this.binding.store.readForAccess(verified.claims.sid)

    if (
      read == null ||
      read.session.account_id !== verified.claims.accountId ||
      !isSessionLive(read.session, read.account, Date.now())
    ) {
      return { status: 'ended', ...hint }
    }

    return {
      status: 'valid',
      payload: verified.payload,
      expires_at_ms: verified.expires_at_ms,
      session_version: read.session.session_version,
    }
  }
}
