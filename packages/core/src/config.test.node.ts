import assert from 'node:assert/strict'

import { describe, it } from 'vitest'

import { configSchema } from '@/config.js'
import { readCoreEnv } from '@/public/env.js'

const KEY = Buffer.from('-----BEGIN KEY-----\nnot-a-real-key\n-----END KEY-----\n').toString(
  'base64'
)

// The variables core requires regardless of deployment mode.
const REQUIRED_ENV: Record<string, string> = {
  SERVER_HOST: 'modulus.test',
  SERVER_BASE_URL: 'https://modulus.test',
  API_JWT_PRIVATE_KEY: KEY,
  API_JWT_PUBLIC_KEY: KEY,
  API_JWT_AUDIENCE: 'https://modulus.test',
  API_JWT_ISSUER: 'https://modulus.test',
  API_JWT_ACCESS_TOKEN_EXPIRES_IN: '600',
  API_JWT_REFRESH_TOKEN_EXPIRES_IN: '2592000',
  POSTGRES_CONNECTION_STRING: 'postgres://modulus:modulus@127.0.0.1:5432/modulus_test',
  LTI_REDIRECT_URI: 'https://modulus.test/routes/lti/launch',
  LTI_JWKS_KEY_ID: 'kid',
  LTI_JWKS_PRIVATE_KEY: KEY,
  LTI_JWKS_PUBLIC_KEY: KEY,
  SYSTEM_EMAIL_FROM_ADDRESS: 'Modulus <noreply@modulus.test>',
  SMTP_HOST: 'localhost',
  SMTP_PORT: '1025',
}

const OAUTH_ENV: Record<string, string> = {
  OAUTH_GOOGLE_CLIENT_ID: 'google-client',
  OAUTH_GOOGLE_CLIENT_SECRET: 'google-secret',
  OAUTH_GOOGLE_AUTH_URL: 'https://accounts.google.test/o/oauth2/auth',
  OAUTH_GOOGLE_ACCESS_TOKEN_URL: 'https://oauth2.google.test/token',
  OAUTH_GOOGLE_RETURN_URL: 'https://modulus.test/routes/oauth/google',
  OAUTH_GITHUB_USER_URL: 'https://api.github.test/user',
}

describe('core config: oauth section', () => {
  const parseWith = (env: Record<string, string>) => configSchema.parse(readCoreEnv(env))

  it('is optional when no oauth variable is set', () => {
    const config = parseWith(REQUIRED_ENV)
    assert.equal(config.oauth, undefined)
  })

  it('is parsed when every oauth variable is set', () => {
    const config = parseWith({ ...REQUIRED_ENV, ...OAUTH_ENV })
    assert.equal(config.oauth?.google.client_id, 'google-client')
    assert.equal(config.oauth?.github.user_url, 'https://api.github.test/user')
  })

  it('is validated in full when only some oauth variables are set', () => {
    assert.throws(
      () => parseWith({ ...REQUIRED_ENV, OAUTH_GOOGLE_CLIENT_ID: 'google-client' }),
      /oauth/
    )
  })
})

describe('core config: sessions section', () => {
  const parseWith = (env: Record<string, string>) => configSchema.parse(readCoreEnv(env))

  it('applies the defaults when no session variable is set', () => {
    const config = parseWith(REQUIRED_ENV)
    assert.deepEqual(config.sessions, {
      userLtiMaxAgeSeconds: 172_800,
      userMaxAgeSeconds: 2_592_000,
      adminMaxAgeSeconds: 604_800,
      userRefreshGraceSeconds: 30,
      retentionSeconds: 604_800,
    })
  })

  it('reads each session variable', () => {
    const config = parseWith({
      ...REQUIRED_ENV,
      USER_LTI_SESSION_MAX_AGE_SECONDS: '3600',
      USER_SESSION_MAX_AGE_SECONDS: '7200',
      ADMIN_SESSION_MAX_AGE_SECONDS: '1800',
      USER_SESSION_REFRESH_GRACE_SECONDS: '10',
      SESSION_RETENTION_SECONDS: '86400',
    })
    assert.deepEqual(config.sessions, {
      userLtiMaxAgeSeconds: 3600,
      userMaxAgeSeconds: 7200,
      adminMaxAgeSeconds: 1800,
      userRefreshGraceSeconds: 10,
      retentionSeconds: 86_400,
    })
  })

  it('accepts a grace of 0, which makes learners strict', () => {
    const config = parseWith({ ...REQUIRED_ENV, USER_SESSION_REFRESH_GRACE_SECONDS: '0' })
    assert.equal(config.sessions.userRefreshGraceSeconds, 0)
  })

  it('rejects a negative or fractional grace', () => {
    for (const value of ['-1', '1.5']) {
      assert.throws(
        () => parseWith({ ...REQUIRED_ENV, USER_SESSION_REFRESH_GRACE_SECONDS: value }),
        /userRefreshGraceSeconds/,
        value
      )
    }
  })

  it('rejects a lifetime or retention that is not a positive integer', () => {
    for (const name of [
      'USER_LTI_SESSION_MAX_AGE_SECONDS',
      'USER_SESSION_MAX_AGE_SECONDS',
      'ADMIN_SESSION_MAX_AGE_SECONDS',
      'SESSION_RETENTION_SECONDS',
    ]) {
      for (const value of ['0', '-60', '1.5']) {
        assert.throws(() => parseWith({ ...REQUIRED_ENV, [name]: value }), `${name}=${value}`)
      }
    }
  })
})
