import assert from 'node:assert/strict'

import { decodeJwt } from 'jose'
import { describe, it } from 'vitest'
import { z } from 'zod'

import { createTestJwt } from '@/test-support/jwt.js'

const schema = z.object({ sid: z.string() })

describe('JWTSigner.sign', () => {
  it('uses the configured lifetime when no cap is given', async () => {
    const { signer } = await createTestJwt()
    const before = Date.now()

    const { token, expiration_in_ms } = await signer.sign({ sid: 's' }, 'access')

    assert.ok(expiration_in_ms >= before + 600_000)
    assert.ok(expiration_in_ms <= Date.now() + 600_000)
    assert.equal(decodeJwt(token).exp, Math.floor(expiration_in_ms / 1000))
  })

  it('caps the expiry at notAfterMs when that is earlier', async () => {
    const { signer } = await createTestJwt()
    const notAfterMs = Date.now() + 60_000

    const { token, expiration_in_ms } = await signer.sign({ sid: 's' }, 'refresh', { notAfterMs })

    assert.equal(expiration_in_ms, notAfterMs)
    assert.equal(decodeJwt(token).exp, Math.floor(notAfterMs / 1000))
  })

  it('keeps the lifetime when notAfterMs is later', async () => {
    const { signer } = await createTestJwt()
    const notAfterMs = Date.now() + 3_600_000

    const { expiration_in_ms } = await signer.sign({ sid: 's' }, 'access', { notAfterMs })

    assert.ok(expiration_in_ms < notAfterMs)
    assert.ok(expiration_in_ms <= Date.now() + 600_000)
  })
})

describe('JWTVerifier.verify', () => {
  it('returns the parsed payload of a valid token', async () => {
    const { signer, verifier } = await createTestJwt()
    const { token } = await signer.sign({ sid: 'live' }, 'access')

    const result = await verifier.verify(token, schema)

    assert.equal(result.status, 'valid')
    assert.deepEqual(result.payload, { sid: 'live' })
  })

  it('returns the parsed payload of an expired token', async () => {
    const { signer, verifier } = await createTestJwt()
    const { token } = await signer.sign({ sid: 'old' }, 'refresh', {
      notAfterMs: Date.now() - 60_000,
    })

    const result = await verifier.verify(token, schema)

    assert.equal(result.status, 'expired')
    assert.deepEqual(result.payload, { sid: 'old' })
  })

  it('reports an expired token whose payload does not parse as bad_payload', async () => {
    const { signer, verifier } = await createTestJwt()
    const { token } = await signer.sign({ other: 1 }, 'refresh', {
      notAfterMs: Date.now() - 60_000,
    })

    const result = await verifier.verify(token, schema)

    assert.equal(result.status, 'bad_payload')
    assert.equal(result.payload, undefined)
  })

  it('reports an expired token with the wrong audience as invalid, not expired', async () => {
    const { verifier } = await createTestJwt()
    const { signer: otherAudience } = await createTestJwt({ audience: 'https://elsewhere.test' })
    const { token } = await otherAudience.sign({ sid: 'old' }, 'refresh', {
      notAfterMs: Date.now() - 60_000,
    })

    const result = await verifier.verify(token, schema)

    assert.equal(result.status, 'invalid')
  })

  it('reports an expired token with the wrong issuer as invalid, not expired', async () => {
    const { verifier } = await createTestJwt()
    const { signer: otherIssuer } = await createTestJwt({ issuer: 'https://elsewhere.test' })
    const { token } = await otherIssuer.sign({ sid: 'old' }, 'refresh', {
      notAfterMs: Date.now() - 60_000,
    })

    const result = await verifier.verify(token, schema)

    assert.equal(result.status, 'invalid')
  })

  it('reports a tampered expired token as invalid', async () => {
    const { signer, verifier } = await createTestJwt()
    const { token } = await signer.sign({ sid: 'old' }, 'refresh', {
      notAfterMs: Date.now() - 60_000,
    })
    const [header, , signature] = token.split('.')
    const forged = Buffer.from(JSON.stringify({ sid: 'forged', exp: 1 })).toString('base64url')

    const result = await verifier.verify(`${header}.${forged}.${signature}`, schema)

    assert.equal(result.status, 'invalid')
  })
})
