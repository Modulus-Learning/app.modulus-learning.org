import { z } from 'zod'

import type { JWTVerificationResult } from '@/lib/jwt/types.js'

// What `signInLti` resolved, for the launch handlers to pass to
// `SessionIssuer.issue`. `session_version` is the version the resolving read
// saw, never one a later write returned. `remember_me` is set by the sign-in
// path, never copied from the `users` column.
export const signInResultSchema = z.strictObject({
  user: z.strictObject({
    id: z.string(),
    full_name: z.string().optional(),
  }),
  session_version: z.int().positive(),
  origin: z.literal('lti'),
  remember_me: z.boolean(),
  lti: z.strictObject({ iss: z.string(), sub: z.string() }),
})

export type SignInResult = z.infer<typeof signInResultSchema>

// --- Session tokens ---------------------------------------------------------
// Every token carries `typ` and `dom`, and each verifier requires its own
// literals, so one kind of token is never accepted as another. `typ` is a
// payload claim, as the revocable-sessions spec's Token Claims table lists it;
// the JOSE header stays `{ alg: 'RS256' }`.

export const sessionOriginSchema = z.enum(['lti', 'password', 'google', 'github', 'registration'])

// Account ids are `z.guid()`, not `z.uuid()`: the columns are PostgreSQL `uuid`,
// which stores any 8-4-4-4-12 hex value, including ids that predate uuidv7 and
// are not RFC 9562 variants. A malformed id is refused at verification, before
// any session read. Session ids are always uuidv7, minted here.
export const accessTokenPayloadSchema = z.object({
  typ: z.literal('access'),
  dom: z.literal('user'),
  sid: z.uuid(),
  origin: sessionOriginSchema,
  user: z.strictObject({
    id: z.guid(),
    full_name: z.string().optional(),
  }),
  abilities: z.string().array(),
})

export type AccessTokenPayload = z.infer<typeof accessTokenPayloadSchema>
export type AccessTokenVerificationResult = JWTVerificationResult<AccessTokenPayload>

export const refreshTokenPayloadSchema = z.object({
  typ: z.literal('refresh'),
  dom: z.literal('user'),
  sid: z.uuid(),
  gen: z.int().positive(),
  user_id: z.guid(),
  origin: sessionOriginSchema,
})

export type RefreshTokenPayload = z.infer<typeof refreshTokenPayloadSchema>
export type RefreshTokenVerificationResult = JWTVerificationResult<RefreshTokenPayload>

/**
 * The public details of a refresh refusal (`ERR_UNAUTHORIZED`): the session's
 * origin when the token named one, and `cause: 'replay'` when the refusal
 * ended the session as a replay. Never personal data.
 */
export const sessionRefusalDetailsSchema = z.strictObject({
  origin: sessionOriginSchema.optional(),
  cause: z.literal('replay').optional(),
})

export type SessionRefusalDetails = z.infer<typeof sessionRefusalDetailsSchema>

export const checkAccessRequestSchema = z.strictObject({
  accessToken: z.string(),
})

export type CheckAccessRequest = z.infer<typeof checkAccessRequestSchema>

export const checkAccessResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('valid'),
    payload: accessTokenPayloadSchema,
    expires_at_ms: z.number(),
    session_version: z.int().positive(),
  }),
  z.strictObject({ status: z.literal('ended'), origin: sessionOriginSchema }),
  z.strictObject({ status: z.literal('expired'), origin: sessionOriginSchema }),
  z.strictObject({ status: z.literal('invalid') }),
])

export type CheckAccessResult = z.infer<typeof checkAccessResultSchema>

export const endSessionRequestSchema = z.strictObject({
  // The refresh token, or the access token when there is no refresh token.
  token: z.string(),
})

export type EndSessionRequest = z.infer<typeof endSessionRequestSchema>

export const endSessionResultSchema = z.strictObject({
  ended: z.boolean(),
})

export type EndSessionResult = z.infer<typeof endSessionResultSchema>

// ---------------------------------------------------------------------------

export const tokenWithExpirationSchema = z.object({
  token: z.string(),
  expiration_in_ms: z.number(),
})

export type TokenWithExpiration = z.infer<typeof tokenWithExpirationSchema>

export const userTokensSchema = z.object({
  access: tokenWithExpirationSchema,
  refresh: tokenWithExpirationSchema,
  remember_me: z.boolean(),
})

export type UserTokens = z.infer<typeof userTokensSchema>

export const passwordCredentialsSchema = z.strictObject({
  email: z.email(),
  password: z.string().min(1, 'password cannot be empty'),
  remember_me: z.boolean().optional().default(false),
  ip_address: z.union([z.ipv4(), z.ipv6()]).optional(),
})

export type PasswordCredentials = z.infer<typeof passwordCredentialsSchema>

// Not strict -- if Google sends us something unexpected, just assume it's
// unnecessary and strip it out.
export const googleOAuthCredentialsSchema = z.object({
  tokens: z.object({
    refresh_token: z.string().nullable().optional(),
    expiry_date: z.number().nullable().optional(),
    access_token: z.string().nullable().optional(),
    token_type: z.string().nullable().optional(),
    id_token: z.string().nullable().optional(),
    scope: z.string().optional(),
  }),
  remember_me: z.boolean(),
  // An account link: the signed-in learner and the session the host verified.
  // Core links only while that session is still live.
  user_id: z.uuid().optional(),
  session_id: z.uuid().optional(),
  ip_address: z.union([z.ipv4(), z.ipv6()]).optional(),
})

export type GoogleOAuthCredentials = z.infer<typeof googleOAuthCredentialsSchema>
export type GoogleTokens = GoogleOAuthCredentials['tokens']

// Not strict -- if Github sends us something unexpected, just assume it's
// unnecessary and strip it out.
export const githubOAuthCredentialsSchema = z.object({
  tokens: z.object({
    access_token: z.string(),
    scope: z.string(),
    token_type: z.string(),
  }),
  remember_me: z.boolean(),
  // An account link: the signed-in learner and the session the host verified.
  // Core links only while that session is still live.
  user_id: z.uuid().optional(),
  session_id: z.uuid().optional(),
  ip_address: z.union([z.ipv4(), z.ipv6()]).optional(),
})

export type GithubOAuthCredentials = z.infer<typeof githubOAuthCredentialsSchema>
export type GithubTokens = GithubOAuthCredentials['tokens']

export const tokenRefreshRequestSchema = z.strictObject({
  refreshToken: z.string(),
})

export type TokenRefreshRequest = z.infer<typeof tokenRefreshRequestSchema>

export const tokenRefreshResponseSchema = z.strictObject({
  tokens: userTokensSchema,
  session: accessTokenPayloadSchema,
})

export type TokenRefreshResponse = z.infer<typeof tokenRefreshResponseSchema>

// TODO: Does this need a schema?
export type LtiCredentials = {
  iss: string
  sub: string
  name?: string
  email?: string
  ip_address?: string
}
