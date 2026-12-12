import { exportPKCS8, exportSPKI, generateKeyPair } from 'jose'
import { pino } from 'pino'

import { JWTSigner, JWTVerifier } from '@/lib/jwt/services.js'
import { createCoreLogger } from '@/lib/logger.js'
import type { JWTSignerConfig } from '@/lib/jwt/types.js'

export type TestJwt = {
  config: JWTSignerConfig
  signer: JWTSigner
  verifier: JWTVerifier
}

let keys: Promise<{ privateKey: string; publicKey: string }> | undefined

/** One RSA key pair per test process: generating it is slow. */
const testKeys = () => {
  keys ??= generateKeyPair('RS256', { extractable: true }).then(
    async ({ privateKey, publicKey }) => ({
      privateKey: await exportPKCS8(privateKey),
      publicKey: await exportSPKI(publicKey),
    })
  )
  return keys
}

/** A signer and a verifier sharing a fresh test key, issuer and audience. */
export const createTestJwt = async (
  overrides: Partial<Pick<JWTSignerConfig, 'audience' | 'issuer' | 'expires'>> = {}
): Promise<TestJwt> => {
  const { privateKey, publicKey } = await testKeys()
  const config: JWTSignerConfig = {
    privateKey,
    audience: overrides.audience ?? 'https://modulus.test',
    issuer: overrides.issuer ?? 'https://modulus.test',
    expires: overrides.expires ?? { access: 600, refresh: 2_592_000, agent: 2_592_000 },
  }
  const logger = createCoreLogger({ pinoLogger: pino({ level: 'silent' }) })
  return {
    config,
    signer: await JWTSigner.create(logger, config),
    verifier: await JWTVerifier.create({
      logger,
      config: { publicKey, audience: config.audience, issuer: config.issuer },
    }),
  }
}
