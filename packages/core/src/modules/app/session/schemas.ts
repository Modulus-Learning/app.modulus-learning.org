import { z } from 'zod'

import type { JWTVerificationResult } from '@/lib/jwt/types.js'

export const signInResultSchema = z.strictObject({
  user: z.strictObject({
    id: z.string(),
    full_name: z.string().optional(),
  }),
  abilities: z.string().array(),
  remember_me: z.boolean(),
})

export type SignInResult = z.infer<typeof signInResultSchema>

export const accessTokenPayloadSchema = z.object({
  user: z.strictObject({
    id: z.string(),
    full_name: z.string().optional(),
  }),
  abilities: z.string().array(),
})

export type AccessTokenPayload = z.infer<typeof accessTokenPayloadSchema>
export type AccessTokenVerificationResult = JWTVerificationResult<AccessTokenPayload>

export const refreshTokenPayloadSchema = z.object({
  user_id: z.string(),
})

export type RefreshTokenPayload = z.infer<typeof refreshTokenPayloadSchema>
export type RefreshTokenVerificationResult = JWTVerificationResult<RefreshTokenPayload>

// --- Revocable sessions -----------------------------------------------------
// Token claims for session-backed tokens. Every token carries `typ` and `dom`,
// and each verifier requires its own literals, so one kind of token is never
// accepted as another. Phase 3 of the revocable-sessions plan replaces the
// schemas above with these.

export const sessionOriginSchema = z.enum(['lti', 'password', 'google', 'github', 'registration'])

// Account ids are `z.guid()`, not `z.uuid()`: the columns are PostgreSQL `uuid`,
// which stores any 8-4-4-4-12 hex value, including ids that predate uuidv7 and
// are not RFC 9562 variants. A malformed id is refused at verification, before
// any session read. Session ids are always uuidv7, minted here.
export const sessionAccessTokenPayloadSchema = z.object({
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

export type SessionAccessTokenPayload = z.infer<typeof sessionAccessTokenPayloadSchema>

export const sessionRefreshTokenPayloadSchema = z.object({
  typ: z.literal('refresh'),
  dom: z.literal('user'),
  sid: z.uuid(),
  gen: z.int().positive(),
  user_id: z.guid(),
  origin: sessionOriginSchema,
})

export type SessionRefreshTokenPayload = z.infer<typeof sessionRefreshTokenPayloadSchema>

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
    payload: sessionAccessTokenPayloadSchema,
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
  user_id: z.uuid().optional(),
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
  user_id: z.uuid().optional(),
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
