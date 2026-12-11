import { Logger } from '@nestjs/common'
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import type { AlertCause } from '../../edges/hlt/alert-causes'
import type { ArtifactStore } from '../../edges/sto/artifact.store'
import type { LedgerStore } from '../../edges/sto/ledger.store'
import type { PluginHost } from '../../visit/ph'
import { errorMessage } from '../../core/util/error-message'
import type { LoopAccounting } from '../la/loop-accounting'
import {
  refString,
  type ResolvedEffect,
  type ResolvedWorkflow,
  type VersionRef,
} from '../wfr/resolved'
import type { WorkflowRegistry } from '../wfr/workflow-registry'
import { applyPlan, DuplicateEventKey, HoldEvidenceUnwritable, VersionConflict } from './apply-plan'
import { Decider, RepinNeeded, Short, type InTxAbortRequest } from './decide'
import {
  SCHEMA_VERSION,
  type EffectOutcomeKind,
  type HoldRow,
  type MoveRequest,
  type MoveResult,
  type ReconcileOptions,
  type ResolvedRoute,
  type RunRow,
} from './eng.types'
import { loadArtifact, runInternalEffect } from './internal-effect'
import { EngMetrics } from './eng-metrics'
import { InTxEffectFailed, InTxVersionMismatch, type MovePlan, type Step } from './move-plan'

// ENG — the Run engine (ENG.md). The only writer of Run state: reconcile = one transaction in the
// fixed order of §5.1. Calls only WFR, PH, LA, STO, HLT (FF-10).

export type WfrPort = Pick<
  WorkflowRegistry,
  'get' | 'active' | 'hasStation' | 'preload' | 'checkPinned'
>
export interface HealthPort {
  inOutage(subject: string): boolean
  raise(subject: string, cause: AlertCause, evidence: Record<string, unknown>): Promise<unknown>
}
export interface EngineDeps {
  pool: Pool
  ph: PluginHost
  la: LoopAccounting
  wfr: WfrPort
  ledger: LedgerStore
  artifacts: ArtifactStore
  hlt: HealthPort | null
  remindTimezone: string
  multiRepo: boolean // WORKFLOW_MULTI_REPO (K-280), default false
}

type CreateRunReq = {
  workflow: string
  ticket: { ref: string } | { synthetic: true }
  repo: string
  by: { kind: 'intake'; eventKey: string } | { kind: 'human'; principal: string }
  startFresh?: { previousRunId: string }
}

export class RunEngine {
  private readonly logger = new Logger('ENG')
  /** Steps of the last committed move (FF-26 selfcheck). */
  lastTrace: Step[] = []
  readonly metrics = new EngMetrics()

  constructor(private readonly d: EngineDeps) {}

  // ------------------------------------------------------------------ reconcile

  async reconcile(req: MoveRequest, opts: ReconcileOptions = {}): Promise<MoveResult> {
    const res = await this.move(req, opts)
    if (
      res.kind === 'aborted' &&
      res.why === 'inTxEffectFailed' &&
      res.effect &&
      'entryKey' in req
    ) {
      // §5.4 tx2: the move rolled back; the count must survive (K-019). Counted once here, never by the requester.
      const follow = await this.move(
        {
          kind: 'inTxAbort',
          runId: req.runId,
          entryKey: req.entryKey,
          effect: res.effect,
          refusal: res.refusal ?? '',
        },
        {},
      )
      return { ...res, counted: follow.kind === 'held' ? 'held' : 'counted' }
    }
    return res
  }

  private async move(
    req: MoveRequest | InTxAbortRequest,
    opts: ReconcileOptions,
  ): Promise<MoveResult> {
    const started = process.hrtime.bigint()
    const res = await this.moveOnce(req, opts)
    this.metrics.observe(req.kind, res, Number(process.hrtime.bigint() - started) / 1e9)
    return res
  }

  private async moveOnce(
    req: MoveRequest | InTxAbortRequest,
    opts: ReconcileOptions,
  ): Promise<MoveResult> {
    const client = await this.d.pool.connect()
    const trace: Step[] = []
    try {
      await client.query('begin')
      await client.query(`set local statement_timeout = '5s'`)
      await client.query(`set local lock_timeout = '2s'`)
      const res = await this.inTx(client, req, opts, trace)
      if (res.commit) {
        await client.query('commit')
        this.lastTrace = trace
        await res.after?.()
      } else {
        await client.query('rollback')
      }
      this.log(req, res.result)
      return res.result
    } catch (err) {
      await client.query('rollback').catch(() => undefined)
      const result = this.failed(err)
      if (!result) throw err
      this.log(req, result)
      return result
    } finally {
      client.release()
    }
  }

  private failed(err: unknown): MoveResult | null {
    if (err instanceof VersionConflict) return { kind: 'versionConflict' }
    if (err instanceof DuplicateEventKey) return { kind: 'noop', why: 'duplicateEventKey' }
    if (err instanceof HoldEvidenceUnwritable)
      return { kind: 'aborted', why: 'holdEvidenceUnwritable', detail: err.message }
    if (err instanceof InTxVersionMismatch)
      return {
        kind: 'aborted',
        why: 'inTxVersionMismatch',
        detail: err.message,
        effect: err.effect,
      }
    if (err instanceof InTxEffectFailed) {
      return {
        kind: 'aborted',
        why: 'inTxEffectFailed',
        detail: err.message,
        effect: err.effect,
        refusal: err.refusal,
      }
    }
    const code = (err as { code?: string })?.code
    if (code === '23505' && /run_open_ticket_repo|plan_member/.test(errorMessage(err)))
      return { kind: 'versionConflict' }
    return null
  }

  private async inTx(
    tx: PoolClient,
    req: MoveRequest | InTxAbortRequest,
    opts: ReconcileOptions,
    trace: Step[],
  ): Promise<{ commit: boolean; result: MoveResult; after?: () => Promise<void> }> {
    const run = await this.loadRun(tx, req.runId)
    const eventKey = 'eventKey' in req ? (req.eventKey ?? null) : null
    if (eventKey) {
      const dup = await tx.query(`select 1 from run_history where run_id = $1 and event_key = $2`, [
        run.id,
        eventKey,
      ])
      if (dup.rowCount) return { commit: false, result: { kind: 'noop', why: 'duplicateEventKey' } }
    }
    if (
      'entryKey' in req &&
      req.entryKey &&
      req.entryKey !== run.entry_key &&
      req.kind !== 'inTxAbort'
    ) {
      return { commit: false, result: { kind: 'staleSignal' } }
    }
    if (req.kind === 'inTxAbort' && req.entryKey !== run.entry_key)
      return { commit: false, result: { kind: 'staleSignal' } }
    let v: ResolvedWorkflow
    try {
      v = await this.d.wfr.get({ name: run.workflow_name, version: run.workflow_version })
    } catch (err) {
      if (req.kind === 'dispatch')
        return {
          commit: false,
          result: {
            kind: 'deferred',
            cause: { kind: 'declarationUnreadable', error: errorMessage(err) },
          },
        }
      throw err
    }
    const h0 = await this.openHold(tx, run.id)
    // LA §3.3 breached → within: the Admin cost raise lands in the release's own transaction, before decide reads
    // costExhausted, so the resume dispatches instead of re-holding (and rolls back with the move if it does not commit).
    if (
      req.kind === 'release' &&
      req.costLimit !== undefined &&
      req.by.kind === 'human' &&
      h0?.id === req.holdId
    ) {
      await this.d.la.raiseCostBudget(tx, run.id, req.costLimit, req.by.principal)
    }
    const decider = new Decider(this.deps(tx), run, v, h0, eventKey)
    let plan: MovePlan
    try {
      plan = await decider.decide(req)
    } catch (err) {
      if (err instanceof Short) return { commit: false, result: err.result }
      if (!(err instanceof RepinNeeded) || req.kind !== 'human') throw err
      const ok = await this.d.wfr
        .hasStation({ name: run.workflow_name, version: err.target }, run.station)
        .catch(() => false)
      if (!ok) return { commit: false, result: { kind: 'refused', why: 'repinConflict' } }
      decider.repin(err.target, req.principal)
      plan = decider.plan
    }
    const { outboxIds } = await applyPlan(tx, plan, this.d.la, opts, trace)
    if (decider.relay) await this.relayPlan(tx, run.id, v, decider.relay)
    await this.planHooks(tx, plan.run, req.kind === 'human' ? req.principal : null)
    const result = withOutbox(plan.result, outboxIds)
    const ended = decider.endedFailure
    return {
      commit: true,
      result,
      after:
        ended && this.d.hlt
          ? async () => {
              await this.d.hlt
                ?.raise(`effect:${ended.effect}`, 'effect-failed-after-end', {
                  runId: run.id,
                  outboxId: ended.outboxId,
                  failureReason: ended.failureReason,
                  reason: 'core/engine:effect-failed-after-end',
                })
                .catch((e) => this.logger.warn(`HLT raise failed: ${errorMessage(e)}`))
            }
          : undefined,
    }
  }

  private deps(tx: PoolClient) {
    return {
      tx,
      ph: this.d.ph,
      la: this.d.la,
      ledger: this.d.ledger,
      artifacts: this.d.artifacts,
      inOutage: (s: string) => this.d.hlt?.inOutage(s) ?? false,
      remindTimezone: this.d.remindTimezone,
      multiRepo: this.d.multiRepo,
    }
  }

  private async loadRun(tx: PoolClient, runId: string): Promise<RunRow> {
    const { rows } = await tx.query<RunRow>(
      `select *, version::text as version from run where id = $1`,
      [runId],
    )
    if (!rows[0]) throw new Error(`run ${runId} not found`)
    return rows[0]
  }
  private async openHold(tx: PoolClient, runId: string): Promise<HoldRow | null> {
    const { rows } = await tx.query<HoldRow>(
      `select * from hold where run_id = $1 and released_at is null`,
      [runId],
    )
    return rows[0] ?? null
  }

  private log(req: { kind: string; runId: string }, res: MoveResult): void {
    this.logger.debug(`move runId=${req.runId} kind=${req.kind} result=${res.kind}`)
  }

  // ------------------------------------------------------------------ createRun

  async createRun(
    req: CreateRunReq,
    opts: ReconcileOptions = {},
  ): Promise<
    | { kind: 'created'; runId: string; entryKey: string }
    | { kind: 'activeRunExists'; runId: string }
    | { kind: 'workflowNotRegistered' }
  > {
    const v = await this.d.wfr.active(req.workflow)
    if (!v) return { kind: 'workflowNotRegistered' }
    const synthetic = 'synthetic' in req.ticket
    const ticketRef = 'ref' in req.ticket ? req.ticket.ref : `synthetic:${randomUUID()}`
    const existing = async () => {
      const { rows } = await this.d.pool.query<{ id: string }>(
        `select id from run where ticket_ref = $1 and repo = $2 and state in ('active','held')`,
        [ticketRef, req.repo],
      )
      return rows[0]?.id ?? null
    }
    const prior = await existing()
    if (prior) return { kind: 'activeRunExists', runId: prior }
    const by = req.by.kind === 'human' ? req.by.principal : `intake:${req.by.eventKey}`
    const client = await this.d.pool.connect()
    try {
      await client.query('begin')
      const trace: Step[] = []
      const id = await this.createRunInTx(
        client,
        {
          v,
          ticketRef,
          synthetic,
          repo: req.repo,
          by,
          station: v.start.entry,
          eventKey: req.by.kind === 'intake' ? req.by.eventKey : null,
          person: req.by.kind === 'human',
          startFresh: req.startFresh ?? null,
        },
        opts,
        trace,
      )
      await client.query('commit')
      this.lastTrace = trace
      return { kind: 'created', runId: id, entryKey: `${id}/1` }
    } catch (err) {
      await client.query('rollback').catch(() => undefined)
      if ((err as { code?: string }).code === '23505') {
        const again = await existing()
        if (again) return { kind: 'activeRunExists', runId: again }
      }
      throw err
    } finally {
      client.release()
    }
  }

  /** Inserts a Run and applies its first entry in the caller's transaction (createRun, Plan relay). */
  private async createRunInTx(
    tx: PoolClient,
    a: {
      v: ResolvedWorkflow
      ticketRef: string
      synthetic: boolean
      repo: string
      by: string
      station: string
      eventKey: string | null
      person: boolean
      startFresh?: { previousRunId: string } | null
      plan?: { id: string; index: number }
    },
    opts: ReconcileOptions,
    trace: Step[],
  ): Promise<string> {
    const id = randomUUID()
    await tx.query(
      `insert into run (id, ticket_ref, ticket_synthetic, repo, workflow_name, workflow_version, station, entry_key, visit_seq,
                        state, visit_stage, version, created_by, schema_version, plan_id, plan_index)
       values ($1::uuid, $2, $3, $4, $5, $6, $7, $1::text || '/0', 0, 'active', 'working', 0, $8, $9, $10, $11)`,
      [
        id,
        a.ticketRef,
        a.synthetic,
        a.repo,
        a.v.ref.name,
        a.v.ref.version,
        a.station,
        a.by,
        SCHEMA_VERSION,
        a.plan?.id ?? null,
        a.plan?.index ?? null,
      ],
    )
    if (a.v.budget?.cost)
      await this.d.la.setBudget(tx, {
        scope: { kind: 'run', runId: id },
        kind: 'cost',
        limit: a.v.budget.cost.amount,
      })
    const run = await this.loadRun(tx, id)
    const decider = new Decider(this.deps(tx), run, a.v, null, a.eventKey ?? `create:${id}`)
    const plan = await decider.enterFirst(
      a.person ? { kind: 'person', who: a.by } : { kind: 'engine', who: a.by },
    )
    if (plan.history)
      plan.history.payload = {
        ...plan.history.payload,
        created: true,
        startFresh: a.startFresh ?? null,
        plan: a.plan ?? null,
      }
    await applyPlan(tx, plan, this.d.la, opts, trace)
    return id
  }

  // ------------------------------------------------------------------ Plan (§6.1, K-280..K-288)

  /**
   * relayPlan(lead): creates every member whose condition now holds, on the move's RESULT state (fix-4):
   * leadNotDelegated once the lead stands at a `planLead` station; predecessorNotDone once the predecessor
   * member's Run entered `multiRepo.mergedAt`. providerFirst creates providers before consumers.
   */
  private async relayPlan(
    tx: PoolClient,
    leadId: string,
    v: ResolvedWorkflow,
    why: 'created' | 'memberMoved',
  ): Promise<void> {
    const decl = v.multiRepo
    if (!decl || !this.d.multiRepo) return
    const lead = await this.loadRun(tx, leadId)
    const { rows: plans } = await tx.query<{ id: string; status: string }>(
      `select id, status from plan where lead_run_id = $1 for update`,
      [leadId],
    )
    const plan = plans[0]
    if (!plan || plan.status !== 'active') return
    const leadStation = v.stations.find((s) => s.id === lead.station)
    const traits = v.stationRoles.find((r) => r.name === leadStation?.role)?.traits
    const delegated = (traits?.capabilities ?? []).includes('planLead')
    const { rows: members } = await tx.query<{
      group_id: string
      index: number
      repo: string
      role: string
      predecessor: string | null
      no_run_reason: string | null
      run_id: string | null
    }>(
      `select group_id, index, repo, role, predecessor, no_run_reason, run_id from plan_member where plan_id = $1
        order by case role when 'provider' then 0 else 1 end, index`,
      [plan.id],
    )
    const merged = async (groupId: string | null): Promise<boolean> => {
      const pred = members.find((m) => m.group_id === groupId)
      if (!pred?.run_id) return false
      const { rowCount } = await tx.query(
        `select 1 from run_history where run_id = $1 and kind = 'enter' and to_station = $2`,
        [pred.run_id, decl.mergedAt],
      )
      return (rowCount ?? 0) > 0
    }
    let waiting = false
    for (const m of members) {
      if (m.run_id) continue
      const ok =
        m.no_run_reason === 'leadNotDelegated'
          ? delegated
          : m.no_run_reason === 'predecessorNotDone'
            ? await merged(m.predecessor)
            : false
      if (!ok) {
        if (m.no_run_reason === 'leadNotDelegated') waiting = true
        continue
      }
      const memberId = await this.createRunInTx(
        tx,
        {
          v,
          ticketRef: lead.ticket_ref,
          synthetic: lead.ticket_synthetic,
          repo: m.repo,
          by: `plan:${plan.id}`,
          station: decl.memberEntry,
          eventKey: `relay:${plan.id}:${m.group_id}:${m.index}`,
          person: false,
          plan: { id: plan.id, index: m.index },
        },
        {},
        [],
      )
      await tx.query(
        `update plan_member set run_id = $4, no_run_reason = null where plan_id = $1 and group_id = $2 and index = $3`,
        [plan.id, m.group_id, m.index, memberId],
      )
    }
    // 3.3 "lead stopped before delegating": the create-plan move routed the lead elsewhere.
    if (why === 'created' && waiting && !delegated) {
      await tx.query(`update plan set status = 'stalled', version = version + 1 where id = $1`, [
        plan.id,
      ])
    }
  }

  /** Plan state follows its Runs (3.3): lead done → closed, lead cancelled → cancelled (+ members killed), member killed → stalled. */
  private async planHooks(tx: PoolClient, run: RunRow, principal: string | null): Promise<void> {
    if (run.state !== 'done' && run.state !== 'cancelled') return
    const { rows } = await tx.query<{ id: string; status: string; lead_run_id: string }>(
      `select id, status, lead_run_id from plan where (lead_run_id = $1 or id = $2) and status in ('active','stalled') for update`,
      [run.id, run.plan_id],
    )
    const plan = rows[0]
    if (!plan) return
    if (plan.lead_run_id === run.id) {
      await tx.query(`update plan set status = $2, version = version + 1 where id = $1`, [
        plan.id,
        run.state === 'done' ? 'closed' : 'cancelled',
      ])
      if (run.state !== 'cancelled') return
      // D-13.12: kill fans out to the members by default.
      const { rows: live } = await tx.query<{ id: string; entry_key: string }>(
        `select r.id, r.entry_key from plan_member m join run r on r.id = m.run_id
          where m.plan_id = $1 and r.state in ('active','held')`,
        [plan.id],
      )
      for (const m of live) {
        await this.inTx(
          tx,
          {
            kind: 'human',
            action: 'kill',
            runId: m.id,
            entryKey: m.entry_key,
            eventKey: `kill:plan:${plan.id}:${m.id}`,
            principal: principal ?? `plan:${plan.id}`,
          },
          {},
          [],
        )
      }
      return
    }
    if (run.state === 'cancelled' && plan.status === 'active') {
      await tx.query(`update plan set status = 'stalled', version = version + 1 where id = $1`, [
        plan.id,
      ])
    }
  }

  /** HAC-admitted Plan actions (K-285, F-047), one ENG transaction, decision record at step 6 (via onDecision). */
  async planAction(
    req: { planId: string; action: string; principal: string; args: Record<string, unknown> },
    opts: ReconcileOptions = {},
  ): Promise<MoveResult> {
    const started = process.hrtime.bigint()
    const client = await this.d.pool.connect()
    const done = (r: MoveResult): MoveResult => {
      this.metrics.observe('planAction', r, Number(process.hrtime.bigint() - started) / 1e9)
      return r
    }
    try {
      await client.query('begin')
      const { rows } = await client.query<{
        id: string
        status: string
        lead_run_id: string
        version: string
      }>(
        `select id, status, lead_run_id, version::text as version from plan where id = $1 for update`,
        [req.planId],
      )
      const plan = rows[0]
      if (!plan) throw new Error(`plan ${req.planId} not found`)
      const lead = await this.loadRun(client, plan.lead_run_id)
      const v = await this.d.wfr.get({ name: lead.workflow_name, version: lead.workflow_version })
      const decl = v.multiRepo
      if (!decl || !(req.action in decl.actions))
        throw new Error(`${req.action} is not a declared Plan action of ${v.ref.name}`)
      const mergedCount = async (): Promise<number> => {
        const { rows: n } = await client.query<{ n: number }>(
          `select count(distinct m.run_id)::int as n from plan_member m join run_history h on h.run_id = m.run_id
            where m.plan_id = $1 and h.kind = 'enter' and h.to_station = $2`,
          [plan.id, decl.mergedAt],
        )
        return n[0].n
      }
      const refuse = async (): Promise<MoveResult> => {
        await client.query('rollback')
        return done({ kind: 'refused', why: 'planConflict' })
      }
      const group = typeof req.args.groupId === 'string' ? req.args.groupId : null
      const record = async (): Promise<void> => {
        if (opts.onDecision) {
          await opts.onDecision(client, {
            runId: lead.id,
            kind: `plan.${req.action}`,
            eventKey: null,
            fromStation: lead.station,
            toStation: lead.station,
            entryKey: lead.entry_key,
            result: 'recorded',
          })
        }
      }
      let status = plan.status
      let result: MoveResult = { kind: 'recorded' }
      switch (req.action) {
        case 'confirmOrder':
          if (plan.status !== 'active') return refuse()
          await client.query(
            `update plan set interface_contract = coalesce(interface_contract, '{}'::jsonb) || $2 where id = $1`,
            [
              plan.id,
              JSON.stringify({
                confirmedOrder: req.args.order ?? null,
                confirmedBy: req.principal,
              }),
            ],
          )
          await record()
          break
        case 'dropGroup':
        case 'retryMember': {
          if (plan.status !== 'stalled' || !group) return refuse()
          const { rows: ms } = await client.query<{
            index: number
            role: string
            run_id: string | null
            state: string | null
          }>(
            `select m.index, m.role, m.run_id, r.state from plan_member m left join run r on r.id = m.run_id
              where m.plan_id = $1 and m.group_id = $2`,
            [plan.id, group],
          )
          if (!ms.length || ms.some((m) => m.state === 'active' || m.state === 'held'))
            return refuse()
          for (const m of ms) {
            await client.query(
              `update plan_member set run_id = null, no_run_reason = $4 where plan_id = $1 and group_id = $2 and index = $3`,
              [
                plan.id,
                group,
                m.index,
                req.action === 'dropGroup'
                  ? 'dropped'
                  : m.role === 'sequential' && m.index > 0
                    ? 'predecessorNotDone'
                    : 'leadNotDelegated',
              ],
            )
          }
          status = 'active'
          await client.query(`update plan set status = 'active' where id = $1`, [plan.id])
          await record()
          if (req.action === 'retryMember') await this.relayPlan(client, lead.id, v, 'memberMoved')
          break
        }
        case 'closePartial':
          if (plan.status !== 'stalled' || (await mergedCount()) < 1) return refuse()
          status = 'closed'
          await record()
          break
        case 'reselectRepoSet': {
          if (plan.status !== 'stalled' || (await mergedCount()) > 0) return refuse()
          const target = (decl.actions.reselectRepoSet as { target: string }).target
          status = 'cancelled'
          await client.query(`update plan set status = 'cancelled' where id = $1`, [plan.id])
          // The lead goes back to the declared station over the graph (generated send-back Transition, EI-6).
          const route: ResolvedRoute = {
            routeId: `plan:${plan.id}:reselect`,
            source: 'human',
            fault: null,
            target,
            targetIsSelf: target === lead.station,
            reopen: { artifacts: [], units: [] },
            charge: null,
            versionRef: `${v.ref.name}@${v.ref.version}`,
            resolvedAt: new Date().toISOString(),
          }
          const moved = await this.inTx(
            client,
            {
              kind: 'sendback',
              runId: lead.id,
              entryKey: lead.entry_key,
              eventKey: `plan:${plan.id}:reselect:${plan.version}`,
              route,
              origin: 'human',
            },
            opts,
            [],
          )
          if (!moved.commit) {
            await client.query('rollback')
            return done(moved.result)
          }
          result = moved.result
          break
        }
        default:
          throw new Error(`unknown Plan action ${req.action}`)
      }
      await client.query(`update plan set status = $2, version = version + 1 where id = $1`, [
        plan.id,
        status,
      ])
      await client.query(`select pg_notify('sweep_wake', $1)`, [lead.id])
      await client.query('commit')
      return done(result)
    } catch (err) {
      await client.query('rollback').catch(() => undefined)
      const r = this.failed(err)
      if (r) return done(r)
      throw err
    } finally {
      client.release()
    }
  }

  // ------------------------------------------------------------------ dispatchHold (§3.4, EI-10)

  async setDispatchHold(
    req: { workflow: string; on: boolean; reason: string; principal: string },
    opts: ReconcileOptions = {},
  ): Promise<{ kind: 'set' } | { kind: 'refused'; why: 'reasonMissing' }> {
    if (!req.reason.trim()) return { kind: 'refused', why: 'reasonMissing' }
    const client = await this.d.pool.connect()
    try {
      await client.query('begin')
      await client.query(`select 1 from dispatch_hold where workflow_name = $1 for update`, [
        req.workflow,
      ])
      const recordId = opts.onDecision
        ? await opts.onDecision(client, {
            runId: '',
            kind: 'dispatchHold',
            eventKey: null,
            fromStation: '',
            toStation: '',
            entryKey: '',
            result: 'recorded',
          })
        : null
      await client.query(
        `insert into dispatch_hold (workflow_name, is_on, reason, set_by, set_at, action_record_id) values ($1, $2, $3, $4, now(), $5)
         on conflict (workflow_name) do update set is_on = excluded.is_on, reason = excluded.reason, set_by = excluded.set_by,
                                                   set_at = now(), action_record_id = excluded.action_record_id`,
        [req.workflow, req.on, req.reason, req.principal, recordId],
      )
      if (!req.on) {
        // Every Run deferred by the hold gets a sweep wake (§3.4).
        await client.query(
          `select pg_notify('sweep_wake', id::text) from run
            where workflow_name = $1 and state in ('active','held') and deferral_cause->>'kind' = 'dispatchHold'`,
          [req.workflow],
        )
      }
      await client.query('commit')
      return { kind: 'set' }
    } catch (err) {
      await client.query('rollback').catch(() => undefined)
      throw err
    } finally {
      client.release()
    }
  }

  // ------------------------------------------------------------------ PendingItem actions (K-205)

  async actOnPendingItem(
    req: { pendingItemId: string; version: number; action: string; principal: string },
    opts: ReconcileOptions,
  ): Promise<
    | { kind: 'applied'; outbox: number[] }
    | { kind: 'versionConflict' }
    | Extract<MoveResult, { kind: 'aborted' }>
  > {
    const client = await this.d.pool.connect()
    try {
      await client.query('begin')
      const { rows: items } = await client.query<{ run_id: string | null; station: string }>(
        `select run_id, station from pending_item where id = $1`,
        [req.pendingItemId],
      )
      const item = items[0]
      if (!item?.run_id) throw new Error(`pending item ${req.pendingItemId} has no Run`)
      const run = await this.loadRun(client, item.run_id)
      const v = await this.d.wfr.get({ name: run.workflow_name, version: run.workflow_version })
      const st = v.stations.find((s) => s.id === item.station)
      const names = st?.pendingItems?.actions.find((a) => a.name === req.action)?.act ?? []
      const effects: ResolvedEffect[] = (st?.effects ?? []).filter((e) => names.includes(e.name))
      const decider = new Decider(this.deps(client), run, v, null, null)
      const external = decider.pendingItemActs(
        effects,
        req.pendingItemId,
        `${req.action}:${req.version}`,
      )
      const acted = await this.d.ledger.actOnPendingItem(client, {
        id: req.pendingItemId,
        action: req.action,
        expect: req.version,
        externalActs: external > 0,
      })
      if (acted === 'version-mismatch') {
        await client.query('rollback')
        return { kind: 'versionConflict' }
      }
      if (acted === 'settled')
        decider.plan.deadlines.push({ cancel: { kind: 'pendingItem', id: req.pendingItemId } })
      const trace: Step[] = []
      const { outboxIds } = await applyPlan(client, decider.plan, this.d.la, opts, trace, {
        skipRun: true,
      })
      await client.query('commit')
      return { kind: 'applied', outbox: outboxIds }
    } catch (err) {
      await client.query('rollback').catch(() => undefined)
      const r = this.failed(err)
      if (r?.kind === 'aborted') return r
      throw err
    } finally {
      client.release()
    }
  }

  // ------------------------------------------------------------------ startup (FF-03 hand-off)

  async startup(): Promise<void> {
    const { rows } = await this.d.pool.query<{ workflow_name: string; workflow_version: number }>(
      `select distinct workflow_name, workflow_version from run where state in ('active','held')`,
    )
    const refs: VersionRef[] = rows.map((r) => ({
      name: r.workflow_name,
      version: r.workflow_version,
    }))
    if (!refs.length) return
    await this.d.wfr.preload(refs)
    const report = await this.d.wfr.checkPinned(refs)
    for (const f of report.failing)
      this.logger.warn(`pinned ${refString(f.ref)} no longer validates: ${f.errors.length} errors`)
    for (const c of report.changed) {
      const key = `behaviour:${refString(c.ref)}:${c.plugins
        .map((p) => `${p.pluginId}=${p.now}`)
        .sort()
        .join(',')}`
      const { rows: runs } = await this.d.pool.query<{ id: string }>(
        `select id from run where workflow_name = $1 and workflow_version = $2 and state in ('active','held')`,
        [c.ref.name, c.ref.version],
      )
      for (const r of runs) {
        await this.d.pool.query(
          `with b as (update run set version = version + 1 where id = $1 returning id, station, entry_key)
           insert into run_history (run_id, seq, event_key, kind, from_station, to_station, entry_key, entered_by_kind, payload, schema_version)
           select b.id, (select coalesce(max(seq), 0) + 1 from run_history where run_id = b.id), $2, 'behaviourChange', b.station, b.station,
                  b.entry_key, 'engine', $3, $4 from b
           where not exists (select 1 from run_history where run_id = $1 and event_key = $2)`,
          [r.id, key, JSON.stringify({ plugins: c.plugins }), SCHEMA_VERSION],
        )
      }
    }
  }

  // ------------------------------------------------------------------ ENG's own outbox consumer (§5.4, consumer 'eng')

  /** One drain step: apply outbox_resumed, run one pending internal escalate Effect, deliver outcomes. */
  async engConsumerStep(): Promise<number> {
    const pool = this.d.pool
    await pool.query(
      `update outbox_eng_execution e set state = 'pending', tries = 0, run_no = e.run_no + 1, resumed_applied_at = now(), error = null
         from (select outbox_id, max(at) as at from outbox_resumed group by outbox_id) r
        where r.outbox_id = e.outbox_id and e.state <> 'pending' and (e.resumed_applied_at is null or e.resumed_applied_at < r.at)`,
    )
    let n = await this.deliverEngOutcomes()
    const client = await pool.connect()
    let executed: {
      id: number
      runId: string
      runNo: number
      ok: boolean
      error: string | null
    } | null = null
    try {
      await client.query('begin')
      const { rows } = await client.query<{
        id: string
        run_id: string
        entry_key: string
        effect_name: string
        artifact_hash: string
        payload: Record<string, unknown>
        on_fail: ResolvedEffect['onFail']
      }>(
        `select o.id, o.run_id, o.entry_key, o.effect_name, o.artifact_hash, o.payload, o.on_fail from outbox_v o
           left join outbox_eng_execution e on e.outbox_id = o.id
          where o.consumer = 'eng' and (e.outbox_id is null or e.state = 'pending') and o.not_before <= now()
            and not exists (select 1 from outbox_cancelled c where c.outbox_id = o.id)
          order by o.id limit 1 for update of o skip locked`,
      )
      const o = rows[0]
      if (!o) {
        await client.query('commit')
        return n
      }
      await client.query(
        `insert into outbox_eng_execution (outbox_id) values ($1) on conflict do nothing`,
        [o.id],
      )
      const { rows: ex } = await client.query<{ run_no: number; tries: number }>(
        `select run_no, tries from outbox_eng_execution where outbox_id = $1 for update`,
        [o.id],
      )
      const run = await this.loadRun(client, o.run_id)
      const v = await this.d.wfr.get({ name: run.workflow_name, version: run.workflow_version })
      const eff = o.payload.effector as { plugin: string; params?: Record<string, unknown> }
      let error: string | null = null
      await client.query('savepoint eng_effect')
      try {
        const from = o.payload.from as { type: string } | null
        const artifact =
          from && o.artifact_hash
            ? await loadArtifact(client, this.d.artifacts, run.id, from.type, o.artifact_hash)
            : null
        await runInternalEffect({
          ph: this.d.ph,
          ledger: this.d.ledger,
          tx: client,
          v,
          run,
          effect: {
            name: o.effect_name,
            effector: { plugin: eff.plugin, params: eff.params ?? {} },
            onFail: o.on_fail,
          } as ResolvedEffect,
          entryKey: o.entry_key,
          artifactHash: o.artifact_hash,
          writerStation: (o.payload.station as string) ?? run.station,
          multiRepo: this.d.multiRepo,
          artifact,
        })
        await client.query('release savepoint eng_effect')
      } catch (err) {
        await client.query('rollback to savepoint eng_effect')
        error = errorMessage(err)
      }
      await client.query(
        `update outbox_eng_execution set state = $2, tries = tries + 1, at = now(), error = $3 where outbox_id = $1`,
        [o.id, error ? 'escalated' : 'done', error],
      )
      await client.query('commit')
      executed = { id: Number(o.id), runId: o.run_id, runNo: ex[0].run_no, ok: !error, error }
    } catch (err) {
      await client.query('rollback').catch(() => undefined)
      throw err
    } finally {
      client.release()
    }
    n += 1
    await this.deliverEngOutcome(
      executed.id,
      executed.runId,
      executed.runNo,
      executed.ok ? 'applied' : 'escalate',
      executed.error,
    )
    return n
  }

  /** Re-delivers executed rows whose outcome no move consumed yet (crash between execution and reconcile). */
  private async deliverEngOutcomes(): Promise<number> {
    const { rows } = await this.d.pool.query<{
      outbox_id: string
      run_id: string
      run_no: number
      state: string
      error: string | null
    }>(
      `select e.outbox_id, o.run_id, e.run_no, e.state, e.error from outbox_eng_execution e join outbox o on o.id = e.outbox_id
        where e.state in ('done','escalated','failed')
          and not exists (select 1 from run_history h where h.run_id = o.run_id
                            and h.event_key = 'eng-outcome:' || e.outbox_id || ':' || e.run_no)
        order by e.outbox_id limit 20`,
    )
    for (const r of rows) {
      await this.deliverEngOutcome(
        Number(r.outbox_id),
        r.run_id,
        r.run_no,
        r.state === 'done' ? 'applied' : 'escalate',
        r.error,
      )
    }
    return 0
  }

  private async deliverEngOutcome(
    id: number,
    runId: string,
    runNo: number,
    outcome: EffectOutcomeKind,
    error: string | null,
  ): Promise<void> {
    await this.reconcile({
      kind: 'effectOutcome',
      runId,
      eventKey: `eng-outcome:${id}:${runNo}`,
      outboxId: id,
      outcome,
      failureReason: error ? 'core/engine:internal-effect-failed' : undefined,
      lastError: error ?? undefined,
      try: runNo,
    }).catch((err) =>
      this.logger.warn(`eng outcome ${id} not delivered (runId ${runId}): ${errorMessage(err)}`),
    )
  }
}

function withOutbox(r: MoveResult, ids: number[]): MoveResult {
  return r.kind === 'moved' || r.kind === 'released' ? { ...r, outbox: ids } : r
}
