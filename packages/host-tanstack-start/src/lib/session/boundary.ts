import { type Principal, samePrincipal } from './principal'
import type { SessionHint, SessionState } from './state'

/**
 * The renewal boundary's server-side decision (spec: Authentication And
 * Sessions, items 4 and 7). It runs in `appFn` / `adminFn` middleware BEFORE
 * the handler, so a `renew` or `changed` outcome proves the handler never ran.
 *
 * - `renew`        — expired but renewable: the client may renew and replay.
 * - `changed`      — the verified principal is not the one the page expects.
 * - `unauthorized` — no usable session (none, ended, or invalid); never
 *                    replayed. Carries the session hint when one is known.
 * - `unavailable`  — the session couldn't be checked (an outage): retry,
 *                    never a sign-out.
 * - `continue`     — run the handler as this principal.
 *
 * Every response but `continue` is marked with `x-modulus-auth-boundary`
 * (revocable-sessions spec: The Boundary).
 *
 * The expected principal is required for remotely invoked server functions
 * and for any non-GET call. A server function invoked during SSR (a loader on
 * the server, handler type `ssr`) has no page yet, so it is exempt.
 */

export const BOUNDARY_HEADER = 'x-modulus-auth-boundary'

/** On a marked `unauthorized` response: `lti` or `other`, when known. */
export const SESSION_HINT_HEADER = 'x-modulus-session-hint'

export type BoundarySignal = 'renew' | 'changed' | 'unauthorized' | 'unavailable'

export type BoundaryDecision<TSession> =
  | { action: 'continue'; session: TSession; sessionVersion: number; principal: Principal }
  | { action: 'renew' }
  | { action: 'changed' }
  | { action: 'unauthorized'; hint?: SessionHint }
  | { action: 'unavailable' }

export const boundaryDecision = <TSession>(args: {
  state: SessionState<TSession>
  principalOf: (session: TSession) => Principal
  expected: Principal | null | undefined
  requiresExpected: boolean
}): BoundaryDecision<TSession> => {
  const { state } = args
  if (state.status === 'renewable') return { action: 'renew' }
  if (state.status === 'unavailable') return { action: 'unavailable' }
  if (state.status === 'anonymous') {
    return state.hint == null
      ? { action: 'unauthorized' }
      : { action: 'unauthorized', hint: state.hint }
  }

  const principal = args.principalOf(state.session)
  if (args.requiresExpected && !samePrincipal(principal, args.expected)) {
    return { action: 'changed' }
  }
  return {
    action: 'continue',
    session: state.session,
    sessionVersion: state.sessionVersion,
    principal,
  }
}

const RESPONSES: Record<BoundarySignal, { status: number; body: string }> = {
  renew: { status: 401, body: 'Session renewal required' },
  changed: { status: 409, body: 'Session changed' },
  unauthorized: { status: 401, body: 'Unauthorized' },
  unavailable: { status: 503, body: 'Session temporarily unavailable' },
}

/** The marked response thrown for a non-continue decision. */
export const boundaryResponse = (action: BoundarySignal, hint?: SessionHint): Response => {
  const { status, body } = RESPONSES[action]
  const headers: Record<string, string> = { [BOUNDARY_HEADER]: action, 'Cache-Control': 'no-store' }
  if (action === 'unauthorized' && hint != null) headers[SESSION_HINT_HEADER] = hint.origin
  return new Response(body, { status, headers })
}

/** The hint a marked `unauthorized` response carries, if any. */
export const hintFromResponse = (response: Response): SessionHint | undefined => {
  const origin = response.headers.get(SESSION_HINT_HEADER)
  return origin === 'lti' || origin === 'other' ? { origin } : undefined
}
