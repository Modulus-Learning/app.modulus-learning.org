import type React from 'react'
import { act, createElement } from 'react'

import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, test, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ search: new URLSearchParams() }))

vi.mock('@/framework', () => ({
  LangLink: ({ children }: { children?: React.ReactNode }) => createElement('a', null, children),
  signIn: vi.fn(),
  useSearchParams: () => mocks.search,
}))
vi.mock('@/i18n/client', () => ({ useTranslations: () => ({ t: (key: string) => key }) }))
vi.mock('@/modules/app/session/oauth-github', () => ({ startGithubOAuthFlow: vi.fn() }))
vi.mock('@/modules/app/session/oauth-google', () => ({ startGoogleOAuthFlow: vi.fn() }))

import { SignIn } from './sign-in'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let root: Root | undefined
let container: HTMLDivElement | undefined

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
})

const render = (search: string) => {
  mocks.search = new URLSearchParams(search)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  act(() => {
    root?.render(
      createElement(SignIn, { lng: 'en', style: 'default', source: '/sign-in', callBackUrl: '/' })
    )
  })
  return container.textContent ?? ''
}

const UNAVAILABLE = 'Sign-in is temporarily unavailable. Please try again in a moment.'
const FAILED = 'An error occurred while attempting authentication.'

describe('SignIn OAuth error messages', () => {
  test('error=unavailable shows the temporary-failure message, not the failure one', () => {
    const text = render('error=unavailable&source=github')
    expect(text).toContain(UNAVAILABLE)
    expect(text).not.toContain(FAILED)
  })

  test('any other error shows the authentication failure', () => {
    const text = render('error=github&source=github')
    expect(text).toContain(FAILED)
    expect(text).not.toContain(UNAVAILABLE)
  })

  test('no error shows neither', () => {
    const text = render('')
    expect(text).not.toContain(FAILED)
    expect(text).not.toContain(UNAVAILABLE)
  })
})
