import { createServerFn } from '@tanstack/react-start'

import type { UserSession } from '@modulus-learning/core'

import { frontendSurfaceMiddleware } from '@/lib/server-fn'
import type { SessionSnapshot } from '@/lib/session/route-guard'

/**
 * The learner session snapshot for layout loaders: never rotates. `renewable`
 * means the access token has expired but a refresh cookie is present (see
 * SessionRecovery); `unavailable` means the session couldn't be checked, and
 * every consumer shows the retry view rather than reading `session: null` as
 * signed out.
 */
export type UserSessionSnapshot = SessionSnapshot<UserSession>

export const getUserSessionFn = createServerFn({ method: 'GET' })
  .middleware([frontendSurfaceMiddleware])
  .handler(async (): Promise<UserSessionSnapshot> => {
    const [{ getUserSessionState }, { sessionSnapshot }, { getRequestHeader }] = await Promise.all([
      import('@/lib/session/context'),
      import('@/lib/session/route-guard'),
      import('@tanstack/react-start/server'),
    ])
    const framed = getRequestHeader('sec-fetch-dest') === 'iframe'
    return sessionSnapshot(await getUserSessionState(), framed)
  })
