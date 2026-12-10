import { sleep as timerSleep } from '../util/sleep'

// Something a caller waits on before each request it makes. Resolves when the request may go;
// rejects with RateLimitWaitError when it may not go soon enough. `pause` holds every caller for a
// while, which is what a server's own "slow down" (HTTP 429 with Retry-After) asks for.
export interface RateLimiter {
  acquire(): Promise<void>
  pause?(ms: number): void
}

// A caller that would have waited longer than the limiter's maxWaitMs. Nothing was sent for it.
export class RateLimitWaitError extends Error {
  constructor(readonly maxWaitMs: number) {
    super(`rate limit: no request slot within ${maxWaitMs}ms`)
    this.name = 'RateLimitWaitError'
  }
}

// At most `limit` grants within any `windowMs`, measured as a rolling window: a calendar minute would
// let a full budget go in its last second and another in the first second of the next.
//
// Callers wait rather than fail: a request over the limit is held until the oldest grant has left
// the window, in arrival order, so nobody is overtaken. Up to `maxWaitMs`, counted from the call,
// queueing behind others included: a caller that would wait longer is refused before anything is
// sent, so a request does not go out long after whoever asked has given up (a write retried by then
// would land twice). The clock and the sleep are injected so every wait is testable without real time.
//
// ponytail: per process. Several backend replicas, or several deployments on one site, would each
// grant `limit`; a shared store would be the next step there.
export class SlidingWindowRateLimiter implements RateLimiter {
  private readonly granted: number[] = []
  // The previous caller's turn; each caller takes its slot only after it.
  private tail: Promise<void> = Promise.resolve()
  private pausedUntil = 0

  constructor(
    readonly limit: number,
    readonly windowMs: number,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = timerSleep,
    readonly maxWaitMs: number = Number.POSITIVE_INFINITY,
  ) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error(`Unusable rate limiter: limit must be a whole number >= 1, got ${limit}`)
    }
    if (!Number.isFinite(windowMs) || windowMs <= 0) {
      throw new Error(`Unusable rate limiter: windowMs must be > 0, got ${windowMs}`)
    }
    if (Number.isNaN(maxWaitMs) || maxWaitMs <= 0) {
      throw new Error(`Unusable rate limiter: maxWaitMs must be > 0, got ${maxWaitMs}`)
    }
  }

  acquire(): Promise<void> {
    const since = this.now()
    const turn = this.tail.then(() => this.take(since))
    // A refused or failed caller must not hold up the ones behind it.
    this.tail = turn.catch(() => undefined)
    return turn
  }

  pause(ms: number): void {
    this.pausedUntil = Math.max(this.pausedUntil, this.now() + ms)
  }

  private async take(since: number): Promise<void> {
    for (;;) {
      const at = this.now()
      while (this.granted.length > 0 && at - this.granted[0] >= this.windowMs) {
        this.granted.shift()
      }
      const full = this.granted.length >= this.limit
      const wait = Math.max(this.pausedUntil - at, full ? this.granted[0] + this.windowMs - at : 0)
      if (wait <= 0) {
        this.granted.push(at)
        return
      }
      if (at - since + wait > this.maxWaitMs) throw new RateLimitWaitError(this.maxWaitMs)
      await this.sleep(wait)
    }
  }
}
