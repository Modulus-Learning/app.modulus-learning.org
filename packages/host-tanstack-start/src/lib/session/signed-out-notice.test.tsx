import { createElement } from 'react'

import { renderToString } from 'react-dom/server'
import { describe, expect, test, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ search: '' }))

vi.mock('@infonomic/uikit/react', () => ({
  Alert: ({ children, intent }: { children?: unknown; intent?: string }) =>
    createElement('div', { role: 'alert', 'data-intent': intent }, children as never),
}))
vi.mock('@/framework/index', () => ({
  useSearchParams: () => new URLSearchParams(mocks.search),
}))

import { SIGNED_OUT_UNCONFIRMED_MESSAGE } from './signed-out'
import { SignedOutNotice } from './signed-out-notice'

const render = (search: string) => {
  mocks.search = search
  return renderToString(createElement(SignedOutNotice))
}

describe('SignedOutNotice', () => {
  test('signed_out=unconfirmed shows the warning', () => {
    const html = render('?signed_out=unconfirmed')
    expect(html).toContain('data-intent="warning"')
    expect(html).toContain('change your password')
    expect(SIGNED_OUT_UNCONFIRMED_MESSAGE).toContain("couldn't confirm")
  })

  test.each(['', '?signed_out=1', '?signed_out=confirmed', '?other=unconfirmed'])(
    'otherwise (%j) renders nothing',
    (search) => {
      expect(render(search)).toBe('')
    }
  )
})
