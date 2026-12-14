import { act, createElement } from 'react'

import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

// Sign-out waits for the server, which can take many seconds when the session
// store is slow or down. Every sign-out control says so while it waits and
// can't be used again; the menus stay open so the notice stays visible.

const mocks = vi.hoisted(() => ({ signOut: vi.fn(), adminSignOut: vi.fn() }))

vi.mock('@/framework', () => ({
  signOut: mocks.signOut,
  adminSignOut: mocks.adminSignOut,
  useLangNavigation: () => ({ navigate: vi.fn() }),
}))
vi.mock('@/i18n/client', () => ({ useTranslations: () => ({ t: (key: string) => key }) }))
vi.mock('@/modules/app/session/provider', () => ({
  useUserSession: () => ({ user: { full_name: 'Ada Lovelace' }, abilities: [] }),
}))
vi.mock('@/modules/admin/session/provider', () => ({
  useAdminSession: () => ({ user: { given_name: 'Ada', family_name: 'Lovelace' } }),
}))

import { AdminUserMenu } from './admin/admin-user-menu'
import { SignOut } from './app-bar-inside/sign-out'
import { UserMenu } from './user-menu'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

// jsdom has no Web Animations API; the UIKit buttons' ripple calls it on press.
if (typeof Element.prototype.animate !== 'function') {
  Element.prototype.animate = () => ({ cancel: () => {}, finished: Promise.resolve() }) as never
}

let root: Root | undefined
let container: HTMLDivElement | undefined

beforeEach(() => {
  // A sign-out that never answers: the outage case.
  mocks.signOut.mockReset().mockReturnValue(new Promise<string>(() => {}))
  mocks.adminSignOut.mockReset().mockReturnValue(new Promise<string>(() => {}))
})

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  root = undefined
  container = undefined
})

const render = async (element: React.ReactElement) => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root?.render(element))
}

const press = async (element: Element) => {
  await act(async () => {
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
      element.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 }))
    }
    ;(element as HTMLElement).click()
  })
}

/** The sign-out button: in the app bar, or in an open menu's portal. */
const signOutButton = () => {
  const buttons = [...document.body.querySelectorAll('button')]
  const button = buttons.find((b) => /Sign Out|signingOut/.test(b.textContent ?? ''))
  if (button == null) throw new Error('no sign-out button')
  return button
}

describe('sign-out while the server is slow', () => {
  test('the app-bar button says it is signing out and cannot be pressed again', async () => {
    await render(createElement(SignOut, { lng: 'en' }))
    expect(signOutButton().textContent).toBe('Sign Out')

    await press(signOutButton())

    expect(signOutButton().textContent).toBe('signingOut')
    expect(signOutButton().disabled).toBe(true)
    expect(container?.querySelector('form')?.getAttribute('aria-busy')).toBe('true')
    await press(signOutButton())
    expect(mocks.signOut).toHaveBeenCalledTimes(1)
  })

  test.each([
    ['learner', () => createElement(UserMenu, { lng: 'en' }), mocks.signOut],
    ['admin', () => createElement(AdminUserMenu, { lng: 'en' }), mocks.adminSignOut],
  ] as const)(
    'the %s menu stays open, says it is signing out, and cannot sign out twice',
    async (_, element, action) => {
      await render(element())
      const trigger = container?.querySelector('button')
      if (trigger == null) throw new Error('no menu trigger')
      await press(trigger)
      expect(signOutButton().textContent).toContain('Sign Out')

      await press(signOutButton())

      expect(signOutButton().textContent).toContain('signingOut')
      expect(signOutButton().disabled).toBe(true)
      await press(signOutButton())
      expect(action).toHaveBeenCalledTimes(1)
    }
  )
})
