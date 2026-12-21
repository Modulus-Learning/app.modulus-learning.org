import { createFileRoute, type FileRoutesByPath, lazyRouteComponent } from '@tanstack/react-router'

import { pageHead } from '@/lib/head'
import { requireAvailable } from '@/lib/session/route-guard'
import { SessionGuardError } from '@/lib/session/session-retry'
import { getUserSessionFn } from '@/modules/app/session/session-state'

/** Forms layout (`/sign-in`, `/sign-up`, `/start-activity/…`). */
export const createRoute = <TPath extends keyof FileRoutesByPath>(path: TPath) => {
  const Route = createFileRoute(path)({
    staticData: { themeContext: 'public' },
    // An outage shows the retry view, never signed-out identity.
    loader: async () => requireAvailable(await getUserSessionFn()),
    errorComponent: SessionGuardError,
    head: ({ matches }) => pageHead({}, matches),
    component: lazyRouteComponent(() => import('./route.page'), 'Page'),
  })
  return Route
}
