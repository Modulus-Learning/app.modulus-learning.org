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
  tokenRefreshRequestSchema,
  tokenRefreshResponseSchema,
} from './schemas.js'
import type { AdminPasswordSignInService } from './services/password-sign-in.js'
import type { AdminSessionRevoker, AdminSessionVerifier } from './services/session.js'
import type { AdminTokenRefreshService } from './services/token-refresh.js'

export class AdminSessionCommands {
  private utils: CoreUtils
  private passwordSignInService: AdminPasswordSignInService
  private tokenRefreshService: AdminTokenRefreshService
  private sessionVerifier: AdminSessionVerifier
  private sessionRevoker: AdminSessionRevoker

  constructor(deps: {
    utils: CoreUtils
    passwordSignInService: AdminPasswordSignInService
    tokenRefreshService: AdminTokenRefreshService
    sessionVerifier: AdminSessionVerifier
    sessionRevoker: AdminSessionRevoker
  }) {
    this.utils = deps.utils
    this.passwordSignInService = deps.passwordSignInService
    this.tokenRefreshService = deps.tokenRefreshService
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
      handler: this.tokenRefreshService.refreshTokens.bind(this.tokenRefreshService),
    })
  }
}
