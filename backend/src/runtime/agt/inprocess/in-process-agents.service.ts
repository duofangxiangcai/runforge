import { Inject, Injectable, Logger, Optional, type OnModuleInit } from '@nestjs/common'
import type { Pool } from 'pg'
import { PG_POOL } from '../../../core/db/database.module'
import { errorMessage } from '../../../core/util/error-message'
import { DrainLoops, withTransaction } from '../../../engine/shell/drain-loop'
import { notify } from '../../../engine/shell/wake'
import type {
  AgtFailureReason,
  FileChange,
  InProcessRequest,
  InProcessResult,
  UndoLog,
} from '../agt.types'
import {
  AGT_SHED_PORT,
  DOCS_RUN_PORT,
  MODEL_ROUTE_PORT,
  type AgtShedPort,
  type DocsRunPort,
  type ModelRoutePort,
} from '../model-route.port'
import { AgentRegistryService } from '../registry/agent-registry.service'
import { validateChangeSet } from './changeset'

// In-process Agent calls (AGT.md §3 state machine, §5): a persisted, bounded run queue with a frozen
// snapshot per row, a pool of workers claiming with FOR UPDATE SKIP LOCKED, `running` rows found at
// start going back to `queued`. A call is admitted first; one that is not admitted never reaches MGW.

export interface InProcessConfig {
  workers: number
  queueBound: number
  timeoutSec: number
  transportRetry: number
}
export const DEFAULT_INPROCESS: InProcessConfig = {
  workers: 2,
  queueBound: 50,
  timeoutSec: 90,
  transportRetry: 1,
}
export const INPROCESS_CHANNEL = 'inprocess_run'

interface Snapshot {
  input: unknown
  purposes: string[]
  model: string
  version: string
  attribution: InProcessRequest['attribution']
  withFileTools?: { repoRef: string }
  writableScope: string[]
}

interface RunRow {
  id: string
  agent_id: string
  usage: string
  snapshot: Snapshot
  state: string
  output: unknown
  refusal_reasons: string[]
  undo_log: UndoLog | null
  failure_reason: AgtFailureReason | null
}

const asPrompt = (input: unknown): { system: string; user: string } => {
  const i = input as { system?: unknown; user?: unknown } | null
  if (i && typeof i.system === 'string' && typeof i.user === 'string')
    return { system: i.system, user: i.user }
  return { system: '', user: typeof input === 'string' ? input : JSON.stringify(input) }
}

@Injectable()
export class InProcessAgentsService implements OnModuleInit {
  private readonly log = new Logger(InProcessAgentsService.name)
  private readonly route: ModelRoutePort
  private readonly waiters = new Map<string, () => void>()

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly registry: AgentRegistryService,
    @Optional() @Inject(MODEL_ROUTE_PORT) route?: ModelRoutePort,
    @Optional() private readonly loops?: DrainLoops,
    @Optional() @Inject(DOCS_RUN_PORT) private readonly docsRun?: DocsRunPort,
    @Optional() @Inject(AGT_SHED_PORT) private readonly shed?: AgtShedPort,
    @Optional() private readonly cfg: InProcessConfig = DEFAULT_INPROCESS,
  ) {
    if (!route) throw new Error('InProcessAgents needs a ModelRoutePort (MGW)')
    this.route = route
  }

  async onModuleInit(): Promise<void> {
    if (!this.pool || !this.loops) return
    // Tables come from the schema registry (applied by EngineShellModule in its own onModuleInit).
    await this.recover()
    for (let i = 0; i < this.cfg.workers; i++) {
      await this.loops.start({
        name: `agt.inprocess.${i}`,
        intervalS: 5,
        liveness: false, // a bulkhead pool: a stall alerts but never fails /livez
        wakeChannels: [INPROCESS_CHANNEL],
        step: () => this.step(),
      })
    }
  }

  /** `running` rows at start have no persisted output: they go back to the queue. */
  async recover(): Promise<number> {
    const r = await this.pool.query(
      `update inprocess_run set state='queued', started_at=null where state='running'`,
    )
    return r.rowCount ?? 0
  }

  async run(req: InProcessRequest): Promise<InProcessResult> {
    if (req.usage === 'advisor' && this.shed && (await this.shed.level()) >= 1)
      return { status: 'busy' }
    const admitted = await this.registry.admit({
      agentId: req.agentId,
      usage: req.usage,
      correlation: { runId: req.attribution.runId },
    })
    const row = this.registry.row(req.agentId)
    const snapshot: Snapshot = {
      input: req.input,
      purposes: row?.purposes ?? [],
      model: admitted.status === 'refused' ? '' : admitted.model,
      version: admitted.status === 'refused' ? '' : admitted.version,
      attribution: req.attribution,
      ...(req.withFileTools ? { withFileTools: req.withFileTools } : {}),
      writableScope: row?.guardrail?.writableScope ?? [],
    }
    if (admitted.status === 'refused') {
      const id = await this.insertFinished(req, snapshot, admitted.reason)
      return { status: 'failed', runRecordId: id, reason: admitted.reason }
    }
    // Bounded queue: the insert itself checks the count. ponytail: two concurrent callers can both pass
    // the count and overshoot the bound by the number of racers; a counter row if that ever matters.
    const ins = await this.pool.query<{ id: string }>(
      `insert into inprocess_run (agent_id, version, usage, snapshot, state, run_id, ticket_id, action_id)
       select $1,$2,$3,$4::jsonb,'queued',$5,$6,$7
        where (select count(*) from inprocess_run where state='queued') < $8
       returning id`,
      [
        req.agentId,
        admitted.version,
        req.usage,
        JSON.stringify(snapshot),
        req.attribution.runId ?? null,
        req.attribution.ticketId ?? null,
        req.attribution.actionId ?? null,
        this.cfg.queueBound,
      ],
    )
    if (ins.rows.length === 0) return { status: 'busy' }
    const id = ins.rows[0].id
    await notify(this.pool, INPROCESS_CHANNEL, id)
    return this.await(id)
  }

  private async insertFinished(
    req: InProcessRequest,
    snapshot: Snapshot,
    reason: AgtFailureReason,
  ): Promise<string> {
    const r = await this.pool.query<{ id: string }>(
      `insert into inprocess_run (agent_id, version, usage, snapshot, state, ended_at, failure_reason, run_id, ticket_id, action_id)
       values ($1,$2,$3,$4::jsonb,'failed',now(),$5,$6,$7,$8) returning id`,
      [
        req.agentId,
        snapshot.version,
        req.usage,
        JSON.stringify(snapshot),
        reason,
        req.attribution.runId ?? null,
        req.attribution.ticketId ?? null,
        req.attribution.actionId ?? null,
      ],
    )
    return r.rows[0].id
  }

  // Resolved by the worker in this process, with a poll as the fallback (another instance, a lost wake).
  private async await(id: string): Promise<InProcessResult> {
    const deadline = Date.now() + (this.cfg.timeoutSec * (this.cfg.transportRetry + 1) + 120) * 1000
    for (;;) {
      const r = await this.pool.query<RunRow>(`select * from inprocess_run where id=$1`, [id])
      const row = r.rows[0]
      if (row && !['queued', 'running'].includes(row.state)) return this.resultOf(row)
      if (Date.now() > deadline)
        return { status: 'failed', runRecordId: id, reason: 'core/agent:inprocess-transient' }
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 1000)
        this.waiters.set(id, () => {
          clearTimeout(t)
          resolve()
        })
      })
      this.waiters.delete(id)
    }
  }

  private resultOf(row: RunRow): InProcessResult {
    switch (row.state) {
      case 'done':
        return {
          status: 'ok',
          runRecordId: row.id,
          output: row.output,
          ...(row.undo_log
            ? { changes: { applied: row.output as FileChange[], undo: row.undo_log } }
            : {}),
        }
      case 'refused':
        return { status: 'refused', runRecordId: row.id, reasons: row.refusal_reasons }
      default:
        return {
          status: 'failed',
          runRecordId: row.id,
          reason: row.failure_reason ?? 'core/agent:inprocess-transient',
        }
    }
  }

  /** One worker step: claim one queued row, run it outside the claim transaction, store the outcome. */
  async step(): Promise<number> {
    const claimed = await withTransaction(this.pool, async (tx) => {
      const r = await tx.query<RunRow>(
        `select * from inprocess_run where state='queued' order by queued_at for update skip locked limit 1`,
      )
      if (r.rows.length === 0) return null
      await tx.query(`update inprocess_run set state='running', started_at=now() where id=$1`, [
        r.rows[0].id,
      ])
      return r.rows[0]
    })
    if (!claimed) return 0
    try {
      await this.execute(claimed)
    } catch (err) {
      this.log.warn(`run ${claimed.id} crashed: ${errorMessage(err)}`)
      await this.finish(claimed.id, 'failed', { failure: 'core/agent:inprocess-transient' })
    }
    this.waiters.get(claimed.id)?.()
    return 1
  }

  private async execute(row: RunRow): Promise<void> {
    const snap = row.snapshot
    const { system, user } = asPrompt(snap.input)
    const purpose = snap.purposes[0] ?? ''
    const ctx = {
      attribution: { ...snap.attribution, agentId: row.agent_id, agentVersion: snap.version },
    }
    if (snap.withFileTools) return this.executeWithFiles(row, snap, { system, user, purpose })
    const text = await this.callWithRetry(ctx, { purpose, model: snap.model, system, user })
    if (text === null)
      return this.finish(row.id, 'failed', { failure: 'core/agent:inprocess-transient' })
    await this.finish(row.id, 'done', { output: text })
  }

  // transportRetry: a thrown call is retried that many times, then the run fails (infra-retry is the caller's).
  private async callWithRetry(
    ctx: { attribution: Snapshot['attribution'] & { agentId: string; agentVersion: string } },
    req: { purpose: string; model: string; system: string; user: string },
  ): Promise<string | null> {
    for (let attempt = 0; attempt <= this.cfg.transportRetry; attempt++) {
      try {
        const r = await this.route.call(ctx, { ...req, timeoutMs: this.cfg.timeoutSec * 1000 })
        return r.text
      } catch (err) {
        this.log.warn(`in-process call failed (try ${attempt + 1}): ${errorMessage(err)}`)
      }
    }
    return null
  }

  private async executeWithFiles(
    row: RunRow,
    snap: Snapshot,
    p: { system: string; user: string; purpose: string },
  ): Promise<void> {
    const transient = (): Promise<void> =>
      this.finish(row.id, 'failed', { failure: 'core/agent:inprocess-transient' })
    const port = this.docsRun
    if (!port) return transient()
    const ws = await port.request()
    if ('busy' in ws) return transient() // CAP has no docs-run space: the caller retries
    try {
      const proposed = await port.runAgent(ws.workspaceId, {
        agentId: row.agent_id,
        version: snap.version,
        system: p.system,
        user: p.user,
        model: snap.model,
        purpose: p.purpose,
      })
      const check = validateChangeSet(proposed.changes, snap.writableScope)
      if (!check.ok) return this.finish(row.id, 'refused', { reasons: check.reasons })
      const undo = await port.applyChangeSet(ws.workspaceId, check.changes)
      // The undo log is stored in the same statement that marks the run done.
      await this.finish(row.id, 'done', { output: check.changes, undo })
    } catch (err) {
      this.log.warn(`file-tool run ${row.id} failed: ${errorMessage(err)}`)
      await transient()
    } finally {
      await port
        .release(ws.workspaceId)
        .catch((e) => this.log.warn(`release failed: ${errorMessage(e)}`))
    }
  }

  private async finish(
    id: string,
    state: 'done' | 'refused' | 'failed',
    o: { output?: unknown; undo?: UndoLog; reasons?: string[]; failure?: AgtFailureReason },
  ): Promise<void> {
    await this.pool.query(
      `update inprocess_run set state=$2, ended_at=now(), output=$3::jsonb, undo_log=$4::jsonb,
              refusal_reasons=$5, failure_reason=$6 where id=$1`,
      [
        id,
        state,
        o.output === undefined ? null : JSON.stringify(o.output),
        o.undo === undefined ? null : JSON.stringify(o.undo),
        o.reasons ?? [],
        o.failure ?? null,
      ],
    )
  }

  /** Erasure by ticket (D-13.6): the frozen inputs carry ticket content. */
  async eraseTicket(ticketId: string): Promise<number> {
    const r = await this.pool.query(`delete from inprocess_run where ticket_id=$1`, [ticketId])
    return r.rowCount ?? 0
  }
}
