import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import type { ReasonRef } from '../ph/sdk'
import type {
  AttemptState,
  CollectBranch,
  CurrentEntry,
  LeaseState,
  PendingRequest,
  PushState,
} from './vex.types'
import type { Queryable } from '../../engine/shell'

// Row access for VEX's own tables (VEX.md §5, §7). Every Attempt state change is a CAS on `version` plus
// one `attempt_transition` row (K-078, W19); a lost CAS returns null and the caller re-reads.

export interface LeaseRow {
  entry_key: string
  run_id: string
  station: string
  version_ref: string
  owner_instance: string
  state: LeaseState
  lease_until: Date
  heartbeat_at: Date
  last_progress_at: Date
  phase_cursor: Cursor
  pending_request: string | null
  pending_request_body: PendingRequest | null
  route_busy_since: Date | null
  route_busy_deferrals: number
  input_backoff_until: Date | null
  version: number
}
export interface Cursor {
  entered?: boolean
  phaseIdx?: number
  upstreamVersion?: string
  inputReadCharged?: boolean
  inputBackoffStep?: number
  outputs?: Record<string, string> // Artifact type → sha256 stored for this Visit (output Compilers)
}

export interface AttemptRow {
  id: string
  run_id: string
  entry_key: string
  station: string
  phase: string
  unit: string
  unit_key: string
  n: number
  state: AttemptState
  manual_state: string | null
  worker: boolean
  size: 'light' | 'heavy' | 'none'
  memory_override_mi: number | null
  memory_step: number | null
  workspace_ref: string | null
  declaration_snapshot: Record<string, unknown>
  input_facts: unknown[]
  agent_id: string | null
  agent_fingerprint: string | null
  agent_version: string | null
  ref_kind: string
  ref_sha: string | null
  peer_heads: Array<{ repo: string; sha: string }>
  tree_hashes: {
    whole: string
    codeNoCi: string
    baseline?: { whole: string; codeNoCi: string }
  } | null
  unit_branch: { ref: string; head: string; commits: number; bundleRef: string } | null
  resume_from: { checkpointRef?: string; branchSha?: string } | null
  continuation: boolean
  runner_outcome: string | null
  budget_stop: string | null
  collect_branch: CollectBranch | null
  push_state: PushState
  push_head: string | null
  push_bundle_ref: string | null
  push_tries: number
  push_next_at: Date | null
  push_refusal: {
    reason: ReasonRef
    evidence: {
      message: string
      hits?: Array<{ path: string; pattern: string; fingerprint: string }>
    }
  } | null
  rejudge_seq: number
  result_ref: string | null
  result_sha256: string | null
  escalate: { questions: Array<{ text: string; about: string }>; environment?: boolean } | null
  check_runs: unknown[]
  compiled: import('./visit-executor.service').CompiledDraft[] | null
  verdicts: import('../jdg/jdg.types').StoredVerdict[]
  pending_item: { from: { gate?: string; worker?: string } } | null
  failure_class: string | null
  failure_reason: ReasonRef | null
  failure_basis: string | null
  failure_evidence: Record<string, unknown> | null
  visible_to_next: boolean | null
  out_of_band: string[]
  abandon_cause: string | null
  follow_up: { kind: string; [k: string]: unknown } | null
  resume_decision: ResumeDecision | null
  pending_request: string | null
  pending_request_body: PendingRequest | null
  last_heartbeat_at: Date | null
  progress_seq: string
  created_at: Date
  started_at: Date | null
  ended_at: Date | null
  version: number
}
/** NEW-R3-1: the decision a resume payload carried, applied to the Attempt before redrive judges it. */
export interface ResumeDecision {
  humanDecisions?: Array<{
    gateId: string
    outcome: 'accepted' | 'sendback'
    actionRecordId: string
  }>
  overrides?: Array<{
    findingRef: `fr1:${string}`
    actionRecordId: string
    severity?: 'blocker' | 'major' | 'minor'
    contentHash?: string
  }>
  fresh?: boolean
}

export class VexStore {
  constructor(readonly pool: Pool) {}

  // ---------------- lease ----------------
  async lease(db: Queryable, entryKey: string): Promise<LeaseRow | null> {
    const { rows } = await db.query<LeaseRow>(`select * from visit_lease where entry_key = $1`, [
      entryKey,
    ])
    return rows[0] ?? null
  }

  /** Driver heartbeat (§9.2): 0 rows = lost the lease. */
  async heartbeat(entryKey: string, me: string, ttlS: number): Promise<LeaseRow | null> {
    const { rows } = await this.pool.query<LeaseRow>(
      `update visit_lease set lease_until = now() + make_interval(secs => $3), heartbeat_at = now(), version = version + 1
        where entry_key = $1 and owner_instance = $2 and state = 'owned' returning *`,
      [entryKey, me, ttlS],
    )
    return rows[0] ?? null
  }

  async setLeaseState(
    db: Queryable,
    entryKey: string,
    me: string,
    state: LeaseState,
    ttlS?: number,
  ): Promise<boolean> {
    const r = await db.query(
      `update visit_lease set state = $3, version = version + 1,
              lease_until = case when $4::int is null then lease_until else now() + make_interval(secs => $4::int) end
        where entry_key = $1 and owner_instance = $2`,
      [entryKey, me, state, ttlS ?? null],
    )
    return (r.rowCount ?? 0) > 0
  }

  async saveCursor(db: Queryable, entryKey: string, cursor: Cursor): Promise<void> {
    await db.query(`update visit_lease set phase_cursor = $2::jsonb where entry_key = $1`, [
      entryKey,
      JSON.stringify(cursor),
    ])
  }

  async progress(db: Queryable, entryKey: string): Promise<void> {
    await db.query(`update visit_lease set last_progress_at = now() where entry_key = $1`, [
      entryKey,
    ])
  }

  async owns(entryKey: string, me: string): Promise<boolean> {
    const l = await this.lease(this.pool, entryKey)
    return !!l && l.owner_instance === me && l.state === 'owned'
  }

  // ---------------- status ----------------
  async setStatus(
    db: Queryable,
    runId: string,
    entryKey: string,
    status: 'running' | 'concluded' | 'held' | 'left',
    extra: {
      outcome?: 'accepted' | 'ended'
      conclusion?: unknown
      pendingItems?: unknown[]
      effectRoutes?: unknown
    } = {},
  ): Promise<void> {
    await db.query(
      `insert into visit_status (entry_key, run_id, status, outcome, conclusion, pending_items, effect_routes, concluded_at, ended_at)
       values ($1, $2, $3, $4, $5::jsonb, coalesce($6::jsonb, '[]'), coalesce($7::jsonb, '{}'),
               case when $3 = 'concluded' then now() end, case when $3 in ('concluded','left') then now() end)
       on conflict (entry_key) do update set status = excluded.status,
              outcome = coalesce(excluded.outcome, visit_status.outcome),
              conclusion = coalesce(excluded.conclusion, visit_status.conclusion),
              pending_items = case when $6::jsonb is null then visit_status.pending_items else excluded.pending_items end,
              effect_routes = case when $7::jsonb is null then visit_status.effect_routes else excluded.effect_routes end,
              concluded_at = coalesce(visit_status.concluded_at, excluded.concluded_at),
              ended_at = coalesce(visit_status.ended_at, excluded.ended_at)`,
      [
        entryKey,
        runId,
        status,
        extra.outcome ?? null,
        extra.conclusion === undefined ? null : JSON.stringify(extra.conclusion),
        extra.pendingItems === undefined ? null : JSON.stringify(extra.pendingItems),
        extra.effectRoutes === undefined ? null : JSON.stringify(extra.effectRoutes),
      ],
    )
  }

  // ---------------- attempts ----------------
  async attempt(db: Queryable, id: string, lock = false): Promise<AttemptRow | null> {
    const { rows } = await db.query<AttemptRow>(
      `select * from attempt where id = $1${lock ? ' for update' : ''}`,
      [id],
    )
    return rows[0] ?? null
  }

  async attempts(db: Queryable, entryKey: string): Promise<AttemptRow[]> {
    const { rows } = await db.query<AttemptRow>(
      `select * from attempt where entry_key = $1 order by unit, n`,
      [entryKey],
    )
    return rows
  }

  async latest(db: Queryable, entryKey: string, unit: string): Promise<AttemptRow | null> {
    const { rows } = await db.query<AttemptRow>(
      `select * from attempt where entry_key = $1 and unit = $2 order by n desc limit 1`,
      [entryKey, unit],
    )
    return rows[0] ?? null
  }

  /** Insert a queued Attempt; a (entry_key, unit, n) conflict re-reads the existing row (K-078). */
  async insertAttempt(
    db: Queryable,
    a: Partial<AttemptRow> &
      Pick<
        AttemptRow,
        | 'run_id'
        | 'entry_key'
        | 'station'
        | 'phase'
        | 'unit'
        | 'unit_key'
        | 'n'
        | 'worker'
        | 'size'
        | 'ref_kind'
      >,
  ): Promise<AttemptRow> {
    const id = randomUUID()
    const { rows } = await db.query<AttemptRow>(
      `insert into attempt (id, run_id, entry_key, station, phase, unit, unit_key, n, state, worker, size, memory_override_mi,
                            memory_step, declaration_snapshot, input_facts, agent_id, agent_fingerprint, agent_version, ref_kind,
                            ref_sha, peer_heads, resume_from, continuation, follow_up)
       values ($1,$2,$3,$4,$5,$6,$7,$8,'queued',$9,$10,$11,$12,$13::jsonb,$14::jsonb,$15,$16,$17,$18,$19,$20::jsonb,$21::jsonb,$22,$23::jsonb)
       on conflict (entry_key, unit, n) do nothing returning *`,
      [
        id,
        a.run_id,
        a.entry_key,
        a.station,
        a.phase,
        a.unit,
        a.unit_key,
        a.n,
        a.worker,
        a.size,
        a.memory_override_mi ?? null,
        a.memory_step ?? null,
        JSON.stringify(a.declaration_snapshot ?? {}),
        JSON.stringify(a.input_facts ?? []),
        a.agent_id ?? null,
        a.agent_fingerprint ?? null,
        a.agent_version ?? null,
        a.ref_kind,
        a.ref_sha ?? null,
        JSON.stringify(a.peer_heads ?? []),
        a.resume_from ? JSON.stringify(a.resume_from) : null,
        a.continuation ?? false,
        null,
      ],
    )
    if (rows[0]) {
      await this.transition(db, rows[0].id, null, 'queued', 'created')
      return rows[0]
    }
    const again = await db.query<AttemptRow>(
      `select * from attempt where entry_key = $1 and unit = $2 and n = $3`,
      [a.entry_key, a.unit, a.n],
    )
    return again.rows[0]
  }

  /**
   * CAS from one of `from` to `to` with extra column sets (K-078). Returns the new row or null (lost CAS).
   * `set` values are bound parameters; jsonb columns are passed already stringified with a ::jsonb cast key.
   */
  async cas(
    db: Queryable,
    id: string,
    from: readonly AttemptState[],
    to: AttemptState,
    cause: string,
    set: Record<string, unknown> = {},
  ): Promise<AttemptRow | null> {
    const cols = Object.keys(set)
    const assigns = cols.map(
      (c, i) => `${c.replace(/::jsonb$/, '')} = $${i + 4}${c.endsWith('::jsonb') ? '::jsonb' : ''}`,
    )
    const terminal = ['passed', 'failed', 'abandoned'].includes(to)
    const { rows } = await db.query<AttemptRow & { prev: string }>(
      `with prev as (select state from attempt where id = $1)
       update attempt set state = $3, version = version + 1, updated_at = now()
              ${terminal ? ', ended_at = coalesce(ended_at, now())' : ''}
              ${to === 'running' ? ', started_at = coalesce(started_at, now())' : ''}
              ${assigns.length ? ', ' + assigns.join(', ') : ''}
        where id = $1 and state = any($2::text[])
        returning *, (select state from prev) as prev`,
      [
        id,
        from,
        to,
        ...cols.map((c) =>
          c.endsWith('::jsonb') && set[c] !== null && typeof set[c] !== 'string'
            ? JSON.stringify(set[c])
            : set[c],
        ),
      ],
    )
    if (!rows[0]) return null
    await this.transition(db, id, rows[0].prev, to, cause)
    return rows[0]
  }

  /** Column update without a state change (push state, heartbeats, pending requests). */
  async patch(db: Queryable, id: string, set: Record<string, unknown>): Promise<void> {
    const cols = Object.keys(set)
    if (cols.length === 0) return
    const assigns = cols.map(
      (c, i) => `${c.replace(/::jsonb$/, '')} = $${i + 2}${c.endsWith('::jsonb') ? '::jsonb' : ''}`,
    )
    await db.query(`update attempt set ${assigns.join(', ')}, updated_at = now() where id = $1`, [
      id,
      ...cols.map((c) =>
        c.endsWith('::jsonb') && set[c] !== null && typeof set[c] !== 'string'
          ? JSON.stringify(set[c])
          : set[c],
      ),
    ])
  }

  private async transition(
    db: Queryable,
    id: string,
    from: string | null,
    to: string,
    cause: string,
  ): Promise<void> {
    await db.query(
      `insert into attempt_transition (attempt_id, seq, from_state, to_state, cause)
       values ($1, coalesce((select max(seq) from attempt_transition where attempt_id = $1), 0) + 1, $2, $3, $4)`,
      [id, from, to, cause],
    )
  }

  // ---------------- journal ----------------
  async journal(
    db: Queryable,
    runId: string,
    entryKey: string,
    kind: string,
    body: Record<string, unknown>,
    attemptId?: string,
  ): Promise<void> {
    const text = JSON.stringify(body)
    const safe = Buffer.byteLength(text) > 4000 ? { truncatedNote: text.slice(0, 3500) } : body // typed entries, no payloads
    // max(seq)+1 races between two writers of one Run: a taken seq is skipped (ON CONFLICT DO NOTHING never aborts
    // a caller's transaction) and the next statement's snapshot sees the winner, so the retry takes the next seq.
    for (let tries = 0; tries < 8; tries++) {
      const { rowCount } = await db.query(
        `insert into journal (run_id, seq, entry_key, attempt_id, kind, body)
         values ($1, coalesce((select max(seq) from journal where run_id = $1), 0) + 1, $2, $3, $4, $5::jsonb)
         on conflict (run_id, seq) do nothing`,
        [runId, entryKey, attemptId ?? null, kind, JSON.stringify(safe)],
      )
      if (rowCount) return
    }
    throw new Error(`journal ${runId}: no free seq after 8 tries`)
  }

  // ---------------- reads of other components' views ----------------
  async currentEntry(db: Queryable, runId: string): Promise<CurrentEntry | null> {
    const { rows } = await db.query<CurrentEntry>(
      `select * from run_current_entry where run_id = $1`,
      [runId],
    )
    return rows[0] ?? null
  }

  async visited(db: Queryable, runId: string): Promise<string[]> {
    const { rows } = await db.query<{ station: string }>(
      `select distinct station from run_history_view where run_id = $1`,
      [runId],
    )
    return rows.map((r) => r.station)
  }

  async refusals(db: Queryable, attemptId: string): Promise<string[]> {
    const { rows } = await db.query<{ reason: string }>(
      `select reason from v_attempt_refusals where attempt_id = $1`,
      [attemptId],
    )
    return rows.map((r) => r.reason.replace(/^core\/gateway:/, ''))
  }

  async usage(db: Queryable, attemptId: string): Promise<{ tokens: number; zeroTraffic: boolean }> {
    const { rows } = await db.query<{ tokens: string | null }>(
      `select (coalesce(tokens_in, 0) + coalesce(tokens_out, 0))::text as tokens from v_usage_by_attempt where attempt_id = $1`,
      [attemptId],
    )
    const t = Number(rows[0]?.tokens ?? 0)
    return { tokens: t, zeroTraffic: t === 0 }
  }

  async run(
    db: Queryable,
    runId: string,
  ): Promise<{
    id: string
    ticket_ref: string
    repo: string
    plan_id: string | null
    workflow_name: string
    workflow_version: number
    created_by: string
  } | null> {
    const { rows } = await db.query<{
      id: string
      ticket_ref: string
      repo: string
      plan_id: string | null
      workflow_name: string
      workflow_version: number
      created_by: string
    }>(
      `select id, ticket_ref, repo, plan_id, workflow_name, workflow_version, created_by from run where id = $1`,
      [runId],
    )
    return rows[0] ?? null
  }
}
