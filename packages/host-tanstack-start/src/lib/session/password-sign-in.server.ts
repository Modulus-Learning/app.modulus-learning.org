import { getCookie, getRequestHeader, setCookie } from '@tanstack/react-start/server'

import { decodeJwt } from 'jose'
import { z } from 'zod'

import { getServerConfig } from '@/config'
import { i18nConfig } from '@/i18n/i18n-config'
import { getCoreCommands, getCoreRequestContext } from '@/lib/core/start-adapter'
import { safeCallbackPath } from '@/lib/safe-redirect'
import { redirect } from '@/lib/server-request'
import { sessionCookieDeletes, sessionCookieWrites, type TokenPair } from '@/lib/session/cookies'
import { type Principal, type PrincipalSource, principalOf } from '@/lib/session/principal'
import { ENDED_BY_PASSWORD } from '@/lib/session/recovery'
import { SIGNED_OUT_PARAM, SIGNED_OUT_UNCONFIRMED_VALUE } from '@/lib/session/signed-out'
import { signInSchema as adminSignInSchema } from '@/modules/admin/session/@types'
import { signInSchema as userSignInSchema } from '@/modules/app/session/@types'
import type { SignInFormState as AdminSignInFormState } from '@/modules/admin/session/@types'
import type { SignInFormState as UserSignInFormState } from '@/modules/app/session/@types'

/**
 * Server halves of the TanStack Start sign-in and sign-out server functions,
 * ported from the Next `modules/{app,admin}/session/password-auth.ts` actions.
 * They return a redirect target instead of throwing a Next `redirect()`; the
 * browser wrapper (`@/framework` → `start.tsx`) performs the navigation inside
 * the session coordination queue.
 */

export interface SignInOutcome<TState> {
  state: TState
  redirectTo?: string
  /** The new session's principal, for the cross-tab notice (Finding 15). */
  principal?: Principal
}

const cookieSettings = (domain: 'user' | 'admin') => {
  const { cookies } = getServerConfig()
  return domain === 'user'
    ? ([cookies.userSession, cookies.userRefresh] as const)
    : ([cookies.adminSession, cookies.adminRefresh] as const)
}

/** Installs a token pair as the domain's session cookies; returns its principal. */
export const writeSession = (tokens: TokenPair, domain: 'user' | 'admin'): Principal => {
  const [access, refresh] = cookieSettings(domain)
  for (const { name, value, options } of sessionCookieWrites(tokens, access, refresh)) {
    setCookie(name, value, options)
  }
  return principalOfIssued(domain, tokens.access.token)
}

/**
 * The principal of an access token core has just issued. Read, not verified:
 * it came straight from core in this request and only names the new session
 * in a cross-tab notice; it authorises nothing.
 */
const principalOfIssued = (domain: 'user' | 'admin', accessToken: string): Principal =>
  principalOf(domain, decodeJwt(accessToken) as unknown as PrincipalSource)

/**
 * Clears the domain's session cookies with deletions that carry each write's
 * `Path`, `SameSite`, `Secure` and `HttpOnly` (Finding 21), so they also work
 * inside the Canvas frame. Serves sign-out and the password flows.
 */
export const clearSession = (domain: 'user' | 'admin') => {
  const [access, refresh] = cookieSettings(domain)
  for (const { name, value, options } of sessionCookieDeletes(access, refresh)) {
    setCookie(name, value, options)
  }
}

export const signInUser = async (
  formData: FormData
): Promise<SignInOutcome<UserSignInFormState>> => {
  const validation = userSignInSchema.safeParse({
    email: formData.get('email'),
    password: formData.get('password'),
    remember_me: formData.get('remember_me'),
    callback_url: formData.get('callback_url'),
  })
  if (!validation.success) {
    return {
      state: {
        errors: z.flattenError(validation.error).fieldErrors,
        message: 'Missing or invalid fields.',
        status: 'failed',
      },
    }
  }

  const { email, password, remember_me, callback_url } = validation.data
  const core = await getCoreCommands()
  const result = await core.app.session.signInPassword(getCoreRequestContext(), {
    email,
    password,
    remember_me,
    ip_address: getRequestHeader('x-real-ip') ?? undefined,
  })
  if (!result.ok) {
    return { state: { errors: {}, message: 'We were unable to sign you in.', status: 'failed' } }
  }

  const principal = writeSession(result.data as TokenPair, 'user')
  return {
    state: { errors: {}, status: 'success' },
    principal,
    redirectTo:
      callback_url != null && callback_url !== '/'
        ? safeCallbackPath(callback_url, '/dashboard?m=welcome')
        : '/dashboard?m=welcome',
  }
}

export const signInAdmin = async (
  formData: FormData
): Promise<SignInOutcome<AdminSignInFormState>> => {
  const validation = adminSignInSchema.safeParse({
    email: formData.get('email'),
    password: formData.get('password'),
    remember_me: formData.get('remember_me'),
  })
  if (!validation.success) {
    return {
      state: {
        errors: z.flattenError(validation.error).fieldErrors,
        message: 'Missing or invalid fields.',
        status: 'failed',
      },
    }
  }

  const { email, password, remember_me } = validation.data
  const core = await getCoreCommands()
  // The admin session this browser already holds, if any: core ends it as
  // `replaced` when it issues the new one. A learner sign-in passes nothing.
  const presentedRefreshToken = getCookie(getServerConfig().cookies.adminRefresh.name)
  const result = await core.admin.session.signInPassword(getCoreRequestContext(), {
    email,
    password,
    remember_me,
    ip_address: getRequestHeader('x-real-ip') ?? undefined,
    ...(presentedRefreshToken != null ? { presentedRefreshToken } : {}),
  })
  if (!result.ok) {
    return { state: { errors: {}, message: 'We were unable to sign you in', status: 'failed' } }
  }

  const principal = writeSession(result.data as TokenPair, 'admin')
  // The Next action redirected to the decoded callbackUrl unvalidated (an open
  // redirect); the Start port keeps it on-site.
  const callback = formData.get('callbackUrl')?.toString()
  return {
    state: { errors: {}, status: 'success' },
    principal,
    redirectTo: safeCallbackPath(callback != null ? decodeURIComponent(callback) : null, '/admin'),
  }
}

export interface SignOutOutcome {
  redirectTo: string
  /** False only when core could not confirm the session ended. */
  confirmed: boolean
}

/** Where sign-out sends the browser: `?signed_out=unconfirmed` when unconfirmed. */
const SIGNED_OUT_UNCONFIRMED = `${SIGNED_OUT_PARAM}=${SIGNED_OUT_UNCONFIRMED_VALUE}`

/**
 * Sign-out (revocable-sessions spec: Sign-Out):
 *
 * 1. ends the session in core, presenting the refresh cookie, or the access
 *    cookie when there is no refresh cookie;
 * 2. clears the cookies whatever the result (the one exception to Contract 5);
 * 3. returns `confirmed`, false only when core answered `ERR_DATABASE` or
 *    failed outright (a throw here, or core's `ERR_UNHANDLED`, which is how a
 *    command reports one), and sends an unconfirmed sign-out to
 *    `/?signed_out=unconfirmed`, where the notice explains it.
 *
 * A browser with no session cookie has nothing to end: confirmed.
 */
/**
 * After the user's own password change or set (revocable-sessions spec:
 * Password Changes): core ended every session on the account, this one
 * included, so clear the domain's cookies and send the browser to sign-in
 * with the "password changed" message. Throws the redirect `runAction` turns
 * into the outcome `followOutcome` follows. A framed learner lands on the
 * sign-in page's own recovery check, which shows relaunch.
 */
export const signInAfterPasswordChange = (domain: 'user' | 'admin', lng: string): never => {
  clearSession(domain)
  // `lng` is a form field: only a configured locale becomes a path segment, so
  // a value like `/evil.test` or `\\evil.test` can't make the redirect leave
  // the site. Anything else falls back to the default locale (no prefix).
  const configured = (i18nConfig.locales as readonly string[]).includes(lng)
  const prefix = configured && lng !== i18nConfig.defaultLocale ? `/${lng}` : ''
  const page = domain === 'user' ? '/sign-in' : '/admin/sign-in'
  return redirect(`${prefix}${page}?ended=${ENDED_BY_PASSWORD}`)
}

const UNCONFIRMED_CODES = new Set(['ERR_DATABASE', 'ERR_UNHANDLED'])

/**
 * Ends the session behind the refresh cookie, then the one behind the access
 * cookie: a malformed, stale or mismatched refresh cookie must not leave the
 * access cookie's session live. Both are always presented; when they name the
 * same session the second call ends nothing. An outage stops at once and is
 * unconfirmed; any other refusal moves on to the next cookie.
 */
export const signOutDomain = async (domain: 'user' | 'admin'): Promise<SignOutOutcome> => {
  const [access, refresh] = cookieSettings(domain)
  const tokens = [getCookie(refresh.name), getCookie(access.name)].filter(
    (token): token is string => token != null
  )
  let confirmed = true
  if (tokens.length > 0) {
    try {
      const core = await getCoreCommands()
      const session = domain === 'user' ? core.app.session : core.admin.session
      for (const token of tokens) {
        const result = await session.endSession(getCoreRequestContext(), { token })
        if (!result.ok && UNCONFIRMED_CODES.has(result.error.code)) {
          confirmed = false
          break
        }
      }
    } catch {
      confirmed = false
    }
  }
  clearSession(domain)
  return { redirectTo: confirmed ? '/' : `/?${SIGNED_OUT_UNCONFIRMED}`, confirmed }
}
