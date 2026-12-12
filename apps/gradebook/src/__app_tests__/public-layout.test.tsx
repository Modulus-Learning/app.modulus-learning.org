/**
 * The learner home shows the unconfirmed sign-out notice (revocable-sessions
 * spec: Sign-Out). `/` belongs to the installation, so this reference host's
 * public layout renders the packaged `SignedOutNotice`. The real layout runs
 * in a memory router with its session read mocked.
 */
import { act, createElement } from 'react'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router'

import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ getUserSessionFn: vi.fn() }))

vi.mock('@modulus-learning/host-tanstack-start/modules/app/session/session-state', () => ({
  getUserSessionFn: mocks.getUserSessionFn,
}))
vi.mock('@modulus-learning/host-tanstack-start/ui/components/app-bar-front/index', () => ({
  AppBarFront: () => null,
}))
vi.mock('@modulus-learning/host-tanstack-start/ui/components/site-footer', () => ({
  SiteFooter: () => null,
}))
vi.mock('@infonomic/uikit/react', () => ({
  ScrollToTop: () => null,
  Alert: ({ children }: { children?: unknown }) =>
    createElement('div', { role: 'alert' }, children as never),
}))

import { Route as PublicRoute } from '@/routes/$lng/_public/route'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let root: Root | undefined
let container: HTMLDivElement | undefined

beforeEach(() => {
  mocks.getUserSessionFn.mockResolvedValue({
    session: null,
    renewable: false,
    unavailable: false,
    framed: false,
  })
})
afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
})

const mountHome = async (url: string) => {
  const rootRoute = createRootRoute({ component: () => createElement(Outlet) })
  const lng = createRoute({ getParentRoute: () => rootRoute, path: '$lng' })
  const layout = createRoute({
    // biome-ignore lint/suspicious/noExplicitAny: the real layout's options, mounted at its own id
    ...(PublicRoute.options as any),
    getParentRoute: () => lng,
    id: '_public',
  })
  const home = createRoute({
    getParentRoute: () => layout,
    path: '/',
    component: () => createElement('p', null, 'home'),
  })
  const router = createRouter({
    routeTree: rootRoute.addChildren([lng.addChildren([layout.addChildren([home])])]),
    history: createMemoryHistory({ initialEntries: [url] }),
  })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => {
    root?.render(createElement(RouterProvider, { router }))
  })
  await act(async () => {
    await router.load()
  })
  return container.textContent ?? ''
}

describe('learner home (public layout)', () => {
  test('?signed_out=unconfirmed shows the notice', async () => {
    const text = await mountHome('/en/?signed_out=unconfirmed')
    expect(text).toContain('home')
    expect(text).toContain("couldn't confirm that your session ended")
  })

  // Checkpoint 9 review: an admin signs out during an outage, and the
  // browser's separate learner cookie makes this layout's lookup fail too.
  test('an unavailable learner snapshot at the unconfirmed destination still shows the notice', async () => {
    mocks.getUserSessionFn.mockResolvedValue({
      session: null,
      renewable: false,
      unavailable: true,
      framed: false,
    })
    const text = await mountHome('/en/?signed_out=unconfirmed')
    expect(text).toContain("We couldn't restore your session")
    expect(text).toContain("couldn't confirm that your session ended")
    expect(text).not.toContain('home')
  })

  test('an unavailable learner snapshot without the parameter shows only the retry view', async () => {
    mocks.getUserSessionFn.mockResolvedValue({
      session: null,
      renewable: false,
      unavailable: true,
      framed: false,
    })
    const text = await mountHome('/en/')
    expect(text).toContain("We couldn't restore your session")
    expect(text).not.toContain("couldn't confirm")
  })

  test('a plain visit shows no notice', async () => {
    const text = await mountHome('/en/')
    expect(text).toContain('home')
    expect(text).not.toContain("couldn't confirm")
  })
})
