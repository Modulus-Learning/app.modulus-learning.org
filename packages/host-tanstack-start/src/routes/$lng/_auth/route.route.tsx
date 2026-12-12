import {
  createFileRoute,
  type FileRoutesByPath,
  lazyRouteComponent,
  redirect,
} from '@tanstack/react-router'

import { i18nConfig } from '@/i18n/i18n-config'
import { localeOutputRewrite } from '@/i18n/locale-rewrite'
import { pageHead } from '@/lib/head'
import { signInHref, ssrRecoveryHref } from '@/lib/session/bootstrap'
import { renewInBrowser } from '@/lib/session/browser-renewal'
import { recoveryFor } from '@/lib/session/recovery'
import { SessionEndedError } from '@/lib/session/replay'
import { resolveGuardedSession } from '@/lib/session/route-guard'
import { SessionGuardError } from '@/lib/session/session-retry'
import { getUserSessionFn } from '@/modules/app/session/session-state'
import type { RouteContext, RouteParams } from '@/lib/route-params'

/** Ability required per protected area, as the Next `withUserAuth` layer enforced it. */
const REQUIRED_ABILITY: Array<[RegExp, string]> = [
  [/^\/dashboard(\/|$)/, 'access_dashboard'],
  [/^\/account(\/|$)/, 'account:read_own'],
]

/**
 * The signed-in learner/instructor area (`/dashboard/**`, `/account`). Replaces
 * the Next `withUserAuth` proxy layer: a visitor without a session gets the
 * recovery decision (a framed one sees the relaunch view, any other goes to
 * sign-in with a callback and `?ended=` when there is something to explain);
 * a signed-in user without the ability goes home. An expired
 * but renewable session renews in place on client navigation, or via the
 * bootstrap page on a server render (spec: Authentication And Sessions, item 5).
 */
export const createRoute = <TPath extends keyof FileRoutesByPath>(path: TPath) => {
  const Route = createFileRoute(path)({
    staticData: { themeContext: 'protected' },
    beforeLoad: async ({ location, params }) => {
      const visible = localeOutputRewrite(new URL(location.href, 'http://internal'))
      const path = visible.pathname
      const localePrefix =
        (params as RouteParams).lng === i18nConfig.defaultLocale
          ? ''
          : `/${(params as RouteParams).lng}`
      const clean =
        localePrefix && path.startsWith(localePrefix)
          ? path.slice(localePrefix.length) || '/'
          : path

      const decision = await resolveGuardedSession({
        domain: 'user',
        load: () => getUserSessionFn(),
        renew: () => renewInBrowser('user'),
        isServer: typeof window === 'undefined',
      })
      if (decision.kind === 'ssr-recovery') {
        throw redirect({ href: ssrRecoveryHref('user', `${path}${visible.search}`) })
      }

      const required = REQUIRED_ABILITY.find(([pattern]) => pattern.test(clean))?.[1]
      if (decision.kind === 'anonymous') {
        const recovery = recoveryFor({
          domain: 'user',
          framed: decision.framed,
          hint: decision.hint,
        })
        // Inside the Canvas frame sign-in is a dead end: the error component
        // renders the relaunch view instead of a redirect.
        if (recovery === 'relaunch') {
          throw new SessionEndedError('terminal', decision.hint, 'user', recovery)
        }
        throw redirect({ href: `${localePrefix}${signInHref('user', path, recovery)}` })
      }
      if (required != null && !decision.session.abilities.includes(required)) {
        throw redirect({ href: localePrefix || '/' })
      }
      return { session: decision.session }
    },
    // A transient renewal failure: manual retry, not sign-in (review R3). A
    // framed visitor without a session: the relaunch view.
    errorComponent: SessionGuardError,
    loader: ({ context }) => ({ session: (context as RouteContext).session }),
    head: ({ matches }) =>
      pageHead({ title: 'Dashboard', description: 'Dashboard home...' }, matches),
    component: lazyRouteComponent(() => import('./route.page'), 'Page'),
    notFoundComponent: lazyRouteComponent(() => import('./route.page'), 'NotFound'),
  })
  return Route
}
