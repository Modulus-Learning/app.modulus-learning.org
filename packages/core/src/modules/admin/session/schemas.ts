import { z } from 'zod'

import type { JWTVerificationResult } from '@/lib/jwt/types.js'

// --- Session tokens ---------------------------------------------------------
// See the learner schemas in `modules/app/session/schemas.ts` for `typ`, `dom`
// and why account ids are `z.guid()`.

export const accessTokenPayloadSchema = z.object({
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

export type AccessTokenPayload = z.infer<typeof accessTokenPayloadSchema>
export type AccessTokenVerificationResult = JWTVerificationResult<AccessTokenPayload>

export const refreshTokenPayloadSchema = z.object({
  typ: z.literal('refresh'),
  dom: z.literal('admin'),
  sid: z.uuid(),
  gen: z.int().positive(),
  admin_user_id: z.guid(),
})

export type RefreshTokenPayload = z.infer<typeof refreshTokenPayloadSchema>
export type RefreshTokenVerificationResult = JWTVerificationResult<RefreshTokenPayload>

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
    payload: accessTokenPayloadSchema,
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
  // The admin refresh cookie the browser sent, if any. Its session is ended
  // as `replaced` when the new one is issued.
  presentedRefreshToken: z.string().optional(),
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
