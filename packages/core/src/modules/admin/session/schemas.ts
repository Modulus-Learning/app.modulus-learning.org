import { z } from 'zod'

import type { JWTVerificationResult } from '@/lib/jwt/types.js'

export const signInResultSchema = z.strictObject({
  user: z.strictObject({
    id: z.string(),
    given_name: z.string().nullable(),
    family_name: z.string().nullable(),
    email: z.string().nullable(),
  }),
  abilities: z.string().array(),
  provider: z.literal('admin_session'),
  remember_me: z.boolean(),
})

export type SignInResult = z.infer<typeof signInResultSchema>

export const accessTokenPayloadSchema = z.object({
  user: z.strictObject({
    id: z.string(),
    given_name: z.string().nullable(),
    family_name: z.string().nullable(),
    email: z.string().nullable(),
  }),
  abilities: z.string().array(),
  provider: z.literal('admin_session'),
})

export type AccessTokenPayload = z.infer<typeof accessTokenPayloadSchema>
export type AccessTokenVerificationResult = JWTVerificationResult<AccessTokenPayload>

export const refreshTokenPayloadSchema = z.object({
  admin_user_id: z.string(),
})

export type RefreshTokenPayload = z.infer<typeof refreshTokenPayloadSchema>
export type RefreshTokenVerificationResult = JWTVerificationResult<RefreshTokenPayload>

// --- Revocable sessions -----------------------------------------------------
// Token claims for session-backed admin tokens. See the learner schemas in
// `modules/app/session/schemas.ts`. Phase 3 of the revocable-sessions plan
// replaces the schemas above with these. Account ids are `z.guid()` for the
// reason given there.

export const sessionAccessTokenPayloadSchema = z.object({
  typ: z.literal('access'),
  dom: z.literal('admin'),
  sid: z.uuid(),
  user: z.strictObject({
    id: z.guid(),
    given_name: z.string().nullable(),
    family_name: z.string().nullable(),
    email: z.string().nullable(),
  }),
  abilities: z.string().array(),
  provider: z.literal('admin_session'),
})

export type SessionAccessTokenPayload = z.infer<typeof sessionAccessTokenPayloadSchema>

export const sessionRefreshTokenPayloadSchema = z.object({
  typ: z.literal('refresh'),
  dom: z.literal('admin'),
  sid: z.uuid(),
  gen: z.int().positive(),
  admin_user_id: z.guid(),
})

export type SessionRefreshTokenPayload = z.infer<typeof sessionRefreshTokenPayloadSchema>

/**
 * The public details of an admin refresh refusal. Admin sessions have no
 * origin to report, so only `cause: 'replay'` can appear.
 */
export const sessionRefusalDetailsSchema = z.strictObject({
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
  z.strictObject({ status: z.literal('ended') }),
  z.strictObject({ status: z.literal('expired') }),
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

export const adminTokensSchema = z.object({
  access: tokenWithExpirationSchema,
  refresh: tokenWithExpirationSchema,
  remember_me: z.boolean(),
})

export type AdminTokens = z.infer<typeof adminTokensSchema>

export const passwordCredentialsSchema = z.strictObject({
  email: z.email(),
  password: z.string().min(1, 'password cannot be empty'),
  remember_me: z.boolean().optional().default(false),
  ip_address: z.union([z.ipv4(), z.ipv6()]).optional(),
})

export type PasswordCredentials = z.infer<typeof passwordCredentialsSchema>

export const tokenRefreshRequestSchema = z.strictObject({
  adminRefreshToken: z.string(),
})

export type TokenRefreshRequest = z.infer<typeof tokenRefreshRequestSchema>

export const tokenRefreshResponseSchema = z.strictObject({
  tokens: adminTokensSchema,
  session: accessTokenPayloadSchema,
})

export type TokenRefreshResponse = z.infer<typeof tokenRefreshResponseSchema>
