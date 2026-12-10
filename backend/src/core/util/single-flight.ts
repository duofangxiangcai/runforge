/**
 * Collapses concurrent calls for the same key into one: while a job for `key` is running, every
 * further `run(key, ...)` gets that same promise instead of starting another. The entry is removed
 * when the job settles, so a failure is not remembered and the next call starts afresh.
 */
export class SingleFlight<T> {
  private readonly inflight = new Map<string, Promise<T>>()

  run(key: string, start: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(key)
    if (existing) return existing
    const job = start().finally(() => this.inflight.delete(key))
    this.inflight.set(key, job)
    return job
  }
}
