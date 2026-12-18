import { safeCallbackPath } from '@/lib/safe-redirect'
import { endedParamFor, isRelaunch, type Recovery, recoveryFor } from './recovery'
import type { SessionDomain } from './principal'
import type { RenewalOutcome } from './renewal'

/**
 * Navigation-time recovery (spec: Authentication And Sessions, item 5). A
 * server render cannot renew — the coordination queue lives in the browser —
 * so it redirects to a chromeless bootstrap page that renews and returns.
 *
 * The `_renewed=1` marker on the return URL bounds this to one bootstrap per
 * navigation. `resolveGuardedSession` reads it on the server render that
 * follows:
 *
 * - still expired: the renewed cookies didn't stick, and another bootstrap
 *   would loop, so the layout's recovery decision applies instead;
 * - signed in: the render redirects to the same URL without the marker, so a
 *   reload or bookmark after a later expiry gets a bootstrap of its own.
 *
 * The marker lives in the URL so the guard holds without any storage: the
 * case it guards is the one where cookies don't work.
 */

export const RENEWED_MARKER = '_renewed'

const BOOTSTRAP_PATH: Record<SessionDomain, string> = {
  user: '/auth/renew',
  admin: '/admin/renew',
}

const SIGN_IN_PATH: Record<SessionDomain, string> = {
  user: '/sign-in',
  admin: '/admin/sign-in',
}

const DEFAULT_RETURN: Record<SessionDomain, string> = {
  user: '/dashboard',
  admin: '/admin',
}

const stripMarker = (path: string): string => {
  const url = new URL(path, 'http://internal')
  url.searchParams.delete(RENEWED_MARKER)
  return `${url.pathname}${url.search}${url.hash}`
}

const withMarker = (path: string): string => {
  const url = new URL(path, 'http://internal')
  url.searchParams.set(RENEWED_MARKER, '1')
  return `${url.pathname}${url.search}${url.hash}`
}

/**
 * The sign-in page for a domain, returning to `returnTo`. A recovery adds its
 * `?ended=` value, so the page shows the same explanation (see `./recovery`).
 */
export const signInHref = (domain: SessionDomain, returnTo: string, recovery?: Recovery) => {
  const params = new URLSearchParams({ callbackUrl: stripMarker(returnTo) })
  const ended = recovery == null ? undefined : endedParamFor(recovery)
  if (ended != null) params.set('ended', ended)
  return `${SIGN_IN_PATH[domain]}?${params}`
}

/** Whether a requested path came back from the bootstrap. */
export const hasRenewedMarker = (requestedPath: string): boolean =>
  new URL(requestedPath, 'http://internal').searchParams.has(RENEWED_MARKER)

/**
 * Where a server render with an expired-but-renewable session sends the
 * browser: the bootstrap, returning to the requested path. A caller that
 * finds the marker doesn't come here (see `resolveGuardedSession`).
 */
export const ssrRecoveryHref = (domain: SessionDomain, requestedPath: string): string => {
  const returnTo = stripMarker(safeCallbackPath(requestedPath, DEFAULT_RETURN[domain]))
  return `${BOOTSTRAP_PATH[domain]}?return=${encodeURIComponent(returnTo)}`
}

/**
 * The requested path without the marker, once the session it guarded is
 * valid. Checked like any return path, since it comes from the request.
 */
export const markerFreeHref = (domain: SessionDomain, requestedPath: string): string =>
  stripMarker(safeCallbackPath(requestedPath, DEFAULT_RETURN[domain]))

export type BootstrapStep =
  | { kind: 'navigate'; href: string }
  // The relaunch view; at top level after an LTI session, with a sign-in link.
  | { kind: 'relaunch'; signInHref?: string }
  | { kind: 'retry' }

/** What the bootstrap page does with a renewal outcome. */
export const bootstrapStep = (args: {
  domain: SessionDomain
  outcome: RenewalOutcome
  returnParam: string | null
  framed: boolean
}): BootstrapStep => {
  const returnTo = safeCallbackPath(args.returnParam, DEFAULT_RETURN[args.domain])
  switch (args.outcome.status) {
    case 'renewed':
    case 'unchanged':
      return { kind: 'navigate', href: withMarker(stripMarker(returnTo)) }
    case 'terminal': {
      // Every terminal outcome goes through the recovery decision.
      const recovery = recoveryFor({
        domain: args.domain,
        framed: args.framed,
        hint: args.outcome.hint,
      })
      if (recovery === 'relaunch') return { kind: 'relaunch' }
      // The relaunch view itself, not a redirect to sign-in: the user can
      // still choose sign-in from it.
      if (isRelaunch(recovery)) {
        return { kind: 'relaunch', signInHref: signInHref(args.domain, returnTo) }
      }
      return { kind: 'navigate', href: signInHref(args.domain, returnTo, recovery) }
    }
    case 'transient':
      return { kind: 'retry' }
  }
}
