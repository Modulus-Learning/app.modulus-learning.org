/**
 * `withPublicSearchPath` against PostgreSQL. The baseline and the release
 * scripts create tables without naming a schema. With the default
 * `search_path` of `"$user", public`, a role named `modulus` would put them in
 * the release-script ledger's `modulus` schema. Each case reproduces that by
 * creating a schema named after the connecting role.
 *
 * Every case runs on one connection inside a transaction that is always
 * rolled back. PostgreSQL DDL and `SET` are both transactional, so neither the
 * schema nor the probe tables outlive the case.
 */
import assert from 'node:assert/strict'

import type { PoolClient } from 'pg'
import { afterAll, beforeAll, describe, it } from 'vitest'

import { setupTestHarness, type TestHarness } from '@/test-support/pg.js'
import { withPublicSearchPath } from '../ledger.js'

let h: TestHarness

beforeAll(async () => {
  h = await setupTestHarness()
})

afterAll(async () => {
  await h.teardown()
})

/** Run `fn` with a schema named after the connecting role, then roll back. */
const withRoleNamedSchema = async (fn: (db: PoolClient, role: string) => Promise<void>) => {
  const db = await h.pool.connect()
  try {
    await db.query('BEGIN')
    try {
      const { rows } = await db.query<{ role: string }>('SELECT current_user AS role')
      const role = rows[0]?.role
      assert.ok(role, 'current_user')
      const existing = await db.query('SELECT 1 FROM pg_namespace WHERE nspname = $1', [role])
      if (existing.rowCount === 0) {
        await db.query(`CREATE SCHEMA ${db.escapeIdentifier(role)}`)
      }
      await fn(db, role)
    } finally {
      await db.query('ROLLBACK')
    }
  } finally {
    db.release()
  }
}

const schemaOf = async (db: PoolClient, table: string): Promise<string[]> => {
  const { rows } = await db.query<{ schema: string }>(
    'SELECT table_schema AS schema FROM information_schema.tables WHERE table_name = $1',
    [table]
  )
  return rows.map(({ schema }) => schema)
}

describe('the search path for schema scripts', () => {
  it('without pinning, an unqualified table lands in the schema named after the role', async () => {
    await withRoleNamedSchema(async (db, role) => {
      await db.query('CREATE TABLE search_path_probe_default (id integer)')
      assert.deepEqual(await schemaOf(db, 'search_path_probe_default'), [role])
    })
  })

  it('withPublicSearchPath puts an unqualified table in public', async () => {
    await withRoleNamedSchema(async (db) => {
      await withPublicSearchPath(db, async () => {
        await db.query('CREATE TABLE search_path_probe_pinned (id integer)')
      })
      assert.deepEqual(await schemaOf(db, 'search_path_probe_pinned'), ['public'])
    })
  })

  it('restores the session default afterwards, also when the work fails', async () => {
    await withRoleNamedSchema(async (db) => {
      const before = (await db.query<{ search_path: string }>('SHOW search_path')).rows[0]
      await assert.rejects(
        withPublicSearchPath(db, async () => {
          const inside = (await db.query<{ search_path: string }>('SHOW search_path')).rows[0]
          assert.equal(inside?.search_path, 'public')
          throw new Error('script failed')
        }),
        /script failed/
      )
      const after = (await db.query<{ search_path: string }>('SHOW search_path')).rows[0]
      assert.equal(after?.search_path, before?.search_path)
    })
  })
})
