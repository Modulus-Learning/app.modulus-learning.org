import { BaseService, method } from '@/lib/base-service.js'
import { ERR_UNAUTHORIZED } from '@/lib/errors.js'
import type { AgentAuth } from '@/lib/auth.js'
import type { CoreLogger } from '@/lib/logger.js'
import type { AgentAuthQueries } from '../repository/index.js'
import type { AgentTokenIssuer } from './token-issuer.js'

export class TokenRefreshService extends BaseService {
  private queries: AgentAuthQueries
  private tokenIssuer: AgentTokenIssuer

  constructor(deps: {
    logger: CoreLogger
    queries: AgentAuthQueries
    tokenIssuer: AgentTokenIssuer
  }) {
    super(deps.logger, 'agent', 'auth')
    this.queries = deps.queries
    this.tokenIssuer = deps.tokenIssuer
  }

  @method
  async refreshToken(auth: AgentAuth): Promise<string | undefined> {
    const ms_until_renew = auth.renew_after * 1000 - Date.now()
    this.logger.trace({ ms_until_renew }, 'checking if token renewal is needed')
    if (ms_until_renew > 0) {
      return undefined
    }

    this.logger.debug(
      { activity_id: auth.activity_id, scope_id: auth.scope_id },
      'renewing agent token'
    )

    const user = await this.queries.getUser(auth.user_id)
    if (user == null) {
      throw ERR_UNAUTHORIZED({
        message: 'user not found',
      }).log(this.logger)
    }

    if (!user.is_enabled) {
      throw ERR_UNAUTHORIZED({
        message: 'user is disabled',
      }).log(this.logger)
    }

    // An account-wide revocation (password change or reset, `setPassword`,
    // disablement, LTI unlink) advanced the version: the token's session is over.
    if (user.session_version !== auth.sv) {
      throw ERR_UNAUTHORIZED({
        message: 'session version changed',
      }).log(this.logger)
    }

    const activity = await this.queries.getActivity(auth.activity_id)
    if (activity == null) {
      throw ERR_UNAUTHORIZED({
        message: 'activity not found',
        logExtra: { activity_id: auth.activity_id },
      }).log(this.logger)
    }

    return await this.tokenIssuer.createAccessToken({
      user,
      activity,
      scope_id: auth.scope_id,
      sv: auth.sv,
    })
  }
}
