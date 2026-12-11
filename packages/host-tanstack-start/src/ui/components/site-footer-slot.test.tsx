import { act, type ReactNode } from 'react'
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'

import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, test } from 'vitest'

import { type SiteFooterProps, SiteFooterProvider, SiteFooterSlot } from './site-footer-slot'

// The packaged `_forms` and `_auth` layouts render this slot; an installation
// supplies its footer once, through `createModulusRootRoute({ siteFooter })`.

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let root: Root | undefined
let container: HTMLDivElement | undefined

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
})

const render = async (wrap: (slot: ReactNode) => ReactNode) => {
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => wrap(<SiteFooterSlot lng="en" />),
    }),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  await router.load()
  container = document.createElement('div')
  document.body.append(container)
  await act(async () => {
    root = createRoot(container as HTMLDivElement)
    root.render(<RouterProvider router={router} />)
  })
  return container
}

const InstallationFooter = ({ lng }: SiteFooterProps) => (
  <footer data-testid="installation-footer">Installation footer ({lng})</footer>
)

describe('SiteFooterSlot', () => {
  test('renders the packaged footer when the installation supplies none', async () => {
    const view = await render((slot) => <SiteFooterProvider>{slot}</SiteFooterProvider>)
    expect(view.querySelector('nav[aria-label="Footer"]')).not.toBeNull()
    expect(view.textContent).toContain('Infonomic')
  })

  test('renders the packaged footer outside any provider', async () => {
    const view = await render((slot) => slot)
    expect(view.querySelector('nav[aria-label="Footer"]')).not.toBeNull()
  })

  test('renders the installation footer in place of the packaged one', async () => {
    const view = await render((slot) => (
      <SiteFooterProvider footer={InstallationFooter}>{slot}</SiteFooterProvider>
    ))
    expect(view.querySelector('[data-testid="installation-footer"]')?.textContent).toBe(
      'Installation footer (en)'
    )
    expect(view.querySelector('nav[aria-label="Footer"]')).toBeNull()
    expect(view.textContent).not.toContain('Infonomic')
  })
})
