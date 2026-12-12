import { createServerFn } from '@tanstack/react-start'

import type { AdminSession } from '@modulus-learning/core'

import { adminSurfaceMiddleware } from '@/lib/server-fn'
import type { SessionSnapshot } from '@/lib/session/route-guard'

/**
 * The admin session snapshot for layout guards and loaders: never rotates.
 * `unavailable` means the session couldn't be checked; consumers show the
 * retry view rather than reading `session: null` as signed out.
 */
export type AdminSessionSnapshot = SessionSnapshot<AdminSession>

export const getAdminSessionFn = createServerFn({ method: 'GET' })
  .middleware([adminSurfaceMiddleware])
  .handler(async (): Promise<AdminSessionSnapshot> => {
    const [{ getAdminSessionState }, { sessionSnapshot }, { getRequestHeader }] = await Promise.all(
      [
        import('@/lib/session/context'),
        import('@/lib/session/route-guard'),
        import('@tanstack/react-start/server'),
      ]
    )
    const framed = getRequestHeader('sec-fetch-dest') === 'iframe'
    return sessionSnapshot(await getAdminSessionState(), framed)
  })
