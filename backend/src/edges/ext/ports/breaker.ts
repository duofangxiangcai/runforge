// The three in-memory per-subject mechanisms of the outbound wrapper (EXT §3.2, §4.3; D-07). Pure,
// clock-injected (epoch ms), one process (replicas = 1): restart resets the windows and budgets,
// while breaker_state persists the breaker's last transition (outbound-wrapper.ts).

export type Now = () => number

export interface BreakerConfig {
  consecutive: number // consecutive transport failures that open (5)
  windowCalls: number // sliding window of tries (20)
  failureRatio: number // ratio in a FULL window that opens (0.5)
  probeEveryMs: number // open → halfOpen after this long (60 s)
}

export const DEFAULT_BREAKER: BreakerConfig = {
  consecutive: 5,
  windowCalls: 20,
  failureRatio: 0.5,
  probeEveryMs: 60_000,
}

export type BreakerTransition = 'opened' | 'closed' | null

// closed → open: 5 consecutive transport failures, or ≥ 50 % of the last 20 tries.
// open → halfOpen: 60 s after opening or after the last probe; exactly ONE probe call in flight.
// halfOpen → closed on a probe success, → open on a probe failure.
// Only transport failures feed it; a 401/403 or a business refusal counts as a success here.
export class SubjectBreaker {
  state: 'closed' | 'open' | 'halfOpen' = 'closed'
  sinceMs: number
  outageWindowId?: string
  private consecutiveFailures = 0
  private window: boolean[] = [] // true = transport failure
  private probeInFlight = false

  constructor(
    private readonly cfg: BreakerConfig = DEFAULT_BREAKER,
    private readonly now: Now = Date.now,
  ) {
    this.sinceMs = now()
  }

  // Before a call: 'go' (closed), 'probe' (this call is the half-open probe), or 'short' (no network).
  admit(): 'go' | 'probe' | 'short' {
    if (this.state === 'closed') return 'go'
    if (this.probeInFlight) return 'short'
    if (this.now() - this.sinceMs >= this.cfg.probeEveryMs) {
      this.state = 'halfOpen'
      this.sinceMs = this.now()
      this.probeInFlight = true
      return 'probe'
    }
    return 'short'
  }

  // One try's result. `transportFailure` false = success or non-transport failure.
  record(transportFailure: boolean, isProbe: boolean): BreakerTransition {
    if (isProbe) {
      this.probeInFlight = false
      if (transportFailure) {
        this.state = 'open'
        this.sinceMs = this.now()
        return null // still open: no second openOutage
      }
      this.reset()
      return 'closed'
    }
    if (this.state !== 'closed') return null // a call admitted before the breaker opened
    this.window.push(transportFailure)
    if (this.window.length > this.cfg.windowCalls) this.window.shift()
    this.consecutiveFailures = transportFailure ? this.consecutiveFailures + 1 : 0
    const failures = this.window.filter(Boolean).length
    const ratioTrips =
      this.window.length >= this.cfg.windowCalls &&
      failures / this.window.length >= this.cfg.failureRatio
    if (this.consecutiveFailures >= this.cfg.consecutive || ratioTrips) {
      this.state = 'open'
      this.sinceMs = this.now()
      return 'opened'
    }
    return null
  }

  // The probe call ended without a classifiable try (cancelled, deadline): give the slot back.
  releaseProbe(): void {
    if (this.probeInFlight) {
      this.probeInFlight = false
      this.state = 'open'
    }
  }

  // Restored at boot from breaker_state: an open breaker stays open from its persisted `since`.
  restoreOpen(sinceMs: number, outageWindowId?: string): void {
    this.state = 'open'
    this.sinceMs = sinceMs
    this.outageWindowId = outageWindowId
  }

  private reset(): void {
    this.state = 'closed'
    this.sinceMs = this.now()
    this.consecutiveFailures = 0
    this.window = []
    this.outageWindowId = undefined
  }
}

// Per-subject retry budget: retries in the sliding 60 s window ≤ max(floor, ratio × calls in it).
export class RetryBudget {
  private calls: number[] = []
  private retries: number[] = []

  constructor(
    private ratio = 0.1,
    private floorPerMin = 3,
    private readonly now: Now = Date.now,
    private readonly windowMs = 60_000,
  ) {}

  configure(ratio: number, floorPerMin: number): void {
    this.ratio = ratio
    this.floorPerMin = floorPerMin
  }

  noteCall(): void {
    this.calls.push(this.now())
  }

  take(): boolean {
    this.trim()
    const allowed = Math.max(this.floorPerMin, Math.floor(this.ratio * this.calls.length))
    if (this.retries.length >= allowed) return false
    this.retries.push(this.now())
    return true
  }

  private trim(): void {
    const cutoff = this.now() - this.windowMs
    while (this.calls.length && this.calls[0] <= cutoff) this.calls.shift()
    while (this.retries.length && this.retries[0] <= cutoff) this.retries.shift()
  }
}

// The shared 60 s time-bucket read cache (EXT §4.3). Successes only; a new bucket drops the older
// ones; at most `maxEntries`, oldest bucket evicted first.
// ponytail: one in-memory Map per bucket; a DB-side cache only once there is a second replica.
export class BucketCache {
  private buckets = new Map<number, Map<string, unknown>>()
  private size = 0

  constructor(private readonly maxEntries = 5_000) {}

  get(key: string, bucket: number): { hit: true; value: unknown } | { hit: false } {
    const b = this.buckets.get(bucket)
    return b?.has(key) ? { hit: true, value: b.get(key) } : { hit: false }
  }

  put(key: string, bucket: number, value: unknown): void {
    for (const [k, b] of this.buckets) {
      if (k < bucket) {
        this.size -= b.size
        this.buckets.delete(k)
      }
    }
    let b = this.buckets.get(bucket)
    if (!b) {
      b = new Map()
      this.buckets.set(bucket, b)
    }
    if (!b.has(key)) this.size++
    b.set(key, value)
    while (this.size > this.maxEntries) {
      const oldest = Math.min(...this.buckets.keys())
      const ob = this.buckets.get(oldest)!
      const first = ob.keys().next().value as string
      ob.delete(first)
      this.size--
      if (ob.size === 0) this.buckets.delete(oldest)
    }
  }
}
