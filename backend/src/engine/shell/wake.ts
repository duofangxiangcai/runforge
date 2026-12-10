import { Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common'
import type { Pool, PoolClient } from 'pg'
import { PG_POOL } from '../../core/db/database.module'
import { errorMessage } from '../../core/util/error-message'
import type { Queryable } from './clock'

// NOTIFY wake-ups (design §2.1): a component that needs another to act writes a row, then NOTIFYs.
// The notification is only a hint: losing it costs at most one loop interval, so listeners must
// still poll. Channel names: lowercase identifiers (`outbox`, `sweep_wake`, `cap_workspace`, ...).

const CHANNEL = /^[a-z_][a-z0-9_]*$/

function assertChannel(channel: string): string {
  if (!CHANNEL.test(channel)) throw new Error(`invalid NOTIFY channel "${channel}"`)
  return channel
}

// Inside a transaction Postgres delivers the notification only on COMMIT and drops it on ROLLBACK,
// which is exactly "wake after the row is visible". Payload ≤ 8000 bytes; send ids, not data.
export async function notify(db: Queryable, channel: string, payload = ''): Promise<void> {
  await db.query('select pg_notify($1, $2)', [assertChannel(channel), payload])
}

export type WakeHandler = (payload: string) => void

const RECONNECT_MS = 5_000

// One dedicated connection LISTENs on every channel any handler subscribed to; reconnects on loss.
@Injectable()
export class WakeHub implements OnModuleDestroy {
  private readonly logger = new Logger(WakeHub.name)
  private readonly handlers = new Map<string, Set<WakeHandler>>()
  private client: PoolClient | null = null
  private connecting: Promise<void> | null = null
  private retry: NodeJS.Timeout | null = null
  private closed = false

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  // Returns an unsubscribe function. Handlers must not throw; errors are logged and swallowed.
  async subscribe(channel: string, handler: WakeHandler): Promise<() => void> {
    assertChannel(channel)
    let set = this.handlers.get(channel)
    const fresh = !set
    if (!set) {
      set = new Set()
      this.handlers.set(channel, set)
    }
    set.add(handler)
    await this.ensureConnected()
    if (fresh && this.client) await this.client.query(`listen "${channel}"`).catch(() => undefined)
    return () => {
      set.delete(handler)
    }
  }

  private ensureConnected(): Promise<void> {
    if (this.client || this.closed) return Promise.resolve()
    this.connecting ??= this.connect().finally(() => {
      this.connecting = null
    })
    return this.connecting
  }

  private async connect(): Promise<void> {
    let client: PoolClient
    try {
      client = await this.pool.connect()
    } catch (err) {
      this.logger.warn(`LISTEN connect failed: ${errorMessage(err)}`)
      this.scheduleReconnect()
      return
    }
    const lost = (err: Error): void => {
      if (this.client !== client) return
      this.logger.warn(`LISTEN connection lost: ${err.message}`)
      this.client = null
      try {
        client.release(err)
      } catch {
        // already released
      }
      this.scheduleReconnect()
    }
    client.on('error', lost)
    client.on('notification', (msg) => {
      for (const h of this.handlers.get(msg.channel) ?? []) {
        try {
          h(msg.payload ?? '')
        } catch (err) {
          this.logger.warn(`wake handler on "${msg.channel}" threw: ${errorMessage(err)}`)
        }
      }
    })
    try {
      for (const channel of this.handlers.keys()) await client.query(`listen "${channel}"`)
    } catch (err) {
      lost(err as Error)
      return
    }
    this.client = client
  }

  private scheduleReconnect(): void {
    if (this.closed || this.retry) return
    this.retry = setTimeout(() => {
      this.retry = null
      void this.ensureConnected()
    }, RECONNECT_MS)
    this.retry.unref()
  }

  async onModuleDestroy(): Promise<void> {
    this.closed = true
    if (this.retry) clearTimeout(this.retry)
    const client = this.client
    this.client = null
    if (client) {
      await client.query('unlisten *').catch(() => undefined)
      try {
        client.release()
      } catch {
        // already released
      }
    }
  }
}
