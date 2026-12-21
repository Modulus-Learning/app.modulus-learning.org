import { createFileRoute, type FileRoutesByPath, lazyRouteComponent } from '@tanstack/react-router'

import { pageHead } from '@/lib/head'
import { isFramed } from '@/lib/session/recovery'

/** What the sign-in page knows about its framing before it renders. */
export type SignInLoaderData = { framed: boolean }

/**
 * The framing the sign-in page renders with first. On a server render it is
 * the `_forms` layout snapshot's (`Sec-Fetch-Dest: iframe`), so a framed
 * request's HTML is already the relaunch view; the value is dehydrated, so
 * hydration matches it. On client navigation the layout's snapshot comes from a
 * plain fetch, so the browser's own check decides. The page keeps `isFramed()`
 * as a backstop for a request that sent no `Sec-Fetch-Dest`.
 */
export const signInFraming = async (args: {
  isServer: boolean
  parentMatchPromise: Promise<{ loaderData?: unknown }>
}): Promise<SignInLoaderData> => {
  if (!args.isServer) return { framed: isFramed() }
  const parent = await args.parentMatchPromise
  return { framed: (parent.loaderData as { framed?: unknown } | undefined)?.framed === true }
}

export const createRoute = <TPath extends keyof FileRoutesByPath>(path: TPath) => {
  const Route = createFileRoute(path)({
    loader: ({ parentMatchPromise }) =>
      signInFraming({
        isServer: typeof window === 'undefined',
        parentMatchPromise: parentMatchPromise as Promise<{ loaderData?: unknown }>,
      }),
    head: ({ matches }) => pageHead({ title: 'Sign In', path: '/sign-in' }, matches),
    component: lazyRouteComponent(() => import('./sign-in.page'), 'Page'),
  })
  return Route
}
