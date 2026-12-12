import type { CoreLogger } from '@/lib/logger.js'
import type { EndReason, SessionDomain } from './types.js'

/**
 * Structured session events. Each carries the domain, the session id, the
 * account id, the generation and the reason, and nothing else: no tokens and
 * no personal data. The logger's ambient request context (`request_id`,
 * `command` and so on) is added by the logger and isn't personal data either.
 */
type SessionEventFields = {
  domain: SessionDomain
  accountId: string
  sessionId?: string
  generation?: number
  reason?: EndReason
}

const fields = (event: string, f: SessionEventFields) => ({
  event,
  domain: f.domain,
  account_id: f.accountId,
  ...(f.sessionId === undefined ? {} : { session_id: f.sessionId }),
  ...(f.generation === undefined ? {} : { generation: f.generation }),
  ...(f.reason === undefined ? {} : { reason: f.reason }),
})

export const sessionEvents = {
  created: (logger: CoreLogger, f: SessionEventFields) =>
    logger.info(fields('session_created', f), 'session created'),
  rotated: (logger: CoreLogger, f: SessionEventFields) =>
    logger.info(fields('session_rotated', f), 'session rotated'),
  graceIssued: (logger: CoreLogger, f: SessionEventFields) =>
    logger.info(fields('session_grace_issued', f), 'session grace issued'),
  /** `warn`, or `error` for a generation from the future (forgery or restore). */
  replayDetected: (logger: CoreLogger, f: SessionEventFields, futureGeneration = false) =>
    futureGeneration
      ? logger.error(fields('session_replay_detected', f), 'session replay detected')
      : logger.warn(fields('session_replay_detected', f), 'session replay detected'),
  ended: (logger: CoreLogger, f: SessionEventFields) =>
    logger.info(fields('session_ended', f), 'session ended'),
  allEnded: (logger: CoreLogger, f: SessionEventFields & { ended: number }) =>
    logger.info(
      { ...fields('session_all_ended', f), sessions_ended: f.ended },
      'every session on the account ended'
    ),
}

/**
 * Events recorded inside a transaction and emitted only after it commits, so
 * the log never reports a session change that rolled back.
 */
export class PendingSessionEvents {
  private readonly pending: Array<() => void> = []

  constructor(private readonly logger: CoreLogger) {}

  add<K extends keyof typeof sessionEvents>(
    kind: K,
    ...args: Parameters<(typeof sessionEvents)[K]> extends [CoreLogger, ...infer Rest]
      ? Rest
      : never
  ): void {
    this.pending.push(() =>
      (sessionEvents[kind] as (logger: CoreLogger, ...rest: unknown[]) => void)(
        this.logger,
        ...args
      )
    )
  }

  /** Emit everything recorded, once. Call after commit. */
  flush(): void {
    for (const emit of this.pending.splice(0)) emit()
  }
}
