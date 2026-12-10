import { Logger } from '@nestjs/common'
import type { Pool } from 'pg'

const logger = new Logger('PgPool')

// A pg client emits 'error' when its socket dies (the database restarts, a NAT drops the session,
// the host becomes unreachable). pg-pool listens for that only while a client sits IDLE in the pool:
// it removes its listener on checkout. So every checked-out client (a transaction, an advisory-lock
// holder) had none, and Node rethrew the event as an uncaught exception: on 2026-10-19 one dead
// connection took the whole backend down ("Connection terminated unexpectedly", L-0169).
//
// One listener per physical connection, attached on 'connect', covers every borrower. It only needs
// to log: the same error also rejects the client's in-flight query, and the client is no longer
// queryable, so the pool discards it on release instead of handing it out again. Holders that keep a
// client across many queries (SweepLock, EvalLock) add their own listener to drop the held state.
export function guardPoolErrors(pool: Pick<Pool, 'on'>, label: string): void {
  pool.on('connect', (client) => {
    client.on('error', (err: Error) => {
      logger.warn(`${label}: a pg connection was lost: ${err.message}`)
    })
  })
  // An IDLE client's error is re-emitted on the pool, which then discards that client. Without a
  // listener here Node rethrows it too; the client listener above has already logged it.
  pool.on('error', () => undefined)
}
