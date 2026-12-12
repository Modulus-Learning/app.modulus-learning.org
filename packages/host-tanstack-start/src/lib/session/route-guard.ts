import { SESSION_UNAVAILABLE_MESSAGE, SessionUnavailableError } from '@/lib/session/replay'
import {
  type BrowserSession,
  type SessionHint,
  type SessionState,
  toBrowserSession,
} from '@/lib/session/state'
import type { SessionDomain } from '@/lib/session/principal'
import type { RenewalOutcome } from '@/lib/session/renewal'

/**
 * The session decision behind the protected layouts' `beforeLoad` (learner
 * `_auth`, admin `_authed`), kept free of router imports so it can be tested
 * directly (spec: Authentication And Sessions, item 5).
 *
 * - A valid session continues.
 * - An expired but renewable session renews: on a server render through the
 *   bootstrap page (`ssr-recovery`); on client navigation in the browser,
 *   through the coordination queue.
 * - A renewal that fails for a transient reason (network, 5xx), or a
 *   snapshot that reports an outage, throws `SessionRenewalUnavailable`: the
 *   layout shows a manual retry, never the sign-in page, and no cookie is
 *   touched.
 * - A terminal failure, or no session at all, is `anonymous` (sign-in),
 *   carrying the hint that explains it when one is known: the renewal's own
 *   hint after a terminal renewal, otherwise the snapshot's.
 */

const renewalUnavailableMessage = (domain: SessionDomain) =>
  `${domain} session renewal is temporarily unavailable`

export class SessionRenewalUnavailable extends Error {
  readonly domain: SessionDomain
  constructor(domain: SessionDomain) {
    super(renewalUnavailableMessage(domain))
    this.name = 'SessionRenewalUnavailable'
    this.domain = domain
  }
}

const RETRYABLE_MESSAGES = new Set([
  SESSION_UNAVAILABLE_MESSAGE,
  renewalUnavailableMessage('user'),
  renewalUnavailableMessage('admin'),
])

/**
 * Whether an error means "the session couldn't be checked or renewed just
 * now", so the retry view applies. An error thrown on the server reaches the
 * client as a plain `Error` with only its message (Start's
 * `ShallowErrorPlugin`, for server-function errors and for loader errors
 * dehydrated after a server render), so the fixed messages are matched too.
 */
export const isSessionUnavailable = (error: unknown): boolean =>
  error instanceof SessionRenewalUnavailable ||
  error instanceof SessionUnavailableError ||
  (error instanceof Error && RETRYABLE_MESSAGES.has(error.message))

/**
 * A layout's session snapshot (`getUserSessionFn` / `getAdminSessionFn`).
 * `framed` is `Sec-Fetch-Dest: iframe` on the request that read it (plan
 * Decision 10): the navigation request during a server render, but the
 * server function's own fetch (`empty`) during client navigation. The
 * session is the browser's projection (`BrowserSession`): no raw origin.
 */
export interface SessionSnapshot<TSession> {
  session: BrowserSession<TSession> | null
  renewable: boolean
  /** The session couldn't be checked: show a retry, never signed-out identity. */
  unavailable: boolean
  hint?: SessionHint
  framed: boolean
}

/** The snapshot a session state presents to a layout. */
export const sessionSnapshot = <TSession>(
  state: SessionState<TSession>,
  framed: boolean
): SessionSnapshot<TSession> => ({
  session: state.status === 'valid' ? toBrowserSession(state.session) : null,
  renewable: state.status === 'renewable',
  unavailable: state.status === 'unavailable',
  ...(state.status === 'anonymous' && state.hint != null ? { hint: state.hint } : {}),
  framed,
})

/**
 * For a layout loader that reads a snapshot outside `resolveGuardedSession`:
 * an outage throws `SessionUnavailableError` (the layout's `SessionGuardError`
 * shows the retry view) instead of rendering as signed out.
 */
export const requireAvailable = <T extends { unavailable: boolean }>(snapshot: T): T => {
  if (snapshot.unavailable) throw new SessionUnavailableError()
  return snapshot
}

export type GuardDecision<TSession> =
  | { kind: 'session'; session: TSession }
  | { kind: 'anonymous'; hint?: SessionHint }
  | { kind: 'ssr-recovery' }

const anonymous = (hint: SessionHint | undefined): { kind: 'anonymous'; hint?: SessionHint } =>
  hint == null ? { kind: 'anonymous' } : { kind: 'anonymous', hint }

export const resolveGuardedSession = async <TSession>(args: {
  domain: SessionDomain
  load: () => Promise<SessionSnapshot<TSession>>
  renew: () => Promise<RenewalOutcome>
  isServer: boolean
}): Promise<GuardDecision<BrowserSession<TSession>>> => {
  let snapshot = await args.load()
  if (snapshot.unavailable) throw new SessionRenewalUnavailable(args.domain)
  if (snapshot.session == null && snapshot.renewable) {
    if (args.isServer) return { kind: 'ssr-recovery' }
    const outcome = await args.renew()
    if (outcome.status === 'transient') throw new SessionRenewalUnavailable(args.domain)
    // The renewal's hint explains the end; the snapshot read before it is stale.
    if (outcome.status === 'terminal') return anonymous(outcome.hint)
    snapshot = await args.load()
    if (snapshot.unavailable) throw new SessionRenewalUnavailable(args.domain)
  }
  return snapshot.session == null
    ? anonymous(snapshot.hint)
    : { kind: 'session', session: snapshot.session }
}
