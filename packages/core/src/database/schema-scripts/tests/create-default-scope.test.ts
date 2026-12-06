/**
 * The default scope against PostgreSQL: the create-default-scope release
 * script repairs a database initialised without the row, and the production
 * bootstrap creates it for a new one. Both are safe to re-run and leave an
 * existing row alone.
 */
import assert from 'node:assert/strict'

import { drizzle } from 'drizzle-orm/node-postgres'
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest'

import { bootstrapReferenceData } from '@/database/bootstrap/index.js'
import * as schema from '@/database/schema/index.js'
import { setupTestHarness, type TestHarness } from '@/test-support/pg.js'
import { readReleaseScripts } from '../files.js'

const SCRIPT = '2026-12-06-001-create-default-scope.sql'

let h: TestHarness

beforeAll(async () => {
  h = await setupTestHarness()
})

afterAll(async () => {
  await h.teardown()
})

// truncateAll restores the default scope; these tests start without it, as a
// database built by `modulus db init` from the baseline does.
beforeEach(async () => {
  await h.truncateAll()
  await h.pool.query('DELETE FROM scopes')
})

const script = (): string => {
  const found = readReleaseScripts().find(({ name }) => name === SCRIPT)
  assert.ok(found, `${SCRIPT} is not a release script`)
  return found.sql
}

const defaultScopes = async (): Promise<{ created_at: Date }[]> => {
  const { rows } = await h.pool.query<{ created_at: Date }>(
    'SELECT created_at FROM scopes WHERE id = $1',
    [schema.DEFAULT_SCOPE_ID]
  )
  return rows
}

describe('create-default-scope release script', () => {
  it('inserts the default scope exactly once, across two runs', async () => {
    await h.pool.query(script())
    const [first] = await defaultScopes()
    assert.ok(first)

    await h.pool.query(script())

    const rows = await defaultScopes()
    assert.equal(rows.length, 1)
    assert.deepEqual(rows[0]?.created_at, first.created_at)
  })
})

describe('production bootstrap', () => {
  it('creates the default scope once and reports whether it did', async () => {
    const db = drizzle(h.pool, { schema })

    assert.equal((await bootstrapReferenceData(db)).defaultScope, true)
    assert.equal((await defaultScopes()).length, 1)

    assert.equal((await bootstrapReferenceData(db)).defaultScope, false)
    assert.equal((await defaultScopes()).length, 1)
  })
})
