import type { IngestionReport } from './kb-ingestor'
import { errorMessage } from '../util/error-message'

// The refresh queue (spec 2026-06-10-kb-permissions-incremental-refresh §6/§7.6) — the anti-spike
// instrument. Single worker: at most one ingest runs at any moment, so memory/CPU peaks never stack.
// Coalescing: a trigger while queued merges; a trigger while RUNNING fills the single pending slot
// (dirty-flag, "run then once more") because the running scan may have listed the tree before the
// triggering user's change — dropping it would break the button-as-revocation-escape-hatch promise.
// The redundant follow-up is near-free (fingerprint short-circuit), so no cleverness: queue depth is
// hard-bounded at 1 running + 1 pending, with a cooldown before the follow-up against click spam.

export type RefreshState = 'idle' | 'queued' | 'running'

export interface RefreshStatus {
  state: RefreshState
  startedAt: string | null
  finishedAt: string | null
  lastReport: IngestionReport | null
  lastError: string | null
}

export class RefreshQueue {
  private state: RefreshState = 'idle'
  private pending = false
  private stopped = false
  private startedAt: string | null = null
  private finishedAt: string | null = null
  private lastReport: IngestionReport | null = null
  private lastError: string | null = null
  private cooldownTimer: NodeJS.Timeout | null = null

  constructor(
    private readonly job: () => Promise<IngestionReport>,
    private readonly cooldownMs = 60_000,
  ) {}

  // Returns merged=false only when this trigger newly scheduled a run; everything else coalesces.
  trigger(): { merged: boolean; status: RefreshStatus } {
    if (this.stopped) {
      return { merged: true, status: this.status() }
    }
    if (this.state === 'idle') {
      this.state = 'queued'
      queueMicrotask(() => void this.run())
      return { merged: false, status: this.status() }
    }
    if (this.state === 'running') {
      this.pending = true
    }
    return { merged: true, status: this.status() }
  }

  status(): RefreshStatus {
    return {
      state: this.state,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
      lastReport: this.lastReport,
      lastError: this.lastError,
    }
  }

  stop(): void {
    this.stopped = true
    this.pending = false
    if (this.cooldownTimer) {
      clearTimeout(this.cooldownTimer)
      this.cooldownTimer = null
    }
  }

  private async run(): Promise<void> {
    this.state = 'running'
    this.startedAt = new Date().toISOString()
    // `lastReport` and `lastError` are two faces of ONE outcome, and `finishedAt` names the run they
    // belong to — so both are written on every path. A failed run produced no report; keeping the
    // previous one would publish another run's counters under this run's `finishedAt`.
    try {
      this.lastReport = await this.job()
      this.lastError = null
    } catch (err) {
      this.lastReport = null
      this.lastError = errorMessage(err)
    }
    this.finishedAt = new Date().toISOString()
    if (this.pending && !this.stopped) {
      this.pending = false
      this.state = 'queued'
      this.cooldownTimer = setTimeout(() => void this.run(), this.cooldownMs)
      this.cooldownTimer.unref?.()
    } else {
      this.state = 'idle'
    }
  }
}
