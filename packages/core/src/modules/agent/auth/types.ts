import { z } from 'zod'

import type { JWTVerificationResult } from '@/lib/jwt/types.js'
import type { ActivityRecord, UserRecord } from './repository/index.js'

/** What an agent token is issued for. `sv` is the session version it carries. */
export type SignInResult = {
  user: UserRecord
  activity: ActivityRecord
  scope_id: string
  sv: number
}

// `typ: 'agent'` keeps an agent token from being accepted as a learner or
// admin token, and theirs from being accepted here. `sv` is the account
// session version the token was issued under: a token without it is refused,
// so every token issued before revocable sessions fails at verification.
export const accessTokenPayloadSchema = z.object({
  typ: z.literal('agent'),
  user: z.strictObject({
    id: z.string(),
    full_name: z.string().optional(),
  }),
  activity_id: z.string(),
  scope_id: z.uuid(),
  renew_after: z.number(),
  sv: z.int().positive(),
})

export type AccessTokenPayload = z.infer<typeof accessTokenPayloadSchema>
/**
 * The agent verifier's result, part of the public `tokens` entry point. Unlike
 * the session verifiers', an expired agent token carries no payload: `payload`
 * is present only when `status` is `valid`.
 */
export type AccessTokenVerificationResult =
  | Exclude<JWTVerificationResult<AccessTokenPayload>, { status: 'expired' }>
  | { status: 'expired'; expires_at_ms?: undefined; payload?: undefined; error?: undefined }

// export const tokenWithExpirationSchema = z.object({
//   token: z.string(),
//   expiration_in_ms: z.number(),
// })

// export type TokenWithExpiration = z.infer<typeof tokenWithExpirationSchema>
