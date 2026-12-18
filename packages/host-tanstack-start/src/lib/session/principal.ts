/**
 * The expected login identity for replay safety (spec: Authentication And
 * Sessions, item 7; revocable-sessions spec: Principals and Cross-Tab
 * Notices). Isomorphic; holds no credential, only opaque internal ids.
 *
 * A learner's principal is the user: relaunching from Canvas as the same user
 * is continuity, even though it starts a new session. An admin's principal is
 * the session: a second admin sign-in, even as the same admin, is a change.
 * Rotation keeps `sid`, so renewal never is.
 */

export type SessionDomain = 'user' | 'admin'

export type UserPrincipal = { domain: 'user'; userId: string }
export type AdminPrincipal = { domain: 'admin'; userId: string; sessionId: string }
export type Principal = UserPrincipal | AdminPrincipal

/** The session payload fields a principal is built from. */
export type PrincipalSource = { user: { id: string }; sid?: string | undefined }

/**
 * The principal of a verified session payload. An admin payload carries `sid`
 * (the admin access-token schema requires it); one that somehow doesn't gives
 * a principal no comparison can match, rather than one that matches any
 * session for that admin.
 */
export function principalOf(domain: 'user', session: PrincipalSource): UserPrincipal
export function principalOf(domain: 'admin', session: PrincipalSource): AdminPrincipal
export function principalOf(domain: SessionDomain, session: PrincipalSource): Principal
export function principalOf(domain: SessionDomain, session: PrincipalSource): Principal {
  return domain === 'user'
    ? { domain, userId: session.user.id }
    : { domain, userId: session.user.id, sessionId: session.sid ?? '' }
}

/**
 * Whether two principals are the same login: same domain and user, and for
 * admins the same non-empty `sessionId`. An admin principal without one, such
 * as a malformed cross-tab notice, matches nothing.
 */
export const samePrincipal = (
  a: Principal | null | undefined,
  b: Principal | null | undefined
): boolean => {
  if (a == null || b == null || a.domain !== b.domain || a.userId !== b.userId) return false
  if (a.domain === 'user') return true
  const other = b as Partial<AdminPrincipal>
  return typeof a.sessionId === 'string' && a.sessionId !== '' && a.sessionId === other.sessionId
}
