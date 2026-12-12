import { AsyncLocalStorage } from 'node:async_hooks'

import type { DB } from '@/database/index.js'

/**
 * The transaction a call runs in, and the work to do once it commits. A
 * nested `withTransaction` (a savepoint) gets its own list, which it hands to
 * its parent only if it succeeds; the outermost transaction runs the list
 * after its commit.
 */
type TransactionScope = { tx: DB; afterCommit: Array<() => void> }

const transactionALS = new AsyncLocalStorage<TransactionScope>()

/**
 * True while running inside `TXManager.withTransaction`. Code that must join
 * its caller's transaction, rather than open its own, asserts this.
 */
export const inTransaction = (): boolean => transactionALS.getStore() !== undefined

/**
 * Run `fn` once the current transaction commits, and never if it rolls back:
 * for side effects such as logging an event, which must not report a change
 * that didn't happen. Throws outside a transaction. A failure in `fn` is
 * swallowed, since the transaction has already committed.
 */
export const afterCommit = (fn: () => void): void => {
  const scope = transactionALS.getStore()
  if (scope === undefined) {
    throw new Error('afterCommit must run inside a transaction')
  }
  scope.afterCommit.push(fn)
}

const runAfterCommit = (callbacks: Array<() => void>): void => {
  for (const fn of callbacks) {
    try {
      fn()
    } catch {
      // The transaction has committed; a failed side effect can't undo it.
    }
  }
}

export interface DBManager {
  get(): DB
}

export class DBManagerImpl {
  private dbPool: DB

  constructor(deps: { dbPool: DB }) {
    this.dbPool = deps.dbPool
  }

  get(): DB {
    return transactionALS.getStore()?.tx ?? this.dbPool
  }
}

export interface TXManager {
  withTransaction<T>(fn: () => Promise<T>): Promise<T>
}

export class TXManagerImpl {
  private db: DBManager

  constructor(deps: { db: DBManager }) {
    this.db = deps.db
  }

  // TODO: This blindly allows nested transactions. If that's problematic, we
  // should update this check if als.getStore() is null, and otherwise throw
  // an error.
  async withTransaction<T>(fn: () => Promise<T>): Promise<T> {
    const parent = transactionALS.getStore()
    const afterCommit: Array<() => void> = []
    const result = await this.db
      .get()
      .transaction((tx) => transactionALS.run({ tx, afterCommit }, fn))
    // A savepoint's work waits for the outermost commit.
    if (parent !== undefined) parent.afterCommit.push(...afterCommit)
    else runAfterCommit(afterCommit)
    return result
  }
}
