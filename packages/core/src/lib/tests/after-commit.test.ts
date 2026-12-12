/**
 * `afterCommit` against PostgreSQL: work registered inside a transaction runs
 * once the outermost transaction commits, and never for a rollback, including
 * a savepoint that rolls back inside a transaction that commits.
 */
import assert from 'node:assert/strict'

import { afterAll, beforeAll, describe, it } from 'vitest'

import { afterCommit, inTransaction } from '@/lib/db-manager.js'
import { setupTestHarness, type TestHarness } from '@/test-support/pg.js'

let h: TestHarness

beforeAll(async () => {
  h = await setupTestHarness()
})

afterAll(async () => {
  await h.teardown()
})

describe('afterCommit', () => {
  it('runs after the commit, not when registered', async () => {
    const ran: string[] = []

    await h.tx.withTransaction(async () => {
      afterCommit(() => ran.push('first'))
      afterCommit(() => ran.push('second'))
      assert.equal(ran.length, 0, 'nothing runs inside the transaction')
    })

    assert.deepEqual(ran, ['first', 'second'])
  })

  it('runs nothing when the transaction rolls back', async () => {
    const ran: string[] = []

    await assert.rejects(
      h.tx.withTransaction(async () => {
        afterCommit(() => ran.push('rolled back'))
        throw new Error('failed')
      }),
      /failed/
    )

    assert.deepEqual(ran, [])
  })

  it('waits for the outermost commit when registered in a savepoint', async () => {
    const ran: string[] = []

    await h.tx.withTransaction(async () => {
      await h.tx.withTransaction(async () => {
        afterCommit(() => ran.push('inner'))
      })
      assert.equal(ran.length, 0, 'the savepoint released, but the transaction is still open')
      afterCommit(() => ran.push('outer'))
    })

    assert.deepEqual(ran, ['inner', 'outer'])
  })

  it('drops a rolled-back savepoint and keeps the rest of the transaction', async () => {
    const ran: string[] = []

    await h.tx.withTransaction(async () => {
      afterCommit(() => ran.push('before'))
      await h.tx
        .withTransaction(async () => {
          afterCommit(() => ran.push('savepoint'))
          throw new Error('savepoint failed')
        })
        .catch(() => undefined)
      afterCommit(() => ran.push('after'))
    })

    assert.deepEqual(ran, ['before', 'after'])
  })

  it('runs nothing when the outer transaction rolls back after a savepoint', async () => {
    const ran: string[] = []

    await assert.rejects(
      h.tx.withTransaction(async () => {
        await h.tx.withTransaction(async () => {
          afterCommit(() => ran.push('inner'))
        })
        throw new Error('outer failed')
      }),
      /outer failed/
    )

    assert.deepEqual(ran, [])
  })

  it('keeps going past a failing callback, and the commit stands', async () => {
    const ran: string[] = []

    const result = await h.tx.withTransaction(async () => {
      afterCommit(() => {
        throw new Error('side effect failed')
      })
      afterCommit(() => ran.push('next'))
      return 'committed'
    })

    assert.equal(result, 'committed')
    assert.deepEqual(ran, ['next'])
  })

  it('refuses outside a transaction', () => {
    assert.equal(inTransaction(), false)
    assert.throws(() => afterCommit(() => undefined), /inside a transaction/)
  })
})
