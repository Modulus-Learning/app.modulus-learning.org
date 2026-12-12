/**
 * Types shared by the domain-independent session service. Each session module
 * (learner and admin) supplies a `SessionBinding`: its repository, its token
 * signing and verification, and its lifetime rule. The generic issuer,
 * refresher, revoker and verifier in this directory do the rest.
 */
import type { JWTWithExpiration } from '@/lib/jwt/types.js'

export type SessionDomain = 'user' | 'admin'

export type SessionOrigin = 'lti' | 'password' | 'google' | 'github' | 'registration'

export type EndReason = 'sign_out' | 'replay' | 'account_revoked' | 'replaced' | 'expired'

/** A session row, with the account column named the same for both domains. */
export type SessionRow = {
  id: string
  account_id: string
  origin: SessionOrigin
  remember_me: boolean
  session_version: number
  generation: number
  rotated_at: Date | null
  grace_used: boolean
  created_at: Date
  expires_at: Date
  refresh_expires_at: Date
  ended_at: Date | null
  end_reason: EndReason | null
}

export type SessionInsert = Pick<
  SessionRow,
  | 'id'
  | 'account_id'
  | 'origin'
  | 'remember_me'
  | 'session_version'
  | 'created_at'
  | 'expires_at'
  | 'refresh_expires_at'
>

/**
 * The account row as read under `SELECT … FOR UPDATE`: what liveness and
 * revalidation need. A domain adds the fields its token claims carry.
 */
export type LockedAccount = {
  id: string
  is_enabled: boolean
  session_version: number
  password: string | null
  lti_iss?: string | null
  lti_sub?: string | null
}

/** The account fields liveness needs. */
export type AccountLiveness = Pick<LockedAccount, 'is_enabled' | 'session_version'>

/** The result of the single read access verification makes. */
export type AccessRead = {
  session: SessionRow
  account: AccountLiveness
}

/**
 * Per-domain persistence. Every method runs on the ambient connection, so
 * inside `withTransaction` it joins the transaction. Each query is wrapped so
 * a database failure is `ERR_DATABASE`.
 */
export interface SessionStore<TAccount extends LockedAccount> {
  /** `SELECT … FOR UPDATE` of the account row. */
  lockAccount(id: string): Promise<TAccount | undefined>
  /** `SELECT … FOR UPDATE` of the session row. */
  lockSession(id: string): Promise<SessionRow | undefined>
  insertSession(row: SessionInsert): Promise<void>
  /** L → `generation`, `rotated_at` set, `grace_used` cleared. */
  advanceGeneration(
    id: string,
    update: { generation: number; rotated_at: Date; refresh_expires_at: Date }
  ): Promise<void>
  markGraceUsed(id: string, update: { refresh_expires_at: Date }): Promise<void>
  /** End one session. Applies only while it hasn't ended. */
  endSession(id: string, end: { reason: EndReason; at: Date }): Promise<void>
  /**
   * Increment the account's `session_version` and end the sessions that were
   * live just before: unended, unexpired at `end.at`, at the account's
   * pre-increment version, on an enabled account. Expired, ended and
   * prior-version rows keep their state, reason and retention clock.
   *
   * Liveness is judged on the account row as it stands at the call, so a
   * caller disabling an account calls this before it writes `is_enabled =
   * false`, in the same transaction. The caller holds the account lock.
   * `ended` counts only the sessions this call ended.
   */
  endLiveSessions(
    accountId: string,
    end: { reason: EndReason; at: Date }
  ): Promise<{ session_version: number; ended: number }>
  /** One indexed read joining the session to its account. */
  readForAccess(sessionId: string): Promise<AccessRead | undefined>
  getAbilities(accountId: string): Promise<string[]>
}

/** The claims every session token carries, normalised across domains. */
export type TokenClaims = {
  sid: string
  accountId: string
  /** Learner tokens only. */
  origin?: SessionOrigin
}

export type RefreshClaims = TokenClaims & { gen: number }

/**
 * A token whose signature, issuer, audience, `typ`, `dom` and claims verified.
 * `expired` means only the expiry failed: its claims are authentic and may be
 * read for a hint or to end the session, but it must never renew.
 */
export type VerifiedToken<TClaims> =
  | { status: 'valid'; claims: TClaims }
  | { status: 'expired'; claims: TClaims }
  | { status: 'invalid' }

export type VerifiedAccessToken<TAccess> =
  | { status: 'valid'; claims: TokenClaims; payload: TAccess; expires_at_ms: number }
  | { status: 'expired'; claims: TokenClaims }
  | { status: 'invalid' }

/** What a binding needs to sign a pair. */
export type SigningInput<TAccount extends LockedAccount> = {
  account: TAccount
  session: Pick<SessionRow, 'id' | 'origin' | 'generation' | 'expires_at' | 'refresh_expires_at'>
  abilities: string[]
}

export type SignedPair<TAccess> = {
  access: JWTWithExpiration
  refresh: JWTWithExpiration
  /** The access token's payload, which refresh returns as the session. */
  payload: TAccess
}

export interface SessionBinding<TAccount extends LockedAccount, TAccess> {
  readonly domain: SessionDomain
  readonly store: SessionStore<TAccount>
  /** The absolute lifetime, in seconds, of a session with this origin. */
  lifetimeSeconds(origin: SessionOrigin): number
  verifyRefresh(token: string): Promise<VerifiedToken<RefreshClaims>>
  verifyAccess(token: string): Promise<VerifiedAccessToken<TAccess>>
  /** Verify a refresh or an access token of this domain, for sign-out. */
  verifyEither(token: string): Promise<VerifiedToken<TokenClaims>>
  /**
   * Sign an access token capped at `session.expires_at` and a refresh token
   * capped at `session.refresh_expires_at`, both at `session.generation`.
   */
  signPair(input: SigningInput<TAccount>): Promise<SignedPair<TAccess>>
}

export type IssuedTokens = {
  access: JWTWithExpiration
  refresh: JWTWithExpiration
  remember_me: boolean
}
