// Lock barriers for concurrency tests. Instead of sleeping and hoping a
// competing transaction has reached its lock, a test holds a row lock on one
// connection and waits until PostgreSQL reports the other connections blocked
// on it. Only then does it release, so the interleaving is the one the test
// names, every run.

import type { Pool, PoolClient } from 'pg'

import { delay } from './async.js'

/**
 * Wait until at least `count` other backends in this database are waiting on
 * a heavyweight lock (`wait_event_type = 'Lock'`), which includes a row lock
 * taken by `SELECT … FOR UPDATE` or an `UPDATE`.
 */
export async function waitForLockWaiters(
  pool: Pool,
  count = 1,
  { timeoutMs = 5000, intervalMs = 10 }: { timeoutMs?: number; intervalMs?: number } = {}
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const { rows } = await pool.query<{ waiting: string }>(
      `SELECT count(*) AS waiting FROM pg_stat_activity
       WHERE datname = current_database()
         AND wait_event_type = 'Lock'
         AND pid <> pg_backend_pid()`
    )
    if (Number(rows[0]?.waiting) >= count) return
    if (Date.now() > deadline) {
      throw new Error(`waitForLockWaiters: ${count} lock waiter(s) not seen within ${timeoutMs}ms`)
    }
    await delay(intervalMs)
  }
}

export type HeldLock = {
  /** The connection holding the lock, inside its open transaction. */
  client: PoolClient
  /** Commit the holding transaction, releasing the lock. */
  commit: () => Promise<void>
  /** Roll the holding transaction back, releasing the lock. */
  rollback: () => Promise<void>
}

/**
 * Open a transaction on a dedicated connection and run `sql` in it -- for
 * example `SELECT 1 FROM users WHERE id = $1 FOR UPDATE` -- leaving the
 * transaction open so the lock is held until `commit` or `rollback`.
 */
export async function holdLock(pool: Pool, sql: string, params: unknown[] = []): Promise<HeldLock> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query(sql, params)
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    client.release()
    throw error
  }
  const finish = async (statement: 'COMMIT' | 'ROLLBACK') => {
    try {
      await client.query(statement)
    } finally {
      client.release()
    }
  }
  return { client, commit: () => finish('COMMIT'), rollback: () => finish('ROLLBACK') }
}
