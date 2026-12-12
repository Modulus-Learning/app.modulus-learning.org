import { sessionRefusedError } from '@/lib/sessions/refresher.js'
import { type CoreUtils, cached } from '@/lib/utils.js'
import {
  adminTokensSchema,
  type CheckAccessRequest,
  type CheckAccessResult,
  checkAccessRequestSchema,
  checkAccessResultSchema,
  type EndSessionRequest,
  type EndSessionResult,
  endSessionRequestSchema,
  endSessionResultSchema,
  passwordCredentialsSchema,
  type TokenRefreshRequest,
  type TokenRefreshResponse,
  tokenRefreshRequestSchema,
  tokenRefreshResponseSchema,
} from './schemas.js'
import type { AdminPasswordSignInService } from './services/password-sign-in.js'
import type {
  AdminSessionRefresher,
  AdminSessionRevoker,
  AdminSessionVerifier,
} from './services/session.js'

export class AdminSessionCommands {
  private utils: CoreUtils
  private passwordSignInService: AdminPasswordSignInService
  private sessionRefresher: AdminSessionRefresher
  private sessionVerifier: AdminSessionVerifier
  private sessionRevoker: AdminSessionRevoker

  constructor(deps: {
    utils: CoreUtils
    passwordSignInService: AdminPasswordSignInService
    sessionRefresher: AdminSessionRefresher
    sessionVerifier: AdminSessionVerifier
    sessionRevoker: AdminSessionRevoker
  }) {
    this.utils = deps.utils
    this.passwordSignInService = deps.passwordSignInService
    this.sessionRefresher = deps.sessionRefresher
    this.sessionVerifier = deps.sessionVerifier
    this.sessionRevoker = deps.sessionRevoker
  }

  /**
   * Verify an admin access token and the session behind it. `ERR_DATABASE`
   * (or any other error) means the answer is unknown, never that the session
   * ended.
   */
  @cached get checkAccess() {
    return this.utils.createCommand({
      method: 'checkAccess',
      auth: { mode: 'none' },
      schemas: {
        input: checkAccessRequestSchema,
        output: checkAccessResultSchema,
      },
      handler: ({ accessToken }: CheckAccessRequest): Promise<CheckAccessResult> =>
        this.sessionVerifier.checkAccess(accessToken),
    })
  }

  /** Sign-out: end the admin session a refresh (or access) token names. */
  @cached get endSession() {
    return this.utils.createCommand({
      method: 'endSession',
      auth: { mode: 'none' },
      schemas: {
        input: endSessionRequestSchema,
        output: endSessionResultSchema,
      },
      handler: ({ token }: EndSessionRequest): Promise<EndSessionResult> =>
        this.sessionRevoker.endSession(token),
    })
  }

  @cached get signInPassword() {
    return this.utils.createCommand({
      method: 'signInPassword',
      auth: { mode: 'none' },
      schemas: {
        input: passwordCredentialsSchema,
        output: adminTokensSchema,
      },
      handler: this.passwordSignInService.signInPassword.bind(this.passwordSignInService),
    })
  }

  @cached get refreshTokens() {
    return this.utils.createCommand({
      method: 'refreshTokens',
      auth: { mode: 'none' },
      schemas: {
        input: tokenRefreshRequestSchema,
        output: tokenRefreshResponseSchema,
      },
      // A refusal is ERR_UNAUTHORIZED; its `details` carry `cause: 'replay'`
      // when the refusal ended the session. Admin sessions have no origin.
      handler: async ({
        adminRefreshToken,
      }: TokenRefreshRequest): Promise<TokenRefreshResponse> => {
        const outcome = await this.sessionRefresher.refresh(adminRefreshToken)
        if (outcome.status === 'refused') throw sessionRefusedError(outcome.details)
        return { tokens: outcome.tokens, session: outcome.session }
      },
    })
  }
}
