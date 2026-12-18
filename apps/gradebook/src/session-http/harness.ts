import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'

import { importPKCS8, SignJWT } from 'jose'
import { inject } from 'vitest'

/**
 * Shared helpers for the session HTTP suite (`pnpm test:session`). The suite
 * drives the BUILT Start server (`.output`) over HTTP with synthetic identities
 * only: the fixture environment's throwaway keys, seeded rows in the
 * disposable `*_test` database, and an in-process mock LTI platform. See
 * `global-setup.ts`.
 */

export const GRADEBOOK = resolve(import.meta.dirname, '../..')
export const OUTPUT_SERVER = join(GRADEBOOK, '.output/server')

export const LEARNER = {
  id: '01900000-0000-7000-8000-00000000a001',
  email: 'learner@session.test',
  fullName: 'Synthetic Learner',
  password: 'Synthetic-Learner-1',
}
export const ADMIN = {
  id: '01900000-0000-7000-8000-00000000a002',
  email: 'admin@session.test',
  givenName: 'Synthetic',
  familyName: 'Admin',
  password: 'Synthetic-Admin-1',
}
export const PLATFORM = {
  id: '01900000-0000-7000-8000-00000000a003',
  issuer: 'https://platform.session.test',
  clientId: 'session-client',
  deploymentId: 'session-deployment',
  kid: 'session-key',
}

export const baseUrl = () => inject('sessionBaseUrl')

/** GET/POST against the server under test, never following redirects. */
export const request = (path: string, init: RequestInit = {}) =>
  fetch(`${baseUrl()}${path}`, { redirect: 'manual', ...init })

/** Every `Set-Cookie` header, raw and unmerged. */
export const rawSetCookies = (response: Response) => response.headers.getSetCookie()

/** One cookie's raw header, by name. */
export const setCookieNamed = (response: Response, name: string) =>
  rawSetCookies(response).find((header) => header.startsWith(`${name}=`))

/** The attributes of a raw `Set-Cookie` header, lower-cased, value excluded. */
export const cookieAttributes = (header: string) =>
  header
    .split(';')
    .slice(1)
    .map((part) => part.trim().toLowerCase())

export const cookieValue = (header: string) => header.slice(header.indexOf('=') + 1).split(';')[0]

// What core's role tables grant a learner/instructor and a full admin.
export const LEARNER_ABILITIES = [
  'access_dashboard',
  'account:read_own',
  'account:edit_own',
  'activity_codes:list_own',
  'activity_codes:read_own',
  'activity_codes:create_own',
  'activity_codes:update_own',
  'activity_codes:delete_own',
]
export const ADMIN_ABILITIES = [
  'access_admin',
  'account:read_own',
  'account:edit_own',
  'reports:read',
  'users:list',
  'users:read',
  'users:create',
  'users:edit',
  'users:delete',
  'roles:list',
  'roles:read',
  'roles:create',
  'roles:edit',
  'roles:delete',
]

const fixtureKey = () =>
  importPKCS8(Buffer.from(inject('jwtPrivateKey'), 'base64').toString(), 'RS256')

/** A session access token signed with the fixture key, as core would mint one. */
export const accessToken = async (
  payload: Record<string, unknown>,
  expiresIn: string | number = '5m'
) =>
  new SignJWT(payload)
    .setProtectedHeader({ alg: 'RS256' })
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .setAudience(inject('jwtAudience'))
    .setIssuer(inject('jwtIssuer'))
    .sign(await fixtureKey())

// The forged tokens carry the session claims (`typ`, `dom`, `sid` and, for
// learners, `origin`) and are backed by a live session row inserted for them,
// so they pass core's access check as a real sign-in's tokens would. The row
// copies the account's current session version.
const insertSession = (domain: 'user' | 'admin', origin: string) =>
  withDatabase(async (db) => {
    const [table, account, accounts, accountId] =
      domain === 'user'
        ? ['user_sessions', 'user_id', 'users', LEARNER.id]
        : ['admin_sessions', 'admin_user_id', 'admin_users', ADMIN.id]
    const sid = randomUUID()
    const { rows } = await db.query(
      `INSERT INTO ${table} (id, ${account}, origin, remember_me, session_version, expires_at, refresh_expires_at)
       SELECT $1, id, $2, false, session_version, now() + interval '1 day', now() + interval '1 day'
       FROM ${accounts} WHERE id = $3
       RETURNING id`,
      [sid, origin, accountId]
    )
    if (rows.length !== 1) throw new Error(`insertSession: no ${domain} account ${accountId}`)
    return sid
  })

/** A learner access token and the live session row behind it. */
export const learnerSession = async (expiresIn?: string | number) => {
  const sid = await insertSession('user', 'password')
  const token = await accessToken(
    {
      typ: 'access',
      dom: 'user',
      sid,
      origin: 'password',
      user: { id: LEARNER.id, full_name: LEARNER.fullName },
      abilities: LEARNER_ABILITIES,
    },
    expiresIn
  )
  return { token, sid }
}

/** An admin access token and the live session row behind it. */
export const adminSession = async (expiresIn?: string | number) => {
  const sid = await insertSession('admin', 'password')
  const token = await accessToken(
    {
      typ: 'access',
      dom: 'admin',
      sid,
      user: {
        id: ADMIN.id,
        given_name: ADMIN.givenName,
        family_name: ADMIN.familyName,
        email: ADMIN.email,
      },
      abilities: ADMIN_ABILITIES,
      provider: 'admin_session',
    },
    expiresIn
  )
  return { token, sid }
}

/**
 * An admin session over a live row and the expected principal that names it.
 * Admin principals are compared by session (revocable-sessions spec:
 * Principals and Cross-Tab Notices), so a page's principal carries its `sid`.
 */
export const adminWithPrincipal = async (expiresIn?: string | number) => {
  const { token, sid } = await adminSession(expiresIn)
  return { token, sid, principal: { domain: 'admin', userId: ADMIN.id, sessionId: sid } }
}

export const learnerToken = async (expiresIn?: string | number) =>
  (await learnerSession(expiresIn)).token

export const adminToken = async (expiresIn?: string | number) =>
  (await adminSession(expiresIn)).token

/**
 * Ends a session row as sign-out does (either domain), directly in the
 * database: for cases about what an ended session's cookies do afterwards.
 * Sign-out itself is covered through `signOutUserFn` in `revocation.session.ts`.
 */
export const endSessionRow = (sid: string) =>
  withDatabase(async (db) => {
    for (const table of ['user_sessions', 'admin_sessions']) {
      await db.query(
        `UPDATE ${table} SET ended_at = now(), end_reason = 'sign_out' WHERE id = $1 AND ended_at IS NULL`,
        [sid]
      )
    }
  })

/** Advances an account's session version, ending every session it has. */
export const bumpSessionVersion = (accountId: string) =>
  withDatabase(async (db) => {
    for (const table of ['users', 'admin_users']) {
      await db.query(`UPDATE ${table} SET session_version = session_version + 1 WHERE id = $1`, [
        accountId,
      ])
    }
  })

/**
 * A learner refresh token signed with the fixture key, as core would mint one
 * for session `sid` at generation `gen`. `exp` is an absolute epoch second.
 */
export const refreshToken = (claims: { sid: string; gen: number; origin: string; exp: number }) =>
  accessToken(
    {
      typ: 'refresh',
      dom: 'user',
      sid: claims.sid,
      gen: claims.gen,
      user_id: LEARNER.id,
      origin: claims.origin,
    },
    claims.exp
  )

/**
 * A learner session row of `origin` whose access and refresh lifetimes have
 * both passed, with the refresh token core would have issued for it. Only the
 * refresh cookie remains in a browser by then.
 */
export const expiredLearnerSession = async (origin: string) => {
  const sid = randomUUID()
  await withDatabase((db) =>
    db.query(
      `INSERT INTO user_sessions (id, user_id, origin, remember_me, session_version, expires_at, refresh_expires_at)
       SELECT $1, id, $2, false, session_version, now() - interval '2 minutes', now() - interval '1 minute'
       FROM users WHERE id = $3`,
      [sid, origin, LEARNER.id]
    )
  )
  return { sid, refresh: await refreshToken({ sid, gen: 1, origin, exp: expiredAt() }) }
}

/** The `sid` claim of an access token (unverified: tests read their own tokens). */
export const sidOf = (token: string): string =>
  JSON.parse(Buffer.from(token.split('.')[1] as string, 'base64url').toString()).sid

/**
 * A server function's opaque id, read from the built server bundle by the
 * variable Start generates for it (`<name>_createServerFn_handler`). Throws if
 * the name is missing or ambiguous, so a renamed function fails loudly. Two
 * modules can share a name (the learner and admin `changePasswordFn`): `gate`
 * keeps only the bundle file whose function starts with that middleware.
 */
export const serverFnId = (name: string, gate?: string): string => {
  const pattern = new RegExp(
    `var ${name}_createServerFn_handler = createServerRpc\\(\\{\\s*id: "([0-9a-f]+)"`,
    'g'
  )
  const ids = new Set<string>()
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.name.endsWith('.mjs')) {
        const source = readFileSync(path, 'utf8')
        if (gate != null && !source.includes(`.middleware([${gate}`)) continue
        for (const match of source.matchAll(pattern)) ids.add(match[1] as string)
      }
    }
  }
  walk(OUTPUT_SERVER)
  if (ids.size !== 1) throw new Error(`server function ${name}: ${ids.size} ids in the build`)
  return [...ids][0] as string
}

// Start's client serialises `{ data, context }` with seroval; so do we.
const require = createRequire(join(GRADEBOOK, 'package.json'))
const seroval = createRequire(require.resolve('@tanstack/react-start/package.json'))('seroval') as {
  toJSONAsync: (value: unknown) => Promise<unknown>
}

const serialise = async (payload: Record<string, unknown>) =>
  JSON.stringify(await seroval.toJSONAsync(payload))

const serverFnHeaders = (cookie?: string) => {
  const headers = new Headers({ 'x-tsr-serverFn': 'true', 'sec-fetch-site': 'same-origin' })
  if (cookie) headers.set('cookie', cookie)
  return headers
}

/** Calls a GET server function the way the Start client does. */
export const callGetFn = async (
  name: string,
  payload: { data?: unknown; context?: Record<string, unknown> },
  cookie?: string
) => {
  const query = new URLSearchParams({ payload: await serialise(payload) })
  return request(`/_serverFn/${serverFnId(name)}?${query}`, { headers: serverFnHeaders(cookie) })
}

/** Calls a POST server function with a JSON payload. */
export const callPostFn = async (
  name: string,
  payload: { data?: unknown; context?: Record<string, unknown> },
  cookie?: string
) => {
  const headers = serverFnHeaders(cookie)
  headers.set('content-type', 'application/json')
  return request(`/_serverFn/${serverFnId(name)}`, {
    method: 'POST',
    headers,
    body: await serialise(payload),
  })
}

/** Calls a POST server function with a FormData payload (context as a form field). */
export const callFormFn = async (
  name: string,
  form: FormData,
  context: Record<string, unknown> | undefined,
  cookie?: string,
  gate?: string
) => {
  if (context) form.set('__TSS_CONTEXT', await serialise(context))
  return request(`/_serverFn/${serverFnId(name, gate)}`, {
    method: 'POST',
    headers: serverFnHeaders(cookie),
    body: form,
  })
}

export const BOUNDARY_HEADER = 'x-modulus-auth-boundary'

/** A real password sign-in for the seeded learner; returns the issued pair. */
export const signInLearner = async () => {
  const form = new FormData()
  form.set('email', LEARNER.email)
  form.set('password', LEARNER.password)
  form.set('callback_url', '')
  const response = await callFormFn('signInUserFn', form, undefined)
  const session = setCookieNamed(response, 'user_session')
  const refresh = setCookieNamed(response, 'user_refresh')
  if (session == null || refresh == null) throw new Error('signInLearner: no cookie pair')
  return { response, session: cookieValue(session), refresh: cookieValue(refresh) }
}

type Queryable = { query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }> }

/**
 * Runs `work` with a client on the disposable test database the server under
 * test uses, through core's own `pg`.
 */
export const withDatabase = async <T>(work: (db: Queryable) => Promise<T>): Promise<T> => {
  const { Client } = createRequire(join(GRADEBOOK, '../../packages/core/package.json'))('pg') as {
    Client: new (options: {
      connectionString: string
    }) => Queryable & { connect(): Promise<void>; end(): Promise<void> }
  }
  const db = new Client({ connectionString: inject('databaseUrl') })
  await db.connect()
  try {
    return await work(db)
  } finally {
    await db.end()
  }
}

/** An access-token `exp` one minute in the past. */
export const expiredAt = () => Math.floor(Date.now() / 1000) - 60
