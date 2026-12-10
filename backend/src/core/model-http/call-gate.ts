import { availableParallelism } from 'node:os'
import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common'
import { parseEnvNumber } from '../util/env-number'

/**
 * The bound on concurrent model calls: one gate per provider (or endpoint, `anthropic`, `cli`).
 * Design record: docs/superpowers/specs/2026-10-10-backend-model-calls-over-http-design.md.
 *
 * - Two FIFO classes. `interactive` (a person waits) is dispatched while fewer than `limit` calls
 *   are in flight (on an adaptive gate also while fewer interactive calls than the reserve are,
 *   so a 429 cut never starves a person behind batch calls), `batch` (panel lanes, the eval judge) while fewer than `max(1, limit - reserve)`,
 *   so a person never waits behind a round's lanes.
 * - Within a class, strict arrival order: a round enqueues its lanes together, so rounds complete in
 *   arrival order and no ticket is overtaken.
 * - AIMD (when `adaptive`): a rate limit halves the calls in flight (or `limit`, when lower) once
 *   per wave (only a slot dispatched after the last decrease counts) and pauses dispatch; each success adds `1 / limit`, so the limit grows
 *   by about one per window of `limit` calls, up to `max`.
 * - The interactive reserve shrinks with the limit (at most a quarter of it), so a throttled gate
 *   does not cut a round's lanes down to one at a time.
 * - Queue time never counts against a call: its deadline belongs to whoever holds the slot.
 */

export type CallClass = 'interactive' | 'batch'

export interface GateConfig {
  readonly max: number
  /** Slots only the interactive class may take. */
  readonly reserve: number
  /** Halve on a rate limit, grow by one per success. Off for the CLI gate. */
  readonly adaptive: boolean
}

/** How the slot's call ended, as far as the gate cares. */
export interface SlotOutcome {
  readonly ok: boolean
  readonly rateLimited?: boolean
  /** The provider's `Retry-After`, in milliseconds. */
  readonly retryAfterMs?: number
}

export interface Slot {
  /** Aborted when the gate closes: the holder stops its call. */
  readonly signal: AbortSignal
  /** Hands the slot back. Only the first call counts. */
  release(outcome: SlotOutcome): void
}

export interface GateDeps {
  now?: () => number
  random?: () => number
  logger?: Pick<Logger, 'log' | 'warn' | 'debug'>
}

export class GateClosedError extends Error {}

interface Waiter {
  readonly resolve: (slot: Slot) => void
  readonly reject: (err: Error) => void
  readonly callClass: CallClass
  cleanup?: () => void
}

const BASE_BACKOFF_MS = 1_000
const MAX_BACKOFF_MS = 30_000
/** The longest pause one `Retry-After` may impose; a longer one is retried into after this. */
export const MAX_RETRY_AFTER_MS = 60_000
const SNAPSHOT_EVERY_MS = 10_000
const CLOSE_WAIT_MS = 10_000

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('the call was aborted')
}

export class CallGate {
  private limit: number
  private inFlight = 0
  private interactiveInFlight = 0
  private readonly queues: Record<CallClass, Waiter[]> = { interactive: [], batch: [] }
  private epoch = 0
  private rateLimitStreak = 0
  private pausedUntil = 0
  private pauseTimer: NodeJS.Timeout | undefined
  private lastSnapshot = 0
  private closed = false
  private readonly holders = new Set<AbortController>()
  private drained: (() => void) | undefined
  private readonly now: () => number
  private readonly random: () => number
  private readonly logger: Pick<Logger, 'log' | 'warn' | 'debug'>

  constructor(
    readonly name: string,
    readonly config: GateConfig,
    deps: GateDeps = {},
  ) {
    this.limit = config.max
    this.now = deps.now ?? Date.now
    this.random = deps.random ?? Math.random
    this.logger = deps.logger ?? new Logger(`CallGate:${name}`)
  }

  get currentLimit(): number {
    return Math.floor(this.limit)
  }

  get inFlightCount(): number {
    return this.inFlight
  }

  /**
   * Waits for a slot. `front` puts the call at the head of its class: a retried attempt has already
   * waited its turn once. An aborted `signal` takes a queued call out and rejects it.
   */
  acquire(
    callClass: CallClass,
    opts: { signal?: AbortSignal; front?: boolean } = {},
  ): Promise<Slot> {
    if (this.closed) return Promise.reject(new GateClosedError(`call gate ${this.name} is closed`))
    const { signal } = opts
    if (signal?.aborted) return Promise.reject(abortReason(signal))
    return new Promise<Slot>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, callClass }
      const queue = this.queues[callClass]
      if (signal !== undefined) {
        const onAbort = (): void => {
          const index = queue.indexOf(waiter)
          if (index < 0) return
          queue.splice(index, 1)
          reject(abortReason(signal))
        }
        signal.addEventListener('abort', onAbort, { once: true })
        waiter.cleanup = () => signal.removeEventListener('abort', onAbort)
      }
      if (opts.front === true) queue.unshift(waiter)
      else queue.push(waiter)
      this.pump()
    })
  }

  /**
   * Rejects every queued call, aborts every held slot, and waits (bounded) until the holders have
   * released them: dispose reaches quiescence rather than only requesting it.
   */
  async close(waitMs = CLOSE_WAIT_MS): Promise<void> {
    this.closed = true
    clearTimeout(this.pauseTimer)
    for (const queue of [this.queues.interactive, this.queues.batch]) {
      for (const waiter of queue.splice(0)) {
        waiter.cleanup?.()
        waiter.reject(new GateClosedError(`call gate ${this.name} closed`))
      }
    }
    for (const holder of this.holders)
      holder.abort(new GateClosedError(`call gate ${this.name} closed`))
    if (this.inFlight === 0) return
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, waitMs)
      timer.unref()
      this.drained = () => {
        clearTimeout(timer)
        resolve()
      }
    })
    if (this.inFlight > 0) {
      this.logger.warn(
        `call gate ${this.name}: ${this.inFlight} call(s) still held after ${waitMs} ms`,
      )
    }
  }

  private pump(): void {
    if (this.closed) return
    const wait = this.pausedUntil - this.now()
    if (wait > 0) {
      if (this.pauseTimer === undefined) {
        this.pauseTimer = setTimeout(() => {
          this.pauseTimer = undefined
          this.pump()
        }, wait)
        this.pauseTimer.unref()
      }
      return
    }
    for (let waiter = this.next(); waiter !== undefined; waiter = this.next()) {
      waiter.cleanup?.()
      waiter.resolve(this.hand(waiter.callClass))
    }
    this.snapshot()
  }

  private next(): Waiter | undefined {
    const limit = Math.floor(this.limit)
    if (this.queues.interactive.length > 0 && this.inFlight < limit) {
      return this.queues.interactive.shift()
    }
    // After a 429 cut the limit below what batch calls hold, a person still gets the reserve.
    // Counted apart from batch, so batch calls in flight never use it up.
    if (
      this.queues.interactive.length > 0 &&
      this.config.adaptive &&
      this.interactiveInFlight < Math.max(1, Math.min(this.config.reserve, Math.floor(limit / 4)))
    ) {
      return this.queues.interactive.shift()
    }
    const reserve = Math.min(this.config.reserve, Math.floor(limit / 4))
    const batchLimit = Math.max(1, limit - reserve)
    if (this.queues.batch.length > 0 && this.inFlight < batchLimit) return this.queues.batch.shift()
    return undefined
  }

  private hand(callClass: CallClass): Slot {
    this.inFlight++
    if (callClass === 'interactive') this.interactiveInFlight++
    const epoch = this.epoch
    const holder = new AbortController()
    this.holders.add(holder)
    let released = false
    return {
      signal: holder.signal,
      release: (outcome) => {
        if (released) return
        released = true
        this.holders.delete(holder)
        this.inFlight--
        if (callClass === 'interactive') this.interactiveInFlight--
        this.settle(outcome, epoch)
        if (this.inFlight === 0) this.drained?.()
        this.pump()
      },
    }
  }

  private settle(outcome: SlotOutcome, epoch: number): void {
    if (outcome.rateLimited === true) {
      const pause = Math.min(MAX_RETRY_AFTER_MS, outcome.retryAfterMs ?? this.backoffMs())
      this.pausedUntil = Math.max(this.pausedUntil, this.now() + pause)
      if (this.config.adaptive && epoch === this.epoch) {
        // Halve what was actually in flight (this slot included), not a ceiling far above it: with
        // 19 lanes out under a limit of 200, halving the limit to 100, 50 and 25 sheds nothing.
        const before = Math.floor(this.limit)
        this.limit = Math.max(1, Math.floor(Math.min(this.limit, this.inFlight + 1) / 2))
        this.epoch++
        this.rateLimitStreak++
        this.logger.warn(
          `call gate ${this.name}: rate limited (retry after ${outcome.retryAfterMs ?? 'unset'} ms), ` +
            `limit ${before} -> ${this.limit}, dispatch paused ${pause} ms`,
        )
      }
      return
    }
    if (!outcome.ok) return
    // Only a call dispatched after the last decrease says the provider has recovered; one that
    // started before it and happened to finish says nothing about now.
    if (epoch === this.epoch) this.rateLimitStreak = 0
    if (this.config.adaptive && this.limit < this.config.max) {
      this.limit = Math.min(this.config.max, this.limit + 1 / this.limit)
      if (this.limit === this.config.max) {
        this.logger.log(`call gate ${this.name}: back at its limit of ${this.config.max}`)
      }
    }
  }

  /** Exponential from 1 s with full jitter, capped at 30 s, when the provider sent no Retry-After. */
  private backoffMs(): number {
    return Math.round(
      this.random() * Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** this.rateLimitStreak),
    )
  }

  private snapshot(): void {
    const { interactive, batch } = this.queues
    if (interactive.length + batch.length === 0) return
    const now = this.now()
    if (now - this.lastSnapshot < SNAPSHOT_EVERY_MS) return
    this.lastSnapshot = now
    this.logger.debug(
      `call gate ${this.name}: ${this.inFlight} in flight of ${Math.floor(this.limit)}, ` +
        `queued interactive ${interactive.length}, batch ${batch.length}`,
    )
  }
}

export const MODEL_HTTP_MAX_IN_FLIGHT_ENV = 'MODEL_HTTP_MAX_IN_FLIGHT'
export const MODEL_CLI_MAX_PROCESSES_ENV = 'MODEL_CLI_MAX_PROCESSES'
/** Ten panel rounds of 19 lanes, plus headroom. */
export const DEFAULT_HTTP_MAX_IN_FLIGHT = 200
const HTTP_RESERVE = 8
const CLI_RESERVE = 1
/** The gate every backend CLI spawn (claude, opencode) takes a slot of. */
export const CLI_GATE = 'cli'

function maxFromEnv(
  env: (k: string) => string | undefined,
  name: string,
  fallback: number,
  logger: Pick<Logger, 'warn'>,
): number {
  const raw = env(name)
  const parsed = parseEnvNumber(raw, undefined, { integer: true, min: 1 })
  if (parsed !== undefined) return parsed
  if (raw !== undefined && raw.trim() !== '') {
    logger.warn(`${name}="${raw}" is not a whole number of at least 1; using ${fallback}`)
  }
  return fallback
}

/** The configuration a gate of this key starts with. */
export function gateConfigFor(
  key: string,
  env: (k: string) => string | undefined = (k) => process.env[k],
  logger: Pick<Logger, 'warn'> = new Logger('CallGate'),
): GateConfig {
  if (key === CLI_GATE) {
    const fallback = Math.max(1, Math.floor(availableParallelism() / 2))
    return {
      max: maxFromEnv(env, MODEL_CLI_MAX_PROCESSES_ENV, fallback, logger),
      reserve: CLI_RESERVE,
      adaptive: false,
    }
  }
  return {
    max: maxFromEnv(env, MODEL_HTTP_MAX_IN_FLIGHT_ENV, DEFAULT_HTTP_MAX_IN_FLIGHT, logger),
    reserve: HTTP_RESERVE,
    adaptive: true,
  }
}

const gates = new Map<string, CallGate>()

/** The process's gate for `key`, created on first use from `gateConfigFor`. */
export function gateFor(key: string): CallGate {
  let gate = gates.get(key)
  if (gate === undefined) {
    gate = new CallGate(key, gateConfigFor(key))
    gates.set(key, gate)
  }
  return gate
}

/** Closes every gate this process created, for application shutdown. */
export async function closeAllGates(): Promise<void> {
  const all = [...gates.values()]
  gates.clear()
  await Promise.all(all.map((gate) => gate.close()))
}

/** Registered in AppModule: on shutdown, every gate drains (or aborts) what it holds. */
@Injectable()
export class ModelGatesShutdown implements OnApplicationShutdown {
  async onApplicationShutdown(): Promise<void> {
    await closeAllGates()
  }
}

export function retryAfterOf(err: unknown): number | undefined {
  const headers = (err as { headers?: unknown }).headers as
    | { get?: (name: string) => string | null | undefined; [name: string]: unknown }
    | undefined
  const raw = headers?.get?.('retry-after') ?? headers?.['retry-after']
  const seconds = typeof raw === 'string' ? Number(raw) : Number.NaN
  return Number.isInteger(seconds) && seconds >= 0 ? seconds * 1000 : undefined
}

export function failureOutcome(err: unknown): SlotOutcome {
  if (typeof err === 'object' && err !== null && (err as { status?: unknown }).status === 429) {
    const retryAfterMs = retryAfterOf(err)
    return { ok: false, rateLimited: true, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) }
  }
  return { ok: false }
}
