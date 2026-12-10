import { hostname } from 'node:os'
import { Logger } from '@nestjs/common'
import { Client, type ClientConfig } from 'pg'
import { assertSafeSchema, searchPathSql } from '../db/schema-guard'
import { errorMessage } from '../util/error-message'

// One gateway instance per DB schema (design P§3.5). A session-level advisory lock on ONE dedicated
// client held for the process lifetime: not a pool client, because node-pg's `keepAlive` is a
// connection option a pool client inherits from the pool (which sets none), and not keyed by
// `current_schema()`, because this client skips the pool's per-connection `search_path` pin and
// every schema would hash to one key. The client sets the same `search_path` itself.
//
// A non-holder retries every 5 s without limit; the holder writes its heartbeat every 10 s, and a
// failing write means its session is gone: it turns non-holder and retries. The session-lock
// handling follows `eval/eval-lock.ts:40-60` (a connect failure reads as "not now", a dead session
// is discarded, never an unhandled rejection).

const LOCK_RETRY_MS = 5_000
const HEARTBEAT_MS = 10_000
/** A takeover terminates the holder's session only when its heartbeat is older than this. */
const TAKEOVER_STALE_S = 60
/** After terminating, how long the taker polls for the lock before reporting an error. */
const TAKEOVER_ACQUIRE_WAIT_MS = 5_000
const TAKEOVER_POLL_MS = 100

const SESSION_SETUP = [
  'SET tcp_keepalives_idle = 30',
  'SET tcp_keepalives_interval = 10',
  'SET tcp_keepalives_count = 3',
]

const TRY_LOCK_SQL = `select pg_try_advisory_lock(hashtext('ai-gateway:' || $1::text)) as locked`

// Written on acquisition and as the heartbeat. `pg_backend_pid()` is the lock session's own pid:
// the takeover statement compares it with the pid pg_locks reports for the key.
const WRITE_HOLDER_SQL = `insert into ai_gateway_setting (id, instance_holder, instance_backend_pid, instance_heartbeat_at)
values (1, $1, pg_backend_pid(), now())
on conflict (id) do update set
  instance_holder = excluded.instance_holder,
  instance_backend_pid = excluded.instance_backend_pid,
  instance_heartbeat_at = excluded.instance_heartbeat_at`

const READ_HOLDER_SQL = `select instance_holder as host_pid, instance_backend_pid as backend_pid,
       instance_heartbeat_at as heartbeat_at
  from ai_gateway_setting
 where id = 1 and instance_holder is not null`

// SENSITIVE: the only statement that terminates a session. The gate is in the SQL, evaluated in one
// statement, so nothing can change between the check and the kill. A session is terminated only when
//   - pg_locks shows it holding exactly this schema's key in this database (a bigint advisory key
//     is shown as classid = high half, objid = low half, objsubid = 1),
//   - it is the session the holder row names (stored pid = lock pid: a holder that took the lock a
//     moment ago and has not written its row yet is never taken for the stale one), and
//   - that row's heartbeat is older than $2 seconds (a null heartbeat is never stale),
// and it is never the caller's own session.
const TAKEOVER_SQL = `select l.pid,
       s.instance_holder       as host_pid,
       s.instance_heartbeat_at as heartbeat_at,
       case
         when s.instance_backend_pid = l.pid
          and s.instance_heartbeat_at < now() - make_interval(secs => $2)
         then pg_terminate_backend(l.pid)
         else false
       end as terminated
  from pg_locks l
  left join ai_gateway_setting s on s.id = 1
 where l.locktype = 'advisory'
   and l.granted
   and l.database = (select oid from pg_database where datname = current_database())
   and l.classid = ((hashtext('ai-gateway:' || $1::text)::bigint >> 32) & 4294967295)::oid
   and l.objid = (hashtext('ai-gateway:' || $1::text)::bigint & 4294967295)::oid
   and l.objsubid = 1
   and l.pid <> pg_backend_pid()`

type LockClient = Pick<Client, 'connect' | 'query' | 'end' | 'on'>

interface InstanceLockOptions {
  /** Written into `ai_gateway_setting.instance_holder`; default `<hostname>:<pid>`. */
  hostPid?: string
  /** Builds the dedicated client (spec seam). */
  newClient?: (config: ClientConfig) => LockClient
}

type AcquireResult = 'held' | 'busy' | 'failed'

export class InstanceLock {
  private readonly logger = new Logger(InstanceLock.name)
  private readonly config: ClientConfig
  private readonly schema: string
  private readonly hostPid: string
  private readonly newClient: (config: ClientConfig) => LockClient
  private readonly callbacks: Array<(first: boolean) => Promise<void>> = []
  private client?: LockClient
  private held = false
  private acquisitions = 0
  private stopped = true
  private timer?: NodeJS.Timeout
  // Every client operation runs through this chain, so a timer tick, a takeover and a holder read
  // never interleave on the one session.
  private queue: Promise<unknown> = Promise.resolve()

  /** `poolOptions` = `appPoolOptions(config)`; `schema` = `DB_SCHEMA` as `assertSafeSchema` returns it. */
  constructor(poolOptions: ClientConfig, schema: string, options: InstanceLockOptions = {}) {
    this.config = { ...poolOptions, keepAlive: true }
    this.schema = assertSafeSchema(schema)
    this.hostPid = options.hostPid ?? `${hostname()}:${process.pid}`
    this.newClient = options.newClient ?? ((config) => new Client(config))
  }

  /** Called on every acquisition, before `isHolder()` turns true; a rejection gives the lock back. */
  onAcquire(fn: (first: boolean) => Promise<void>): void {
    this.callbacks.push(fn)
  }

  /** One attempt now, then retries / heartbeats on the timer. Never rejects on a DB failure. */
  async start(): Promise<void> {
    if (!this.stopped) return
    this.stopped = false
    await this.tick()
  }

  isHolder(): boolean {
    return this.held
  }

  /** True while the current holding is this process's first (sweep and seed run only then). */
  firstAcquisition(): boolean {
    return this.held && this.acquisitions === 1
  }

  async holder(): Promise<{ hostPid: string; backendPid: number; heartbeatAt: Date } | null> {
    return this.serial(async () => {
      const client = await this.ensureClient()
      try {
        const res = await client.query<{
          host_pid: string
          backend_pid: number
          heartbeat_at: Date
        }>(READ_HOLDER_SQL)
        const row = res.rows[0]
        return row
          ? { hostPid: row.host_pid, backendPid: row.backend_pid, heartbeatAt: row.heartbeat_at }
          : null
      } catch (err) {
        this.discard()
        throw err
      }
    })
  }

  /**
   * Terminates a STALE holder's session (heartbeat older than 60 s) and takes the lock in the same
   * call. A live holder is left untouched. `by` names the person for the log; the audit entry is the
   * caller's (the page action).
   */
  async takeOver(by: string): Promise<'taken' | 'holder-alive' | { error: string }> {
    return this.serial(async () => {
      if (this.held) return 'taken'
      if (this.stopped) return { error: 'instance lock is not running' }
      let row:
        | { pid: number; host_pid: string | null; heartbeat_at: Date | null; terminated: boolean }
        | undefined
      try {
        const client = await this.ensureClient()
        const res = await client.query<NonNullable<typeof row>>(TAKEOVER_SQL, [
          this.schema,
          TAKEOVER_STALE_S,
        ])
        row = res.rows[0]
      } catch (err) {
        return { error: errorMessage(err) }
      }
      if (row && !row.terminated) return 'holder-alive'
      if (row) {
        this.logger.warn(
          `Gateway lock takeover by ${by}: terminated backend ${row.pid} of holder ${row.host_pid ?? '?'} (last heartbeat ${row.heartbeat_at?.toISOString() ?? '?'})`,
        )
      }
      const deadline = Date.now() + TAKEOVER_ACQUIRE_WAIT_MS
      for (;;) {
        const r = await this.tryAcquire()
        if (r === 'held') {
          this.schedule()
          return 'taken'
        }
        if (r === 'failed') return { error: 'the lock could not be taken; see the backend log' }
        // Nothing was terminated: another session holds the key (it changed hands meanwhile).
        if (!row) return 'holder-alive'
        if (Date.now() >= deadline) {
          return { error: `backend ${row.pid} was terminated but the lock was not free within 5 s` }
        }
        await new Promise((resolve) => setTimeout(resolve, TAKEOVER_POLL_MS))
      }
    })
  }

  /** Ends the lock session (Postgres releases the lock with it) and the timers. */
  async stop(): Promise<void> {
    this.stopped = true
    clearTimeout(this.timer)
    await this.serial(() => Promise.resolve(this.discard()))
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn)
    this.queue = run.catch(() => undefined)
    return run
  }

  private async tick(): Promise<void> {
    if (this.stopped) return
    await this.serial(async () => {
      if (this.held) await this.heartbeat()
      else await this.tryAcquire()
    })
    this.schedule()
  }

  private schedule(): void {
    clearTimeout(this.timer)
    if (this.stopped) return
    this.timer = setTimeout(() => void this.tick(), this.held ? HEARTBEAT_MS : LOCK_RETRY_MS)
    this.timer.unref()
  }

  private async tryAcquire(): Promise<AcquireResult> {
    let client: LockClient
    try {
      client = await this.ensureClient()
    } catch (err) {
      this.logger.warn(`Gateway lock: database not reachable, retrying: ${errorMessage(err)}`)
      return 'busy'
    }
    try {
      const res = await client.query<{ locked: boolean }>(TRY_LOCK_SQL, [this.schema])
      if (!res.rows[0]?.locked) return 'busy'
      await client.query(WRITE_HOLDER_SQL, [this.hostPid])
      const first = this.acquisitions === 0
      for (const fn of this.callbacks) await fn(first)
      this.acquisitions++
      this.held = true
      this.logger.log(
        `Gateway lock acquired for schema ${this.schema} by ${this.hostPid}${first ? '' : ' (re-acquired)'}`,
      )
      return 'held'
    } catch (err) {
      // Ending the session gives the lock back, so a half-done acquisition is never a holding.
      this.logger.warn(`Gateway lock acquisition failed: ${errorMessage(err)}`)
      this.discard()
      return 'failed'
    }
  }

  private async heartbeat(): Promise<void> {
    const client = this.client
    try {
      if (!client) throw new Error('no lock client')
      await client.query(WRITE_HOLDER_SQL, [this.hostPid])
    } catch (err) {
      this.logger.warn(`Gateway lock heartbeat failed; no longer the holder: ${errorMessage(err)}`)
      this.discard()
    }
  }

  private async ensureClient(): Promise<LockClient> {
    if (this.client) return this.client
    if (this.stopped) throw new Error('instance lock is not running')
    const client = this.newClient(this.config)
    // Stays attached for the client's life: an `error` on a discarded client must not crash the process.
    client.on('error', (err: Error) => this.lost(client, err))
    try {
      await client.connect()
      await client.query([searchPathSql(this.schema), ...SESSION_SETUP].join('; '))
    } catch (err) {
      client.end().catch(() => undefined)
      throw err
    }
    this.client = client
    return client
  }

  // The session died (server terminated it, socket reset). Postgres has already released the lock.
  private lost(client: LockClient, err: Error): void {
    if (client !== this.client) return
    this.logger.warn(`Gateway lock session lost: ${err.message}`)
    this.discard()
    this.schedule()
  }

  private discard(): void {
    const client = this.client
    this.client = undefined
    this.held = false
    client?.end().catch(() => undefined)
  }
}
