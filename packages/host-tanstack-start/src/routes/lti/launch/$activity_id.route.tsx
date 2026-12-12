import { createFileRoute, type FileRoutesByPath, lazyRouteComponent } from '@tanstack/react-router'

import { z } from 'zod'

import { requireAvailable } from '@/lib/session/route-guard'
import { SessionGuardError } from '@/lib/session/session-retry'
import { getActivityLaunchViewFn } from '@/modules/app/activity/activity-launch-view-fn'
import { getUserSessionFn } from '@/modules/app/session/session-state'
import type { RouteParams } from '@/lib/route-params'

/**
 * The LTI launch interstitial (`/lti/launch/<activity_id>?scope_id=…`), shown
 * when `LTI_LAUNCH_INTERSTITIAL=always` (see `docs/19-deployment.md`).
 */
export const createRoute = <TPath extends keyof FileRoutesByPath>(path: TPath) => {
  const Route = createFileRoute(path)({
    validateSearch: z.object({ scope_id: z.string().optional() }),
    loaderDeps: ({ search }) => ({
      scope_id: search.scope_id,
    }),
    loader: async ({ params, deps }) => {
      const activity = z.uuid().safeParse((params as RouteParams).activity_id)
      const scope = z.uuid().safeParse(deps.scope_id)
      if (!activity.success || !scope.success) return { kind: 'invalid' as const }

      // During an outage both reject or report it, and the retry view shows
      // instead of `needs_user`.
      const [result, snapshot] = await Promise.all([
        getActivityLaunchViewFn({ data: { activity_id: activity.data, scope_id: scope.data } }),
        getUserSessionFn(),
      ])
      const { session } = requireAvailable(snapshot)
      return { kind: 'result' as const, result, session }
    },
    errorComponent: SessionGuardError,
    component: lazyRouteComponent(() => import('./$activity_id.page'), 'Page'),
  })
  return Route
}
