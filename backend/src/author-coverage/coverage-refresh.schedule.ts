import { newTickId, withLogContext } from '../core/logging/log-context'
import { Logger } from '@nestjs/common'
import type { Identity } from '../core/governance/identity'
import type { GovernanceService } from '../core/governance/governance.service'
import type { CoverageService } from './coverage.service'
import type { CoverageSnapshotStore } from './coverage-snapshot'
import { errorMessage } from '../core/util/error-message'

// The principal the scheduled refresh writes under. No person triggers it, and the write is still
// governed and audited under a name that says so. A system identity like the sweep's, so it is on
// the known-bot list a review signature is checked against (`signature-facts.ts`).
export const COVERAGE_REFRESH_IDENTITY: Identity = {
  username: 'system:coverage-refresh',
  role: 'system',
}

const HOUR_MS = 3_600_000
// One hour at the shortest: a refresh clones every repository and runs every test suite, and a
// shorter cadence would stack them. One week at the longest: beyond it the "daily KPI" is stale,
// and a value that large is far more likely a typo than an intent (Node's timers also overflow
// past ~596 hours and fire at once).
export const MIN_COVERAGE_REFRESH_HOURS = 1
export const MAX_COVERAGE_REFRESH_HOURS = 168

export interface CoverageRefreshSetting {
  // 0 means off.
  hours: number
  // Why it is off, when it is: not configured, not a number, or outside 1..168 hours.
  problem?: 'unset' | 'invalid' | 'out-of-range'
  raw?: string
}

// `COVERAGE_REFRESH_INTERVAL_HOURS`. Unset, blank or "0" is off; a value that is not a number, or one
// outside 1..168 hours, is off too, and the boot log says which.
export function parseCoverageRefreshHours(raw: string | undefined): CoverageRefreshSetting {
  if (raw === undefined || raw.trim() === '' || raw.trim() === '0') {
    return { hours: 0, problem: 'unset' }
  }
  const hours = Number(raw)
  if (!Number.isFinite(hours)) return { hours: 0, problem: 'invalid', raw }
  if (hours < MIN_COVERAGE_REFRESH_HOURS || hours > MAX_COVERAGE_REFRESH_HOURS) {
    return { hours: 0, problem: 'out-of-range', raw }
  }
  return { hours }
}

// The daily coverage refresh, run by the backend itself. It replaces the batch host's systemd timer,
// which called the refresh endpoint with an Admin bearer kept in a file: bearers are now login
// sessions that expire (8 h idle, 24 h at most), and an SSO-only deployment has no account a script
// could sign in with. Same work as the Admin "update" button (`CoverageService.refresh`), same
// governed write action, under a system principal.
//
// The next run is taken from the latest snapshot, not from when this process started: a backend
// restarted more often than the interval would otherwise never refresh at all (the old timer ran at
// a fixed hour and caught up after downtime). An overdue refresh runs at boot. Runs never overlap.
export class CoverageRefreshSchedule {
  private readonly logger = new Logger(CoverageRefreshSchedule.name)
  private timer: NodeJS.Timeout | null = null
  private running = false
  private stopped = false

  constructor(
    private readonly coverage: Pick<CoverageService, 'refresh'>,
    private readonly gov: Pick<GovernanceService, 'govern'>,
    private readonly snapshots: Pick<CoverageSnapshotStore, 'latest'>,
  ) {}

  async start(setting: CoverageRefreshSetting): Promise<void> {
    if (setting.hours <= 0) {
      if (setting.problem === 'unset') {
        this.logger.log('Scheduled coverage refresh: off (COVERAGE_REFRESH_INTERVAL_HOURS unset)')
      } else if (setting.problem === 'invalid') {
        this.logger.warn(
          `Scheduled coverage refresh: off, COVERAGE_REFRESH_INTERVAL_HOURS "${setting.raw}" is ` +
            'invalid (not a number of hours)',
        )
      } else {
        this.logger.warn(
          `Scheduled coverage refresh: off, COVERAGE_REFRESH_INTERVAL_HOURS "${setting.raw}" is out ` +
            `of range (${MIN_COVERAGE_REFRESH_HOURS} to ${MAX_COVERAGE_REFRESH_HOURS} hours)`,
        )
      }
      return
    }
    const intervalMs = setting.hours * HOUR_MS
    const last = await this.lastRefreshMs()
    const dueIn = last === null ? 0 : Math.max(0, last + intervalMs - Date.now())
    if (dueIn === 0) {
      this.logger.log(
        `Scheduled coverage refresh: every ${setting.hours} h; overdue (` +
          `${last === null ? 'no snapshot yet' : `last snapshot ${new Date(last).toISOString()}`}), ` +
          'running now',
      )
    } else {
      this.logger.log(
        `Scheduled coverage refresh: every ${setting.hours} h; next in ${Math.round(dueIn / 60_000)} min`,
      )
    }
    this.schedule(dueIn, intervalMs)
  }

  stop(): void {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  private schedule(delayMs: number, intervalMs: number): void {
    if (this.stopped) return
    this.timer = setTimeout(
      () =>
        void withLogContext({ reqId: newTickId('coverage-refresh') }, () => this.tick(intervalMs)),
      delayMs,
    )
    this.timer.unref?.()
  }

  // The time of the latest snapshot, or null when there is none or it cannot be read (then the
  // refresh counts as overdue).
  private async lastRefreshMs(): Promise<number | null> {
    try {
      const latest = await this.snapshots.latest()
      const at = latest ? Date.parse(latest.asOf) : Number.NaN
      return Number.isFinite(at) ? at : null
    } catch {
      return null
    }
  }

  private async tick(intervalMs: number): Promise<void> {
    if (this.running) {
      this.logger.warn('scheduled coverage refresh skipped: the previous one is still running')
      this.schedule(intervalMs, intervalMs)
      return
    }
    this.running = true
    try {
      await this.gov.govern(
        { identity: COVERAGE_REFRESH_IDENTITY, action: 'ai_ops.coverage.refresh', write: true },
        () => this.coverage.refresh(),
      )
    } catch (err) {
      // Logged and left: the next interval tries again.
      this.logger.error(`scheduled coverage refresh failed: ${errorMessage(err)}`)
    } finally {
      this.running = false
    }
    this.schedule(intervalMs, intervalMs)
  }
}
