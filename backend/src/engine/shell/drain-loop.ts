import { Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common'
import type { Pool, PoolClient } from 'pg'
import { PG_POOL } from '../../core/db/database.module'
import { errorMessage } from '../../core/util/error-message'
import { LoopRegistry } from './loop-registry'
import { WakeHub } from './wake'

// Generic shell for the Postgres-queue loops (outbox consumers, webhook_inbox, waiting_set,
// sweep_slot, cap-admit, ...). The table is the queue; the step claims with
// `SELECT ... FOR UPDATE SKIP LOCKED` so two steps (or a step and a restarted process) never take
// the same row. The shell owns only the loop: drain until a step reports 0, then sleep until the
// interval elapses or a NOTIFY wake arrives; one step in flight at a time (bulkhead); a watchdog
// tick per iteration; a thrown step is logged and retried next tick, never crashes the process.

export interface DrainSpec {
  name: string // watchdog loop name, e.g. 'ext.drain'
  intervalS: number // poll interval; NOTIFY only shortens it
  liveness: boolean
  wakeChannels?: readonly string[]
  // One batch: claim (SKIP LOCKED), process, return how many rows it handled. 0 means drained.
  // Open the transaction yourself (`withTransaction`), so a step that calls out of process can
  // claim-and-mark in one short transaction and do the slow call outside it.
  step(signal: AbortSignal): Promise<number>
  maxStepsPerTick?: number // cap so one busy queue cannot spin forever between ticks (default 100)
}

export async function withTransaction<T>(
  pool: Pool,
  fn: (tx: PoolClient) => Promise<T>,
): Promise<T> {
  const tx = await pool.connect()
  try {
    await tx.query('begin')
    const result = await fn(tx)
    await tx.query('commit')
    tx.release()
    return result
  } catch (err) {
    await tx.query('rollback').catch(() => undefined)
    tx.release(err instanceof Error ? err : true)
    throw err
  }
}

export class DrainLoop {
  private readonly logger: Logger
  private readonly abort = new AbortController()
  private timer: NodeJS.Timeout | null = null
  private running: Promise<unknown> | null = null
  private kicked = false
  private unsubscribe: Array<() => void> = []
  lastError: string | null = null

  constructor(
    readonly spec: DrainSpec,
    private readonly loops: LoopRegistry,
    private readonly wake: WakeHub | null,
  ) {
    this.logger = new Logger(`drain:${spec.name}`)
  }

  async start(): Promise<void> {
    this.loops.registerLoop(this.spec.name, this.spec.intervalS, this.spec.liveness)
    for (const ch of this.spec.wakeChannels ?? []) {
      if (this.wake) this.unsubscribe.push(await this.wake.subscribe(ch, () => this.kick()))
    }
    this.kick()
  }

  // Run a tick now (or right after the one in flight). Safe to call any number of times.
  kick(): void {
    if (this.abort.signal.aborted) return
    if (this.running) {
      this.kicked = true
      return
    }
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.running = this.tick().finally(() => {
      this.running = null
      if (this.abort.signal.aborted) return
      if (this.kicked) {
        this.kicked = false
        this.kick()
        return
      }
      this.timer = setTimeout(() => this.kick(), this.spec.intervalS * 1000)
      this.timer.unref()
    })
  }

  // One tick: steps until drained or capped. Exposed for selfchecks; resolves with rows handled.
  async tick(): Promise<number> {
    let total = 0
    try {
      const cap = this.spec.maxStepsPerTick ?? 100
      for (let i = 0; i < cap && !this.abort.signal.aborted; i++) {
        const n = await this.spec.step(this.abort.signal)
        total += n
        this.loops.tick(this.spec.name)
        if (n === 0) break
      }
      this.lastError = null
    } catch (err) {
      this.lastError = errorMessage(err)
      this.logger.warn(`step failed, retrying next tick: ${this.lastError}`)
    }
    return total
  }

  async stop(): Promise<void> {
    this.abort.abort()
    if (this.timer) clearTimeout(this.timer)
    for (const u of this.unsubscribe) u()
    await this.running
    this.loops.unregister(this.spec.name)
  }
}

@Injectable()
export class DrainLoops implements OnModuleDestroy {
  private readonly loops: DrainLoop[] = []

  constructor(
    @Inject(PG_POOL) readonly pool: Pool,
    private readonly registry: LoopRegistry,
    private readonly wake: WakeHub,
  ) {}

  // Create and start a loop; it is stopped on application shutdown.
  async start(spec: DrainSpec): Promise<DrainLoop> {
    const loop = new DrainLoop(spec, this.registry, this.wake)
    this.loops.push(loop)
    await loop.start()
    return loop
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all(this.loops.map((l) => l.stop()))
  }
}
