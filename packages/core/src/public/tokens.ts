import type { Logger as PinoLogger } from 'pino'
import pino from 'pino'
import { z } from 'zod'

import { JWTVerifier } from '@/lib/jwt/services.js'
import { createCoreLogger } from '@/lib/logger.js'
import { AsyncRegistry, Registry } from '@/lib/registry.js'
import { AgentTokenVerifier } from '@/modules/agent/auth/services/token-verifier.js'

export const jwtVerifierConfigSchema = z.object({
  publicKey: z.string().transform((val) => Buffer.from(val, 'base64').toString('utf-8')),
  audience: z.string(),
  issuer: z.string(),
})

export type JWTVerifierConfig = z.infer<typeof jwtVerifierConfigSchema>

/**
 * The standalone verifier for agent bearer tokens: signature and claims only,
 * with no database. Learner and admin sessions are not verified here: whether
 * a session can still be used is a database question, answered by
 * `core.{app,admin}.session.checkAccess` (revocable-sessions spec, Finding 18).
 */
const createTokenVerifierRegistry = () =>
  new AsyncRegistry()
    .addFactory('logger', createCoreLogger)
    .addAsyncClass('jwtVerify', JWTVerifier)
    .addNested('verifiers', new Registry().addClass('agent', AgentTokenVerifier))

export const initTokenVerifiers = async ({
  pinoLogger = pino({ level: 'info' }),
  config,
}: {
  pinoLogger?: PinoLogger
  config: JWTVerifierConfig
}) => {
  const services = await createTokenVerifierRegistry().compose({ pinoLogger, config })
  return services.verifiers
}

export type TokenVerifiers = Awaited<ReturnType<typeof initTokenVerifiers>>
