import { type CryptoKey, importPKCS8, importSPKI, type JWTPayload, jwtVerify, SignJWT } from 'jose'
import { JWTExpired } from 'jose/errors'
import type { z } from 'zod'

import { BaseService, method } from '../base-service.js'
import { ERR_JWT_ENCODE } from './errors.js'
import type { CoreLogger } from '../logger.js'
import type {
  JWTSignerConfig,
  JWTVerificationResult,
  JWTVerifierConfig,
  JWTWithExpiration,
} from './types.js'

export class JWTSigner extends BaseService {
  constructor(
    logger: CoreLogger,
    private config: JWTSignerConfig,
    private privateKey: CryptoKey
  ) {
    super(logger, 'lib', 'jwt')
  }

  static async create(logger: CoreLogger, config: JWTSignerConfig): Promise<JWTSigner> {
    const privateKey = await importPKCS8(config.privateKey, 'RS256')
    return new JWTSigner(logger, config, privateKey)
  }

  /**
   * Sign `payload` with the lifetime configured for `type`. `notAfterMs`, when
   * given, caps the expiry: `exp` is the earlier of now plus the lifetime and
   * `notAfterMs`. Session tokens use it to never outlive their session.
   */
  @method
  async sign(
    payload: JWTPayload,
    type: 'access' | 'refresh' | 'agent',
    opts: { notAfterMs?: number } = {}
  ): Promise<JWTWithExpiration> {
    const lifetimeEnd = Date.now() + this.config.expires[type] * 1000
    const expiration_in_ms =
      opts.notAfterMs === undefined ? lifetimeEnd : Math.min(lifetimeEnd, opts.notAfterMs)

    const token = await new SignJWT(payload)
      .setProtectedHeader({ alg: 'RS256' })
      .setIssuedAt()
      .setExpirationTime(Math.floor(expiration_in_ms / 1000))
      .setAudience(this.config.audience)
      .setIssuer(this.config.issuer)
      .sign(this.privateKey)
      .catch((cause) => {
        throw ERR_JWT_ENCODE({ message: 'failed to encode jwt', cause }).log(this.logger)
      })

    return { token, expiration_in_ms }
  }
}

export class JWTVerifier extends BaseService {
  constructor(
    logger: CoreLogger,
    private config: JWTVerifierConfig,
    private publicKey: CryptoKey
  ) {
    super(logger, 'lib', 'jwt')
  }

  static async create(deps: {
    logger: CoreLogger
    config: JWTVerifierConfig
  }): Promise<JWTVerifier> {
    const publicKey = await importSPKI(deps.config.publicKey, 'RS256')
    return new JWTVerifier(deps.logger, deps.config, publicKey)
  }

  @method
  async verify<TPayload>(
    token: string,
    schema: z.ZodType<TPayload>
  ): Promise<JWTVerificationResult<TPayload>> {
    try {
      const { payload } = await jwtVerify(token, this.publicKey, {
        algorithms: ['RS256'],
        issuer: this.config.issuer,
        audience: this.config.audience,
      })

      const { success, data, error } = schema.safeParse(payload)

      if (!success || payload.exp == null) {
        this.logger.warn(error ? { err: error } : { message: 'missing exp field in jwt' })
        return { status: 'bad_payload' }
      }

      return {
        status: 'valid',
        payload: data,
        expires_at_ms: payload.exp * 1000,
      }
    } catch (error) {
      // TODO: Should any errors here be logged?
      if (error instanceof JWTExpired) {
        // jose checks the signature, `iss` and `aud` before `exp`, so an
        // expired token's payload is authentic. Return it only if it parses,
        // so a caller can read claims (a recovery hint, a session id) from a
        // token whose expiry it is deliberately ignoring.
        const { success, data, error: parseError } = schema.safeParse(error.payload)
        if (!success) {
          this.logger.warn({ err: parseError })
          return { status: 'bad_payload' }
        }
        return { status: 'expired', payload: data }
      }
      return { status: 'invalid', error }
    }
  }
}
