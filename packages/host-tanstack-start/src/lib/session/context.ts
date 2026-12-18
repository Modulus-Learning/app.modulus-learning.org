import { getCookie } from '@tanstack/react-start/server'

import type {
  AdminSession,
  CoreCommands,
  RequestContext,
  UserSession,
} from '@modulus-learning/core'

import { getServerConfig } from '@/config'
import { getCoreCommands } from '@/lib/core/instance'
import { currentRequestId, oncePerRequest } from '@/lib/request-scope'
import { getServerLogger } from '@/lib/server-logger'
import { type AccessCheck, classifySession, type SessionState } from './state'

/**
 * The TanStack Start host's session readers: check the access cookie and the
 * session behind it with core's `checkAccess`, once per request, and never
 * rotate credentials. Server-only.
 *
 * Any failure to get an answer -- a `checkAccess` error result, or a thrown
 * error such as core failing to start -- is `unavailable`, never a sign-out.
 */

type CheckResult<TSession> =
  | { ok: true; data: AccessCheck<TSession> }
  | { ok: false; error: { code: string } }

const checkAccess = async <TSession>(
  domain: 'user' | 'admin',
  call: (core: CoreCommands, ctx: RequestContext) => Promise<unknown>
): Promise<AccessCheck<TSession>> => {
  try {
    const core = await getCoreCommands(getServerLogger())
    const result = (await call(core, { requestId: currentRequestId() })) as CheckResult<TSession>
    // The command has already logged a failed result.
    return result.ok ? result.data : { status: 'error' }
  } catch (error) {
    getServerLogger().error({ err: error, domain }, 'session check failed')
    return { status: 'error' }
  }
}

export const getUserSessionState = (): Promise<SessionState<UserSession>> =>
  oncePerRequest('session:user', async () => {
    const { userSession, userRefresh } = getServerConfig().cookies
    const access = getCookie(userSession.name)
    const hasRefresh = getCookie(userRefresh.name) != null
    if (access == null) return classifySession<UserSession>(null, hasRefresh)
    const check = await checkAccess<UserSession>('user', (core, ctx) =>
      core.app.session.checkAccess(ctx, { accessToken: access })
    )
    return classifySession(check, hasRefresh)
  })

export const getAdminSessionState = (): Promise<SessionState<AdminSession>> =>
  oncePerRequest('session:admin', async () => {
    const { adminSession, adminRefresh } = getServerConfig().cookies
    const access = getCookie(adminSession.name)
    const hasRefresh = getCookie(adminRefresh.name) != null
    if (access == null) return classifySession<AdminSession>(null, hasRefresh)
    const check = await checkAccess<AdminSession>('admin', (core, ctx) =>
      core.admin.session.checkAccess(ctx, { accessToken: access })
    )
    return classifySession(check, hasRefresh)
  })
