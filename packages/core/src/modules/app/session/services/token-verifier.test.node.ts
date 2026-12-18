/**
 * Every token verifier accepts its own kind of token and no other. All the
 * tokens here share one signing key, audience and issuer, as they do in
 * production, so only the `typ` and `dom` claims tell them apart.
 */
import assert from 'node:assert/strict'

import type { JWTPayload } from 'jose'
import { v7 as uuidv7 } from 'uuid'
import { beforeAll, describe, it } from 'vitest'

import { AdminTokenVerifier } from '@/modules/admin/session/services/token-verifier.js'
import { AgentTokenVerifier } from '@/modules/agent/auth/services/token-verifier.js'
import { TokenVerifier } from '@/modules/app/session/services/token-verifier.js'
import { createTestJwt, type TestJwt } from '@/test-support/jwt.js'

const userId = uuidv7()
const sid = uuidv7()

const payloads = {
  'learner access': {
    typ: 'access',
    dom: 'user',
    sid,
    origin: 'password',
    user: { id: userId, full_name: 'Learner' },
    abilities: [],
  },
  'learner refresh': { typ: 'refresh', dom: 'user', sid, gen: 1, user_id: userId, origin: 'lti' },
  'admin access': {
    typ: 'access',
    dom: 'admin',
    sid,
    user: { id: userId, given_name: 'A', family_name: 'B', email: 'a@admins.test' },
    abilities: [],
    provider: 'admin_session',
  },
  'admin refresh': { typ: 'refresh', dom: 'admin', sid, gen: 1, admin_user_id: userId },
  agent: {
    typ: 'agent',
    user: { id: userId, full_name: 'Learner' },
    activity_id: uuidv7(),
    scope_id: uuidv7(),
    renew_after: 0,
    sv: 1,
  },
} as const

type Kind = keyof typeof payloads

let jwt: TestJwt
const tokens = {} as Record<Kind, string>

beforeAll(async () => {
  jwt = await createTestJwt()
  for (const [kind, payload] of Object.entries(payloads) as [Kind, JWTPayload][]) {
    tokens[kind] = (await jwt.signer.sign(payload, kind === 'agent' ? 'agent' : 'access')).token
  }
})

const verifiers = () => {
  const deps = { jwtVerify: jwt.verifier }
  const user = new TokenVerifier(deps)
  const admin = new AdminTokenVerifier(deps)
  const agent = new AgentTokenVerifier(deps)
  return {
    'learner access': (token: string) => user.verifyAccessToken(token),
    'learner refresh': (token: string) => user.verifyRefreshToken(token),
    'admin access': (token: string) => admin.verifyAccessToken(token),
    'admin refresh': (token: string) => admin.verifyRefreshToken(token),
    agent: (token: string) => agent.verifyAccessToken(token),
  } satisfies Record<Kind, (token: string) => Promise<{ status: string }>>
}

describe('token verifiers', () => {
  for (const verifierKind of Object.keys(payloads) as Kind[]) {
    describe(`the ${verifierKind} verifier`, () => {
      it(`accepts a ${verifierKind} token`, async () => {
        const result = await verifiers()[verifierKind](tokens[verifierKind])
        assert.equal(result.status, 'valid')
      })

      for (const tokenKind of Object.keys(payloads) as Kind[]) {
        if (tokenKind === verifierKind) continue
        it(`rejects a ${tokenKind} token`, async () => {
          const result = await verifiers()[verifierKind](tokens[tokenKind])
          // A well-signed token of another kind fails the claims schema.
          assert.equal(result.status, 'bad_payload')
        })
      }
    })
  }
})
