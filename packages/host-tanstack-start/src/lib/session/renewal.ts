import { type SessionHint, type SessionState, toRefusalHint } from './state'
import type { CookieWrite } from './cookies'
import type { Principal } from './principal'

/**
 * Explicit session renewal (spec: Authentication And Sessions, item 2). Pure
 * decision logic shared by the learner and admin renewal server functions;
 * the server functions inject cookie access and the core refresh command.
 *
 * - A session that still verifies is left alone (`unchanged`), so a late or
 *   duplicate renewal never rotates twice.
 * - Only a `renewable` session (expired access, refresh cookie present) is
 *   refreshed; an access token that fails verification for any other reason is
 *   never papered over.
 * - A refused refresh is `terminal` (the user must sign in again), with a
 *   hint built from core's refusal details; anything else that goes wrong is
 *   `transient` (worth a manual retry).
 * - An `unavailable` state is `transient`: an outage is never a sign-out.
 *   An `anonymous` state is `terminal`, carrying that state's hint.
 * - Renewal writes cookies only on success. It never deletes them: a delayed
 *   failure must not erase cookies a concurrent sign-in has just installed.
 */

export type RenewalOutcome =
  | { status: 'unchanged' | 'renewed'; principal: Principal }
  | { status: 'terminal'; hint?: SessionHint }
  | { status: 'transient' }

/**
 * Core's refresh result. A refusal's `details` are `{ origin?, cause? }`
 * (plan Decision 7); they are read defensively, as `unknown`.
 */
export type RefreshResult<TSession> =
  | { ok: true; data: { tokens: unknown; session: TSession } }
  | { ok: false; error: { code: string; details?: unknown } }

export interface RenewalDeps<TSession> {
  state: SessionState<TSession>
  refreshToken: string | undefined
  principalOf: (session: TSession) => Principal
  refresh: (refreshToken: string) => Promise<RefreshResult<TSession>>
  cookieWrites: (tokens: unknown) => CookieWrite[]
  writeCookie: (write: CookieWrite) => void
}

/** Core's code for a refresh token that is invalid, or whose account is missing or disabled. */
const TERMINAL_CODES = new Set(['ERR_UNAUTHORIZED'])

const withHint = (hint: SessionHint | undefined): RenewalOutcome =>
  hint == null ? { status: 'terminal' } : { status: 'terminal', hint }

export const renewSession = async <TSession>(
  deps: RenewalDeps<TSession>
): Promise<RenewalOutcome> => {
  const { state } = deps
  if (state.status === 'valid') {
    return { status: 'unchanged', principal: deps.principalOf(state.session) }
  }
  // Checked before the rule below, which would otherwise make an outage a sign-out.
  if (state.status === 'unavailable') return { status: 'transient' }
  if (state.status === 'anonymous') {
    return withHint(state.hint)
  }
  if (deps.refreshToken == null) return { status: 'terminal' }

  let result: RefreshResult<TSession>
  try {
    result = await deps.refresh(deps.refreshToken)
  } catch {
    return { status: 'transient' }
  }

  if (!result.ok) {
    return TERMINAL_CODES.has(result.error.code)
      ? withHint(toRefusalHint(result.error.details))
      : { status: 'transient' }
  }

  for (const write of deps.cookieWrites(result.data.tokens)) deps.writeCookie(write)
  return { status: 'renewed', principal: deps.principalOf(result.data.session) }
}
