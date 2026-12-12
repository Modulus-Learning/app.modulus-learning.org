/**
 * The value of an OAuth flow's HttpOnly state cookie (`oauth-github-state`,
 * `oauth-google-state`): the CSRF token the callback checks, and the sign-in
 * form's Remember me choice, which the callback passes to core so an OAuth
 * session persists only when the user asked for it. The choice never goes in
 * the URL sent to the provider.
 *
 * The CSRF token is hex, so `:` separates the two unambiguously. A cookie
 * without the choice, such as one set before this format, reads as `false`.
 */

export type OAuthStateCookie = { csrf: string; rememberMe: boolean }

export const encodeOAuthStateCookie = (csrf: string, rememberMe: boolean): string =>
  `${csrf}:${rememberMe ? '1' : '0'}`

export const decodeOAuthStateCookie = (
  value: string | undefined | null
): OAuthStateCookie | undefined => {
  if (value == null || value === '') return undefined
  const separator = value.lastIndexOf(':')
  if (separator === -1) return { csrf: value, rememberMe: false }
  return { csrf: value.slice(0, separator), rememberMe: value.slice(separator + 1) === '1' }
}

/** The sign-in form's hidden `remember_me` field, as the OAuth start actions read it. */
export const rememberMeFromForm = (value: FormDataEntryValue | null): boolean => value === 'true'
