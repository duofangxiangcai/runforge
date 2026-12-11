import { Logger } from '@nestjs/common'
import type { Pool } from 'pg'
import { errorMessage } from '../../core/util/error-message'
import {
  isSatService,
  type Gate,
  type Principal,
  type SatConfig,
  type SatService,
  type ShedCause,
} from './sat.types'

// SatSwitches (SAT §2, §3 first state machine): per-service kill switch plus automatic, reversible
// shedding. Memory view refreshed from `sat_switch` every `switchRefreshS` (a switch flipped on any
// replica takes effect within that). A manual off wins over shed signals; shed clears only after the
// trigger has been gone `shedRecoverAfterMin`.

export type SatHealth = {
  raise(
    subject: string,
    cause: 'sat-source-unreadable',
    evidence: Record<string, unknown>,
  ): Promise<unknown>
  recover(subject: string, cause: 'sat-source-unreadable'): Promise<unknown>
}

interface SwitchRow {
  service: string
  manual_on: boolean
  shed: boolean
}

export class SatSwitches {
  private readonly log = new Logger('sat.switches')
  private state = new Map<string, { on: boolean; shed: boolean }>()
  private loadedAt = 0

  constructor(
    private readonly pool: Pool,
    private readonly cfg: Pick<SatConfig, 'switchRefreshS' | 'shedRecoverAfterMin'>,
    private readonly now: () => number = Date.now,
  ) {}

  async refresh(): Promise<void> {
    const { rows } = await this.pool.query<SwitchRow>(
      `select service, manual_on, shed from sat_switch`,
    )
    this.state = new Map(rows.map((r) => [r.service, { on: r.manual_on, shed: r.shed }]))
    this.loadedAt = this.now()
  }

  /** Fail closed: a service with no row, or before the first load, is off. */
  isOn(s: SatService): boolean {
    const st = this.state.get(s)
    return !!st && st.on && !st.shed
  }

  /** The gate every SAT entry point asks first; refreshes when the memory view is older than the period. */
  async gate(s: SatService): Promise<Gate> {
    if (this.now() - this.loadedAt > this.cfg.switchRefreshS * 1000) {
      try {
        await this.refresh()
      } catch (err) {
        this.log.warn(`switch refresh failed, keeping the last view: ${errorMessage(err)}`)
      }
    }
    const st = this.state.get(s)
    if (!st || !st.on) return { open: false, why: 'switch-off' }
    if (st.shed) return { open: false, why: 'shed' }
    return { open: true }
  }

  /** Admin (AccountRole), via HAC's switch page. A reason is mandatory. */
  async set(s: SatService | string, on: boolean, by: Principal, reason: string): Promise<void> {
    if (!isSatService(s)) throw new Error(`unknown satellite service ${s}`)
    if (!reason.trim()) throw new Error('a reason is required to change a kill switch')
    await this.pool.query(
      `update sat_switch set manual_on = $2, changed_by = $3, changed_at = now(), reason = $4 where service = $1`,
      [s, on, by, reason],
    )
    this.log.log(`switch ${s} -> ${on ? 'on' : 'off'} by ${by}: ${reason}`)
    await this.refresh()
  }

  /** Automatic shed of every service (O §6.5 step 1); `false` starts the recovery clock. */
  async shed(on: boolean, cause: ShedCause): Promise<void> {
    if (on) {
      await this.pool.query(
        `update sat_switch set shed = true, shed_cause = $1, shed_clear_since = null`,
        [cause],
      )
    } else {
      await this.pool.query(
        `update sat_switch set shed_clear_since = coalesce(shed_clear_since, now()) where shed`,
      )
      await this.pool.query(
        `update sat_switch set shed = false, shed_cause = null, shed_clear_since = null
          where shed and shed_clear_since <= now() - make_interval(mins => $1)`,
        [this.cfg.shedRecoverAfterMin],
      )
    }
    await this.refresh()
  }

  /** One evaluation of the shed signals: CAP's shed level and STO's disk sample. */
  async evaluateShed(): Promise<ShedCause | null> {
    const exists = async (rel: string) =>
      (await this.pool.query<{ ok: boolean }>(`select to_regclass($1) is not null as ok`, [rel]))
        .rows[0]?.ok
    let cause: ShedCause | null = null
    if (await exists('sto_disk_pressure')) {
      const d = await this.pool.query<{ pct: number | null }>(
        `select ssd_used_pct::float as pct from sto_disk_pressure`,
      )
      if ((d.rows[0]?.pct ?? 0) >= 80) cause = 'disk-pressure'
    }
    if (!cause && (await exists('v_shed_level'))) {
      const l = await this.pool.query<{ level: number }>(`select level from v_shed_level limit 1`)
      if ((l.rows[0]?.level ?? 0) >= 1) cause = 'waiting-set'
    }
    await this.shed(cause !== null, cause ?? 'waiting-set')
    return cause
  }
}

/** F-139: three consecutive failures of a service's own source → HealthAlert; recover on success. */
export class SourceHealth {
  private readonly fails = new Map<string, number>()
  constructor(
    private readonly health: SatHealth | null,
    private readonly threshold: number,
  ) {}

  async failed(service: SatService, error: string): Promise<void> {
    const n = (this.fails.get(service) ?? 0) + 1
    this.fails.set(service, n)
    if (n >= this.threshold)
      await this.health?.raise(`sat:${service}`, 'sat-source-unreadable', { error, consecutive: n })
  }

  async ok(service: SatService): Promise<void> {
    if ((this.fails.get(service) ?? 0) === 0) return
    this.fails.set(service, 0)
    await this.health?.recover(`sat:${service}`, 'sat-source-unreadable')
  }
}
