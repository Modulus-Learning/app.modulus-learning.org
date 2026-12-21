import assert from 'node:assert/strict'

import { describe, it } from 'vitest'

import { createTestJwt } from '@/test-support/jwt.js'
import { AgentTokenVerifier } from './token-verifier.js'

const PAYLOAD = {
  typ: 'agent',
  user: { id: 'learner-1', full_name: 'Agent Learner' },
  activity_id: 'activity-1',
  scope_id: '0193f5a0-0000-7000-8000-000000000001',
  renew_after: 0,
  sv: 1,
}

describe('AgentTokenVerifier.verifyAccessToken', () => {
  it('returns the payload of a valid token', async () => {
    const { signer, verifier } = await createTestJwt()
    const { token } = await signer.sign(PAYLOAD, 'agent')

    const result = await new AgentTokenVerifier({ jwtVerify: verifier }).verifyAccessToken(token)

    assert.equal(result.status, 'valid')
    assert.deepEqual(result.payload, PAYLOAD)
  })

  it('returns no payload for an expired, correctly signed token', async () => {
    const { signer, verifier } = await createTestJwt()
    const { token } = await signer.sign(PAYLOAD, 'agent', { notAfterMs: Date.now() - 60_000 })

    const result = await new AgentTokenVerifier({ jwtVerify: verifier }).verifyAccessToken(token)

    assert.deepEqual(result, { status: 'expired' })
  })
})
