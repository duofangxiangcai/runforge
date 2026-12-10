import { Logger } from '@nestjs/common'
import type { Pool, PoolClient } from 'pg'
import { errorMessage } from '../../core/util/error-message'

// An arbitrary but stable application-wide key. Any other advisory-lock user in this database must
// pick a different one.
export const SWEEP_LOCK_KEY = 0x77_6b_66_31 // "wkf1"

// The schema every deployment runs in (charts/backend/values*.yaml, backend/.env.example).
const DEFAULT_SCHEMA = 'app'

/**
 * The sweep lock key for one schema. Advisory locks are scoped to the DATABASE, not the schema, so
 * with one fixed key a backend on a second schema of the same database (a local live run, a
 * preview) skipped every sweep while another schema's sweep held the lock, and the reverse. Each
 * schema's JobRuns are a separate set, so they need no mutual exclusion; replicas of ONE schema
 * still share one key, which is the multi-replica guarantee this lock exists for.
 *
 * The default schema keeps `SWEEP_LOCK_KEY` itself, so a rolling deploy never runs an old and a new
 * replica under two different keys. Any other schema gets a 32-bit FNV-1a hash of its name.
 */
export function sweepLockKey(schema: string): number {
  if (schema === DEFAULT_SCHEMA) return SWEEP_LOCK_KEY
  let hash = 0x81_1c_9d_c5
  for (const char of `wkf1:${schema}`) {
    hash ^= char.charCodeAt(0)
    hash = Math.imul(hash, 0x01_00_01_93)
  }
  // Signed, because `pg_try_advisory_lock(bigint)` is handed a JS number and both forms are valid.
  return hash | 0
}

// Production runs replicaCount: 2 (charts/backend/values-production.yaml). Without this, every
// replica sweeps on the same interval: REQ-0031's CAS keeps the data correct, but the GitLab read
// volume multiplies and VersionConflictError becomes constant noise.
//
// Session-level (not transaction-level) because a sweep spans many queries and is not one
// transaction. The lock therefore lives on ONE checked-out client, held for the sweep's duration.
export class SweepLock {
  private readonly logger = new Logger(SweepLock.name)
  // The client holding the lock, and the 'error' listener watching its connection while it does.
  private held: { client: PoolClient; onLost: (err: Error) => void } | null = null
  // Why the last `tryAcquire` returned false because the lock could not be asked, as opposed to
  // being held by another session. `null` when it was held (or acquired).
  lastFailure: string | null = null

  // `key` is `sweepLockKey(DB_SCHEMA)` in production (workflow.module.ts), which is the default for
  // the default schema; specs pass their own. Advisory locks are scoped to the DATABASE, not the
  // schema, so specs that share a test database contend on one fixed key even
  // though their `search_path` isolation keeps their tables apart. sweep-lock.spec.ts deliberately
  // HOLDS the lock to prove contention works, which starved sweep.e2e.spec.ts's sweeps into
  // returning early — reproduced at roughly two runs in three under parallel jest workers, and
  // invisible as anything but a mysterious "no JobRun was created". Giving each spec its own key
  // removes the coupling without weakening production, where one database-wide lock is exactly the
  // multi-replica guarantee we want.
  constructor(
    private readonly pool: Pool,
    private readonly key: number = SWEEP_LOCK_KEY,
  ) {}

  async tryAcquire(): Promise<boolean> {
    this.lastFailure = null
    let client: PoolClient
    try {
      client = await this.pool.connect()
    } catch (err) {
      // Pool exhaustion or an unreachable DB is at least as plausible as lock contention under
      // HPA load, and must not take the app down either — the next tick tries again.
      this.lastFailure = errorMessage(err)
      this.logger.warn(`Advisory lock connect failed: ${this.lastFailure}`)
      return false
    }
    try {
      const res = await client.query<{ locked: boolean }>(
        'select pg_try_advisory_lock($1) as locked',
        [this.key],
      )
      if (res.rows[0]?.locked) {
        const onLost = (err: Error): void => this.connectionLost(client, err)
        client.on('error', onLost)
        this.held = { client, onLost }
        return true
      }
      client.release()
      return false
    } catch (err) {
      // A lock failure must never take the app down; the next tick tries again. Pass the error so
      // the pool destroys this connection instead of returning it as healthy.
      this.lastFailure = errorMessage(err)
      this.logger.warn(`Advisory lock attempt failed: ${this.lastFailure}`)
      this.releaseQuietly(client, err)
      return false
    }
  }

  async release(): Promise<void> {
    const held = this.held
    if (!held) return
    this.held = null
    const { client } = held
    try {
      await client.query('select pg_advisory_unlock($1)', [this.key])
      client.release()
    } catch (err) {
      // Releasing the session drops the lock anyway — log and move on. Pass the error so the pool
      // destroys this connection instead of returning it as healthy.
      this.logger.warn(`Advisory unlock failed: ${errorMessage(err)}`)
      this.releaseQuietly(client, err)
    } finally {
      // The client may go back to the pool for another borrower; it must not carry this listener.
      client.removeListener('error', held.onLost)
    }
  }

  // The held client's socket died between queries (L-0169: the database became unreachable mid
  // sweep). Without a listener that 'error' event crashed the process. A dead session has already
  // released its advisory lock on the server, so drop the held state and let the pool discard the
  // client: the sweep's own release() is then a no-op, and the next tick acquires on a fresh
  // connection. Ignored once the client is no longer the one held (release() already took it).
  private connectionLost(client: PoolClient, err: Error): void {
    if (this.held?.client !== client) return
    this.held = null
    this.logger.warn(`Advisory lock connection lost; the lock is gone with it: ${err.message}`)
    this.releaseQuietly(client, err)
  }

  // `pg` throws "Release called on client which has already been released" when the socket was
  // already destroyed out from under us (e.g. a connection reset mid-query) — exactly the case
  // these two catch blocks exist to handle. A release() called from inside a catch block must
  // never itself throw: that would escape sweep()'s `finally` as an unhandled rejection and, on
  // Node >= 15, kill the process. There is nothing further to do about a double release, so
  // swallow and move on.
  private releaseQuietly(client: PoolClient, err: unknown): void {
    try {
      client.release(err instanceof Error ? err : true)
    } catch (releaseErr) {
      this.logger.warn(`Client release failed (already released): ${errorMessage(releaseErr)}`)
    }
  }
}
