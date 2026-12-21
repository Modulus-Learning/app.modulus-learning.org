import { timingSafeEqual } from 'node:crypto'

import { getCookie, setCookie } from '@tanstack/react-start/server'

import { google } from 'googleapis'
import { stdSerializers } from 'pino'

import { getServerConfig } from '@/config'
import { getCoreCommands, getCoreRequestContext } from '@/lib/core/start-adapter'
import { redirectTo } from '@/lib/http'
import { safeCallbackPath } from '@/lib/safe-redirect'
import { getServerLogger } from '@/lib/server-logger'
import { getUserSessionState } from '@/lib/session/context'
import { sessionCookieWrites, type TokenPair } from '@/lib/session/cookies'
import { decodeOAuthStateCookie, type OAuthStateCookie } from './oauth-state'

/**
 * OAuth callback handling for the TanStack Start host, ported from the Next
 * server actions in `oauth-github.ts` / `oauth-google.ts` (which remain for the
 * Next app until Task 18). Behaviour, redirects (307) and error parameters are
 * unchanged. Starting an OAuth flow (the sign-in buttons) is ported with the
 * sign-in pages in Task 11.
 */

const GITHUB_STATE_COOKIE = 'oauth-github-state'
const GOOGLE_STATE_COOKIE = 'oauth-google-state'

interface GoogleOAuthState {
  csrfToken: string
  source: string
  callbackUrl?: string
}

type Provider = 'github' | 'google'

/**
 * The browser-bound state check (RFC 6749 §10.12), stated positively: the
 * state cookie must hold a non-empty nonce, the provider must return a
 * non-empty string, and the two must be equal. Two absent values never match.
 */
const stateMatches = (cookie: OAuthStateCookie | undefined, presented: unknown): boolean => {
  if (cookie == null || cookie.csrf === '') return false
  if (typeof presented !== 'string' || presented === '') return false
  const expected = Buffer.from(cookie.csrf)
  const actual = Buffer.from(presented)
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

/**
 * Decodes the Google `state` parameter (base64 JSON written by
 * `googleAuthorizeUrl`). Returns undefined for anything else, so a malformed
 * state is refused rather than thrown or trusted by a cast.
 */
const decodeGoogleState = (state: string): GoogleOAuthState | undefined => {
  let value: unknown
  try {
    value = JSON.parse(Buffer.from(state, 'base64').toString('utf-8'))
  } catch {
    return undefined
  }
  if (value == null || typeof value !== 'object') return undefined
  const { csrfToken, source, callbackUrl } = value as Record<string, unknown>
  if (typeof csrfToken !== 'string' || csrfToken === '') return undefined
  if (typeof source !== 'string') return undefined
  if (callbackUrl != null && typeof callbackUrl !== 'string') return undefined
  return { csrfToken, source, ...(callbackUrl != null ? { callbackUrl } : {}) }
}

const welcomeDestination = (callbackUrl: string | null) =>
  callbackUrl != null && callbackUrl !== '/'
    ? safeCallbackPath(callbackUrl, '/dashboard?m=welcome')
    : '/dashboard?m=welcome'

const exchangeGithubCode = async (code: string) => {
  const config = getServerConfig()
  try {
    const response = await fetch(config.oauth.github.access_token_url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        client_id: config.oauth.github.client_id,
        client_secret: config.oauth.github.client_secret,
        code,
        redirect_uri: config.oauth.github.return_url,
      }),
    })
    if (response.ok) {
      return (await response.json()) as { access_token: string; scope: string; token_type: string }
    }
    getServerLogger().error({
      github_oauth: {
        error: `HTTP ${response.status} ${response.statusText}`,
        message: 'error in github exchangeCodeForAccessToken - response not ok.',
        method: 'exchangeCodeForAccessToken',
      },
    })
    return null
  } catch (error) {
    getServerLogger().error({
      github_oauth: {
        method: 'exchangeCodeForAccessToken',
        message: 'error in github exchangeCodeForAccessToken',
        error: stdSerializers.err(error as Error),
      },
    })
    return null
  }
}

const exchangeGoogleCode = async (code: string) => {
  const config = getServerConfig()
  try {
    const oauth2Client = new google.auth.OAuth2(
      config.oauth.google.client_id,
      config.oauth.google.client_secret,
      config.oauth.google.return_url
    )
    const { tokens } = await oauth2Client.getToken(code)
    if (tokens?.scope == null) return null
    for (const scope of [
      'https://www.googleapis.com/auth/userinfo.profile',
      'https://www.googleapis.com/auth/userinfo.email',
      'openid',
    ]) {
      if (!tokens.scope.includes(scope)) {
        getServerLogger().warn({ google_oauth: { missing_scope: scope } }, 'scope not granted')
      }
    }
    return tokens
  } catch (error) {
    getServerLogger().error({
      google_oauth: {
        message: 'error in exchangeCodeForTokens',
        method: 'exchangeCodeForTokens',
        error: stdSerializers.err(error as Error),
      },
    })
    return null
  }
}

/** Signs in (or links, when a learner session exists) and redirects onward. */
const completeSignIn = async (
  request: Request,
  provider: Provider,
  tokens: unknown,
  source: string,
  callbackUrl: string | null,
  rememberMe: boolean
): Promise<Response> => {
  const state = await getUserSessionState()
  // An outage stops here: reading it as "signed out" would turn an account
  // link into an ordinary sign-in. Nothing is linked, created or signed in.
  if (state.status === 'unavailable') {
    return redirectTo(request, `${source}?error=unavailable&source=${provider}`)
  }
  // A verified learner session makes this an account link. Core links only
  // while that session is still live, and the new session keeps its Remember
  // me. A sign-in takes the form's choice, carried in the state cookie.
  const link =
    state.status === 'valid'
      ? { user_id: state.session.user.id, session_id: state.session.sid }
      : {}
  const core = await getCoreCommands()
  const ctx = getCoreRequestContext()
  const credentials = { remember_me: rememberMe, ...link }
  const result =
    provider === 'github'
      ? await core.app.session.signInGithub(ctx, {
          ...credentials,
          tokens: tokens as { access_token: string; scope: string; token_type: string },
        })
      : await core.app.session.signInGoogle(ctx, {
          ...credentials,
          tokens: tokens as Record<string, string | number | null | undefined>,
        })

  if (!result.ok) {
    const code = result.error.code
    const error =
      code === 'ERR_OTHER_LINKED_ACCOUNT'
        ? 'other_linked_account'
        : code === 'ERR_NOT_FOUND'
          ? 'not_found'
          : 'oauth'
    return redirectTo(request, `${source}?error=${error}&source=${provider}`)
  }

  const { userSession, userRefresh } = getServerConfig().cookies
  for (const { name, value, options } of sessionCookieWrites(
    result.data as TokenPair,
    userSession,
    userRefresh
  )) {
    setCookie(name, value, options)
  }
  return redirectTo(request, welcomeDestination(callbackUrl))
}

/** GitHub OAuth callback: `/routes/oauth/github`. */
export const handleGithubCallback = async (request: Request): Promise<Response> => {
  const logger = getServerLogger()
  const searchParams = new URL(request.url).searchParams
  const code = searchParams.get('code')
  const state = searchParams.get('state')
  // `source` is a query parameter anyone can write: only a same-origin path
  // is ever redirected to.
  const source = safeCallbackPath(searchParams.get('source'), '/')
  const callbackUrl = searchParams.get('callbackUrl') ?? '/'
  const error = searchParams.get('error')
  const stateCookie = decodeOAuthStateCookie(getCookie(GITHUB_STATE_COOKIE))
  const errorReturn = `${source}?error=oauth_error`

  if (error != null) {
    logger.error({
      github_oauth: {
        error,
        message: searchParams.get('error_description') ?? 'error in github oauth callback',
        method: 'GET',
      },
    })
    return redirectTo(request, errorReturn)
  }

  // Checked whether or not a code came back: nothing is exchanged or linked
  // without a matching, browser-bound state.
  if (!stateMatches(stateCookie, state)) {
    logger.error({
      github_oauth: {
        error: 'state mismatch',
        message: 'state mismatch in github oauth callback',
        method: 'GET',
      },
    })
    return redirectTo(request, errorReturn)
  }

  if (code == null) {
    // The Next handler returned nothing here, which Next answers with a 500.
    return new Response(null, { status: 500 })
  }

  const tokens = await exchangeGithubCode(code)
  if (tokens == null) return redirectTo(request, errorReturn)
  return completeSignIn(
    request,
    'github',
    tokens,
    source,
    callbackUrl,
    stateCookie?.rememberMe ?? false
  )
}

/** Google OAuth callback: `/routes/oauth/google`. The source rides in the state. */
export const handleGoogleCallback = async (request: Request): Promise<Response> => {
  const logger = getServerLogger()
  const searchParams = new URL(request.url).searchParams
  const code = searchParams.get('code')
  const state = searchParams.get('state')
  const error = searchParams.get('error')
  const stateCookie = decodeOAuthStateCookie(getCookie(GOOGLE_STATE_COOKIE))

  if (state == null) {
    logger.error({
      google_oauth: {
        error: 'state missing',
        message: 'state missing in google oauth callback',
        method: 'GET',
      },
    })
    return redirectTo(request, '/')
  }

  const decodedState = decodeGoogleState(state)
  if (decodedState == null) {
    logger.error({
      google_oauth: {
        error: 'state invalid',
        message: 'state invalid in google oauth callback',
        method: 'GET',
      },
    })
    return redirectTo(request, '/')
  }
  // The state is base64 JSON anyone can write, and this runs before the CSRF
  // check: only a same-origin path is ever redirected to.
  const source = safeCallbackPath(decodedState.source, '/')
  const errorReturn = `${source}?error=oauth_error`

  if (error != null) {
    logger.error({
      google_oauth: {
        error,
        message: searchParams.get('error_description') ?? 'error in google oauth callback',
        method: 'GET',
      },
    })
    return redirectTo(request, errorReturn)
  }

  if (!stateMatches(stateCookie, decodedState.csrfToken)) {
    logger.error({
      google_oauth: {
        error: 'state csrf mismatch',
        message: 'state csrf mismatch in google oauth callback',
        method: 'GET',
      },
    })
    return redirectTo(request, errorReturn)
  }

  if (code == null) {
    return new Response(null, { status: 500 })
  }

  const tokens = await exchangeGoogleCode(code)
  if (tokens == null) return redirectTo(request, errorReturn)
  return completeSignIn(
    request,
    'google',
    tokens,
    source,
    decodedState.callbackUrl ?? '/',
    stateCookie?.rememberMe ?? false
  )
}
