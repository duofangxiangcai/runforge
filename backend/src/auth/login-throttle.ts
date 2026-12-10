// Per-USERNAME failure counter for the password login: LOGIN_MAX_FAILURES failures inside a lockout
// window close the name for LOGIN_LOCKOUT_MINUTES. Keyed by the name asked for, not the account
// behind it, so an unknown username locks exactly like a real one and the 429 reveals nothing about
// which accounts exist. Not keyed by IP: no trust proxy is configured, so every user would share one
// bucket. The cost: anyone can lock a known name out for the window; that is the accepted trade.
//
// ponytail: in-memory, per process. Correct on the single replica; with more replicas the budget
// multiplies per replica and a restart clears it. Move the counters to Postgres then.

export const DEFAULT_MAX_FAILURES = 5
export const DEFAULT_LOCKOUT_MINUTES = 15
// Distinct names tracked at once. A flood of random names must not grow the table without bound;
// past the cap the oldest entries are dropped (they are the nearest to expiry).
const MAX_TRACKED = 10_000

// A positive integer from an environment variable; anything else (unset, empty, 0, negative,
// fractional, text) is the default rather than a silently disabled limit.
export function positiveIntEnv(raw: string | undefined, fallback: number): number {
  const n = Number(raw)
  return raw !== undefined && raw.trim() !== '' && Number.isSafeInteger(n) && n > 0 ? n : fallback
}

interface Entry {
  failures: number
  // Wall-clock ms the lock lifts (0 = not locked). Also the point a stale count is forgotten.
  until: number
}

export class LoginThrottle {
  private readonly entries = new Map<string, Entry>()
  private readonly maxFailures: number
  private readonly lockoutMs: number

  constructor(
    env: NodeJS.ProcessEnv = process.env,
    private readonly now: () => number = Date.now,
  ) {
    this.maxFailures = positiveIntEnv(env.LOGIN_MAX_FAILURES, DEFAULT_MAX_FAILURES)
    this.lockoutMs = positiveIntEnv(env.LOGIN_LOCKOUT_MINUTES, DEFAULT_LOCKOUT_MINUTES) * 60_000
  }

  private static key(username: string): string {
    return username.trim().toLowerCase().slice(0, 256)
  }

  // Seconds the name stays locked, or 0 when an attempt may go ahead.
  retryAfterSeconds(username: string): number {
    const entry = this.entries.get(LoginThrottle.key(username))
    if (!entry || entry.until <= this.now()) return 0
    return Math.ceil((entry.until - this.now()) / 1000)
  }

  recordFailure(username: string): void {
    const key = LoginThrottle.key(username)
    const now = this.now()
    const prev = this.entries.get(key)
    // A count older than one lockout window is forgotten, so slow guessing is not punished forever.
    const failures = prev && prev.until > now - this.lockoutMs ? prev.failures + 1 : 1
    this.entries.delete(key) // re-insert last: Map order is the eviction order
    this.entries.set(key, {
      failures,
      until: failures >= this.maxFailures ? now + this.lockoutMs : now,
    })
    if (this.entries.size > MAX_TRACKED) {
      this.entries.delete(this.entries.keys().next().value as string)
    }
  }

  recordSuccess(username: string): void {
    this.entries.delete(LoginThrottle.key(username))
  }
}
