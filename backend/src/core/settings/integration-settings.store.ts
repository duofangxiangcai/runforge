import { Inject, Injectable, Logger, Optional, ServiceUnavailableException } from '@nestjs/common'
import { Pool, type PoolClient } from 'pg'
import { AAD_SCOPE_INTEGRATION_SETTING, credentialAad, open, seal } from '../crypto/aes-gcm'
import { PG_POOL } from '../db/database.module'
import { runIdempotentDdl } from '../db/ddl'
import { errorMessage } from '../util/error-message'
import {
  CATALOGUE,
  SETTING_KEYS,
  isSettingKey,
  type SettingKey,
} from './integration-settings.catalogue'
import type { IntegrationSettings, SettingRow, UnrestoredReason } from './integration-settings'

// Master key injection token (bound to CONNECTOR_SECRET_KEY in the module). Null when unset.
export const INTEGRATION_SETTINGS_MASTER_KEY = Symbol('INTEGRATION_SETTINGS_MASTER_KEY')

const TABLE = 'integration_setting'
const UNDEFINED_TABLE = '42P01'
// Every write notifies this channel with the key, in its own transaction, so every process on the
// database (APP_ROLE=api and worker) re-reads the row: the database is the one apply path.
const CHANNEL = 'integration_setting_changed'

// A failed re-read is retried as a full re-read: first after this, doubling up to the cap.
const RETRY_FIRST_MS = 1_000
const RETRY_MAX_MS = 60_000
// Every write takes this transaction-scoped advisory lock ("ist1", paired with the schema: an
// advisory lock is database-wide, and the settings of another schema are not this one's), so the
// binding check of one write runs on what the database holds after every earlier write, in any process.
export const SETTINGS_WRITE_LOCK_KEY = 0x69_73_74_31
export const SETTINGS_WRITE_LOCK_SQL =
  'select pg_advisory_xact_lock($1, hashtext(current_schema()))'

export interface UnrestoredSetting {
  key: SettingKey
  reason: UnrestoredReason
}

// The origins a secret is bound to (`joinOrigins`), stored without a value for an environment
// secret: one an Admin confirmed for a new host, or one stamped at load.
export interface SettingBinding {
  key: SettingKey
  origin: string
}

export interface StoredSettings {
  rows: SettingRow[]
  unrestored: UnrestoredSetting[]
  bindings: SettingBinding[]
}

// What a write records besides its own row, decided under the write lock on every row the database
// holds at that moment: the origin the written secret is bound to, and the bindings of other
// secrets to record with it. Throwing (a 409) rolls the write back.
export interface WritePlan {
  boundOrigin?: string
  rebind: SettingBinding[]
}
export type DecideWrite = (current: StoredSettings) => WritePlan
const NO_REBIND: DecideWrite = () => ({ rebind: [] })

interface DbRow {
  key: string
  value: string | null
  ciphertext: Buffer | null
  iv: Buffer | null
  auth_tag: Buffer | null
  // Absent on a table created before the column (the read-only path runs no ALTER).
  bound_origin?: string | null
  updated_at: Date
  updated_by: string
}

// The AAD binds a sealed blob to its key: a ciphertext copied into another setting's row no longer opens.
const rowAad = (key: string): string => credentialAad(AAD_SCOPE_INTEGRATION_SETTING, [TABLE, key])

// Integration settings rows. A secret key is AES-256-GCM sealed (value stays null), any other key is
// stored in clear; a secret row without a ciphertext holds only the origin its environment value is
// bound to. Nothing here logs or returns a plaintext secret or the master key.
// The fields a decoded row carries whether or not its value could be opened.
function rowBase(r: DbRow, key: SettingKey) {
  return {
    key,
    updatedAt: r.updated_at.toISOString(),
    updatedBy: r.updated_by,
    ...(r.bound_origin == null ? {} : { boundOrigin: r.bound_origin }),
  }
}

@Injectable()
export class IntegrationSettingsStore {
  private readonly log = new Logger('IntegrationSettings')
  // Reloads run one at a time, so an older read never lands after a newer one.
  private reloads: Promise<void> = Promise.resolve()
  // Keys whose latest change this process has not applied, because their re-read failed; a retry
  // is scheduled while the set is not empty.
  private readonly behindKeys = new Set<SettingKey>()
  private retryTimer: NodeJS.Timeout | undefined
  private retryMs = 0
  // Set by the listener's stop function (module destroy): no retry is scheduled after it.
  private stopped = false

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool | null,
    @Optional() @Inject(INTEGRATION_SETTINGS_MASTER_KEY) private readonly key: Buffer | null = null,
  ) {}

  // Creates the table, then opens every row (or the one of `only`). One row that fails never stops
  // the others. `readOnly` (a separate reader such as the recording exporter, whose role may own
  // nothing): no DDL, and a table that does not exist yet holds no rows.
  async load(only?: SettingKey, { readOnly = false } = {}): Promise<StoredSettings> {
    const out: StoredSettings = { rows: [], unrestored: [], bindings: [] }
    if (!this.pool) return out
    if (only === undefined && !readOnly) {
      await runIdempotentDdl(
        this.pool,
        `create table if not exists integration_setting (
           key        text primary key,
           value      text,
           ciphertext bytea,
           iv         bytea,
           auth_tag   bytea,
           updated_at timestamptz not null,
           updated_by text not null
         )`,
      )
      await runIdempotentDdl(
        this.pool,
        `alter table integration_setting add column if not exists bound_origin text`,
      )
    }
    const stored = await this.pool
      .query<DbRow>(`select * from integration_setting where $1::text is null or key = $1`, [
        only ?? null,
      ])
      .then(
        (r) => r.rows,
        (e: unknown) => {
          if (readOnly && (e as { code?: unknown }).code === UNDEFINED_TABLE) return []
          throw e
        },
      )
    return this.decode(stored)
  }

  // Opens database rows. One row that fails never stops the others.
  private decode(stored: DbRow[]): StoredSettings {
    const out: StoredSettings = { rows: [], unrestored: [], bindings: [] }
    for (const r of stored) {
      if (!isSettingKey(r.key)) continue
      const base = rowBase(r, r.key)
      if (!CATALOGUE[r.key].secret) {
        out.rows.push({ ...base, value: r.value ?? '' })
        continue
      }
      if (r.ciphertext === null) {
        if (r.bound_origin != null) out.bindings.push({ key: r.key, origin: r.bound_origin })
        continue
      }
      if (!this.key) {
        out.unrestored.push({ key: r.key, reason: 'key-missing' })
        continue
      }
      try {
        const value = open(
          { ciphertext: r.ciphertext, iv: r.iv!, authTag: r.auth_tag! },
          this.key,
          rowAad(r.key),
        )
        out.rows.push({ ...base, value })
      } catch {
        out.unrestored.push({ key: r.key, reason: 'undecryptable' })
      }
    }
    return out
  }

  // Re-reads one key (or every row) and makes `settings` hold exactly what the database holds.
  refresh(settings: IntegrationSettings, only?: SettingKey): Promise<void> {
    const run = this.reloads.then(async () => {
      const { rows, unrestored, bindings } = await this.load(only)
      for (const key of only === undefined ? SETTING_KEYS : [only]) {
        const row = rows.find((r) => r.key === key)
        const lost = unrestored.find((u) => u.key === key)
        if (row) settings.apply(row)
        else if (lost) {
          if (settings.unrestoredReason(key) !== lost.reason)
            this.log.error(`Setting ${key} could not be restored: ${lost.reason}`)
          settings.markUnrestored(key, lost.reason)
        } else settings.remove(key)
        const binding = bindings.find((b) => b.key === key)
        if (binding) settings.bind(key, binding.origin)
      }
      if (only === undefined) await this.stampUnbound(settings)
    })
    this.reloads = run.catch(() => undefined)
    return run
  }

  // A configured secret that is sent somewhere but bound to nothing (a page row from before
  // bindings, an environment token with only a page base URL) is bound once to where it goes now,
  // so a later move of that host asks first. Never overwrites a binding another process recorded
  // meanwhile. Best effort: a failed write is logged and the binding is held in memory.
  private async stampUnbound(settings: IntegrationSettings): Promise<void> {
    const stamp = settings.unbound()
    if (stamp.length === 0 || !this.pool) return
    const at = new Date().toISOString()
    await this.write(this.pool, async (c) => {
      for (const b of stamp) {
        await c.query(
          `insert into integration_setting (key, bound_origin, updated_at, updated_by)
           values ($1, $2, $3, 'system')
           on conflict (key) do update set bound_origin = excluded.bound_origin
             where integration_setting.bound_origin is null`,
          [b.key, b.origin, at],
        )
      }
      return stamp.map((b) => b.key)
    }).catch((e: unknown) => this.log.warn(`Binding unbound secrets failed: ${errorMessage(e)}`))
    for (const b of stamp) {
      settings.bind(b.key, b.origin)
      this.log.log(`Setting ${b.key} bound to ${b.origin} (it had no binding)`)
    }
  }

  // `refresh` that never rejects: a failed re-read is logged and retried as a full re-read with
  // backoff until one succeeds, so a change is never lost to one failed query. Meanwhile `behind`
  // names the keys whose latest change is not applied in this process. True when applied now.
  async reload(settings: IntegrationSettings, only?: SettingKey): Promise<boolean> {
    try {
      await this.refresh(settings, only)
    } catch (e) {
      for (const k of only === undefined ? SETTING_KEYS : [only]) this.behindKeys.add(k)
      if (this.stopped) return false
      this.log.warn(
        `Reloading ${only ?? 'every setting'} failed: ${errorMessage(e)}; retrying with backoff`,
      )
      this.retry(settings)
      return false
    }
    if (only === undefined) this.caughtUp()
    else this.behindKeys.delete(only)
    return true
  }

  // The keys this process has not applied the latest change of yet (see `reload`).
  behind(): SettingKey[] {
    return [...this.behindKeys]
  }

  private retry(settings: IntegrationSettings): void {
    if (this.retryTimer || this.stopped) return
    this.retryMs = Math.min(this.retryMs * 2 || RETRY_FIRST_MS, RETRY_MAX_MS)
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined
      this.refresh(settings).then(
        () => {
          this.log.log('Settings caught up: every row re-read after a failed reload')
          this.caughtUp()
        },
        (e: unknown) => {
          if (this.stopped) return
          this.log.warn(`Settings retry failed: ${errorMessage(e)}; retrying with backoff`)
          this.retry(settings)
        },
      )
    }, this.retryMs)
    this.retryTimer.unref()
  }

  private caughtUp(): void {
    this.behindKeys.clear()
    this.retryMs = 0
    clearTimeout(this.retryTimer)
    this.retryTimer = undefined
  }

  // LISTENs on a dedicated connection and refreshes `settings` for every key another process (or
  // this one) wrote. A lost connection is retried every `retryMs`; after a reconnect every row is
  // re-read, because notifications sent meanwhile are gone. Without a database there is nothing to
  // follow. Resolves to the stop function.
  async listen(settings: IntegrationSettings, retryMs = 5_000): Promise<() => Promise<void>> {
    const pool = this.pool
    if (!pool) return async () => undefined
    let client: PoolClient | undefined
    let stopped = false
    // A listener started again after a stop follows the database again, retries included.
    this.stopped = false
    let timer: NodeJS.Timeout | undefined
    const reload = (key?: SettingKey) => this.reload(settings, key)
    const lost = (c: PoolClient, err?: Error) => {
      if (client !== c) return
      client = undefined
      this.log.warn(`Settings change listener lost its connection: ${err?.message ?? 'ended'}`)
      releaseQuietly(c, err ?? true)
      retry()
    }
    const connect = async () => {
      const c = await pool.connect()
      c.on('notification', (n) => {
        if (n.channel === CHANNEL && n.payload && isSettingKey(n.payload)) void reload(n.payload)
      })
      c.on('error', (err) => lost(c, err))
      c.on('end', () => lost(c))
      client = c
      try {
        await c.query(`listen ${CHANNEL}`)
      } catch (e) {
        client = undefined
        releaseQuietly(c, e instanceof Error ? e : true)
        throw e
      }
    }
    const retry = () => {
      if (stopped) return
      timer = setTimeout(() => {
        connect().then(
          async () => {
            this.log.log('Settings change listener reconnected; every row is re-read')
            await reload()
          },
          () => retry(),
        )
      }, retryMs)
      timer.unref()
    }
    await connect()
    return async () => {
      stopped = true
      this.stopped = true
      clearTimeout(timer)
      clearTimeout(this.retryTimer)
      this.retryTimer = undefined
      const c = client
      client = undefined
      if (c) releaseQuietly(c, true)
    }
  }

  // 503: nothing is broken, persistence is not switched on. `decide` runs under the write lock on
  // the rows the database holds then; its bindings are recorded in the same transaction.
  async save(
    row: Omit<SettingRow, 'boundOrigin'>,
    decide: DecideWrite = NO_REBIND,
  ): Promise<WritePlan> {
    const pool = this.requirePool('Settings cannot be stored: no database is configured.')
    let value: string | null = row.value
    let sealed: { ciphertext: Buffer; iv: Buffer; authTag: Buffer } | null = null
    if (CATALOGUE[row.key].secret) {
      if (!this.key) {
        throw new ServiceUnavailableException(
          'Secret settings cannot be stored: CONNECTOR_SECRET_KEY is not set. ' +
            'Set it to 64 hex characters (openssl rand -hex 32).',
        )
      }
      sealed = seal(row.value, this.key, rowAad(row.key))
      value = null
    }
    let plan: WritePlan = { rebind: [] }
    await this.write(pool, async (c) => {
      plan = decide(await this.current(c))
      await c.query(
        `insert into integration_setting
           (key, value, ciphertext, iv, auth_tag, bound_origin, updated_at, updated_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8)
         on conflict (key) do update
           set value = excluded.value, ciphertext = excluded.ciphertext, iv = excluded.iv,
               auth_tag = excluded.auth_tag, bound_origin = excluded.bound_origin,
               updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
        [
          row.key,
          value,
          sealed?.ciphertext ?? null,
          sealed?.iv ?? null,
          sealed?.authTag ?? null,
          plan.boundOrigin ?? null,
          row.updatedAt,
          row.updatedBy,
        ],
      )
      await this.rebind(c, plan.rebind, row)
      return [row.key, ...plan.rebind.map((b) => b.key)]
    })
    return plan
  }

  async remove(key: SettingKey, decide: DecideWrite = NO_REBIND, by?: string): Promise<WritePlan> {
    const pool = this.requirePool('Settings cannot be changed: no database is configured.')
    let plan: WritePlan = { rebind: [] }
    await this.write(pool, async (c) => {
      plan = decide(await this.current(c))
      await c.query(`delete from integration_setting where key = $1`, [key])
      await this.rebind(c, plan.rebind, {
        updatedAt: new Date().toISOString(),
        updatedBy: by ?? '',
      })
      return [key, ...plan.rebind.map((b) => b.key)]
    })
    return plan
  }

  // Every row, read inside the write's transaction (after its lock).
  private async current(c: PoolClient): Promise<StoredSettings> {
    return this.decode((await c.query<DbRow>(`select * from integration_setting`)).rows)
  }

  private requirePool(message: string): Pool {
    if (!this.pool) throw new ServiceUnavailableException(message)
    return this.pool
  }

  // A page row keeps its value and gets the new origin; an environment secret gets a binding-only row.
  private async rebind(
    c: PoolClient,
    rebind: SettingBinding[],
    at: { updatedAt: string; updatedBy: string },
  ): Promise<void> {
    for (const b of rebind) {
      await c.query(
        `insert into integration_setting (key, bound_origin, updated_at, updated_by)
         values ($1, $2, $3, $4)
         on conflict (key) do update set bound_origin = excluded.bound_origin`,
        [b.key, b.origin, at.updatedAt, at.updatedBy],
      )
    }
  }

  // One transaction under the settings write lock, so writes from every process run one at a time;
  // `fn` answers the keys it changed, whose notifications go out on commit.
  private async write(pool: Pool, fn: (c: PoolClient) => Promise<SettingKey[]>): Promise<void> {
    const c = await pool.connect()
    try {
      await c.query('begin')
      await c.query(SETTINGS_WRITE_LOCK_SQL, [SETTINGS_WRITE_LOCK_KEY])
      const keys = await fn(c)
      for (const key of new Set(keys)) await c.query(`select pg_notify($1, $2)`, [CHANNEL, key])
      await c.query('commit')
      c.release()
    } catch (e) {
      // A refused write (a 409 or 503 thrown by `fn`) rolls back on a healthy connection, which goes
      // back to the pool; only a connection whose rollback failed is destroyed.
      const rolledBack = await c.query('rollback').then(
        () => true,
        () => false,
      )
      if (rolledBack) c.release()
      else releaseQuietly(c, e instanceof Error ? e : true)
      throw e
    }
  }
}

// A client whose socket already died throws on release; that must not mask the real error.
function releaseQuietly(c: PoolClient, err: Error | boolean): void {
  try {
    c.release(err)
  } catch {
    // already released
  }
}
