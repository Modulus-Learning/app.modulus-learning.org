import { ErrorComponent, type ErrorComponentProps, useRouter } from '@tanstack/react-router'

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

/**
 * `errorComponent` for the layouts that read a session: a transient renewal
 * failure or a session outage (`SessionRenewalUnavailable`,
 * `SessionUnavailableError`, or either one after Start reduced it to its
 * message) renders the retry state, and "Try again" re-runs the loaders once.
 * Any other error renders the router's default error view.
 */
export function SessionGuardError({ error, reset }: ErrorComponentProps) {
  const router = useRouter()
  if (isSessionUnavailable(error)) {
    return (
      <SessionRetryView
        onRetry={() => {
          reset()
          void router.invalidate()
        }}
      />
    )
  }
  return <ErrorComponent error={error} />
}
