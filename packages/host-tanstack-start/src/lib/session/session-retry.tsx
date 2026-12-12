import { ErrorComponent, type ErrorComponentProps, useRouter } from '@tanstack/react-router'

import { signInHref } from '@/lib/session/bootstrap'
import { RECOVERY_MESSAGES, type Recovery, recoveryFromMessage } from '@/lib/session/recovery'
import { RelaunchView, SessionEndedView } from '@/lib/session/relaunch-view'
import { SESSION_RENEWAL_RETRY_MESSAGE, SessionEndedError } from '@/lib/session/replay'
import { isSessionUnavailable } from '@/lib/session/route-guard'

/** The manual-retry state for a transient renewal failure (no automatic retry). */
export function SessionRetryView({ onRetry }: { onRetry: () => void }) {
  return (
    <main className="p-8" role="alert">
      <h1 className="text-xl font-semibold">We couldn't restore your session</h1>
      <p className="mt-2">Check your connection and try again.</p>
      <button type="button" className="mt-4 underline" onClick={onRetry}>
        Try again
      </button>
    </main>
  )
}

/** A failed renewal (`SessionEndedError('transient')`): retry, never recovery. */
const isRenewalRetry = (error: unknown): boolean =>
  error instanceof SessionEndedError
    ? error.outcome === 'transient'
    : error instanceof Error && error.message === SESSION_RENEWAL_RETRY_MESSAGE

/**
 * A terminal session end's recovery: from `SessionEndedError`, or from the
 * message alone once Start reduced the error to it (see `isSessionUnavailable`).
 */
const endedRecovery = (error: unknown): Recovery | undefined => {
  if (error instanceof SessionEndedError) return error.recovery
  return error instanceof Error ? recoveryFromMessage(error.message) : undefined
}

/**
 * `errorComponent` for the layouts that read a session:
 *
 * - a session outage (`SessionRenewalUnavailable`, `SessionUnavailableError`)
 *   or a failed renewal (`SessionEndedError('transient')`) renders the retry
 *   state, and "Try again" re-runs the loaders once;
 * - a terminal end renders its recovery: the relaunch view, or the message
 *   with a sign-in link (revocable-sessions spec: The Recovery Decision);
 * - anything else renders the router's default error view.
 *
 * Each is recognised by class or, after Start reduced it, by message. A
 * message-only error has lost its domain and is taken as the learner's: only
 * learner routes throw an ended session during a server render.
 */
export function SessionGuardError({ error, reset }: ErrorComponentProps) {
  const router = useRouter()
  if (isSessionUnavailable(error) || isRenewalRetry(error)) {
    return (
      <SessionRetryView
        onRetry={() => {
          reset()
          void router.invalidate()
        }}
      />
    )
  }
  const recovery = endedRecovery(error)
  if (recovery != null) {
    const domain = error instanceof SessionEndedError ? error.domain : 'user'
    const { pathname, searchStr } = router.state.location
    const returnTo = `${pathname}${searchStr}`
    if (recovery === 'relaunch') return <RelaunchView />
    if (recovery === 'relaunch-or-sign-in') {
      return <RelaunchView signInHref={signInHref(domain, returnTo)} />
    }
    return (
      <SessionEndedView
        message={RECOVERY_MESSAGES[recovery]}
        signInHref={signInHref(domain, returnTo, recovery)}
      />
    )
  }
  return <ErrorComponent error={error} />
}
