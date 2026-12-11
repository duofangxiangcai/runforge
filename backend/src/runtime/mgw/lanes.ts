// Review-lane semaphore (MGW.md §5, L3.3 Lane scheduling, Q-004, P7). In memory: replicas = 1 is a
// declared deployment parameter. One counting semaphore per provider route; waiters sit in per-Run
// FIFO queues served round-robin across Runs (fair across tickets). Strict turn order: the Run whose
// turn it is waits until its head fits, so a large round is never starved by single permits. The
// queue never rejects for size, only for a waiter's own deadline.

export class QueueDeadline extends Error {
  constructor() {
    super('queue deadline passed')
    this.name = 'QueueDeadline'
  }
}

interface Entry {
  runKey: string
  need: number
  max: number
  grant: (k: number) => void
  cancel: () => void
  roundKey?: string
}

export class RouteSemaphore {
  inUse = 0
  private readonly queues = new Map<string, Entry[]>()
  private ring: string[] = []
  private turn = 0

  constructor(public size: number) {}

  available(): number {
    return Math.max(0, this.size - this.inUse)
  }

  queued(): number {
    let n = 0
    for (const q of this.queues.values()) n += q.length
    return n
  }

  /** Reserve ahead without waiting (Attempt grant): only when nobody is queued and n fit. */
  tryTake(n: number): boolean {
    if (this.queued() > 0 || this.available() < n) return false
    this.inUse += n
    return true
  }

  /** Re-reserve after a restart for live grants; may overshoot `size` once. */
  forceTake(n: number): void {
    this.inUse += n
  }

  release(n: number): void {
    this.inUse = Math.max(0, this.inUse - n)
    this.pump()
  }

  /** One permit for a non-lease, non-Attempt call, bounded by its deadline. */
  acquire(runKey: string, deadlineAt: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const entry: Entry = {
        runKey,
        need: 1,
        max: 1,
        // grant only fires from enqueue() below, after `timer` is initialised.
        grant: () => {
          clearTimeout(timer)
          resolve()
        },
        cancel: () => undefined,
      }
      const drop = (err: Error): void => {
        if (this.remove(entry)) reject(err)
      }
      const wait = deadlineAt - Date.now()
      // Not unref'd: a waiter with a deadline keeps the process alive until it is served or refused.
      const timer = setTimeout(() => drop(new QueueDeadline()), Math.max(0, wait))
      signal?.addEventListener('abort', () => drop(new Error('aborted')), { once: true })
      this.enqueue(entry)
    })
  }

  /** Queue a round needing at least `min` permits; `grant(k)` fires with min <= k <= max. */
  enqueueRound(
    runKey: string,
    roundKey: string,
    min: number,
    max: number,
    grant: (k: number) => void,
  ): Entry {
    const entry: Entry = { runKey, need: min, max, grant, cancel: () => undefined, roundKey }
    this.enqueue(entry)
    return entry
  }

  cancel(entry: Entry): void {
    this.remove(entry)
  }

  position(entry: Entry): number {
    const q = this.queues.get(entry.runKey) ?? []
    const mine = q.indexOf(entry)
    if (mine < 0) return 0
    const others = [...this.queues.entries()].filter(
      ([k, v]) => k !== entry.runKey && v.length > 0,
    ).length
    return 1 + mine + others * (mine + 1)
  }

  private enqueue(e: Entry): void {
    let q = this.queues.get(e.runKey)
    if (!q) {
      q = []
      this.queues.set(e.runKey, q)
      this.ring.push(e.runKey)
    }
    q.push(e)
    this.pump()
  }

  private remove(e: Entry): boolean {
    const q = this.queues.get(e.runKey)
    const i = q ? q.indexOf(e) : -1
    if (!q || i < 0) return false
    q.splice(i, 1)
    if (q.length === 0) this.dropRun(e.runKey)
    this.pump()
    return true
  }

  private dropRun(runKey: string): void {
    this.queues.delete(runKey)
    const i = this.ring.indexOf(runKey)
    if (i >= 0) {
      this.ring.splice(i, 1)
      if (i < this.turn) this.turn--
    }
    if (this.turn >= this.ring.length) this.turn = 0
  }

  private pump(): void {
    while (this.ring.length > 0) {
      if (this.turn >= this.ring.length) this.turn = 0
      const runKey = this.ring[this.turn]
      const q = this.queues.get(runKey)!
      const head = q[0]
      if (head.need > this.available()) return
      const k = Math.min(this.available(), head.max)
      this.inUse += k
      q.shift()
      if (q.length === 0) this.dropRun(runKey)
      else this.turn = (this.turn + 1) % this.ring.length
      head.grant(k)
    }
  }
}

/** A small unfair counting gate: permits inside a lease, or one Attempt alias's calls in sequence. */
export class Gate {
  private readonly waiters: (() => void)[] = []
  constructor(private free: number) {}

  async take(): Promise<void> {
    if (this.free > 0) {
      this.free--
      return
    }
    await new Promise<void>((r) => this.waiters.push(r))
  }

  give(): void {
    const next = this.waiters.shift()
    if (next) next()
    else this.free++
  }
}
