import { Inject, Injectable } from '@nestjs/common'
import type { Pool } from 'pg'
import { ArtifactStore } from '../../edges/sto/artifact.store'
import { PG_POOL } from '../../core/db/database.module'
import { WorkflowRegistry } from '../wfr/workflow-registry'

// HAC §2.2 / §6.5 read side: Run list, Run page, Plan, workflows, PendingItems, board, HealthAlerts.
// Everything comes from DB views; nothing loads the pinned workflow version (HI-11, K-398), so a
// missing or quarantined version still renders as `name@n`.

// Other owners' published views the Run page shows when they exist (VEX, MGW, EXT). Each is read by
// run id; a view not yet deployed is simply left out (Q-018: every field is a column, no logs).
const OPTIONAL_RUN_VIEWS = {
  attempts: 'vex_attempt_view',
  cost: 'v_run_cost',
  ticketMark: 'v_ticket_mark',
  // CAP's Workspaces of this Run: the Run page's debug terminal names one in `terminal.open`.
  workspaces: 'workspace',
} as const

export interface RunListFilter {
  state?: string
  cause?: string
  workflow?: string
  limit?: number
}

@Injectable()
export class HacViews {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly wfr: WorkflowRegistry,
    private readonly artifacts: ArtifactStore,
  ) {}

  async runList(f: RunListFilter): Promise<unknown[]> {
    const { rows } = await this.pool.query(
      `select * from hac_run_list_v
        where ($1::text is null or state = $1)
          and ($2::text is null or hold_reason = $2 or deferral_cause->>'kind' = $2)
          and ($3::text is null or workflow_name = $3)
        order by coalesce(hold_since, created_at) desc
        limit $4`,
      [
        f.state ?? null,
        f.cause ?? null,
        f.workflow ?? null,
        Math.min(Math.max(f.limit ?? 200, 1), 1000),
      ],
    )
    return rows
  }

  async runPage(id: string): Promise<Record<string, unknown> | null> {
    const page = await this.pool.query(`select * from hac_run_page_v where run_id = $1`, [id])
    if (!page.rows[0]) return null
    const [counters, alerts, refusals, decisions, effects, history] = await Promise.all([
      this.pool.query(
        `select event, per, per_key, raw, free, limit_value, reached_at, last_class, updated_at from counter where run_id = $1
          order by event, per_key`,
        [id],
      ),
      this.pool.query(`select * from hlt_open_alerts where subject = $1 order by since`, [
        `run:${id}`,
      ]),
      this.pool.query(
        `select id, at, person_user_id, action, kind, text, checks from refusal_record where target->>'run' = $1
          order by at desc limit 20`,
        [id],
      ),
      this.pool.query(
        `select id, at, person_user_id, action, kind, applied, entry_key, station, reason, hold_id, hold_since,
                hold_released_at, override, finding_rulings, quorum, route, move_result
           from action_record where run_id = $1 order by at desc limit 50`,
        [id],
      ),
      this.pool.query(
        `select o.id, o.kind, o.effect_name, o.entry_key, o.created_at, e.state, e.tries, e.last_error, e.external_ref,
                e.next_attempt_at, e.finished_at, (c.outbox_id is not null) as cancelled
           from outbox o left join effect_execution e on e.id = o.id left join outbox_cancelled c on c.outbox_id = o.id
          where o.run_id = $1 and o.consumer = 'ext' order by o.id desc limit 100`,
        [id],
      ),
      this.pool.query(
        `select seq, kind, from_station, to_station, entry_key, entered_by_kind, entered_by, payload, at
           from run_history where run_id = $1 order by seq desc limit 100`,
        [id],
      ),
    ])
    const out: Record<string, unknown> = {
      ...page.rows[0],
      counters: counters.rows,
      alerts: alerts.rows,
      refusals: refusals.rows,
      decisions: decisions.rows,
      effects: effects.rows,
      history: history.rows,
    }
    for (const [key, view] of Object.entries(OPTIONAL_RUN_VIEWS))
      out[key] = await this.optionalByRun(view, id)
    // MGW v_usage_by_attempt (D-13.8): spend per Attempt of this Run; the view is keyed by attempt only.
    out.usage = (
      await this.pool.query(
        `select u.attempt_id, u.tokens_in, u.tokens_out, u.tokens, u.cost
           from v_usage_by_attempt u join attempt a on a.id::text = u.attempt_id
          where a.run_id = $1 order by a.created_at`,
        [id],
      )
    ).rows
    return out
  }

  private async optionalByRun(view: string, runId: string): Promise<unknown[] | null> {
    const { rows } = await this.pool.query<{ ok: string | null }>(
      `select to_regclass($1)::text as ok`,
      [view],
    )
    if (!rows[0]?.ok) return null
    try {
      return (await this.pool.query(`select * from ${view} where run_id = $1`, [runId])).rows
    } catch {
      return null // the owner's view has no run_id column: not shown rather than failing the page
    }
  }

  async plan(id: string): Promise<Record<string, unknown> | null> {
    const plan = await this.pool.query(`select * from plan where id = $1`, [id])
    if (!plan.rows[0]) return null
    const members = await this.pool.query(
      `select pm.group_id, pm.index, pm.repo, pm.role, pm.predecessor, pm.run_id, pm.no_run_reason,
              l.station, l.state, l.entry_key, l.hold_reason, l.hold_since
         from plan_member pm left join hac_run_list_v l on l.run_id = pm.run_id
        where pm.plan_id = $1 order by pm.group_id, pm.index`,
      [id],
    )
    return { ...plan.rows[0], members: members.rows }
  }

  async workflows(): Promise<Record<string, unknown>> {
    const [list, quarantines, holds] = await Promise.all([
      this.wfr.list(),
      this.pool.query(
        `select source_id, name, errors, alert_id, state from version_quarantine where state = 'open'`,
      ),
      this.pool.query(
        `select workflow_name, is_on, reason, set_by, set_at, action_record_id from dispatch_hold`,
      ),
    ])
    return { workflows: list, quarantines: quarantines.rows, dispatchHolds: holds.rows }
  }

  // The line definition of a workflow's active version (WFR §5.20 resolved form): its stations in
  // declaration order, each one's role and traits, and the transitions between them. The Run reads
  // above stay version-agnostic (HI-11, K-398); this one loads the active version on purpose,
  // because a line definition is the version's own. Ids, traits and edges only: no owners, no gates,
  // no plugin references. Null when the name has no active version (never published, or every
  // version superseded or quarantined).
  async definition(name: string): Promise<Record<string, unknown> | null> {
    const v = await this.wfr.active(name)
    if (!v) return null
    return {
      name: v.ref.name,
      version: v.ref.version,
      entry: v.start.entry,
      stations: v.stations.map((s) => {
        const index = v.stationIndex[s.id]
        return {
          id: s.id,
          role: s.role,
          mode: s.mode,
          terminal: index?.terminal ?? null,
          entry: v.start.entry === s.id,
          human_gate: index?.hasGatingHumanGate ?? false,
          dispatches: index?.dispatches ?? false,
        }
      }),
      transitions: v.transitions.map((t) => ({
        from: t.from,
        to: t.to,
        signal: t.signal,
        origin: t.origin,
      })),
    }
  }

  async pendingItems(f: { station?: string; state?: string }): Promise<unknown[]> {
    const { rows } = await this.pool.query(
      `select * from hac_pending_item_v
        where ($1::text is null or station = $1) and ($2::text is null or state = $2)
        order by created_at desc limit 500`,
      [f.station ?? null, f.state ?? null],
    )
    return rows
  }

  async board(): Promise<unknown[]> {
    return (
      await this.pool.query(
        `select * from hac_board_v order by workflow_name, station, state, hold_reason`,
      )
    ).rows
  }

  async healthAlerts(): Promise<unknown[]> {
    return (await this.pool.query(`select * from hlt_open_alerts order by since desc`)).rows
  }

  // STO Ledgers (WFR §5.9): entries of every Ledger or one, newest first. Ledger names are global
  // (not station-scoped), so `station` filters on the owning station.
  async ledgers(f: { name?: string; station?: string; state?: string }): Promise<unknown[]> {
    const { rows } = await this.pool.query(
      `select ledger, owner_station, key, version, state, payload, schema_version, written_by_station, run_id,
              ticket_ref, decision_record_id, cleared_at, updated_at
         from ledger_entry
        where ($1::text is null or ledger = $1) and ($2::text is null or owner_station = $2)
          and ($3::text is null or state = $3)
        order by updated_at desc limit 500`,
      [f.name ?? null, f.station ?? null, f.state ?? null],
    )
    return rows
  }

  // JDG Verdicts of a Run: keyed (reusable) and unkeyed (human gates, tree scope none).
  async verdicts(runId: string): Promise<unknown[]> {
    const { rows } = await this.pool.query(
      `select 'keyed' as kind, verdict_key, null::text as chain_id, gate_id, null::text as attempt_id, produced_by::text,
              plugin_fingerprint, side, tree_hash, outcome, not_run_reason, findings, facts, flipped, created_at
         from verdict where run_id = $1
       union all
       select 'unkeyed', null, chain_id, gate_id, attempt_id, null, plugin_fingerprint, null, null, outcome,
              not_run_reason, findings, facts, '[]'::jsonb, created_at
         from verdict_unkeyed where run_id = $1
       order by created_at desc limit 500`,
      [runId],
    )
    return rows
  }

  // JDG audit of one Attempt: its gate_audit events, plus the Panel rounds of its Visit with every
  // Lane row (lane, try, status, cause, verdict). Null when the Attempt does not exist.
  async gateAudit(attemptId: string): Promise<Record<string, unknown> | null> {
    const a = await this.pool.query<{ run_id: string; entry_key: string }>(
      `select run_id, entry_key from attempt where id = $1`,
      [attemptId],
    )
    if (!a.rows[0]) return null
    const [audit, panels, lanes] = await Promise.all([
      this.pool.query(
        `select id, gate_id, event, detail, at from gate_audit where attempt_id = $1 order by id`,
        [attemptId],
      ),
      this.pool.query(
        `select chain_id, gate_id, lanes_run, open_findings, rejections, round_no, round_state, deferred_since
           from panel_state where run_id = $1 and entry_key = $2 order by chain_id`,
        [a.rows[0].run_id, a.rows[0].entry_key],
      ),
      this.pool.query(
        `select l.chain_id, l.round_no, l.lane, l.try, l.status, l.cause, l.verdict, l.usage_ref, l.started_at,
                l.finished_at, l.late
           from panel_lane_result l join panel_state p on p.chain_id = l.chain_id
          where p.run_id = $1 and p.entry_key = $2 order by l.chain_id, l.round_no, l.lane, l.try`,
        [a.rows[0].run_id, a.rows[0].entry_key],
      ),
    ])
    return {
      attempt_id: attemptId,
      run_id: a.rows[0].run_id,
      entry_key: a.rows[0].entry_key,
      audit: audit.rows,
      panels: panels.rows.map((p: { chain_id: string }) => ({
        ...p,
        lanes: lanes.rows.filter((l: { chain_id: string }) => l.chain_id === p.chain_id),
      })),
    }
  }

  // VEX Journal of a Run, in order (failure entries are never compacted, so they come in full).
  async journal(runId: string): Promise<unknown[]> {
    const { rows } = await this.pool.query(
      `select seq, entry_key, attempt_id, kind, body, compacted_into, at from journal where run_id = $1 order by seq`,
      [runId],
    )
    return rows
  }

  // The newest stored transcript Artifact of an Attempt, read through STO (`get` checks the file).
  async transcript(attemptId: string) {
    const { rows } = await this.pool.query<{ id: string }>(
      `select id from artifact where attempt_id = $1 and class = 'transcript' and state = 'stored'
        order by created_at desc limit 1`,
      [attemptId],
    )
    if (!rows[0]) return { kind: 'absent' as const, why: 'none' }
    return this.artifacts.get(rows[0].id)
  }
}
