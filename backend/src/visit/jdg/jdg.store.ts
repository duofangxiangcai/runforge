import type { Pool, PoolClient } from 'pg'
import type { FactValue, Finding, FindingRef } from '../ph/sdk'
import type { NotRunReason, StoredVerdict } from './jdg.types'
import { isUuid } from '../../core/util/uuid'

// JDG's tables (jdg.schema.ts). Every write is its own short statement or transaction (JDG §5); the
// Panel state row is locked only to open and to fold a round.

export interface VerdictRow {
  key: string
  runId: string
  planId: string | null
  gateId: string
  pluginId: string | null
  pluginFingerprint: string | null
  commandProfile: string | null
  image: string
  treeHash: string
  treeScope: 'whole' | 'code-no-ci'
  side: 'change' | 'baseline'
  peerHeads: Array<{ repo: string; sha: string }>
  outcome: 'passed' | 'red' | 'notRun'
  notRun: NotRunReason | null
  findings: Finding[]
  facts: FactValue[]
  flipped: FindingRef[]
  producedBy: string
}

export interface LaneRow {
  lane: string
  try: 1 | 2
  status: 'open' | 'verdict' | 'noVerdict' | 'refused' | 'notRun' | 'aborted'
  cause: string | null
  verdict: {
    passed: boolean
    findings: Finding[]
    questionOf: Record<string, string>
    escalate?: { why: string }
  } | null
  late: boolean
}

export interface OverrideRow {
  findingRef: string
  actionRecordId: string
  severity: string | null
  contentHash: string | null
}

export interface PanelStateRow {
  chainId: string
  lanesRun: string[]
  openFindings: Array<{ lane: string; ref: FindingRef }>
  rejections: Array<{ findingRef: FindingRef; reason: string }>
  roundNo: number
  roundState: 'idle' | 'reviewing' | 'folding'
  deferredSince: string | null
}

export class JdgStore {
  constructor(readonly pool: Pool) {}

  async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect()
    try {
      await c.query('begin')
      const out = await fn(c)
      await c.query('commit')
      c.release()
      return out
    } catch (err) {
      await c.query('rollback').catch(() => undefined)
      c.release(err instanceof Error ? err : true)
      throw err
    }
  }

  // ---------------- verdicts ----------------

  async getVerdict(key: string): Promise<VerdictRow | null> {
    const { rows } = await this.pool.query(`select * from verdict where verdict_key = $1`, [key])
    const r = rows[0]
    if (!r) return null
    return {
      key: r.verdict_key,
      runId: r.run_id,
      planId: r.plan_id,
      gateId: r.gate_id,
      pluginId: r.plugin_id,
      pluginFingerprint: r.plugin_fingerprint,
      commandProfile: r.command_profile,
      image: r.image,
      treeHash: r.tree_hash,
      treeScope: r.tree_scope,
      side: r.side,
      peerHeads: r.peer_heads,
      outcome: r.outcome,
      notRun: r.not_run_reason,
      findings: r.findings,
      facts: r.facts,
      flipped: r.flipped,
      producedBy: r.produced_by,
    }
  }

  async hasVerdicts(keys: string[]): Promise<Set<string>> {
    if (keys.length === 0) return new Set()
    const { rows } = await this.pool.query<{ verdict_key: string }>(
      `select verdict_key from verdict where verdict_key = any($1)`,
      [keys],
    )
    return new Set(rows.map((r) => r.verdict_key))
  }

  // JDG §5: first insert wins; the loser reads the winner (identical by construction).
  // `replace` (a rejudge, K-194): the fresh evaluation supersedes the stored row.
  async putVerdict(v: VerdictRow, replace = false): Promise<VerdictRow> {
    await this.pool.query(
      `insert into verdict (verdict_key, run_id, plan_id, gate_id, plugin_id, plugin_fingerprint, command_profile,
         image, tree_hash, tree_scope, side, peer_heads, outcome, not_run_reason, findings, facts, flipped, produced_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
       on conflict (verdict_key) do ${
         replace
           ? `update set outcome = excluded.outcome, not_run_reason = excluded.not_run_reason, findings = excluded.findings,
              facts = excluded.facts, flipped = excluded.flipped, produced_by = excluded.produced_by, created_at = now()`
           : 'nothing'
       }`,
      [
        v.key,
        v.runId,
        v.planId,
        v.gateId,
        v.pluginId,
        v.pluginFingerprint,
        v.commandProfile,
        v.image,
        v.treeHash,
        v.treeScope,
        v.side,
        JSON.stringify(v.peerHeads),
        v.outcome,
        v.notRun,
        JSON.stringify(v.findings),
        JSON.stringify(v.facts),
        JSON.stringify(v.flipped),
        v.producedBy,
      ],
    )
    return (await this.getVerdict(v.key)) ?? v
  }

  async putUnkeyed(
    v: StoredVerdict & { runId: string | null; chainId: string; attemptId: string },
  ): Promise<void> {
    await this.pool.query(
      `insert into verdict_unkeyed (run_id, chain_id, gate_id, attempt_id, plugin_fingerprint, outcome, not_run_reason,
         findings, facts, human_action) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        isUuid(v.runId) ? v.runId : null,
        v.chainId,
        v.gateId,
        v.attemptId,
        v.pluginFingerprint,
        v.outcome,
        v.notRun ?? null,
        JSON.stringify(v.findings),
        JSON.stringify(v.facts),
        v.human?.actionRecordId ?? null,
      ],
    )
  }

  // A released HumanGate stays recorded for the chain: the next runChain does not ask again.
  async humanVerdict(chainId: string, gateId: string): Promise<string | null> {
    const { rows } = await this.pool.query<{ human_action: string }>(
      `select human_action from verdict_unkeyed where chain_id = $1 and gate_id = $2 and human_action is not null
        order by id desc limit 1`,
      [chainId, gateId],
    )
    return rows[0]?.human_action ?? null
  }

  async putBlobEvidence(
    runScope: string,
    runId: string,
    gateId: string,
    fp: string,
    byBlob: Record<string, unknown>,
  ): Promise<void> {
    for (const [blob, evidence] of Object.entries(byBlob)) {
      await this.pool.query(
        `insert into verdict_blob_evidence (run_scope, gate_id, plugin_fingerprint, blob_sha, evidence, run_id)
         values ($1,$2,$3,$4,$5,$6) on conflict do nothing`,
        [runScope, gateId, fp, blob, JSON.stringify(evidence), runId],
      )
    }
  }

  async blobEvidence(runScope: string, gateId: string, fp: string): Promise<Map<string, unknown>> {
    const { rows } = await this.pool.query<{ blob_sha: string; evidence: unknown }>(
      `select blob_sha, evidence from verdict_blob_evidence where run_scope = $1 and gate_id = $2 and plugin_fingerprint = $3`,
      [runScope, gateId, fp],
    )
    return new Map(rows.map((r) => [r.blob_sha, r.evidence]))
  }

  // ---------------- audit and overrides ----------------

  async audit(
    attemptId: string,
    runId: string | null,
    gateId: string,
    event: string,
    detail: object = {},
  ): Promise<void> {
    await this.pool.query(
      `insert into gate_audit (attempt_id, run_id, gate_id, event, detail) values ($1,$2,$3,$4,$5)`,
      [attemptId, isUuid(runId) ? runId : null, gateId, event, JSON.stringify(detail)],
    )
  }

  async upsertOverrides(
    runId: string,
    entryKey: string,
    list: Array<{
      findingRef: FindingRef
      actionRecordId: string
      severity?: string
      contentHash?: string
    }>,
  ): Promise<void> {
    for (const o of list) {
      await this.pool.query(
        `insert into finding_override (run_id, entry_key, finding_ref, action_record_id, severity, content_hash)
         values ($1,$2,$3,$4,$5,$6) on conflict do nothing`,
        [
          runId,
          entryKey,
          o.findingRef,
          o.actionRecordId,
          o.severity ?? null,
          o.contentHash ?? null,
        ],
      )
    }
  }

  async overrides(runId: string, entryKey: string): Promise<OverrideRow[]> {
    const { rows } = await this.pool.query<{
      finding_ref: string
      action_record_id: string
      severity: string | null
      content_hash: string | null
    }>(
      `select finding_ref, action_record_id, severity, content_hash from finding_override
        where run_id = $1 and entry_key = $2 order by at`,
      [runId, entryKey],
    )
    return rows.map((r) => ({
      findingRef: r.finding_ref,
      actionRecordId: r.action_record_id,
      severity: r.severity,
      contentHash: r.content_hash,
    }))
  }

  // NEW-R3-4: an upstream resume voids the overrides of the Visit (VEX calls this).
  async clearOverrides(runId: string, entryKey: string): Promise<number> {
    const { rowCount } = await this.pool.query(
      `delete from finding_override where run_id = $1 and entry_key = $2`,
      [runId, entryKey],
    )
    return rowCount ?? 0
  }

  // ---------------- Panel ----------------

  async lockPanel(
    c: PoolClient,
    chainId: string,
    init: { runId: string | null; entryKey: string; gateId: string },
  ): Promise<PanelStateRow> {
    await c.query(
      `insert into panel_state (chain_id, run_id, entry_key, gate_id) values ($1,$2,$3,$4) on conflict do nothing`,
      [chainId, isUuid(init.runId) ? init.runId : null, init.entryKey, init.gateId],
    )
    const { rows } = await c.query(`select * from panel_state where chain_id = $1 for update`, [
      chainId,
    ])
    const r = rows[0]
    return {
      chainId,
      lanesRun: r.lanes_run,
      openFindings: r.open_findings,
      rejections: r.rejections,
      roundNo: r.round_no,
      roundState: r.round_state,
      deferredSince: r.deferred_since ? new Date(r.deferred_since).toISOString() : null,
    }
  }

  async openRound(
    c: PoolClient,
    st: PanelStateRow,
    lanes: string[],
    rejections: PanelStateRow['rejections'],
  ): Promise<number> {
    const roundNo = st.roundNo + 1
    await c.query(
      `update panel_state set lanes_run = $2, round_no = $3, round_state = 'reviewing', rejections = $4,
              version = version + 1 where chain_id = $1`,
      [st.chainId, lanes, roundNo, JSON.stringify(rejections)],
    )
    for (const lane of lanes) {
      await c.query(
        `insert into panel_lane_result (chain_id, round_no, lane, try, status) values ($1,$2,$3,1,'open')
         on conflict do nothing`,
        [st.chainId, roundNo, lane],
      )
    }
    return roundNo
  }

  async laneRows(chainId: string, roundNo: number): Promise<LaneRow[]> {
    const { rows } = await this.pool.query(
      `select lane, try, status, cause, verdict, late from panel_lane_result where chain_id = $1 and round_no = $2
        order by lane, try`,
      [chainId, roundNo],
    )
    return rows.map((r) => ({
      lane: r.lane,
      try: r.try,
      status: r.status,
      cause: r.cause,
      verdict: r.verdict,
      late: r.late,
    }))
  }

  async openTry2(chainId: string, roundNo: number, lane: string): Promise<void> {
    await this.pool.query(
      `insert into panel_lane_result (chain_id, round_no, lane, try, status) values ($1,$2,$3,2,'open') on conflict do nothing`,
      [chainId, roundNo, lane],
    )
  }

  // A Hold(failure) released after a gateway refusal reruns the refused Lane (same try).
  async reopenRefused(chainId: string, roundNo: number): Promise<number> {
    const { rowCount } = await this.pool.query(
      `update panel_lane_result set status = 'open', cause = null where chain_id = $1 and round_no = $2 and status = 'refused'`,
      [chainId, roundNo],
    )
    return rowCount ?? 0
  }

  async setLane(
    chainId: string,
    roundNo: number,
    lane: string,
    tryNo: 1 | 2,
    r: {
      status: LaneRow['status']
      cause?: string | null
      verdict?: LaneRow['verdict']
      usageRef?: string | null
      late?: boolean
    },
  ): Promise<void> {
    await this.pool.query(
      `update panel_lane_result set status = $5, cause = $6, verdict = $7, usage_ref = coalesce($8, usage_ref),
              late = $9, finished_at = now()
        where chain_id = $1 and round_no = $2 and lane = $3 and try = $4`,
      [
        chainId,
        roundNo,
        lane,
        tryNo,
        r.status,
        r.cause ?? null,
        r.verdict ? JSON.stringify(r.verdict) : null,
        r.usageRef ?? null,
        r.late ?? false,
      ],
    )
  }

  async markStarted(chainId: string, roundNo: number, lane: string, tryNo: 1 | 2): Promise<void> {
    await this.pool.query(
      `update panel_lane_result set started_at = now() where chain_id = $1 and round_no = $2 and lane = $3 and try = $4`,
      [chainId, roundNo, lane, tryNo],
    )
  }

  async setDeferred(chainId: string, on: boolean): Promise<string | null> {
    const { rows } = await this.pool.query<{ deferred_since: Date | null }>(
      `update panel_state set deferred_since = case when $2 then coalesce(deferred_since, now()) else null end
        where chain_id = $1 returning deferred_since`,
      [chainId, on],
    )
    return rows[0]?.deferred_since ? new Date(rows[0].deferred_since).toISOString() : null
  }

  async closeRound(
    c: PoolClient,
    chainId: string,
    openFindings: PanelStateRow['openFindings'],
  ): Promise<void> {
    await c.query(
      `update panel_state set round_state = 'idle', open_findings = $2, deferred_since = null, version = version + 1
        where chain_id = $1`,
      [chainId, JSON.stringify(openFindings)],
    )
  }

  // Restart (JDG §9.4 late verdicts): an in-flight Lane call of a round already decided is lost, its
  // open row is closed as aborted (never charged).
  async abortOrphanedLanes(): Promise<number> {
    const { rowCount } = await this.pool.query(
      `update panel_lane_result l set status = 'aborted', finished_at = now()
         from panel_state s
        where l.chain_id = s.chain_id and l.status = 'open'
          and (l.round_no < s.round_no or s.round_state = 'idle')`,
    )
    return rowCount ?? 0
  }

  // core/source/late-verdicts: the late Lane rows of (run, gate).
  async lateVerdicts(
    runId: string,
    station: string,
    gate: string,
  ): Promise<Array<{ entryKey: string; lane: string; verdict: unknown; arrivedAt: string }>> {
    const { rows } = await this.pool.query(
      `select s.entry_key, l.lane, l.verdict, l.finished_at from panel_lane_result l
         join panel_state s on s.chain_id = l.chain_id
        where s.run_id = $1 and s.gate_id like $2 || '/%/' || $3 and l.late and l.status = 'verdict'
        order by l.finished_at`,
      [runId, station, gate],
    )
    return rows.map((r) => ({
      entryKey: r.entry_key,
      lane: r.lane,
      verdict: r.verdict,
      arrivedAt: new Date(r.finished_at).toISOString(),
    }))
  }

  async recentRefusals(windowS: number): Promise<number> {
    const { rows } = await this.pool.query<{ n: string }>(
      `select count(*)::text as n from panel_lane_result where status = 'refused' and finished_at > now() - make_interval(secs => $1)`,
      [windowS],
    )
    return Number(rows[0]?.n ?? 0)
  }
}
