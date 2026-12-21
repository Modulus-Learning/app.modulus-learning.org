/**
 * The learner sign-in page is the recovery decision's backstop (revocable-
 * sessions spec: The Recovery Decision): whatever sent a learner here, a
 * framed visitor sees the relaunch view, never the form.
 */
import { act, createElement } from 'react'

import { createRoot, type Root } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  framed: false,
  search: '',
  lng: 'en',
  loaderData: undefined as { framed: boolean } | undefined,
}))

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ lng: mocks.lng }),
  useLoaderData: () => mocks.loaderData,
}))
vi.mock('@infonomic/uikit/react', () => ({
  Alert: ({ children }: { children?: unknown }) =>
    createElement('div', { 'data-alert': true }, children as never),
  Container: ({ children }: { children?: unknown }) =>
    createElement('div', null, children as never),
  Section: ({ children }: { children?: unknown }) =>
    createElement('section', null, children as never),
}))
vi.mock('@/framework/index', () => ({
  Image: () => null,
  useSearchParams: () => new URLSearchParams(mocks.search),
}))
vi.mock('@/modules/app/session/components/sign-in', () => ({
  SignIn: () => createElement('form', { 'data-sign-in': true }),
}))
vi.mock('@/lib/session/recovery', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/session/recovery')>()),
  isFramed: () => mocks.framed,
}))

import { Page } from './sign-in.page'

// React needs this flag to run act() outside a test renderer.
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let root: Root | undefined
let container: HTMLDivElement | undefined

beforeEach(() => {
  mocks.framed = false
  mocks.search = ''
  mocks.lng = 'en'
  mocks.loaderData = undefined
})
afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
})

const render = async () => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => {
    root?.render(createElement(Page))
  })
  const node = container
  return {
    text: () => node.textContent ?? '',
    form: () => node.querySelector('[data-sign-in]'),
    link: () => node.querySelector('a')?.getAttribute('href') ?? null,
  }
}

const RELAUNCH = 'Please relaunch the activity from'

describe('learner sign-in page', () => {
  test.each(['', '?ended=lti', '?ended=unknown', '?callbackUrl=%2Fdashboard'])(
    'a framed render (%j) shows relaunch, not the form',
    async (search) => {
      mocks.framed = true
      mocks.search = search
      const page = await render()
      expect(page.text()).toContain(RELAUNCH)
      expect(page.form()).toBeNull()
      expect(page.link()).toBeNull()
    }
  )

  test('a plain visit at top level shows the form', async () => {
    const page = await render()
    expect(page.form()).not.toBeNull()
    expect(page.text()).not.toContain(RELAUNCH)
  })

  test('ended=lti at top level shows relaunch, with a link to the form that keeps the callback', async () => {
    mocks.search = '?callbackUrl=%2Fdashboard&ended=lti'
    const page = await render()
    expect(page.text()).toContain(RELAUNCH)
    expect(page.form()).toBeNull()
    expect(page.link()).toBe('/sign-in?callbackUrl=%2Fdashboard')
  })

  test('the sign-in link keeps a non-default locale', async () => {
    mocks.lng = 'es'
    mocks.search = '?ended=lti'
    const page = await render()
    expect(page.link()).toBe('/es/sign-in')
  })

  test('ended=password at top level shows the form with the password-changed message', async () => {
    mocks.search = '?ended=password'
    const page = await render()
    expect(page.form()).not.toBeNull()
    expect(page.text()).toContain('Your password has been changed')
  })

  test('ended=password inside a frame still shows relaunch', async () => {
    mocks.framed = true
    mocks.search = '?ended=password'
    const page = await render()
    expect(page.text()).toContain(RELAUNCH)
    expect(page.form()).toBeNull()
  })

  test('ended=unknown at top level shows the form with the relaunch note', async () => {
    mocks.search = '?ended=unknown'
    const page = await render()
    expect(page.form()).not.toBeNull()
    expect(page.text()).toContain('Came from Canvas? Open the activity again from your course.')
  })
})

// The server render (Checkpoint 8 review): no effect runs, so the first render
// alone decides what a framed request's HTML shows.
describe('learner sign-in page, first render', () => {
  test("the loader's framing renders relaunch with no form, before any effect", () => {
    mocks.loaderData = { framed: true }
    mocks.search = '?ended=lti'
    const html = renderToString(createElement(Page))
    expect(html).toContain(RELAUNCH)
    expect(html).not.toContain('data-sign-in')
    expect(html).not.toContain('href=')
  })

  test('without framing the first render is the form', () => {
    mocks.loaderData = { framed: false }
    const html = renderToString(createElement(Page))
    expect(html).toContain('data-sign-in')
    expect(html).not.toContain(RELAUNCH)
  })

  test('the browser backstop does not unframe a page the loader found framed', async () => {
    mocks.loaderData = { framed: true }
    mocks.framed = false
    const page = await render()
    expect(page.text()).toContain(RELAUNCH)
    expect(page.form()).toBeNull()
  })
})
