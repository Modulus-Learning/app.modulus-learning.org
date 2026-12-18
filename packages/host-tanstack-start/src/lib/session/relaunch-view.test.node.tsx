import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, test } from 'vitest'

import { RelaunchView } from './relaunch-view'

describe('RelaunchView', () => {
  test('names an expired or ended session and asks for a relaunch, with no sign-in in the frame', () => {
    const markup = renderToStaticMarkup(<RelaunchView />)

    expect(markup).toContain('Your session has ended')
    expect(markup).toContain('Your Modulus session has expired or ended.')
    expect(markup).toContain('Please relaunch the activity from Canvas')
    expect(markup).not.toContain('unavailable')
    expect(markup).not.toContain('Sign in')
  })

  test('offers sign-in at top level', () => {
    const markup = renderToStaticMarkup(<RelaunchView signInHref="/sign-in?ended=lti" />)

    expect(markup).toContain('Your Modulus session has expired or ended.')
    expect(markup).toContain('href="/sign-in?ended=lti"')
  })
})
