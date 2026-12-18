import { afterEach, describe, expect, test, vi } from 'vitest'

import { signInFraming } from './sign-in.route'

const parent = (loaderData: unknown) => Promise.resolve({ loaderData })

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('signInFraming', () => {
  test("a server render takes the _forms snapshot's framing (Sec-Fetch-Dest)", async () => {
    expect(
      await signInFraming({ isServer: true, parentMatchPromise: parent({ framed: true }) })
    ).toEqual({ framed: true })
    expect(
      await signInFraming({ isServer: true, parentMatchPromise: parent({ framed: false }) })
    ).toEqual({ framed: false })
  })

  test('a server render without layout data is top level', async () => {
    expect(await signInFraming({ isServer: true, parentMatchPromise: parent(undefined) })).toEqual({
      framed: false,
    })
  })

  test("client navigation takes the browser's check, not the layout's plain-fetch snapshot", async () => {
    const self = {}
    vi.stubGlobal('window', { self, top: {} })
    const parentMatchPromise = vi.fn()
    expect(
      await signInFraming({
        isServer: false,
        parentMatchPromise: parentMatchPromise as unknown as Promise<{ loaderData?: unknown }>,
      })
    ).toEqual({ framed: true })
  })
})
