import {
  Inject,
  Logger,
  Module,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common'
import type { Pool } from 'pg'
import { PG_POOL } from '../../core/db/database.module'
import { errorMessage } from '../../core/util/error-message'
import { HltService } from './hlt.service'
import type { Queryable } from '../../engine/shell'

// Component metrics the build ledgers listed as "not exported" (SWP swp_*, CAP cap_*, VEX vex_*, JDG jdg_*, HAC hac_*,
// WFR wfr_*, EXT/MGW/AGT/CIO wb_*). Every series is computed from the owner's own tables / views (HLT §4.5: they
// survive restarts and need no hot-path instrumentation), so HLT reads no component code (FF-10). A query whose table
// is not present yet is skipped. Refreshed every 60 s and appended to /api/metrics through HltService.registerMetrics.
// Series that are "since process start" counters live with their owner (eng_*, sto, wb_webhook_rejected_total in EXT.drain).
// Gauges over a window are named `*_24h`; they are gauges, not counters (retention deletes old rows).

interface Series {
  name: string
  labels: string[] // select columns used as labels
  sql: string // returns the label columns and a numeric column `v`
}

const SERIES: Series[] = [
  // SWP §10
  {
    name: 'swp_slots_due',
    labels: [],
    sql: `select count(*) as v from sweep_slot where (lease_until is null or lease_until < now()) and (wake or next_due_at <= now())`,
  },
  {
    name: 'swp_slot_lag_seconds',
    labels: [],
    sql: `select coalesce(max(extract(epoch from now() - next_due_at)), 0) as v from sweep_slot where not wake and next_due_at < now()`,
  },
  {
    name: 'swp_slots_failing',
    labels: [],
    sql: `select count(*) as v from sweep_slot where consecutive_errors > 0`,
  },
  {
    name: 'swp_source_failing',
    labels: ['cause'],
    sql: `select cause, count(*) as v from sweep_source_health where consecutive_failures > 0 group by cause`,
  },
  { name: 'wb_webhook_inbox_rows', labels: [], sql: `select count(*) as v from webhook_inbox` },
  // ENG (state mix; eng_* counters stay in ENG)
  {
    name: 'wb_runs',
    labels: ['state'],
    sql: `select state, count(*) as v from run group by state`,
  },
  // CAP §11
  {
    name: 'cap_workspaces',
    labels: ['state'],
    sql: `select state, count(*) as v from workspace where state <> 'destroyed' group by state`,
  },
  {
    name: 'cap_waiting',
    labels: ['state'],
    sql: `select state, count(*) as v from waiting_set group by state`,
  },
  { name: 'cap_shed_level', labels: [], sql: `select level as v from shed_level where id = 1` },
  {
    name: 'cap_overcommit_level',
    labels: [],
    sql: `select level as v from overcommit_level where id = 1`,
  },
  // VEX §10
  {
    name: 'vex_attempts',
    labels: ['state'],
    sql: `select state, count(*) as v from attempt group by state`,
  },
  {
    name: 'vex_visit_leases',
    labels: ['state'],
    sql: `select state, count(*) as v from visit_lease group by state`,
  },
  // JDG §11
  {
    name: 'jdg_verdicts',
    labels: ['outcome'],
    sql: `select outcome, count(*) as v from verdict group by outcome`,
  },
  {
    name: 'jdg_panel_lanes_open',
    labels: [],
    sql: `select count(*) as v from panel_lane_result where status = 'open'`,
  },
  // HAC §10
  {
    name: 'hac_actions_24h',
    labels: ['kind', 'applied'],
    sql: `select kind, applied::text as applied, count(*) as v from action_record where at > now() - interval '24 hours' group by 1, 2`,
  },
  {
    name: 'hac_refusals_24h',
    labels: ['kind'],
    sql: `select kind, count(*) as v from refusal_record where at > now() - interval '24 hours' group by 1`,
  },
  // WFR §12
  {
    name: 'wfr_versions',
    labels: ['state'],
    sql: `select state, count(*) as v from workflow_version group by state`,
  },
  {
    name: 'wfr_quarantined_open',
    labels: [],
    sql: `select count(*) as v from version_quarantine where state = 'open'`,
  },
  // EXT / MGW / AGT / CIO
  {
    name: 'wb_ext_breaker_not_closed',
    labels: ['subject'],
    sql: `select subject, 1 as v from breaker_state where state <> 'closed'`,
  },
  {
    name: 'wb_effect_executions',
    labels: ['state'],
    sql: `select state, count(*) as v from effect_execution group by state`,
  },
  {
    name: 'mgw_usage_calls_24h',
    labels: ['outcome'],
    sql: `select outcome, count(*) as v from usage_log where at > now() - interval '24 hours' group by 1`,
  },
  {
    name: 'mgw_usage_cost_24h',
    labels: [],
    sql: `select coalesce(sum(cost), 0) as v from usage_log where at > now() - interval '24 hours'`,
  },
  {
    name: 'agt_admission_24h',
    labels: ['status'],
    sql: `select status, count(*) as v from admission_audit where at > now() - interval '24 hours' group by 1`,
  },
  {
    name: 'agt_inprocess_queue_depth',
    labels: [],
    sql: `select count(*) as v from inprocess_run where state = 'queued'`,
  },
  {
    name: 'cio_ci_cause_24h',
    labels: ['cause'],
    sql: `select cause::text as cause, count(*) as v from ci_cause where decided_at > now() - interval '24 hours' group by 1`,
  },
]

const esc = (s: string): string => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ')

export async function renderSeries(
  pool: Queryable,
  series: Series[] = SERIES,
): Promise<{ text: string; skipped: string[] }> {
  const out: string[] = []
  const skipped: string[] = []
  for (const s of series) {
    try {
      const { rows } = await pool.query<Record<string, string | number | null>>(s.sql)
      out.push(`# TYPE ${s.name} gauge`)
      for (const r of rows) {
        const labels = s.labels.map((l) => `${l}="${esc(String(r[l] ?? ''))}"`).join(',')
        out.push(`${s.name}${labels ? `{${labels}}` : ''} ${Number(r.v ?? 0)}`)
      }
    } catch {
      skipped.push(s.name) // owner table not created (unit not loaded) or not readable: no series
    }
  }
  return { text: out.join('\n'), skipped }
}

@Module({})
export class ComponentMetricsModule implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('HLT.metrics')
  private text = ''
  private timer: NodeJS.Timeout | null = null

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(HltService) private readonly hlt: HltService,
  ) {}

  onApplicationBootstrap(): void {
    this.hlt.registerMetrics('components', () => this.text)
    this.hlt.registerLoop('hlt.component-metrics', 60, false)
    const run = (): void => {
      if (this.hlt.inOutage('database')) return
      renderSeries(this.pool)
        .then((r) => (this.text = r.text))
        .catch((err) => this.logger.error(`component metrics failed: ${errorMessage(err)}`))
        .finally(() => this.hlt.tick('hlt.component-metrics'))
    }
    this.timer = setInterval(run, 60_000)
    this.timer.unref()
    setTimeout(run, 10_000).unref()
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer)
  }
}
