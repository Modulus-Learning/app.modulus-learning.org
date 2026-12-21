/**
 * A release script that fails against PostgreSQL. The scripts carry their own
 * `BEGIN`/`COMMIT`, so a statement that fails between them leaves the
 * connection in an aborted transaction, where every later statement fails
 * with 25P02 ("current transaction is aborted"). The search-path reset and the
 * schema-lock release run after the script, so without care the operator
 * would see 25P02 instead of the script's own error.
 *
 * The scripts here touch no table: a division by zero is enough to abort the
 * transaction. Each case has its own connection, destroyed afterwards, and no
 * outer transaction, because the script's `BEGIN` must open a real one.
 */
import assert from 'node:assert/strict'

import type { PoolClient } from 'pg'
import { afterAll, beforeAll, describe, it } from 'vitest'

import { setupTestHarness, type TestHarness } from '@/test-support/pg.js'
import { runScript, withPublicSearchPath, withSchemaLock } from '../ledger.js'

let h: TestHarness

beforeAll(async () => {
  h = await setupTestHarness()
})

afterAll(async () => {
  await h.teardown()
})

const FAILING_SCRIPT = 'BEGIN;\nSELECT 1 / 0;\nCOMMIT;\n'
const DIVISION_BY_ZERO = '22012'

const withConnection = async (fn: (db: PoolClient) => Promise<void>) => {
  const db = await h.pool.connect()
  try {
    await fn(db)
  } finally {
    db.release(true)
  }
}

const searchPath = async (db: PoolClient) =>
  (await db.query<{ search_path: string }>('SHOW search_path')).rows[0]?.search_path

const advisoryLocksHeld = async (db: PoolClient) =>
  (
    await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()"
    )
  ).rows[0]?.n

const hasCode = (code: string) => (error: unknown) => {
  assert.equal((error as { code?: string }).code, code)
  return true
}

describe('a failing release script', () => {
  it('reports its own error, then resets the search path and releases the lock', async () => {
    await withConnection(async (db) => {
      const before = await searchPath(db)

      await assert.rejects(
        withSchemaLock(db, () => withPublicSearchPath(db, () => runScript(db, FAILING_SCRIPT))),
        hasCode(DIVISION_BY_ZERO)
      )

      // The connection is usable again: neither query fails with 25P02.
      assert.equal(await searchPath(db), before)
      assert.equal(await advisoryLocksHeld(db), 0)
    })
  })

  it('reports the original error even when the cleanup itself fails', async () => {
    await withConnection(async (db) => {
      // No rollback: the reset and the unlock both fail with 25P02.
      await assert.rejects(
        withSchemaLock(db, () =>
          withPublicSearchPath(db, async () => {
            await db.query(FAILING_SCRIPT)
          })
        ),
        hasCode(DIVISION_BY_ZERO)
      )
      await db.query('ROLLBACK')
    })
  })
})
