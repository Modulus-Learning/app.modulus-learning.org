import { act, type ComponentType, createElement } from 'react'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  type ErrorComponentProps,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router'

import { createRoot, type Root } from 'react-dom/client'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

/**
 * The options a route module passes to `createFileRoute(path)(…)`. A test
 * stubs `createFileRoute` to return them, then mounts the module's own
 * loader and error component here in a memory router.
 */
export type CapturedRouteOptions = {
  validateSearch?: unknown
  loaderDeps?: unknown
  beforeLoad?: unknown
  loader?: unknown
  errorComponent?: ComponentType<ErrorComponentProps>
}

let mounted: { root: Root; container: HTMLDivElement } | undefined

/** Unmounts what `mountRoute` mounted. Call from `afterEach`. */
export const unmountRoute = () => {
  if (mounted == null) return
  const { root, container } = mounted
  act(() => root.unmount())
  container.remove()
  mounted = undefined
}

/**
 * Mounts `options` at `path` (the leaf renders "page") beside two sign-in
 * pages a guard may redirect to ("learner sign-in", "admin sign-in"), and
 * loads `url`. Returns the rendered text and the router.
 */
export const mountRouteWithRouter = async (
  options: CapturedRouteOptions,
  path: string,
  url: string
) => {
  const rootRoute = createRootRoute({ component: () => createElement(Outlet) })
  const leaf = createRoute({
    // biome-ignore lint/suspicious/noExplicitAny: the captured options are the module's own, typed against its file route
    ...(options as any),
    getParentRoute: () => rootRoute,
    path,
    component: () => createElement('p', null, 'page'),
  })
  const signIn = createRoute({
    getParentRoute: () => rootRoute,
    path: '/sign-in',
    component: () => createElement('p', null, 'learner sign-in'),
  })
  const adminSignIn = createRoute({
    getParentRoute: () => rootRoute,
    path: '/admin/sign-in',
    component: () => createElement('p', null, 'admin sign-in'),
  })
  const router = createRouter({
    routeTree: rootRoute.addChildren([leaf, signIn, adminSignIn]),
    history: createMemoryHistory({ initialEntries: [url] }),
  })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  mounted = { root, container }
  await act(async () => {
    root.render(createElement(RouterProvider, { router }))
  })
  await act(async () => {
    await router.load()
  })
  return { text: () => container.textContent ?? '', router }
}

/** `mountRouteWithRouter`, returning only the rendered text. */
export const mountRoute = async (
  options: CapturedRouteOptions,
  path: string,
  url: string
): Promise<string> => (await mountRouteWithRouter(options, path, url)).text()
