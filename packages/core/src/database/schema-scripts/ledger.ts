import pg from 'pg'

import type { ScriptRecord } from './compare.js'

/**
 * The ledger of applied release scripts, in its own `modulus` schema so that
 * Drizzle tooling, which manages `public`, never proposes to drop it.
 */

const LEDGER = 'modulus.schema_scripts'

// Arbitrary constant key: one schema operation at a time per database.
const LOCK_KEY = 4_771_022_101

export type Client = pg.Client

export const openClient = async (connectionString: string): Promise<Client> => {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 10_000 })
  await client.connect()
  return client
}

/**
 * Run `work`, then `cleanup` whatever happened. When `work` failed, its error
 * is the one thrown, even if `cleanup` fails too: a cleanup that fails because
 * the connection is in an aborted transaction (25P02) must not hide the error
 * that explains what went wrong. A cleanup failure after a successful `work`
 * is thrown.
 */
const withCleanup = async <T>(work: () => Promise<T>, cleanup: () => Promise<unknown>) => {
  let result: T
  try {
    result = await work()
  } catch (error) {
    await cleanup().catch(() => {})
    throw error
  }
  await cleanup()
  return result
}

/**
 * Run one schema script. The scripts carry their own `BEGIN`/`COMMIT`, so a
 * statement that fails between them leaves the connection in an aborted
 * transaction, where every later statement fails with 25P02. Rolling back
 * returns the connection to a usable state, so the search path can be reset
 * and the schema lock released, and the script's own error is what the
 * operator sees. Outside a transaction `ROLLBACK` only warns.
 */
export const runScript = async (client: pg.ClientBase, sql: string): Promise<void> => {
  try {
    await client.query(sql)
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  }
}

/**
 * Run `work` with the session's `search_path` pinned to `public`, then restore
 * the session default.
 *
 * The baseline and the release scripts, like Drizzle's own SQL, create tables
 * without naming a schema, so PostgreSQL puts them in the first schema on the
 * `search_path` that exists. The default path is `"$user", public`. When the
 * connecting role is named `modulus`, `"$user"` resolves to the ledger's own
 * schema, and every new table would land beside the ledger instead of in
 * `public`. `SET` is session-level so that it outlives the scripts' own
 * `BEGIN`/`COMMIT`.
 */
export const withPublicSearchPath = async <T>(
  client: pg.ClientBase,
  work: () => Promise<T>
): Promise<T> => {
  await client.query('SET search_path TO public')
  return withCleanup(work, () => client.query('RESET search_path'))
}

export const withSchemaLock = async <T>(
  client: pg.ClientBase,
  work: () => Promise<T>
): Promise<T> => {
  await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY])
  return withCleanup(work, () => client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]))
}

/** Applied scripts, or null when the ledger does not exist. */
export const readLedger = async (client: Client): Promise<ScriptRecord[] | null> => {
  const exists = await client.query<{ ok: boolean }>(
    `SELECT to_regclass('${LEDGER}') IS NOT NULL AS ok`
  )
  if (!exists.rows[0]?.ok) return null
  const result = await client.query<ScriptRecord>(
    `SELECT name, checksum FROM ${LEDGER} ORDER BY name`
  )
  return result.rows
}

/** True when core's tables exist, whether or not a ledger does. */
export const hasModulusTables = async (client: Client): Promise<boolean> => {
  const result = await client.query<{ ok: boolean }>(
    `SELECT to_regclass('public.users') IS NOT NULL AS ok`
  )
  return result.rows[0]?.ok ?? false
}

export const createLedger = async (client: Client): Promise<void> => {
  await client.query('CREATE SCHEMA IF NOT EXISTS modulus')
  await client.query(`CREATE TABLE IF NOT EXISTS ${LEDGER} (
    name text PRIMARY KEY,
    checksum text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`)
}

export const recordScripts = async (
  client: Client,
  scripts: readonly ScriptRecord[]
): Promise<void> => {
  for (const { name, checksum } of scripts) {
    await client.query(`INSERT INTO ${LEDGER} (name, checksum) VALUES ($1, $2)`, [name, checksum])
  }
}
