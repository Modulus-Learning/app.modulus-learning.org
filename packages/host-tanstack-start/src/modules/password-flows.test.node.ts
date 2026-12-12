/**
 * The three password server functions (revocable-sessions spec: Password
 * Changes). Core ended every session on the account, this one included, so a
 * success clears the domain's cookies and redirects to sign-in with the
 * "password changed" message; a failure keeps the form state and the cookies.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  setCookie: vi.fn(),
  result: { ok: true, data: {} } as { ok: boolean; data?: unknown; error?: { code: string } },
}))

vi.mock('@tanstack/react-start/server', () => ({
  getCookie: () => undefined,
  setCookie: mocks.setCookie,
  getRequestHeader: () => undefined,
}))
vi.mock('@/config', () => {
  const setting = (name: string) => ({ name, sameSite: 'none', httpOnly: true, secure: true })
  return {
    getServerConfig: () => ({
      cookies: {
        userSession: setting('user_session'),
        userRefresh: setting('user_refresh'),
        adminSession: setting('admin_session'),
        adminRefresh: setting('admin_refresh'),
      },
    }),
  }
})
vi.mock('@/core-adapter', () => {
  const command = async () => mocks.result
  return {
    getCoreUserRequestContext: async () => ({ requestId: 'r1' }),
    getCoreAdminRequestContext: async () => ({ requestId: 'r1' }),
    getCoreCommands: async () => ({
      app: { account: { changePassword: command, setPassword: command } },
      admin: { account: { changePassword: command } },
    }),
  }
})

import { runAction } from '@/lib/server-action.server'
import { changePassword as adminChangePassword } from '@/modules/admin/account/change-password.server'
import { changePassword } from '@/modules/app/account/change-password.server'
import { setPassword } from '@/modules/app/account/set-password.server'

const ID = '01900000-0000-7000-8000-000000000001'
const PASSWORD = 'Synthetic-Pass-1'

const form = (fields: Record<string, string>) => {
  const data = new FormData()
  for (const [key, value] of Object.entries(fields)) data.set(key, value)
  return data
}

const changeForm = (lng: string) =>
  form({
    id: ID,
    vid: '1',
    lng,
    current_password: 'Synthetic-Old-1',
    new_password: PASSWORD,
    confirm_password: PASSWORD,
  })

const flows = [
  [
    'learner change',
    'user',
    (lng: string) => changePassword({ status: 'idle' } as never, changeForm(lng)),
  ],
  [
    'learner set',
    'user',
    (lng: string) =>
      setPassword(
        { status: 'idle' } as never,
        form({ id: ID, vid: '1', lng, password: PASSWORD, confirm_password: PASSWORD })
      ),
  ],
  [
    'admin change',
    'admin',
    (lng: string) => adminChangePassword({ status: 'idle' } as never, changeForm(lng)),
  ],
] as const

const deleted = () =>
  mocks.setCookie.mock.calls
    .filter(([, value, options]) => value === '' && options.maxAge === 0)
    .map(([name, , options]) => [name, options.sameSite, options.secure])

beforeEach(() => {
  vi.clearAllMocks()
  mocks.result = { ok: true, data: {} }
})

describe.each(flows)('%s', (_label, domain, run) => {
  const signIn = domain === 'user' ? '/sign-in' : '/admin/sign-in'

  test('success clears the cookies and redirects to sign-in with the message', async () => {
    expect(await runAction<unknown>(() => run('en'))).toEqual({
      kind: 'redirect',
      url: `${signIn}?ended=password`,
    })
    expect(deleted()).toEqual([
      [`${domain}_session`, 'none', true],
      [`${domain}_refresh`, 'none', true],
    ])
  })

  test('the redirect keeps a non-default locale', async () => {
    expect(await runAction<unknown>(() => run('es'))).toEqual({
      kind: 'redirect',
      url: `/es${signIn}?ended=password`,
    })
  })

  test('a failure keeps the form state and the cookies', async () => {
    mocks.result = { ok: false, error: { code: 'ERR_VERSION_CONFLICT' } }
    const outcome = await runAction<unknown>(() => run('en'))
    expect(outcome).toMatchObject({ kind: 'result', value: { status: 'failed' } })
    expect(mocks.setCookie).not.toHaveBeenCalled()
  })
})
