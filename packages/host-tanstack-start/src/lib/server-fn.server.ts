import { removeResponseHeader } from '@tanstack/react-start/server'

import { getServerConfig } from '@/config'
import { toAdminRequestContext, toUserRequestContext } from '@/lib/core/instance'
import { currentRequestId, getRequestScope } from '@/lib/request-scope'
import { requiresExpectedPrincipal, type Surface, surfaceGate } from '@/lib/server-fn-guards'
import { BOUNDARY_HEADER, boundaryDecision, boundaryResponse } from '@/lib/session/boundary'
import { getAdminSessionState, getUserSessionState } from '@/lib/session/context'
import {
  type Principal,
  type PrincipalSource,
  principalOf,
  type SessionDomain,
} from '@/lib/session/principal'

/**
 * Server halves of the server-function factory middleware (`@/lib/server-fn`).
 * Loaded with a dynamic `import()` from inside each `.server()` callback, so
 * none of this — core, config, session readers — enters the client bundle.
 */

/** Throws a 404 Response unless this deployment mode serves the surface. */
export const enforceSurface = (surface: Surface): void => {
  const refused = surfaceGate(getServerConfig().deployment.mode, surface)
  if (refused != null) throw refused
}

/**
 * Verifies the session before the handler. Throws a marked `renew` /
 * `changed` / `unauthorized` / `unavailable` Response without running it;
 * otherwise returns the verified session.
 */
export const enforceSession = async (
  domain: SessionDomain,
  expected: Principal | null | undefined
) => {
  const state = domain === 'user' ? await getUserSessionState() : await getAdminSessionState()
  const decision = boundaryDecision({
    state: state as typeof state & { status: string },
    // The whole verified payload, so an admin principal gets its `sid`.
    principalOf: (session: PrincipalSource) => principalOf(domain, session),
    expected,
    requiresExpected: requiresExpectedPrincipal(getRequestScope()?.log.handlerType),
  })
  if (decision.action !== 'continue') {
    throw boundaryResponse(
      decision.action,
      decision.action === 'unauthorized' ? decision.hint : undefined
    )
  }
  return {
    session: decision.session,
    sessionVersion: decision.sessionVersion,
    principal: decision.principal,
  }
}

/** Removes any boundary signal a handler tried to set (on the response or a thrown Response). */
export const stripBoundarySignal = (thrown?: unknown): void => {
  if (thrown instanceof Response) thrown.headers.delete(BOUNDARY_HEADER)
  removeResponseHeader(BOUNDARY_HEADER)
}

export const userCoreContext = (
  session: Parameters<typeof toUserRequestContext>[0],
  sessionVersion: number
) => toUserRequestContext(session, sessionVersion, currentRequestId())

export const adminCoreContext = (session: Parameters<typeof toAdminRequestContext>[0]) =>
  toAdminRequestContext(session, currentRequestId())
