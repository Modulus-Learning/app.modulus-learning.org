/**
 * The learner sign-in page is the recovery decision's backstop (revocable-
 * sessions spec: The Recovery Decision): whatever sent a learner here, a
 * framed visitor sees the relaunch view, never the form.
 */
import { act, createElement } from 'react'

import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ framed: false, search: '', lng: 'en' }))

vi.mock('@tanstack/react-router', () => ({ useParams: () => ({ lng: mocks.lng }) }))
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

  test('ended=unknown at top level shows the form with the relaunch note', async () => {
    mocks.search = '?ended=unknown'
    const page = await render()
    expect(page.form()).not.toBeNull()
    expect(page.text()).toContain('Came from Canvas? Open the activity again from your course.')
  })
})
