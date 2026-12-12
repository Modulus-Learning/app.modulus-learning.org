import { CoreError, ERR_DATABASE } from '@/lib/errors.js'
import type { TXManager } from '@/lib/db-manager.js'
import type { CoreLogger } from '@/lib/logger.js'

/**
 * Run `fn` in a transaction, reporting any failure that isn't a `CoreError` as
 * `ERR_DATABASE`.
 *
 * Repository queries already wrap their own failures, but the transaction
 * runner's don't: a connection failure at `BEGIN`, a failed `COMMIT` or a
 * serialization failure would otherwise reach `createCommand` as
 * `ERR_UNHANDLED`. The host reads an outage from the error, and an outage
 * must never look like a sign-out.
 */
export const withSessionTransaction = async <T>(
  tx: TXManager,
  logger: CoreLogger,
  fn: () => Promise<T>
): Promise<T> => {
  try {
    return await tx.withTransaction(fn)
  } catch (cause) {
    if (cause instanceof CoreError) throw cause
    throw ERR_DATABASE({ message: 'session transaction failed', cause }).log(logger)
  }
}
