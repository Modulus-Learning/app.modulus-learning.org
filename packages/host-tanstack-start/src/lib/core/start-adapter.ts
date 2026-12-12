import { getRequestHeader } from '@tanstack/react-start/server'

import type {
  AdminRequestContext,
  AgentRequestContext,
  CoreCommands,
  RequestContext,
  UserRequestContext,
} from '@modulus-learning/core'

import { currentRequestId } from '@/lib/request-scope'
import { getServerLogger } from '@/lib/server-logger'
import { getAdminSessionState, getUserSessionState } from '@/lib/session/context'
import { SessionUnavailableError } from '@/lib/session/replay'
import * as shared from './instance'

/**
 * The TanStack Start host's core adapter: the same accessors as the Next
 * `src/core-adapter.ts`, built on the verification-only session context and
 * the request-scope id. Server-only.
 */

export const getCoreCommands = (): Promise<CoreCommands> =>
  shared.getCoreCommands(getServerLogger())

export const getCoreRequestContext = (): RequestContext => ({ requestId: currentRequestId() })

/**
 * The user context, or undefined unless the session is live now. Throws
 * `SessionUnavailableError` when the session couldn't be checked: an outage is
 * never "signed out". Gated server functions never see that, because
 * `enforceSession` has already answered with the marked 503.
 */
export const getCoreUserRequestContext = async (): Promise<UserRequestContext | undefined> => {
  const state = await getUserSessionState()
  if (state.status === 'unavailable') throw new SessionUnavailableError()
  if (state.status === 'valid') {
    return shared.toUserRequestContext(state.session, state.sessionVersion, currentRequestId())
  }
}

/** The admin context, as `getCoreUserRequestContext` is for the learner. */
export const getCoreAdminRequestContext = async (): Promise<AdminRequestContext | undefined> => {
  const state = await getAdminSessionState()
  if (state.status === 'unavailable') throw new SessionUnavailableError()
  if (state.status === 'valid') {
    return shared.toAdminRequestContext(state.session, currentRequestId())
  }
}

/** The agent context from the current request's `Authorization` header. */
export const getCoreAgentRequestContext = async (
  request?: Request
): Promise<AgentRequestContext | undefined> =>
  shared.toAgentRequestContext(
    request != null
      ? request.headers.get('Authorization')
      : (getRequestHeader('Authorization') ?? null),
    currentRequestId(),
    await shared.getCoreTokenVerifiers(getServerLogger())
  )
