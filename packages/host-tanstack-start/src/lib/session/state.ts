/**
 * Session classification (revocable-sessions spec: Host Changes → Session
 * States). Pure, so both session domains and their tests share it.
 *
 * The input is core's `checkAccess` answer for the access cookie: the
 * signature, the token's kind and the session row behind it. Nothing here
 * rotates a credential. An expired access token with a refresh cookie present
 * is `renewable`: the explicit renewal server functions decide whether the
 * refresh token still holds. An ended session is over, so it is never
 * renewable, and neither is a token that fails verification: renewal must not
 * paper over tampering.
 *
 * Any `checkAccess` error is `unavailable` (plan Decision 6): the answer is
 * unknown, so the user is offered a retry and is never signed out.
 */

/** Why a session can't continue, as far as the browser may know it. */
export type SessionHint = { origin: 'lti' | 'other'; cause?: 'replay' }

export type SessionState<TSession> =
  | { status: 'valid'; session: TSession; expiresAtMs: number; sessionVersion: number }
  | { status: 'renewable' }
  // No session, an ended or expired one, or a token that failed verification.
  | { status: 'anonymous'; hint?: SessionHint }
  // The session service could not answer: retry, never sign-out.
  | { status: 'unavailable' }

/** Core's `checkAccess` result, or `error` when the command failed or threw. */
export type AccessCheck<TSession> =
  | { status: 'valid'; payload: TSession; expires_at_ms: number; session_version: number }
  | { status: 'ended'; origin?: string }
  | { status: 'expired'; origin?: string }
  | { status: 'invalid' }
  | { status: 'error' }

/**
 * The browser-facing hint for a session that ended or a refresh core refused.
 * `origin` collapses to `lti` or `other`; a missing origin (every admin
 * session) is `other` (plan Decision 7). Nothing else is carried.
 */
export const toSessionHint = (details: unknown): SessionHint => {
  const fields = (details ?? {}) as { origin?: unknown; cause?: unknown }
  return {
    origin: fields.origin === 'lti' ? 'lti' : 'other',
    ...(fields.cause === 'replay' ? { cause: 'replay' as const } : {}),
  }
}

/**
 * The hint for a refresh core refused, from the refusal's public details.
 * Unlike an ended session's hint, a refusal that names no origin and no
 * replay (a refresh token that failed verification) carries no hint: the
 * origin is unknown, and recovery must not guess `other` (spec: Rotation,
 * steps 1–2). An admin replay names no origin and is
 * `{ origin: 'other', cause: 'replay' }` (plan Decision 7).
 */
export const toRefusalHint = (details: unknown): SessionHint | undefined => {
  const fields = (details ?? {}) as { origin?: unknown; cause?: unknown }
  if (fields.origin == null && fields.cause !== 'replay') return undefined
  return toSessionHint(fields)
}

/**
 * A session as the browser may see it: a learner session's signed origin is
 * projected to `lti` or `other`, as every browser-facing hint is (spec:
 * Session States). The raw origin stays in the HttpOnly token, for the server.
 */
export type BrowserSession<TSession> = TSession extends { origin: unknown }
  ? Omit<TSession, 'origin'> & { origin: 'lti' | 'other' }
  : TSession

export const toBrowserSession = <TSession>(session: TSession): BrowserSession<TSession> => {
  if (session == null || typeof session !== 'object' || !('origin' in session)) {
    return session as BrowserSession<TSession>
  }
  return {
    ...session,
    origin: (session as { origin: unknown }).origin === 'lti' ? 'lti' : 'other',
  } as BrowserSession<TSession>
}

export const classifySession = <TSession>(
  check: AccessCheck<TSession> | null,
  hasRefreshCookie: boolean
): SessionState<TSession> => {
  if (check == null) {
    // No access cookie at all: the browser may still hold a refresh cookie.
    return hasRefreshCookie ? { status: 'renewable' } : { status: 'anonymous' }
  }
  switch (check.status) {
    case 'valid':
      return {
        status: 'valid',
        session: check.payload,
        expiresAtMs: check.expires_at_ms,
        sessionVersion: check.session_version,
      }
    case 'expired':
      return hasRefreshCookie
        ? { status: 'renewable' }
        : { status: 'anonymous', hint: toSessionHint({ origin: check.origin }) }
    case 'ended':
      return { status: 'anonymous', hint: toSessionHint({ origin: check.origin }) }
    case 'invalid':
      return { status: 'anonymous' }
    case 'error':
      return { status: 'unavailable' }
  }
}
