// Per-connector resilience (DESIGN-0014-B §Technology / §Non-functional — degradation). Wraps a
// backend call with **timeout + circuit-breaker + retry-with-jitter** so one slow/down backend
// degrades only its own tools: the gateway and the other connectors stay up. Pure and injected
// (clock + rng) so every state transition is deterministically testable.

import { HttpException } from '@nestjs/common'

export type Clock = () => number // epoch millis
export type Rng = () => number // [0,1)

export type BreakerState = 'closed' | 'open' | 'half-open'

export interface ResilienceOptions {
  timeoutMs: number
  maxRetries: number // retries *after* the first attempt (0 = no retry)
  baseDelayMs: number // retry backoff base; actual delay = base * 2^attempt * jitter
  failureThreshold: number // consecutive failures that trip the breaker open
  resetMs: number // how long the breaker stays open before a half-open trial
  clock?: Clock
  rng?: Rng
}

// A 4xx means the backend ANSWERED: the caller asked for something refused or wrong. That is not
// backend degradation, so it neither retries nor counts toward the breaker. One user's wrong ticket id
// must not open the circuit for every other user of the same connector.
export function isClientFault(err: unknown): boolean {
  if (err instanceof HttpException) return err.getStatus() < 500
  return err instanceof Error && /^ERPNext 4\d\d\b/.test(err.message)
}

export class CircuitOpenError extends Error {
  constructor(readonly connector: string) {
    super(`Circuit open for connector: ${connector}`)
    this.name = 'CircuitOpenError'
  }
}

export class TimeoutError extends Error {
  constructor(readonly ms: number) {
    super(`Operation timed out after ${ms}ms`)
    this.name = 'TimeoutError'
  }
}

// A circuit-breaker with retry. One instance per connector. The breaker counts consecutive failures;
// at the threshold it opens and short-circuits calls (fail fast, no hammering a down backend) until
// `resetMs` elapses, then admits a single half-open trial: success closes it, failure re-opens it.
// Options are checked at construction, where the stack still points at whoever configured them.
// `maxRetries < 0` skips the loop so `throw lastError` throws `undefined`; `failureThreshold <= 0`
// trips the breaker on the first failure; `timeoutMs <= 0` times every call out.
function assertUsableOptions(opts: ResilienceOptions): void {
  const bad: string[] = []
  const finite = (n: number): boolean => Number.isFinite(n)
  if (!finite(opts.maxRetries) || opts.maxRetries < 0) bad.push('maxRetries must be >= 0')
  if (!finite(opts.timeoutMs) || opts.timeoutMs <= 0) bad.push('timeoutMs must be > 0')
  if (!finite(opts.failureThreshold) || opts.failureThreshold <= 0) {
    bad.push('failureThreshold must be > 0')
  }
  if (!finite(opts.baseDelayMs) || opts.baseDelayMs < 0) bad.push('baseDelayMs must be >= 0')
  if (!finite(opts.resetMs) || opts.resetMs < 0) bad.push('resetMs must be >= 0')
  if (bad.length > 0) {
    throw new Error(`Unusable ResilienceOptions: ${bad.join('; ')}`)
  }
}

export class ResilientRunner {
  private readonly o: Required<ResilienceOptions>
  private state: BreakerState = 'closed'
  private failures = 0
  private openedAt = 0
  private halfOpenTrialInFlight = false

  constructor(
    private readonly connector: string,
    opts: ResilienceOptions,
  ) {
    assertUsableOptions(opts)
    this.o = {
      clock: () => Date.now(),
      rng: () => Math.random(),
      ...opts,
    }
  }

  get breakerState(): BreakerState {
    return this.state
  }

  // Run `op` through the envelope. Honours the breaker, applies a per-attempt timeout, and retries
  // transient failures with exponential backoff + jitter up to `maxRetries`. Backoff delays are
  // computed (not slept) — the retry loop is synchronous-await over the op; the demo has no real
  // latency to wait out, and a real deployment would await a timer of the returned delay.
  async run<T>(op: () => Promise<T>, opts: { retry?: boolean } = {}): Promise<T> {
    const isTrial = this.admit()

    const retries = opts.retry === false ? 0 : this.o.maxRetries
    try {
      let lastError: unknown
      for (let attempt = 0; attempt <= retries; attempt++) {
        try {
          const result = await this.withTimeout(op)
          this.onSuccess()
          return result
        } catch (err) {
          if (isClientFault(err)) {
            this.onSuccess() // the backend is up; it said no
            throw err
          }
          lastError = err
          // A timeout or backend error counts toward the breaker. Keep retrying until the budget is
          // spent; the final failure trips the breaker via onFailure().
        }
      }
      this.onFailure()
      throw lastError
    } finally {
      // Only the trial clears the flag: a call admitted while closed that finishes mid-trial must
      // not let a second trial through. Whatever the trial did (resolved, threw, timed out) it is no
      // longer in flight; the state it left behind (`closed` or `open`) is what the next call reads.
      if (isTrial) this.halfOpenTrialInFlight = false
    }
  }

  // The backoff delay a real deployment would sleep before `attempt` (0-based). Exposed for tests and
  // for a real timer; full jitter in `[0, base * 2^attempt]` to de-synchronise retries.
  backoffMs(attempt: number): number {
    const ceiling = this.o.baseDelayMs * 2 ** attempt
    return Math.floor(this.o.rng() * ceiling)
  }

  // True when this call is the half-open trial.
  private admit(): boolean {
    // "Admits a SINGLE half-open trial": the state alone cannot enforce it, because `half-open` is
    // also what the in-flight trial itself runs under. Without the flag every concurrent caller
    // matched neither branch below and got through.
    // Checked for `open` too: a closed-admitted call failing mid-trial re-opens the breaker, and once
    // `resetMs` elapses that must not admit a second trial beside the one still in flight.
    if (this.state !== 'closed' && this.halfOpenTrialInFlight) {
      throw new CircuitOpenError(this.connector)
    }
    if (this.state === 'open') {
      if (this.o.clock() - this.openedAt >= this.o.resetMs) {
        this.state = 'half-open' // admit one trial
        this.halfOpenTrialInFlight = true
        return true
      } else {
        throw new CircuitOpenError(this.connector)
      }
    }
    return false
  }

  private onSuccess(): void {
    this.failures = 0
    this.state = 'closed'
  }

  private onFailure(): void {
    this.failures++
    if (this.state === 'half-open' || this.failures >= this.o.failureThreshold) {
      this.state = 'open'
      this.openedAt = this.o.clock()
    }
  }

  private withTimeout<T>(op: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true
          reject(new TimeoutError(this.o.timeoutMs))
        }
      }, this.o.timeoutMs)
      // Don't keep the event loop alive on the timeout alone.
      if (typeof timer.unref === 'function') {
        timer.unref()
      }
      op().then(
        (value) => {
          if (!settled) {
            settled = true
            clearTimeout(timer)
            resolve(value)
          }
        },
        (err) => {
          if (!settled) {
            settled = true
            clearTimeout(timer)
            reject(err)
          }
        },
      )
    })
  }
}
