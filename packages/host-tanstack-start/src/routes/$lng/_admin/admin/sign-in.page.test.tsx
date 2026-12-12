/**
 * The admin sign-in page's explanations: the unconfirmed sign-out notice (an
 * admin-only instance sends its apex here with the query kept, Finding 24),
 * a replay (Decision 11) and the admin's own password change.
 */
import { createElement } from 'react'

import { renderToString } from 'react-dom/server'
import { beforeEach, describe, expect, test, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ search: '' }))

vi.mock('@tanstack/react-router', () => ({ useParams: () => ({ lng: 'en' }) }))
vi.mock('@infonomic/uikit/react', () => {
  const passthrough = ({ children }: { children?: unknown }) =>
    createElement('div', null, children as never)
  return {
    Alert: ({ children, intent }: { children?: unknown; intent?: string }) =>
      createElement('div', { 'data-alert': intent }, children as never),
    Container: passthrough,
    Section: passthrough,
    ScrollToTop: () => null,
  }
})
vi.mock('@/framework/index', () => ({
  Image: () => null,
  useSearchParams: () => new URLSearchParams(mocks.search),
}))
vi.mock('@/modules/admin/session/components/sign-in-form', () => ({
  SignInForm: () => createElement('form', { 'data-sign-in': true }),
}))
vi.mock('@/ui/components/admin/admin-app-bar-public', () => ({ AdminAppBarPublic: () => null }))
vi.mock('@/ui/components/admin/admin-footer', () => ({ AdminFooter: () => null }))

import { PASSWORD_CHANGED_MESSAGE, RECOVERY_MESSAGES } from '@/lib/session/recovery'
import { SIGNED_OUT_UNCONFIRMED_MESSAGE } from '@/lib/session/signed-out'
import { Page } from './sign-in.page'

const render = (search: string) => {
  mocks.search = search
  return renderToString(createElement(Page))
}

// renderToString escapes apostrophes.
const escaped = (text: string) => text.replaceAll("'", '&#x27;')

beforeEach(() => {
  mocks.search = ''
})

describe('admin sign-in page', () => {
  test('signed_out=unconfirmed shows the notice above the form', () => {
    const html = render('?signed_out=unconfirmed')
    expect(html).toContain(escaped(SIGNED_OUT_UNCONFIRMED_MESSAGE))
    expect(html).toContain('data-sign-in')
  })

  test('ended=replay explains the security ending', () => {
    expect(render('?ended=replay')).toContain(RECOVERY_MESSAGES['sign-in-after-replay'])
  })

  test('ended=password shows the password-changed message', () => {
    expect(render('?ended=password')).toContain(PASSWORD_CHANGED_MESSAGE)
  })

  test('a plain visit shows only the form', () => {
    const html = render('')
    expect(html).toContain('data-sign-in')
    expect(html).not.toContain('data-alert')
  })
})
