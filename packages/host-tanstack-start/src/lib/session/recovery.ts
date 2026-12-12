import type { SessionDomain } from './principal'
import type { SessionHint } from './state'

/**
 * What a user whose session can't continue should see (revocable-sessions
 * spec: The Recovery Decision). Pure, so every caller and its tests share it.
 *
 * | Domain | Framed | Hint            | Recovery                     |
 * |--------|--------|-----------------|------------------------------|
 * | user   | yes    | any or none     | `relaunch`                   |
 * | user   | no     | `lti`           | `relaunch-or-sign-in`        |
 * | user   | no     | `other`         | `sign-in`                    |
 * | user   | no     | none            | `sign-in-with-relaunch-note` |
 * | admin  | —      | `cause: replay` | `sign-in-after-replay`       |
 * | admin  | —      | otherwise       | `sign-in`                    |
 *
 * The spec names three results; the table has five distinct presentations, so
 * each row gets its own literal. A transient failure or an `unavailable` state
 * never reaches here: those always show the manual-retry view.
 */
export type Recovery =
  | 'relaunch'
  | 'relaunch-or-sign-in'
  | 'sign-in'
  | 'sign-in-with-relaunch-note'
  | 'sign-in-after-replay'

export const recoveryFor = (args: {
  domain: SessionDomain
  framed: boolean
  hint?: SessionHint | undefined
}): Recovery => {
  if (args.domain === 'admin') {
    return args.hint?.cause === 'replay' ? 'sign-in-after-replay' : 'sign-in'
  }
  // LTI-provisioned learners have no password, so sign-in inside the Canvas
  // frame is a dead end, whatever the hint.
  if (args.framed) return 'relaunch'
  if (args.hint == null) return 'sign-in-with-relaunch-note'
  return args.hint.origin === 'lti' ? 'relaunch-or-sign-in' : 'sign-in'
}

/** Whether a recovery shows the relaunch view rather than sign-in. */
export const isRelaunch = (recovery: Recovery): boolean =>
  recovery === 'relaunch' || recovery === 'relaunch-or-sign-in'

/**
 * The `?ended=` value a redirect to sign-in carries, so the sign-in page can
 * show the same recovery (spec: A backstop on the sign-in page; plan Decision
 * 11 for `replay`). Plain `sign-in` carries none.
 */
export type EndedParam = 'lti' | 'unknown' | 'replay'

export const endedParamFor = (recovery: Recovery): EndedParam | undefined => {
  switch (recovery) {
    case 'relaunch':
    case 'relaunch-or-sign-in':
      return 'lti'
    case 'sign-in-with-relaunch-note':
      return 'unknown'
    case 'sign-in-after-replay':
      return 'replay'
    case 'sign-in':
      return undefined
  }
}

/**
 * The learner sign-in page's own decision: a framed visitor always sees the
 * relaunch view; `?ended=` replays the redirecting layout's recovery; a plain
 * visit is an ordinary sign-in.
 */
export const signInPageRecovery = (args: { framed: boolean; ended: string | null }): Recovery => {
  if (args.ended !== 'lti' && args.ended !== 'unknown') {
    return args.framed ? 'relaunch' : 'sign-in'
  }
  return recoveryFor({
    domain: 'user',
    framed: args.framed,
    hint: args.ended === 'lti' ? { origin: 'lti' } : undefined,
  })
}

/**
 * `?ended=password`: the sign-in pages' explanation after the user's own
 * password change or set, which ended every session including this one
 * (revocable-sessions spec: Password Changes).
 */
export const ENDED_BY_PASSWORD = 'password'

export const PASSWORD_CHANGED_MESSAGE =
  'Your password has been changed, which signed you out everywhere. Please sign in with your new password.'

/** The message a recovery shows where only text fits (a form's error state). */
export const RECOVERY_MESSAGES: Record<Recovery, string> = {
  relaunch: 'Your session has ended. Please relaunch the activity from Canvas.',
  'relaunch-or-sign-in':
    'Your session has ended. Open the activity again from your Canvas course, or sign in.',
  'sign-in': 'Your session has ended. Please sign in again.',
  'sign-in-with-relaunch-note':
    'Your session has ended. Please sign in again. Came from Canvas? Open the activity again from your course.',
  'sign-in-after-replay': 'Your session was ended for security reasons. Please sign in again.',
}

/** The recovery a message names, for an error Start reduced to its message. */
export const recoveryFromMessage = (message: string): Recovery | undefined =>
  (Object.keys(RECOVERY_MESSAGES) as Recovery[]).find(
    (recovery) => RECOVERY_MESSAGES[recovery] === message
  )

/**
 * Whether this window is inside a frame (the Canvas iframe). A cross-origin
 * parent throws on access, which also means framed. False outside a browser:
 * server code reads `Sec-Fetch-Dest` instead (the snapshot's `framed`).
 */
export const isFramed = (): boolean => {
  if (typeof window === 'undefined') return false
  try {
    return window.top !== window.self
  } catch {
    return true
  }
}
