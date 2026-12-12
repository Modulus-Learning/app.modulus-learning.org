/**
 * The admin binding of the shared session service, and the four services it
 * parameterises. See `lib/sessions/` for the domain-independent rules. Admin
 * sessions are always `password`, have no grace, and carry no origin claim.
 */
import { z } from 'zod'

import { SessionIssuer } from '@/lib/sessions/issuer.js'
import { sessionLifetimeSeconds } from '@/lib/sessions/lifetime.js'
import { SessionRefresher } from '@/lib/sessions/refresher.js'
import { SessionRevoker } from '@/lib/sessions/revoker.js'
import { SessionVerifier } from '@/lib/sessions/verifier.js'
import {
  type SessionAccessTokenPayload,
  type SessionRefreshTokenPayload,
  sessionAccessTokenPayloadSchema,
  sessionRefreshTokenPayloadSchema,
} from '../schemas.js'
import type { Config } from '@/config.js'
import type { JWTSigner, JWTVerifier } from '@/lib/jwt/services.js'
import type {
  RefreshClaims,
  SessionBinding,
  SessionOrigin,
  SignedPair,
  SigningInput,
  TokenClaims,
  VerifiedAccessToken,
  VerifiedToken,
} from '@/lib/sessions/types.js'
import type { AdminLockedAccount, AdminSessionStore } from '../repository/index.js'

const eitherTokenSchema = z.discriminatedUnion('typ', [
  sessionAccessTokenPayloadSchema,
  sessionRefreshTokenPayloadSchema,
])

const refreshClaims = (p: SessionRefreshTokenPayload): RefreshClaims => ({
  sid: p.sid,
  gen: p.gen,
  accountId: p.admin_user_id,
})

const accessClaims = (p: SessionAccessTokenPayload): TokenClaims => ({
  sid: p.sid,
  accountId: p.user.id,
})

export class AdminSessionBinding
  implements SessionBinding<AdminLockedAccount, SessionAccessTokenPayload>
{
  readonly domain = 'admin' as const
  readonly store: AdminSessionStore
  private readonly config: Config
  private readonly jwtSign: JWTSigner
  private readonly jwtVerify: JWTVerifier

  constructor(deps: {
    config: Config
    jwtSign: JWTSigner
    jwtVerify: JWTVerifier
    sessionStore: AdminSessionStore
  }) {
    this.config = deps.config
    this.jwtSign = deps.jwtSign
    this.jwtVerify = deps.jwtVerify
    this.store = deps.sessionStore
  }

  lifetimeSeconds(origin: SessionOrigin): number {
    return sessionLifetimeSeconds(this.config.sessions, this.domain, origin)
  }

  async verifyRefresh(token: string): Promise<VerifiedToken<RefreshClaims>> {
    const result = await this.jwtVerify.verify(token, sessionRefreshTokenPayloadSchema)
    if (result.status === 'valid' || result.status === 'expired') {
      return { status: result.status, claims: refreshClaims(result.payload) }
    }
    return { status: 'invalid' }
  }

  async verifyAccess(token: string): Promise<VerifiedAccessToken<SessionAccessTokenPayload>> {
    const result = await this.jwtVerify.verify(token, sessionAccessTokenPayloadSchema)
    if (result.status === 'valid') {
      return {
        status: 'valid',
        claims: accessClaims(result.payload),
        payload: result.payload,
        expires_at_ms: result.expires_at_ms,
      }
    }
    if (result.status === 'expired') {
      return { status: 'expired', claims: accessClaims(result.payload) }
    }
    return { status: 'invalid' }
  }

  async verifyEither(token: string): Promise<VerifiedToken<TokenClaims>> {
    const result = await this.jwtVerify.verify(token, eitherTokenSchema)
    if (result.status === 'valid' || result.status === 'expired') {
      const p = result.payload
      return {
        status: result.status,
        claims: p.typ === 'access' ? accessClaims(p) : refreshClaims(p),
      }
    }
    return { status: 'invalid' }
  }

  async signPair({
    account,
    session,
    abilities,
  }: SigningInput<AdminLockedAccount>): Promise<SignedPair<SessionAccessTokenPayload>> {
    const payload: SessionAccessTokenPayload = {
      typ: 'access',
      dom: 'admin',
      sid: session.id,
      user: {
        id: account.id,
        given_name: account.given_name,
        family_name: account.family_name,
        email: account.email,
      },
      abilities,
      provider: 'admin_session',
    }
    const refreshPayload: SessionRefreshTokenPayload = {
      typ: 'refresh',
      dom: 'admin',
      sid: session.id,
      gen: session.generation,
      admin_user_id: account.id,
    }

    return {
      access: await this.jwtSign.sign(payload, 'access', {
        notAfterMs: session.expires_at.getTime(),
      }),
      refresh: await this.jwtSign.sign(refreshPayload, 'refresh', {
        notAfterMs: session.refresh_expires_at.getTime(),
      }),
      payload,
    }
  }
}

export class AdminSessionIssuer extends SessionIssuer<
  AdminLockedAccount,
  SessionAccessTokenPayload
> {}

export class AdminSessionRefresher extends SessionRefresher<
  AdminLockedAccount,
  SessionAccessTokenPayload
> {}

export class AdminSessionRevoker extends SessionRevoker<
  AdminLockedAccount,
  SessionAccessTokenPayload
> {}

export class AdminSessionVerifier extends SessionVerifier<
  AdminLockedAccount,
  SessionAccessTokenPayload
> {}
