import { describe, expect, test } from 'vitest'

import {
  type CookieSettings,
  flashCookieDelete,
  sessionCookieDeletes,
  sessionCookieWrites,
} from './cookies'

// Finding 21: a deletion carries the write's `Path`, `SameSite`, `Secure` and
// `HttpOnly`, or a browser ignores it in a cross-site frame.

const framed = (name: string, httpOnly = true): CookieSettings => ({
  name,
  sameSite: 'none',
  secure: true,
  httpOnly,
})

const attributes = (options: {
  path: string
  sameSite: string
  secure: boolean
  httpOnly: boolean
}) => ({
  path: options.path,
  sameSite: options.sameSite,
  secure: options.secure,
  httpOnly: options.httpOnly,
})

describe('sessionCookieDeletes', () => {
  test('each deletion matches its write and expires at once', () => {
    const access = framed('user_session')
    const refresh: CookieSettings = {
      name: 'user_refresh',
      sameSite: 'strict',
      secure: true,
      httpOnly: true,
    }
    const writes = sessionCookieWrites(
      {
        access: { token: 'a', expiration_in_ms: Date.now() + 60_000 },
        refresh: { token: 'r', expiration_in_ms: Date.now() + 60_000 },
        remember_me: true,
      },
      access,
      refresh
    )
    const deletes = sessionCookieDeletes(access, refresh)

    deletes.forEach((deletion, index) => {
      const write = writes[index]
      expect(deletion.name).toBe(write?.name)
      expect(deletion.value).toBe('')
      expect(attributes(deletion.options)).toEqual(attributes(write?.options ?? deletion.options))
      expect(deletion.options.expires.getTime()).toBe(0)
      expect(deletion.options.maxAge).toBe(0)
    })
  })
})

describe('flashCookieDelete', () => {
  test('a SameSite=None flash cookie is deleted SameSite=None; Secure', () => {
    expect(flashCookieDelete(framed('flash', false))).toEqual({
      name: 'flash',
      value: '',
      options: {
        path: '/',
        sameSite: 'none',
        secure: true,
        httpOnly: false,
        expires: new Date(0),
        maxAge: 0,
      },
    })
  })

  test('a Lax flash cookie is deleted with its own attributes', () => {
    const deletion = flashCookieDelete({
      name: 'flash',
      sameSite: 'lax',
      secure: false,
      httpOnly: true,
    })
    expect(attributes(deletion.options)).toEqual({
      path: '/',
      sameSite: 'lax',
      secure: false,
      httpOnly: true,
    })
  })
})
