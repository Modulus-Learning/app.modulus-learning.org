/**
 * The relaunch view (revocable-sessions spec: The Recovery Decision): a
 * learner whose session can't continue in this window opens the activity again
 * from Canvas. At top level, after an LTI session ended, it also offers
 * sign-in (`signInHref`); inside the Canvas frame sign-in is a dead end, so it
 * doesn't. Expiry is the usual cause, so the copy names it first; the view
 * never says "unavailable", which is the outage state's word.
 */
export function RelaunchView({ signInHref }: { signInHref?: string | undefined }) {
  return (
    <main className="p-8" role="alert">
      <h1 className="text-xl font-semibold">Your session has ended</h1>
      <p className="mt-2">
        Your Modulus session has expired or ended. Please relaunch the activity from Canvas to
        continue.
      </p>
      {signInHref != null && (
        <p className="mt-4">
          Not using Canvas?{' '}
          <a className="underline" href={signInHref}>
            Sign in
          </a>
        </p>
      )}
    </main>
  )
}

/** A session that ended where sign-in is the way back: its message and a link. */
export function SessionEndedView({ message, signInHref }: { message: string; signInHref: string }) {
  return (
    <main className="p-8" role="alert">
      <h1 className="text-xl font-semibold">Your session has ended</h1>
      <p className="mt-2">{message}</p>
      <p className="mt-4">
        <a className="underline" href={signInHref}>
          Sign in
        </a>
      </p>
    </main>
  )
}
