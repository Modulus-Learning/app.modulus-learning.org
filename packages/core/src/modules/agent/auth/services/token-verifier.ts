import { type AccessTokenVerificationResult, accessTokenPayloadSchema } from '../types.js'
import type { JWTVerifier } from '@/lib/jwt/services.js'

export class AgentTokenVerifier {
  private jwtVerify: JWTVerifier

  constructor(deps: { jwtVerify: JWTVerifier }) {
    this.jwtVerify = deps.jwtVerify
  }

  async verifyAccessToken(token: string): Promise<AccessTokenVerificationResult> {
    const result = await this.jwtVerify.verify(token, accessTokenPayloadSchema)
    // The shared verifier returns an expired token's claims, for session
    // recovery. Nothing reads an expired agent token's claims, and a caller
    // that tests `payload` rather than `status` must not receive them.
    return result.status === 'expired' ? { status: 'expired' } : result
  }
}
