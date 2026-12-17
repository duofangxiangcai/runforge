import { randomUUID } from 'node:crypto'
import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common'
import type { Pool } from 'pg'
import { ClarificationService } from '../../core/clarification/clarification.service'
import type { Escalation } from '../../core/clarification/escalation.types'
import { PG_POOL } from '../../core/db/database.module'
import { errorMessage } from '../../core/util/error-message'
import type { HoldEvidence, MoveRequest, MoveResult } from '../../engine/eng/eng.types'
import type { CounterEvent } from '../../engine/la/la.types'
import { LoopAccounting } from '../../engine/la/loop-accounting'
import { DrainLoops, WakeHub, withTransaction, type Queryable } from '../../engine/shell'
import type { ResolvedPhase, ResolvedStation, ResolvedWorkflow } from '../../engine/wfr/resolved'
import type { RuleExpr } from '../../engine/wfr/workflow-source'
import { resolveConfig, WorkflowRegistry } from '../../engine/wfr/workflow-registry'
import { GIT_HOST_PORT, type GitHostPort } from '../../edges/ext/ports/gitlab/git-host.port'
import { HltService } from '../../edges/hlt/hlt.service'
import { ArtifactStore } from '../../edges/sto/artifact.store'
import { isCredentialShaped } from '../../edges/sto/credential-filter'
import { LedgerStore } from '../../edges/sto/ledger.store'
import { AgentRegistryService } from '../../runtime/agt/registry/agent-registry.service'
import { InProcessAgentsService } from '../../runtime/agt/inprocess/in-process-agents.service'
import type { AdmitResult } from '../../runtime/agt/agt.types'
import { CAPACITY_PORT, type CapacityPort, type WorkspaceStatus } from '../../runtime/cap/cap.types'
import { DEFAULT_CAP_CONFIG, type CapConfig } from '../../runtime/cap/cap.config'
import { CAP_CONFIG } from '../../runtime/cap/cap.module'
import { MODEL_GATEWAY_V2, type ModelGateway } from '../../runtime/mgw/mgw.types'
import type { ChainRequest, ChainResult, GateDecl, StoredVerdict } from '../jdg/jdg.types'
import { findingContentHash } from '../jdg/verdict-key'
import {
  canonicalJson,
  makeFactBag,
  type Conclusion,
  PluginHost,
  type FactBag,
  type FactTypeName,
  type FactValue,
  type Finding,
  type JsonValue,
  type PluginId,
  type ReasonRef,
  type Red,
} from '../ph'
import { BUDGET_REFUSALS as BUDGET, type RefusalClass } from './vex.types'
import { classify, DEFAULT_DISPOSITION } from './classify'
import { judgeSearchResult } from './judge-search'
import type { SearchResult } from '../../core/kb/kb-shape'
import { mount, type MountPlan } from './mount'
import { resolveRoute, reopenedUnits, type RouteRequest } from './route'
import {
  advisoryCut,
  charge,
  failureClassOverride,
  humanGateDetachedOnly,
  hasHumanGate,
  inputsForPhase,
  isoSeconds,
  needsWorkspace,
  phasesByRank,
  stationOf,
  toGateDecl,
} from './slice'
import { researchItems, type VexRunRead } from './core-sources'
import {
  VEX_ENGINE,
  VEX_GATES,
  vexConfig,
  type VexConfig,
  type VexEngine,
  type VexGates,
} from './vex.ports'
import { VexStore, type AttemptRow, type Cursor, type LeaseRow } from './vex.store'
import type {
  Classification,
  CollectBranch,
  DispatchRow,
  FollowUp,
  ManualClaim,
  OutOfBandMarker,
  PendingItemDraft,
  PendingRequest,
  ResolvedRoute,
  ResumePayload,
  RouteRefusal,
} from './vex.types'
import { sha256Hex } from '../../core/util/sha256'
import { HOUR_MS } from '../../core/util/duration'
import { globToRegExp } from '../../core/util/glob'

// The Visit executor (VEX.md §1, §9). One driver tick advances every Visit whose lease this instance owns;
// all state is in rows (lease, phase_cursor, unit_split, attempt), so a takeover resumes exactly where the
// previous owner stopped (K-069). VEX never writes Run state: every Hold, move and Counter charge is a
// request to ENG, persisted on VEX's row before the call and re-sent with the same requestId (FF-13).

type Ask =
  | { kind: 'ok'; res: MoveResult }
  | { kind: 'held' }
  | { kind: 'stale' }
  | { kind: 'retry' }
  | { kind: 'limit' }
interface Visit {
  lease: LeaseRow
  v: ResolvedWorkflow
  st: ResolvedStation
  run: { id: string; ticket_ref: string; repo: string; plan_id: string | null; created_by?: string }
}
interface Prepared {
  facts: FactValue[]
  plan: MountPlan
  agent: Extract<AdmitResult, { status: 'registered' | 'exempt' }> | null
  profile: {
    profileKey: string
    commands: Record<string, string[]>
    image: string
    credentialAllow: unknown[]
    source: unknown
  } | null
  size: 'light' | 'heavy'
}

const EL = 'core/visit' as const
const ref = (element: `core/${string}`, name: string): ReasonRef => ({ element, name })
const SUBJECTS = ['database', 'cluster', 'backend', 'gitlab-git', 'registry'] as const

/** Hold(question) evidence: the Run's requester may answer besides Operator / Admin (HAC check 4). */
const requester = (visit: Visit): { requester?: string } =>
  visit.run.created_by?.includes(':') ? { requester: visit.run.created_by } : {}

export const questionFp = (about: string, text: string): string => {
  const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase()
  return `q1:${sha256Hex(`${norm(about)}\n${norm(text)}`)}`
}

@Injectable()
export class VisitExecutor implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger('VEX')
  readonly cfg: VexConfig
  readonly store: VexStore
  private stopped = false

  constructor(
    @Inject(PG_POOL) readonly pool: Pool,
    @Inject(VEX_ENGINE) private readonly eng: VexEngine,
    @Inject(VEX_GATES) private readonly jdg: VexGates,
    @Inject(CAPACITY_PORT) private readonly cap: CapacityPort,
    @Inject(MODEL_GATEWAY_V2)
    private readonly mgw: Pick<
      ModelGateway,
      'grantAttemptToken' | 'revokeAttempt' | 'verifyScopedToken'
    >,
    @Inject(GIT_HOST_PORT) private readonly git: GitHostPort,
    private readonly ph: PluginHost,
    private readonly wfr: WorkflowRegistry,
    private readonly agt: AgentRegistryService,
    private readonly inproc: InProcessAgentsService,
    private readonly sto: ArtifactStore,
    private readonly la: LoopAccounting,
    private readonly hlt: HltService,
    private readonly clar: ClarificationService,
    @Optional() private readonly loops?: DrainLoops,
    @Optional() private readonly wake?: WakeHub,
    @Optional() private readonly ledger?: LedgerStore,
    // CapModule (global) always provides it; the default is the selfcheck seam only.
    @Optional() @Inject(CAP_CONFIG) capCfg: Pick<CapConfig, 'runner'> = DEFAULT_CAP_CONFIG,
  ) {
    this.cfg = vexConfig(
      process.env,
      `${process.env.HOSTNAME ?? 'backend'}:${randomUUID().slice(0, 8)}`,
      capCfg.runner,
    )
    this.store = new VexStore(pool)
  }

  // ======================================================================== boot
  async onApplicationBootstrap(): Promise<void> {
    if (process.env.VEX_DISABLED === '1') return
    // L0-L1 §3.5 step 5: the takeover scan runs before WFR loading is reported ready.
    try {
      await this.takeoverScan()
    } catch (err) {
      this.log.error(`takeoverScan failed: ${errorMessage(err)}`)
    }
    const replayed = await this.replayReceipts().catch(
      (err) => (this.log.error(`receipt replay failed: ${errorMessage(err)}`), 0),
    )
    if (replayed) this.log.warn(`${replayed} unfinished dispatch receipt(s) reset for redelivery`)
    this.hlt.setReady('takeover-scan')
    if (!this.loops) return
    await this.loops.start({
      name: 'vex.dispatch',
      intervalS: this.cfg.dispatchTickS,
      liveness: true,
      wakeChannels: ['vex_dispatch', 'outbox'],
      step: () => this.dispatchStep(),
    })
    await this.loops.start({
      name: 'vex.driver',
      intervalS: this.cfg.driverTickS,
      liveness: true,
      wakeChannels: ['vex_attempt', 'cap_workspace', 'cap_admitted'],
      step: async () => {
        await this.driverTick()
        return 0
      },
    })
  }

  /** SIGTERM (deploy step 4): every owned lease becomes `handover` with lease_until = now() (Q-015). */
  async onModuleDestroy(): Promise<void> {
    this.stopped = true
    await this.pool
      .query(
        `update visit_lease set state = 'handover', lease_until = now(), version = version + 1
          where owner_instance = $1 and state = 'owned'`,
        [this.cfg.instance],
      )
      .catch((e) => this.log.warn(`handover failed: ${errorMessage(e)}`))
  }

  // ======================================================================== §9.1 dispatch consumer
  async dispatchStep(): Promise<number> {
    const rows = await withTransaction(this.pool, async (tx) => {
      const { rows } = await tx.query<DispatchRow>(
        `select o.id, o.kind, o.run_id, o.entry_key, o.payload from outbox_v o
          where o.consumer = 'vex' and o.kind in ('dispatch','rejudge','cancelVisit')
            and not exists (select 1 from dispatch_receipt r where r.outbox_id = o.id)
          order by o.id limit 20 for update of o skip locked`,
      )
      const out: Array<DispatchRow & { mode: 'enter' | 'resume' | 'rejudge' | 'cancel' }> = []
      for (const r of rows) {
        const mode =
          r.kind === 'cancelVisit'
            ? 'cancel'
            : r.kind === 'rejudge'
              ? 'rejudge'
              : ((r.payload.mode as 'enter' | 'resume' | undefined) ?? 'enter')
        const cur = await this.store.currentEntry(tx, r.run_id)
        const stale =
          mode !== 'cancel' &&
          (!cur ||
            cur.entry_key !== r.entry_key ||
            cur.state === 'done' ||
            cur.state === 'cancelled')
        await tx.query(
          `insert into dispatch_receipt (outbox_id, entry_key, mode, outcome) values ($1,$2,$3,$4) on conflict do nothing`,
          [r.id, r.entry_key, mode, stale ? 'stale' : 'started'],
        )
        if (stale) continue
        if (mode !== 'cancel') {
          const run = await this.store.run(tx, r.run_id)
          if (!run || !cur) continue
          await tx.query(
            `insert into visit_lease (entry_key, run_id, station, version_ref, owner_instance, state, lease_until, heartbeat_at, last_progress_at)
             values ($1,$2,$3,$4,$5,'owned', now() + make_interval(secs => $6), now(), now())
             on conflict (entry_key) do update set owner_instance = excluded.owner_instance, state = 'owned',
               lease_until = excluded.lease_until, heartbeat_at = now(), last_progress_at = now(), version = visit_lease.version + 1`,
            [
              r.entry_key,
              r.run_id,
              cur.station,
              `${run.workflow_name}@${run.workflow_version}`,
              this.cfg.instance,
              this.cfg.leaseTtlS,
            ],
          )
          await this.store.setStatus(tx, r.run_id, r.entry_key, 'running')
          if (mode === 'enter') {
            // K-087: queued Attempts of an earlier Visit of this Run are abandoned.
            const { rows: old } = await tx.query<{ id: string }>(
              `update attempt set state = 'abandoned', abandon_cause = 'new-visit', ended_at = now(), version = version + 1
                where run_id = $1 and entry_key <> $2 and state = 'queued' returning id`,
              [r.run_id, r.entry_key],
            )
            for (const o of old) await this.cap.abandonWaiting(o.id).catch(() => undefined)
          }
        }
        out.push({ ...r, mode })
      }
      return out
    })
    for (const r of rows) {
      try {
        if (r.mode === 'cancel') await this.leave(r.entry_key)
        else if (r.mode === 'resume') await this.resume(r.entry_key, r.payload as ResumePayload)
        else if (r.mode === 'rejudge') await this.rejudge(r.entry_key)
        else await this.drive(r.entry_key)
        await this.pool.query(
          `update dispatch_receipt set outcome = 'done' where outbox_id = $1 and outcome = 'started'`,
          [r.id],
        )
      } catch (err) {
        // The call did not finish: the receipt goes, so a later tick takes the row (and its ResumePayload) again.
        this.log.error(`dispatch ${r.id} (${r.mode}) failed, will retry: ${errorMessage(err)}`)
        await this.pool
          .query(`delete from dispatch_receipt where outbox_id = $1 and outcome = 'started'`, [
            r.id,
          ])
          .catch((e) =>
            this.log.error(`dispatch ${r.id}: receipt reset failed: ${errorMessage(e)}`),
          )
      }
    }
    return rows.length
  }

  /**
   * Receipts left `started` by an instance that died between the receipt commit and the end of the call. Only rows
   * no live lease covers (another instance still driving that Visit keeps its receipt) and older than one lease TTL.
   */
  async replayReceipts(): Promise<number> {
    const { rowCount } = await this.pool.query(
      `delete from dispatch_receipt r where r.outcome = 'started' and r.received_at < now() - make_interval(secs => $1)
          and not exists (select 1 from visit_lease l where l.entry_key = r.entry_key and l.lease_until > now())`,
      [this.cfg.leaseTtlS],
    )
    return rowCount ?? 0
  }

  // ======================================================================== §9.2 driver, takeover
  async driverTick(): Promise<void> {
    if (this.stopped) return
    await this.takeoverScan().catch((e) => this.log.warn(`takeover tick: ${errorMessage(e)}`))
    await this.replayReceipts().catch((e) => this.log.warn(`receipt replay: ${errorMessage(e)}`))
    const { rows } = await this.pool.query<{ entry_key: string; state: string }>(
      `select entry_key, state from visit_lease where owner_instance = $1 and state in ('owned','left')`,
      [this.cfg.instance],
    )
    for (const r of rows) {
      try {
        if (r.state === 'left') await this.redrivePushes(r.entry_key, 'left')
        else await this.drive(r.entry_key)
      } catch (err) {
        this.log.error(`driver ${r.entry_key}: ${errorMessage(err)}`)
      }
    }
    await this.manualWindows().catch((e) => this.log.warn(`manual windows: ${errorMessage(e)}`))
    this.hlt.tick('vex.driver')
  }

  async takeoverScan(): Promise<{ adopted: number; rebuilt: number; held: number }> {
    const out = { adopted: 0, rebuilt: 0, held: 0 }
    const { rows } = await this.pool.query<LeaseRow & { orphaned_s: number }>(
      `select l.*, extract(epoch from now() - l.lease_until)::int as orphaned_s from visit_lease l
        where l.lease_until < now() and l.owner_instance <> $1
          and (l.state in ('owned','orphaned','handover')
               or (l.state = 'left' and exists (select 1 from attempt a where a.entry_key = l.entry_key and a.push_state = 'pending')))`,
      [this.cfg.instance],
    )
    for (const l of rows) {
      // CAS on version: the old owner's next heartbeat finds 0 rows and stops.
      const took = await this.pool.query(
        `update visit_lease set owner_instance = $2, state = case when state = 'left' then 'left' else 'owned' end,
                lease_until = now() + make_interval(secs => $4), heartbeat_at = now(), version = version + 1
          where entry_key = $1 and version = $3 and lease_until < now()`,
        [l.entry_key, this.cfg.instance, l.version, this.cfg.leaseTtlS],
      )
      if (!took.rowCount) continue
      if (l.state === 'left') {
        await this.redrivePushes(l.entry_key, 'left') // pushes only (fix-5 NEW-2)
        continue
      }
      const visit = await this.visit(l.entry_key)
      if (!visit) continue
      const cur = await this.store.currentEntry(this.pool, l.run_id)
      if (
        !cur ||
        cur.entry_key !== l.entry_key ||
        cur.state === 'done' ||
        cur.state === 'cancelled'
      ) {
        await this.leave(l.entry_key)
        continue
      }
      // NEW-R3-6: a Run that holds is not judged by a takeover: release the Visit (Workspaces, tokens) and stop.
      if (cur.state === 'held') {
        await this.release(l.entry_key, 'takeover-held')
        out.held++
        continue
      }
      if (l.state !== 'handover') {
        if (l.orphaned_s > this.cfg.abandonWindowS) {
          await this.hold(
            visit,
            'failure',
            {
              kind: 'failure',
              error: {
                element: EL,
                failureReason: 'core/visit:abandon-window',
                raw: `orphaned ${l.orphaned_s}s`,
              },
            },
            {},
            'abandon-window',
          )
          out.held++
          continue
        }
        const ask = await this.charge(
          visit,
          null,
          'takeover',
          { evidence: { kind: 'counter' } },
          'takeover',
        )
        if (ask.kind === 'held' || ask.kind === 'stale') {
          out.held++
          continue // charge → held/deferred already ran release(Visit) (NEW-R3-6)
        }
        if (ask.kind === 'retry') continue
        await this.recordTakeovers(l.entry_key)
      }
      await this.redrive(l.entry_key)
      if (!(await this.store.owns(l.entry_key, this.cfg.instance))) continue
      for (const a of await this.store.attempts(this.pool, l.entry_key)) {
        if (!['provisioning', 'running'].includes(a.state) || a.result_sha256) continue
        const s = await this.cap.adopt(a.id).catch(() => 'cluster-unreadable' as const)
        if (s === 'cluster-unreadable') continue // K-072: untouched, next tick
        if (s === 'none') {
          await this.rebuild(visit, a)
          out.rebuilt++
        } else if (s.state === 'terminated' || s.state === 'destroyed')
          await this.workspaceEnded(a, s)
        else out.adopted++
      }
      for (const t of await this.pool
        .query<{
          phase: string
        }>(`select phase from background_task where entry_key = $1 and state = 'running'`, [
          l.entry_key,
        ])
        .then((r) => r.rows)) {
        const p = visit.st.phases.find((x) => x.name === t.phase)
        if (p)
          this.runBackground(l.entry_key, p).catch((e) =>
            this.log.error(`background ${p.name}: ${errorMessage(e)}`),
          )
      }
    }
    return out
  }

  private async recordTakeovers(entryKey: string): Promise<void> {
    const { rows } = await this.pool.query<{ n: string }>(
      `select count(*)::text as n from attempt_transition t join attempt a on a.id = t.attempt_id
        where a.entry_key = $1 and t.cause = 'takeover' and t.at > now() - interval '1 hour'`,
      [entryKey],
    )
    if (Number(rows[0]?.n ?? 0) >= 3)
      await this.hlt.raise(`visit:${entryKey}`, 'takeover-loop', { entryKey })
  }

  /** A live Attempt whose Workspace is gone: abandon, push its checkpoint, n+1 after the push settles (K-067). */
  private async rebuild(visit: Visit, a: AttemptRow): Promise<void> {
    const cp = await this.sto.latestCheckpoint(a.run_id, a.unit)
    const follow: FollowUp = { kind: 'retry', attemptId: a.id }
    const set: Record<string, unknown> = {
      abandon_cause: 'takeover-rebuild',
      'follow_up::jsonb': follow,
    }
    if (cp && cp.commits > 0 && cp.bundleRef && cp.head)
      Object.assign(set, {
        push_state: 'pending',
        push_bundle_ref: cp.bundleRef,
        push_head: cp.head,
      })
    const done = await this.store.cas(
      this.pool,
      a.id,
      ['provisioning', 'running'],
      'abandoned',
      'takeover',
      set,
    )
    if (!done) return
    await this.mgw
      .revokeAttempt(a.id, 'attempt-end')
      .catch((e) => this.log.warn(`rebuild ${a.id}: revoke failed: ${errorMessage(e)}`))
    if (a.workspace_ref)
      await this.cap
        .release(a.workspace_ref, 'hold')
        .catch((e) => this.log.warn(`rebuild ${a.id}: release failed: ${errorMessage(e)}`))
    if (done.push_state === 'pending') await this.pushUnitBranch(done)
    else await this.afterPush(done)
  }

  private async visit(entryKey: string, db: Queryable = this.pool): Promise<Visit | null> {
    const lease = await this.store.lease(db, entryKey)
    if (!lease) return null
    const [name, version] = [
      lease.version_ref.slice(0, lease.version_ref.lastIndexOf('@')),
      Number(lease.version_ref.slice(lease.version_ref.lastIndexOf('@') + 1)),
    ]
    const v = await this.wfr.get({ name, version })
    const st = stationOf(v, lease.station)
    const run = await this.store.run(db, lease.run_id)
    if (!st || !run) return null
    return { lease, v, st, run }
  }

  /** One driver step for a Visit this instance owns (§3.4). */
  async drive(entryKey: string): Promise<void> {
    const lease = await this.store.heartbeat(entryKey, this.cfg.instance, this.cfg.leaseTtlS)
    if (!lease) return
    const visit = await this.visit(entryKey)
    if (!visit) return
    const cur = await this.store.currentEntry(this.pool, lease.run_id)
    if (!cur || cur.entry_key !== entryKey || cur.state === 'done' || cur.state === 'cancelled')
      return this.leave(entryKey)
    if (cur.state === 'held') return this.release(entryKey, 'run-held')
    // K-089: the stall check compares DB times only (heartbeat_at was just set to the DB's now()).
    {
      const stalledFor = (lease.heartbeat_at.getTime() - lease.last_progress_at.getTime()) / 1000
      if (stalledFor > this.cfg.noProgressS) {
        await this.store.setLeaseState(this.pool, entryKey, this.cfg.instance, 'stalled')
        await this.hold(
          visit,
          'failure',
          {
            kind: 'stall',
            error: {
              element: EL,
              failureReason: 'core/visit:no-progress',
              raw: `no progress for ${Math.round(stalledFor)} s`,
            },
          },
          {},
          'stall',
        )
        return
      }
    }
    if (lease.pending_request_body) {
      const ask = await this.resend(visit, null, lease.pending_request_body)
      if (ask.kind !== 'ok') return
    }
    await this.redrivePushes(entryKey, 'owned')
    for (const a of await this.store.attempts(this.pool, entryKey)) {
      if (a.pending_request_body && a.state !== 'queued') {
        const ask = await this.resend(visit, a.id, a.pending_request_body)
        if (ask.kind !== 'ok') return
      }
    }
    if (!(await this.store.owns(entryKey, this.cfg.instance))) return
    await this.pollWorkspaces(visit)
    await this.advance(await this.refresh(visit))
  }

  private async refresh(visit: Visit): Promise<Visit> {
    const lease = await this.store.lease(this.pool, visit.lease.entry_key)
    return lease ? { ...visit, lease } : visit
  }

  /** CAP row changes: queued Attempts re-request (admitted claim); ended Workspaces without result (§9.5). */
  private async pollWorkspaces(visit: Visit): Promise<void> {
    for (const a of await this.store.attempts(this.pool, visit.lease.entry_key)) {
      if (a.state === 'queued' && (a.worker || a.declaration_snapshot.needsWorkspace))
        await this.dispatchAttempt(visit, a)
      if (
        (a.state === 'provisioning' || a.state === 'running') &&
        a.workspace_ref &&
        !a.result_sha256
      ) {
        const s = await this.cap.status(a.workspace_ref).catch(() => 'cluster-unreadable' as const)
        if (s === 'cluster-unreadable') continue // K-072, W12, W15
        if (s.state === 'terminated' || s.state === 'destroyed') await this.workspaceEnded(a, s)
      }
    }
  }

  // ======================================================================== §9.3 phases by rank
  private async advance(visit: Visit): Promise<void> {
    const { lease, st } = visit
    const cursor: Cursor = { ...lease.phase_cursor }
    const entryKey = lease.entry_key
    if (!cursor.entered) {
      cursor.entered = true
      await this.store.saveCursor(this.pool, entryKey, cursor)
      if (st.eligible && !(await this.evalExpr(visit, st.eligible.rule as RuleExpr))) {
        await this.conclude(visit, { skipped: st.eligible.whenFalse ?? 'accepted' }) // G-01, F-010
        return
      }
    }
    const phases = phasesByRank(st)
    for (let idx = cursor.phaseIdx ?? 0; idx < phases.length; idx++) {
      const p = phases[idx]
      if (!(await this.store.owns(entryKey, this.cfg.instance))) return
      let outcome: 'green' | 'red' | 'waiting' | 'skipped'
      if (p.when && !(await this.evalExpr(visit, p.when as RuleExpr))) outcome = 'skipped'
      else if (p.background) {
        await this.startBackground(visit, p) // G-05: never awaited by later ranks
        outcome = 'skipped'
      } else if (
        advisoryCut(
          p,
          phases.slice(idx + 1),
          p.force === 'advisory' && p.estimateS ? await this.remainingS(visit) : null,
        )
      ) {
        // K-156: the duration Budget cannot cover this advisory phase and the gating ones ahead
        await this.store.journal(this.pool, visit.run.id, entryKey, 'note', {
          budgetCut: p.name,
          estimateS: p.estimateS ?? null,
        })
        outcome = 'skipped'
      } else outcome = await this.runPhase(visit, p)
      if (outcome === 'waiting') return
      if (outcome === 'red' && p.force === 'gating') return // Locator / Hold / move already requested
      if (outcome === 'green' && p.force === 'gating') {
        const artifacts = await this.storePhaseOutputs(visit, p.name)
        if (artifacts === null) return
        // onPhase Effects get the phase's Composer result (ENG carries it as payload.conclusion).
        const pc = this.composeOver(
          visit,
          (await this.store.attempts(this.pool, entryKey)).filter((a) => a.phase === p.name),
        )
        const conclusion = pc.kind === 'concluded' ? pc.conclusion : undefined
        const ask = await this.request(
          visit,
          null,
          'phasePassed',
          {
            phase: p.name,
            ...(artifacts.length ? { artifacts } : {}),
            ...(conclusion ? { conclusion } : {}),
          },
          `phasePassed:${p.name}`,
        )
        if (ask.kind !== 'ok') return
      }
      cursor.phaseIdx = idx + 1
      await this.store.saveCursor(this.pool, entryKey, cursor)
      await this.store.progress(this.pool, entryKey)
    }
    // fix-5 NEW-3, inv 27: never conclude with a push open.
    const pending = await this.pool.query(
      `select 1 from attempt where entry_key = $1 and push_state = 'pending' limit 1`,
      [entryKey],
    )
    if (pending.rowCount) return
    await this.compose(visit)
  }

  /** Remaining duration Budget of this Visit in seconds (DB time): the station's duration minus the time since the
   *  Visit started, else the Run's duration deadline (LA, D-13.12); null when neither is declared. */
  private async remainingS(visit: Visit): Promise<number | null> {
    const budget = visit.st.budget?.duration ? isoSeconds(visit.st.budget.duration, 0) : 0
    if (budget > 0) {
      const { rows } = await this.pool.query<{ s: number | null }>(
        `select extract(epoch from now() - min(received_at))::int as s from dispatch_receipt where entry_key = $1 and outcome in ('started','done')`,
        [visit.lease.entry_key],
      )
      return budget - (rows[0]?.s ?? 0)
    }
    const r = await this.la.remaining({ kind: 'run', runId: visit.run.id })
    if (!r.deadlineAt) return null
    const { rows } = await this.pool.query<{ s: number }>(
      `select extract(epoch from $1::timestamptz - now())::int as s`,
      [r.deadlineAt],
    )
    return rows[0].s
  }

  /** WFR §5.17 RuleFacts for eligibility, phase `when` and `required` Rules: Run, Counters, config, and the
   *  Input facts this Visit already prepared. */
  private async ruleBag(visit: Visit): Promise<FactBag> {
    const { rows: counters } = await this.pool.query<{
      event: string
      per: string
      per_key: string
      raw: number
      limit_value: number
    }>(`select event, per, per_key, raw, limit_value from counter where run_id = $1`, [
      visit.run.id,
    ])
    const cfg = resolveConfig(visit.v, visit.run.repo, () => undefined)
    const inputs: Partial<Record<FactTypeName, FactValue>> = {}
    for (const a of await this.store.attempts(this.pool, visit.lease.entry_key))
      for (const f of a.input_facts as FactValue[]) inputs[f.type] = f
    return this.ph.ruleFactBag({
      run: {
        id: visit.run.id,
        station: visit.st.id,
        repo: visit.run.repo,
        ticket: visit.run.ticket_ref,
        planId: visit.run.plan_id,
      },
      // OSS-DEBT: pg row[] has no index signature for JsonValue; add a serialise helper to type this.
      counters: counters as unknown as JsonValue,
      config: (cfg.ok ? cfg.values : {}) as JsonValue,
      inputs,
    })
  }

  private async evalExpr(visit: Visit, r: RuleExpr, bag?: FactBag): Promise<boolean> {
    const facts = bag ?? (await this.ruleBag(visit))
    const ev = (x: RuleExpr): boolean => {
      if ('all' in x) return x.all.every(ev)
      if ('any' in x) return x.any.some(ev)
      if ('not' in x) return !ev(x.not)
      const out = this.ph.evalRule(x.plugin as PluginId, facts, (x.params ?? {}) as JsonValue)
      return out.kind === 'value' && out.value
    }
    return ev(r)
  }

  /** One phase: Unit split, layers, join (§9.7). Gates-only phases run one worker-less Attempt `<phase>/-`. */
  private async runPhase(visit: Visit, p: ResolvedPhase): Promise<'green' | 'red' | 'waiting'> {
    const entryKey = visit.lease.entry_key
    const units = await this.ensureSplit(visit, p)
    if (units === null) return 'waiting'
    const layers = [...new Set(units.map((u) => u.layer))].sort((a, b) => a - b)
    const cur = await this.store.currentEntry(this.pool, visit.run.id)
    const reopened = cur
      ? reopenedUnits(
          units.map((u) => ({ unitKey: u.unitKey, paths: u.paths })),
          cur,
        )
      : []
    for (const layer of layers) {
      let waiting = false
      let red = false
      for (const u of units.filter((x) => x.layer === layer)) {
        const unit = `${p.name}/${u.unitKey}`
        const latest = await this.store.latest(this.pool, entryKey, unit)
        if (!latest) {
          const carried = await this.carried(visit, p, u, reopened.includes(u.unitKey))
          if (carried) continue
          const r = await this.createAttempt(visit, p, u.unitKey, 1, { spec: u.spec })
          if (r !== 'created') return 'waiting'
          waiting = true
          continue
        }
        if (latest.state === 'passed') continue
        if (latest.state === 'failed' && latest.failure_basis === 'advisory') {
          red = true
          continue
        }
        if (['failed', 'abandoned'].includes(latest.state) && latest.follow_up?.kind === 'next') {
          // a disposed retry whose follow-up Attempt waits to be created (after a settled push / a counted charge)
          const r = await this.createAttempt(visit, p, u.unitKey, latest.n + 1, {
            spec: u.spec,
            from: latest,
          })
          if (r !== 'created') return 'waiting'
        }
        waiting = true
      }
      if (waiting) return 'waiting'
      if (red && p.force === 'advisory') return 'red'
      if (p.safePoint && cur && (cur.interrupt_requested || (await this.upstreamMoved(visit, p)))) {
        await this.hold(
          visit,
          'interrupt',
          { kind: 'interrupt' },
          {},
          `interrupt:${p.name}:${layer}`,
        )
        return 'waiting'
      }
      const join = p.worker?.units?.join
      if (join && !p.worker?.units?.implicit) {
        const unit = `${p.name}/join:${layer}`
        const latest = await this.store.latest(this.pool, entryKey, unit)
        if (!latest) {
          const r = await this.createAttempt(visit, p, `join:${layer}`, 1, { join: true })
          return r === 'created' ? 'waiting' : 'waiting'
        }
        if (latest.state !== 'passed') {
          if (['failed', 'abandoned'].includes(latest.state) && latest.follow_up?.kind === 'next') {
            await this.createAttempt(visit, p, `join:${layer}`, latest.n + 1, {
              join: true,
              from: latest,
            })
          }
          return 'waiting'
        }
      }
    }
    // A gates-only phase (no Worker): one worker-less Attempt carries the chain.
    if (units.length === 0) {
      const unit = `${p.name}/-`
      const latest = await this.store.latest(this.pool, entryKey, unit)
      if (!latest) {
        await this.createAttempt(visit, p, '-', 1, {})
        return 'waiting'
      }
      if (latest.state === 'passed') return 'green'
      if (latest.state === 'failed' && latest.failure_basis === 'advisory') return 'red'
      if (['failed', 'abandoned'].includes(latest.state) && latest.follow_up?.kind === 'next')
        await this.createAttempt(visit, p, '-', latest.n + 1, { from: latest })
      return 'waiting'
    }
    return 'green'
  }

  private async upstreamMoved(visit: Visit, p: ResolvedPhase): Promise<boolean> {
    const base = visit.lease.phase_cursor.upstreamVersion
    const { rows } = await this.pool.query<{ source_artifact: string }>(
      `select source_artifact from unit_split where entry_key = $1 and phase = $2 limit 1`,
      [visit.lease.entry_key, p.name],
    )
    const from = p.worker?.units?.from
    if (!rows[0] || !from) return false
    const { rows: cur } = await this.pool.query<{ sha256: string }>(
      `select sha256 from artifact where run_id = $1 and station = $2 and type = $3 and state = 'stored' order by created_at desc limit 1`,
      [visit.run.id, from.station, from.type],
    )
    const now = cur[0]?.sha256
    return !!now && now !== (base ?? rows[0].source_artifact)
  }

  /** Persisted Unit split (K-069); [] for a phase without a fanned-out Worker. null = upstream not readable yet. */
  private async ensureSplit(
    visit: Visit,
    p: ResolvedPhase,
  ): Promise<Array<{
    unitKey: string
    layer: number
    spec: JsonValue
    paths: string[]
    sliceFp: string
  }> | null> {
    const entryKey = visit.lease.entry_key
    const w = p.worker
    if (!w || !w.units) return []
    const map = (
      rows: Array<{ unit_key: string; layer: number; spec: JsonValue; slice_fp: string }>,
    ) =>
      rows.map((r) => ({
        unitKey: r.unit_key,
        layer: r.layer,
        spec: r.spec,
        sliceFp: r.slice_fp,
        paths: (r.spec &&
        typeof r.spec === 'object' &&
        !Array.isArray(r.spec) &&
        Array.isArray(r.spec.paths)
          ? r.spec.paths
          : []) as string[],
      }))
    const { rows } = await this.pool.query<{
      unit_key: string
      layer: number
      spec: JsonValue
      slice_fp: string
    }>(
      `select unit_key, layer, spec, slice_fp from unit_split where entry_key = $1 and phase = $2 order by layer, unit_key`,
      [entryKey, p.name],
    )
    if (rows.length > 0) return map(rows)
    let specs: Array<{ key: string; spec: JsonValue; dependsOn: string[] }>
    let source = 'implicit'
    if (w.units.implicit || !w.units.from) {
      // fix-2 I-19d: a non-fanned Worker carries one implicit Unit; carryOver keys it by the Inputs it sees.
      specs = [{ key: '-', spec: { implicit: true }, dependsOn: [] }]
    } else {
      const from = w.units.from
      const { rows: art } = await this.pool.query<{
        id: string
        sha256: string
        meta: Record<string, unknown>
      }>(
        `select id, sha256, meta from artifact where run_id = $1 and station = $2 and type = $3 and state = 'stored'
          order by created_at desc limit 1`,
        [visit.run.id, from.station, from.type],
      )
      if (!art[0]) {
        // the Hold row needs evidence beyond its kind (hold_evidence_check), else ENG aborts and VEX re-sends forever
        // config (PH core-reasons): nothing observable releases it, a person resumes once the upstream list is stored
        await this.hold(
          visit,
          'failure',
          {
            kind: 'failure',
            error: {
              element: EL,
              failureReason: 'core/visit:unit-list-absent',
              raw: `${from.station}/${from.type}`,
            },
          },
          {},
          `split:${p.name}`,
        )
        return null
      }
      source = art[0].sha256
      const body = await this.readJsonArtifact(art[0].id)
      const list = Array.isArray(body)
        ? body
        : body && typeof body === 'object' && Array.isArray((body as { units?: unknown }).units)
          ? (body as { units: unknown[] }).units
          : []
      specs = list.map((u, i) => {
        const o = (u && typeof u === 'object' ? u : {}) as Record<string, unknown>
        return {
          key: String(o.key ?? o.id ?? `u${i + 1}`),
          spec: o as JsonValue,
          dependsOn: Array.isArray(o.dependsOn) ? o.dependsOn.map(String) : [],
        }
      })
    }
    const layers =
      w.units.order === 'dag' ? topoLayers(specs) : new Map(specs.map((s) => [s.key, 0]))
    await withTransaction(this.pool, async (tx) => {
      for (const s of specs) {
        await tx.query(
          `insert into unit_split (entry_key, phase, unit_key, layer, depends_on, spec, slice_fp, source_artifact)
           values ($1,$2,$3,$4,$5,$6::jsonb,$7,$8) on conflict do nothing`,
          [
            entryKey,
            p.name,
            s.key,
            layers.get(s.key) ?? 0,
            s.dependsOn,
            JSON.stringify(s.spec),
            `cs1:${sha256Hex(canonicalJson(s.spec))}`,
            source,
          ],
        )
      }
    })
    await this.store.progress(this.pool, entryKey)
    return this.ensureSplit(visit, p)
  }

  private async readJsonArtifact(id: string): Promise<unknown> {
    const g = await this.sto.get(id)
    if (g.kind !== 'content') return null
    const chunks: Buffer[] = []
    for await (const c of g.stream) chunks.push(Buffer.from(c as Buffer))
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      return null
    }
  }

  /** UnitCarryOver (D-11, K-330): reused when accepted or ended-infra and not reopened. */
  private async carried(
    visit: Visit,
    p: ResolvedPhase,
    u: { unitKey: string; sliceFp: string },
    reopened: boolean,
  ): Promise<boolean> {
    if (reopened || !(p.worker?.units?.carryOver || p.worker?.carryOver)) return false
    const { rows } = await this.pool.query<{ accepted: boolean; visit_cause: string }>(
      `select accepted, visit_cause from unit_carry_over where run_id = $1 and station = $2 and phase = $3 and slice_fp = $4`,
      [visit.run.id, visit.st.id, p.name, u.sliceFp],
    )
    const co = rows[0]
    return !!co && (co.accepted || co.visit_cause === 'ended-infra')
  }

  // ======================================================================== §9.4 prepare and mount
  private async prepare(
    visit: Visit,
    p: ResolvedPhase,
    unitKey: string,
    join: boolean,
  ): Promise<Prepared | null> {
    const entryKey = visit.lease.entry_key
    const st = visit.st
    let agent: Prepared['agent'] = null
    if (p.worker && !join && st.mode !== 'manual') {
      // §9.12: a manual station's Worker is a human, no Agent admission
      const adm = await this.agt.admit({
        agentId: p.worker.agent,
        usage: 'attempt',
        cliFamily: this.cfg.cliFamily,
        correlation: { runId: visit.run.id, entryKey },
      })
      if (adm.status === 'refused') {
        await this.hold(
          visit,
          'failure',
          {
            kind: 'failure',
            error: { element: 'core/agent', failureReason: adm.reason, raw: adm.detail },
            owner: adm.owner ? [adm.owner.person] : [],
          },
          {},
          `admit:${p.name}`,
        )
        return null
      }
      agent = adm
    }
    const gates = join ? (p.worker?.units?.join?.gates ?? []) : p.gates
    const needsProfile = (!!p.worker && !join) || gates.some((g) => g.check?.runsIn === 'workspace')
    let profile: Prepared['profile'] = null
    const facts: FactValue[] = []
    if (needsProfile) {
      if (!st.runtimeProfile) {
        await this.hold(
          visit,
          'failure',
          {
            kind: 'failure',
            error: {
              element: EL,
              failureReason: 'core/visit:declaration-invalid',
              raw: 'runtimeProfile missing',
            },
          },
          {},
          `profile:${p.name}`,
        )
        return null
      }
      const fv = await this.readSource(
        visit,
        'core/source/runtime-profile' as PluginId,
        { name: st.runtimeProfile, repo: visit.run.repo },
        unitKey,
        'change',
      )
      const stop = await this.inputFailure(visit, p, 'runtime-profile', fv, true)
      if (stop) return null
      if (fv.state === 'content') {
        // OSS-DEBT: FactValue is JSON-typed; narrow to the profile shape via a schema guard instead.
        profile = fv.value as unknown as Prepared['profile']
        facts.push(fv)
      }
    }
    const cur = await this.store.currentEntry(this.pool, visit.run.id)
    if (cur?.repo_scope && !cur.repo_scope.includes(visit.run.repo)) {
      await this.hold(
        visit,
        'outOfRepo',
        {
          kind: 'outOfRepo',
          repo: visit.run.repo,
          error: {
            element: 'core/engine',
            failureReason: 'core/engine:repo-out-of-scope',
            raw: cur.repo_scope.join(','),
          },
        },
        {},
        `scope:${p.name}`,
      )
      return null
    }
    const decls = gates.map((g) => toGateDecl(g, (s) => this.factOf(s)))
    const issues = [
      ...this.jdg.validateChain(
        { gates: decls, mode: (join ? p.worker?.units?.join?.mode : p.mode) ?? 'stopAtFirstRed' },
        profile,
      ),
      ...this.validateDecl(st, visit.v.effects),
    ]
    if (issues.length > 0) {
      await this.hold(
        visit,
        'failure',
        {
          kind: 'failure',
          error: {
            element: EL,
            failureReason: 'core/visit:declaration-invalid',
            raw: issues.map((i) => `${i.gateId}: ${i.message}`).join('; '),
          },
        },
        {},
        `decl:${p.name}`,
      )
      return null
    }
    const notes: Array<{ name: string; kind: 'NOT-READ' | 'NOT-FULLY-READ'; text: string }> = []
    const mountInputs: Array<{ name: string; fact: FactValue; mountAt: 'harness' | 'worktree' }> =
      []
    let chargedRead = false
    for (const i of join ? [] : inputsForPhase(st, p)) {
      if (i.unit && unitKey === '-') continue
      if (i.mode === 'onDemand') continue // offered as a tool (below), read only when the Agent asks (K-039)
      let required = i.required === true
      if (typeof i.required === 'object')
        required = await this.evalExpr(visit, i.required as RuleExpr)
      // K-045: a `change` ref reads at the change head once an earlier Input of the station named it (changeOf)
      const fv = await this.readSource(
        visit,
        i.source.plugin as PluginId,
        (i.source.params ?? {}) as JsonValue,
        i.unit ? unitKey : null,
        i.ref,
        changeOf(facts)?.headSha ?? null,
      )
      if (fv.state === 'content') {
        facts.push(fv)
        mountInputs.push({ name: i.name, fact: fv, mountAt: i.mountAt })
      } else if (fv.state === 'notApplicable') continue
      else if (fv.state === 'absent') {
        if (required) {
          await this.phaseAbsent(visit, p, i.name)
          return null
        }
        notes.push({ name: i.name, kind: 'NOT-READ', text: `Not read: ${fv.why}\n` })
      } else {
        if (fv.persistence === 'transient' && fv.failureClass === 'infra') chargedRead = true
        if (!required && fv.failureClass === 'infra-resumable') {
          notes.push({ name: i.name, kind: 'NOT-READ', text: `Not read: ${fv.detail.message}\n` }) // K-386
          continue
        }
        if (!required && fv.cut) {
          notes.push({
            name: i.name,
            kind: 'NOT-FULLY-READ',
            text: `Not fully read: ${fv.cut.what} (${fv.cut.keptBytes}/${fv.cut.totalBytes ?? '?'} bytes)\n`,
          })
          continue
        }
        if (
          await this.inputFailure(visit, p, i.name, fv, required, {
            source: i.source.plugin as PluginId,
            unit: i.unit ? unitKey : null,
            params: (i.source.params ?? {}) as JsonValue,
            ref: i.ref,
          })
        )
          return null
      }
    }
    // K-034: a consecutive input-read window restarts after every read succeeded.
    if (!chargedRead && visit.lease.phase_cursor.inputReadCharged) {
      await this.request(
        visit,
        null,
        'charge',
        { charges: [], resets: [{ event: 'input-read', perKey: entryKey }], onLimit: 'report' },
        'input-read-reset',
      )
      await this.store.saveCursor(this.pool, entryKey, {
        ...visit.lease.phase_cursor,
        inputReadCharged: false,
        inputBackoffStep: 0,
      })
    }
    const size: 'light' | 'heavy' = p.worker?.size ?? 'light'
    const plan = mount({
      station: st.id,
      phase: p.name,
      unit: unitKey,
      ticket: { system: 'ticket', key: visit.run.ticket_ref, body: ticketBody(facts) },
      identifiers: {
        runId: visit.run.id,
        entryKey,
        station: st.id,
        phase: p.name,
        unit: unitKey,
        repo: visit.run.repo,
      },
      // the Worker agent's guide file (registry tuning.guide); the decl's `guide` is only a name
      guide: (p.worker?.agent ? this.agt.guideOf(p.worker.agent) : null) ?? '',
      inputs: mountInputs,
      notes,
      journal: await this.journalForMount(visit),
      lastFailure: await this.lastFailure(entryKey, `${p.name}/${unitKey}`),
      humanSendbacks: await this.humanSendbacks(visit.run.id),
      disclosures: this.jdg.disclosures({ gates: decls }),
      tools: inputsForPhase(st, p)
        .filter((i) => i.mode === 'onDemand')
        .map((i) => ({ name: i.name, input: i.name })),
      size,
      durationBudgetS: isoSeconds(st.budget?.duration, 3600),
      contextTokens: st.budget?.promptSize ?? 200_000,
      reentry:
        visit.lease.phase_cursor.entered === true &&
        (cur?.entry_cause ?? 'dispatch') !== 'dispatch',
      toolsEndpoint: '/v1/attempts/{id}/tools',
    })
    if ('kind' in plan) {
      await this.hold(
        visit,
        'failure',
        {
          kind: 'failure',
          error: { element: EL, failureReason: `${EL}:${plan.reason}`, raw: plan.detail.message },
        },
        {},
        `mount:${p.name}`,
      )
      return null
    }
    return { facts, plan, agent, profile, size }
  }

  /** validateDecl (§9.4, fix-2): rules the WFR publish check also has, re-checked at the point of use. */
  private validateDecl(
    st: ResolvedStation,
    flowEffects: ResolvedStation['effects'] = [],
  ): Array<{ gateId: string; message: string }> {
    const out: Array<{ gateId: string; message: string }> = []
    if (st.failureClasses?.some((f) => f.class === 'agent' && f.disposition === 'holdAtOnce'))
      out.push({ gateId: '-', message: 'failureClasses.agent.disposition holdAtOnce (K-103)' })
    if ((st.routing ?? []).some((r) => r.target === 'self' && !r.charge))
      out.push({ gateId: '-', message: 'self route without charge (K-021)' })
    // the question Effect may be the station's or the flow's (WFR V-66 reads both)
    if (
      st.clarification?.mode === 'levels' &&
      ![...st.effects, ...flowEffects].some(
        (e) => typeof e.when === 'object' && 'onHold' in e.when && e.when.onHold === 'question',
      )
    ) {
      out.push({
        gateId: '-',
        message: 'clarification levels without an onHold: question Effect (K-200)',
      })
    }
    return out
  }

  private factOf(source: PluginId): FactTypeName | null {
    const e = this.ph.entry(source)
    const m = e?.manifest as { produces?: { name: FactTypeName } } | undefined
    return m?.produces?.name ?? null
  }

  private async readSource(
    visit: Visit,
    source: PluginId,
    params: JsonValue,
    unit: string | null,
    refKind: 'change' | 'mergeBase' | 'merged',
    sha: string | null = null,
  ): Promise<FactValue> {
    const ac = new AbortController()
    const deadline = new Date(Date.now() + 120_000).toISOString()
    const fv = await this.ph.invokeSource(
      source,
      {
        meta: {
          runId: visit.run.id,
          entryKey: visit.lease.entry_key,
          attemptId: null,
          correlationId: `run:${visit.run.id}/v:${visit.lease.entry_key}`,
          now: new Date().toISOString(),
        },
        run: {
          id: visit.run.id,
          ticket: { system: 'ticket', key: visit.run.ticket_ref },
          repo: visit.run.repo,
          planId: visit.run.plan_id,
        },
        visit: { entryKey: visit.lease.entry_key, station: visit.st.id, n: 1, reentry: false },
        unit,
        ref: { kind: refKind, sha: refKind === 'change' ? sha : null },
        params,
        deadline,
        signal: ac.signal,
      },
      {
        runRead: this.runRead,
        artifactRead: this.sto.artifactReadView(visit.run.id),
        ...(this.ledger ? { ledgerRead: this.ledger.ledgerReadView() } : {}),
      },
    )
    await this.store.progress(this.pool, visit.lease.entry_key)
    return fv
  }

  // run.read for the core Sources (core-sources.ts and JDG's late-verdicts); PH hands it to core plugins only.
  private get runRead(): VexRunRead & Record<string, unknown> {
    const jdg =
      (this.jdg as Partial<{ runReadView(): Record<string, unknown> }>).runReadView?.() ?? {}
    const read = async (
      f: () => Promise<JsonValue>,
    ): Promise<
      | { kind: 'content'; value: JsonValue }
      | { kind: 'failed'; reason: string; evidence: { message: string } }
    > => {
      try {
        return { kind: 'content', value: await f() }
      } catch (err) {
        return {
          kind: 'failed',
          reason: 'core/external:transient',
          evidence: { message: err instanceof Error ? err.message : String(err) },
        }
      }
    }
    return {
      ...jdg,
      journal: ({ runId }) =>
        read(async () => {
          const { rows } = await this.pool.query<{
            seq: string
            kind: string
            entry_key: string
            attempt_id: string | null
            body: JsonValue
            visible: boolean | null
          }>(
            `select j.seq, j.kind, j.entry_key, j.attempt_id, j.body, a.visible_to_next as visible
               from journal j left join attempt a on a.id = j.attempt_id
              where j.run_id = $1 and j.compacted_into is null order by j.seq`,
            [runId],
          )
          return {
            entries: rows
              .filter((r) => r.kind !== 'failure' || r.visible === true) // K-030
              .map((r) => ({
                seq: Number(r.seq),
                kind: r.kind,
                entryKey: r.entry_key,
                attemptId: r.attempt_id,
                body: r.body,
              })),
          }
        }),
      lastFailure: ({ runId, entryKey, unit }) =>
        read(async () => {
          const { rows } = await this.pool.query<{
            failure_evidence: { findings?: JsonValue[]; greenGates?: string[] } | null
          }>(
            `select failure_evidence from attempt
              where entry_key = $1 and visible_to_next is true and ($2::text is null or unit like '%/' || $2)
              order by n desc limit 1`,
            [entryKey, unit],
          )
          const ev = rows[0]?.failure_evidence
          const sendbacks = await this.humanSendbacks(runId)
          return {
            findings: ev?.findings ?? [],
            greenGates: ev?.greenGates ?? [],
            humanSendbacks: sendbacks,
          }
        }),
      priorResearch: ({ runId, entryKey }) =>
        read(async () => {
          const { rows } = await this.pool.query<{ body: unknown; at: Date }>(
            `select body, at from journal where run_id = $1 and entry_key <> $2 and kind in ('progress','note') order by seq desc limit 2000`,
            [runId, entryKey],
          )
          return {
            items: researchItems(
              rows.map((r) => ({ body: r.body, at: new Date(r.at).toISOString() })),
            ),
          }
        }),
      peerHeads: ({ runId, contract }) =>
        read(async () => {
          const { rows } = await this.pool.query<{
            repo: string
            role: string
            run_id: string | null
            sha: string | null
          }>(
            `select m.repo, m.role, m.run_id,
                    (select a.push_head from attempt a where a.run_id = m.run_id and a.push_state = 'pushed'
                      order by a.created_at desc limit 1) as sha
               from run r join plan_member m on m.plan_id = r.plan_id
              where r.id = $1 and m.run_id is distinct from r.id
              order by m.group_id, m.index`,
            [runId],
          )
          const peers: JsonValue[] = []
          for (const r of rows) {
            // K-350: the provider's copy is the Artifact its own Run accepted (or inherited from the lead).
            let copy: JsonValue = null
            if (contract && r.run_id) {
              const view = this.sto.artifactReadView(r.run_id)
              const acc = await view.accepted(contract)
              if (acc.kind === 'failed') throw new Error(`peer ${r.repo} contract: ${acc.error}`)
              if (acc.kind === 'content') {
                const body = await view.readBody(acc.ref)
                if (body.kind === 'failed')
                  throw new Error(`peer ${r.repo} contract body: ${body.evidence.error}`)
                if (body.kind === 'content') copy = body.value as JsonValue
              }
            }
            peers.push({ repo: r.repo, role: r.role, runId: r.run_id, sha: r.sha, contract: copy })
          }
          return { peers }
        }),
    }
  }

  /** Failed reads in prepare (§9.4 match fv.state failed). true = the phase stopped (Hold, backoff). */
  private async inputFailure(
    visit: Visit,
    p: ResolvedPhase,
    name: string,
    fv: FactValue,
    required: boolean,
    req?: {
      source: PluginId
      unit: string | null
      params: JsonValue
      ref: 'change' | 'mergeBase' | 'merged'
    },
  ): Promise<boolean> {
    if (fv.state !== 'failed') return false
    const entryKey = visit.lease.entry_key
    const evidence: HoldEvidenceLite = {
      kind: 'failure',
      error: {
        element: fv.reason.element,
        failureReason: `${fv.reason.element}:${fv.reason.name}`,
        raw: fv.detail.message,
      },
    }
    if (fv.failureClass === 'infra' && fv.persistence === 'transient') {
      const ask = await this.charge(
        visit,
        null,
        'input-read',
        { evidence: { kind: 'counter', error: evidence.error } },
        `input-read:${name}`,
      )
      if (ask.kind !== 'ok') return true
      const step = (visit.lease.phase_cursor.inputBackoffStep ?? 0) + 1
      const wait = this.cfg.inputBackoffS[Math.min(step - 1, this.cfg.inputBackoffS.length - 1)]
      await this.pool.query(
        `update visit_lease set input_backoff_until = now() + make_interval(secs => $2) where entry_key = $1`,
        [entryKey, wait],
      )
      await this.store.saveCursor(this.pool, entryKey, {
        ...visit.lease.phase_cursor,
        inputReadCharged: true,
        inputBackoffStep: step,
      })
      return true
    }
    if (fv.failureClass === 'infra-resumable') {
      const row = this.ph.reason(fv.reason)
      await this.hold(
        visit,
        'awaiting',
        { kind: 'awaiting', error: evidence.error },
        {
          awaits: row?.awaits
            ? {
                ...row.awaits,
                ...(req
                  ? {
                      request: {
                        source: req.source,
                        repo: visit.run.repo,
                        ref: { kind: req.ref, sha: null },
                        unit: req.unit,
                        params: req.params,
                      },
                    }
                  : {}),
              }
            : undefined,
        },
        `await:${p.name}:${name}`,
      )
      return true
    }
    if (fv.cut && !required) return false
    await this.hold(visit, 'failure', evidence, {}, `input:${p.name}:${name}`) // config, cut (required), K-035, K-036
    return true
  }

  private async phaseAbsent(visit: Visit, p: ResolvedPhase, input: string): Promise<void> {
    const mode = p.onAbsent.default
    // ponytail: an awaiting Hold needs an AwaitedFact (hold_check) and PH has no generic "Input has content" Rule, so
    // onAbsent hold is a failure Hold naming the Input (released by a person); add that Rule when a flow declares hold.
    if (mode === 'hold')
      return void (await this.hold(
        visit,
        'failure',
        {
          kind: 'failure',
          error: { element: EL, failureReason: 'core/visit:input-absent-required', raw: input },
        },
        {},
        `absent:${p.name}:${input}`,
      ))
    if (mode === 'notRun') {
      await this.store.journal(this.pool, visit.run.id, visit.lease.entry_key, 'note', {
        phase: p.name,
        notRun: 'input-absent',
        input,
      })
      return
    }
    await this.hold(
      visit,
      'failure',
      {
        kind: 'failure',
        error: { element: EL, failureReason: 'core/visit:input-absent-required', raw: input },
      },
      {},
      `absent:${p.name}:${input}`,
    )
  }

  private async journalForMount(
    visit: Visit,
  ): Promise<Array<{ kind: string; body: unknown; visible: boolean }>> {
    const { rows } = await this.pool.query<{
      kind: string
      body: unknown
      visible: boolean | null
    }>(
      `select j.kind, j.body, a.visible_to_next as visible from journal j left join attempt a on a.id = j.attempt_id
        where j.run_id = $1 and j.compacted_into is null order by j.seq`,
      [visit.run.id],
    )
    return rows.map((r) => ({
      kind: r.kind,
      body: r.body,
      visible: r.kind !== 'failure' || r.visible === true,
    }))
  }

  private async lastFailure(entryKey: string, unit: string): Promise<Finding[]> {
    const { rows } = await this.pool.query<{ failure_evidence: { findings?: Finding[] } | null }>(
      `select failure_evidence from attempt where entry_key = $1 and unit = $2 and visible_to_next is true order by n desc limit 1`,
      [entryKey, unit],
    )
    return rows[0]?.failure_evidence?.findings ?? []
  }

  private async humanSendbacks(runId: string): Promise<Array<{ at: string; text: string }>> {
    try {
      const { rows } = await this.pool.query<{ at: Date; text: string }>(
        `select at, reason as text from human_sendback_view where run_id = $1 order by at`,
        [runId],
      )
      return rows.map((r) => ({ at: new Date(r.at).toISOString(), text: r.text }))
    } catch {
      return [] // HAC view not present (yet): no human send-back to mount
    }
  }

  // ======================================================================== Attempt creation and dispatch
  /** The branch the Run is based on and workspace Checks read their config from (D-13.4). */
  private targetBranch(): string {
    return process.env.VEX_TARGET_REF || 'main'
  }

  /**
   * Head sha of the target branch, pinned into `attempt.ref_sha` at creation: JDG compares it with the sha
   * the runner read its Check config from (`CommandRecord.configRef`), and the runner bases the attempt on
   * exactly this sha (repo.targetSha). Unresolvable here → null (checks then surface command-missing).
   */
  private async resolveTargetSha(visit: Visit): Promise<string | null> {
    try {
      const rb = await this.git.readBranch(visit.run.repo, this.targetBranch(), {
        correlation: { runId: visit.run.id, entryKey: visit.lease.entry_key },
        fresh: true,
      })
      if (rb.kind === 'content') return rb.value.headSha
      this.log.warn(
        `target ref ${visit.run.repo}@${this.targetBranch()} unresolved (${rb.kind}): attempt gets no ref_sha`,
      )
    } catch (e) {
      this.log.warn(`target ref ${visit.run.repo}@${this.targetBranch()} read failed: ${String(e)}`)
    }
    return null
  }

  private async createAttempt(
    visit: Visit,
    p: ResolvedPhase,
    unitKey: string,
    n: number,
    o: { spec?: JsonValue; join?: boolean; from?: AttemptRow },
  ): Promise<'created' | 'stopped'> {
    const backoff = await this.pool.query(
      `select 1 from visit_lease where entry_key = $1 and input_backoff_until > now()`,
      [visit.lease.entry_key],
    )
    if (backoff.rowCount) return 'stopped' // DB time, never the local clock
    const prep = await this.prepare(visit, p, unitKey, !!o.join)
    if (!prep) return 'stopped'
    const unit = `${p.name}/${unitKey}`
    const gates = o.join ? (p.worker?.units?.join?.gates ?? []) : p.gates
    const worker =
      (!!p.worker?.units && !o.join && unitKey !== '-') || (!!p.worker?.units?.implicit && !o.join)
    const wsGates = gates.some((g) => g.check?.runsIn === 'workspace')
    const from = o.from
    const fu = from?.follow_up as
      | ({ memoryStep?: number; continuation?: boolean } | null)
      | undefined
    const resumeFrom = from
      ? {
          branchSha: from.push_state === 'pushed' ? (from.push_head ?? undefined) : undefined,
          checkpointRef: (await this.sto.latestCheckpoint(visit.run.id, unit))?.ref.id,
        }
      : null
    const refSha = await this.resolveTargetSha(visit)
    const a = await this.store.insertAttempt(this.pool, {
      run_id: visit.run.id,
      entry_key: visit.lease.entry_key,
      station: visit.st.id,
      phase: p.name,
      unit,
      unit_key: unitKey,
      n,
      worker: worker || !!o.join,
      size: worker || o.join || wsGates ? prep.size : 'none',
      memory_step: fu?.memoryStep ?? null,
      continuation: fu?.continuation ?? false,
      declaration_snapshot: {
        // OSS-DEBT: GateDecl[] is a typed value persisted as JsonValue; needs a JSON serialiser boundary.
        gates: gates.map((g) => toGateDecl(g, (s) => this.factOf(s))) as unknown as JsonValue,
        mode: (o.join ? p.worker?.units?.join?.mode : p.mode) ?? 'stopAtFirstRed',
        force: p.force,
        join: !!o.join,
        needsWorkspace: worker || !!o.join || wsGates,
        spec: o.spec ?? null,
        profile: prep.profile
          ? {
              profileKey: prep.profile.profileKey,
              configRev: (prep.profile.source as { configRev?: string })?.configRev ?? null,
              credentialAllow: prep.profile.credentialAllow,
              image: prep.profile.image,
            }
          : null,
        // OSS-DEBT: MountPlan is persisted as JsonValue; needs a JSON serialiser boundary.
        mount: prep.plan as unknown as JsonValue,
        ticketBody: ticketBody(prep.facts),
      } as Record<string, unknown>,
      input_facts: prep.facts,
      agent_id: prep.agent?.agentId ?? null,
      agent_fingerprint: prep.agent?.fingerprint ?? null,
      agent_version: prep.agent?.version ?? null,
      ref_kind: 'change',
      ref_sha: refSha,
      resume_from: resumeFrom,
    })
    if (from)
      await this.store.patch(this.pool, from.id, {
        'follow_up::jsonb': { kind: 'started', next: a.id },
      })
    // §9.12: a manual station's Worker Attempt is a human's; its Workspace idles until manual.done.
    if (visit.st.mode === 'manual' && a.worker && a.state === 'queued' && !a.manual_state) {
      await this.store.patch(this.pool, a.id, { manual_state: 'humanAtWork' })
      a.manual_state = 'humanAtWork'
    }
    await this.store.progress(this.pool, visit.lease.entry_key)
    if (a.state === 'queued') await this.dispatchAttempt(visit, a)
    return 'created'
  }

  /** queued → provisioning (CAP admitted) or → gating (no Workspace needed, §3.1). */
  private async dispatchAttempt(visit: Visit, a: AttemptRow): Promise<void> {
    const snap = a.declaration_snapshot as {
      join?: boolean
      needsWorkspace?: boolean
      gates?: GateDecl[]
      profile?: { image?: string } | null
      mount?: MountPlan
      ticketBody?: string
    }
    if (!a.worker && !snap.needsWorkspace) {
      const p0 = visit.st.phases.find((x) => x.name === a.phase)
      if (p0?.worker && !p0.worker.units && !snap.join) {
        // fanout none: the Worker is an in-process Agent call (no Workspace); its output is the Deliverable.
        const r = await this.inproc.run({
          agentId: p0.worker.agent,
          usage: 'assist',
          input: { system: snap.mount?.instructions ?? '', user: snap.ticketBody ?? '' },
          attribution: { runId: a.run_id, ticketId: visit.run.ticket_ref },
        })
        if (r.status !== 'ok') {
          const reason =
            r.status === 'failed' ? splitReason(r.reason) : ref('core/agent', 'inprocess-transient')
          return this.dispose(
            a,
            classify(
              { reason, outOfBand: [], outageOverlap: await this.overlaps(a), gatewayRefusals: [] },
              (x) => this.ph.reason(x),
            ),
            { message: r.status },
          )
        }
        const body = JSON.stringify(r.output)
        await this.store.patch(this.pool, a.id, {
          'unit_branch::jsonb': null,
          'tree_hashes::jsonb': {
            whole: `sha256:${sha256Hex(body)}`,
            codeNoCi: `sha256:${sha256Hex(body)}`,
          },
          'declaration_snapshot::jsonb': {
            ...a.declaration_snapshot,
            inprocessOutput: r.output as JsonValue,
          },
        })
      }
      const g = await this.store.cas(this.pool, a.id, ['queued'], 'gating', 'no-workspace', {
        collect_branch: 'judge',
      })
      if (g) await this.judge(g)
      return
    }
    if (!a.worker && a.tree_hashes) {
      // §9.5 "rejudge without a Workspace": every workspace gate's verdictKey is stored.
      const reuse = await this.jdg.reusableGates({
        runId: a.run_id,
        planId: visit.run.plan_id,
        phase: { gates: snap.gates ?? [] },
        tree: this.tree(a),
        peerHeads: a.peer_heads,
        image: snap.profile?.image ?? '',
        fresh: false,
        profile: this.profileOf(a),
      })
      const ws = (snap.gates ?? []).filter((g) => g.check?.runsIn === 'workspace').map((g) => g.id)
      if (ws.every((id) => reuse.reused.includes(id))) {
        const g = await this.store.cas(this.pool, a.id, ['queued'], 'gating', 'verdicts-reused', {
          collect_branch: 'judge',
        })
        if (g) await this.judge(g)
        return
      }
    }
    const p = visit.st.phases.find((x) => x.name === a.phase)
    const agentId = a.agent_id ?? p?.worker?.agent ?? ''
    let adm: AdmitResult | null = null
    if (agentId && !a.manual_state)
      adm = await this.agt.admit({
        agentId,
        usage: 'attempt',
        cliFamily: this.cfg.cliFamily,
        correlation: { runId: a.run_id, entryKey: a.entry_key, attemptId: a.id },
        prompt: snap.mount?.instructions,
      })
    if (adm && adm.status === 'refused') {
      await this.dispose(
        a,
        classify(
          {
            reason: ref('core/agent', adm.reason.replace(/^core\/agent:/, '')),
            outOfBand: [],
            outageOverlap: [],
            gatewayRefusals: [],
          },
          (r) => this.ph.reason(r),
        ),
        {},
      )
      return
    }
    const budgetS = a.manual_state
      ? this.cfg.manualWindowS
      : isoSeconds(visit.st.budget?.duration, 3600)
    const tokensBudget = a.manual_state ? 0 : (visit.st.budget?.tokens ?? 2_000_000)
    const grant = await this.mgw.grantAttemptToken({
      attemptId: a.id,
      runId: a.run_id,
      ticketId: visit.run.ticket_ref,
      entryKey: a.entry_key,
      unit: a.unit,
      agentId: a.manual_state ? 'human' : agentId || 'checks-only',
      agentVersion: adm ? adm.version : '-',
      purposes: adm ? [adm.purpose] : [],
      model: adm ? adm.model : '',
      ...(adm?.innerReviewerModel ? { innerReviewerModel: adm.innerReviewerModel } : {}),
      tokenBudget: tokensBudget,
      durationBudgetSec: budgetS,
      subscriptionLogin: false,
    })
    if (!grant.ok) return this.grantRefused(visit, a, grant.refusal, grant.evidence)
    await this.pool.query(
      `update visit_lease set route_busy_deferrals = 0, route_busy_since = null where entry_key = $1`,
      [a.entry_key],
    )
    const spec = this.attemptSpec(visit, a, adm, budgetS, tokensBudget)
    const res = await this.cap.request({
      kind: 'attempt',
      correlation: { runId: a.run_id, entryKey: a.entry_key, attemptId: a.id, unit: a.unit },
      size: a.size === 'heavy' ? 'heavy' : 'light',
      ...(a.memory_step ? { memEnlargeStep: a.memory_step } : {}),
      imageRef: snap.profile?.image ?? '',
      bundleRef: this.cfg.bundleRef,
      guardrail: adm?.guardrail || DEFAULT_GUARDRAIL,
      launch: adm?.launch || CHECKS_ONLY_LAUNCH,
      tokens: { runner: grant.runnerToken, model: grant.modelToken },
      cloneRepo: { projectId: visit.run.repo, ref: spec.repo.ref },
      durationBudgetSec: budgetS,
      attemptSpec: spec,
    })
    if (res.status === 'admitted') {
      await this.store.cas(this.pool, a.id, ['queued'], 'provisioning', 'admitted', {
        workspace_ref: res.workspaceId,
      })
    } else if (res.status === 'refused') {
      await this.mgw.revokeAttempt(a.id, 'attempt-end').catch(() => undefined)
      const reason = res.reason.split(':')
      await this.dispose(
        a,
        classify(
          {
            reason: ref(reason[0] as `core/${string}`, reason[1]),
            outOfBand: [],
            outageOverlap: await this.overlaps(a),
            gatewayRefusals: [],
          },
          (r) => this.ph.reason(r),
        ),
        {},
      )
    }
    // queued / busy: nothing counted (K-290); CAP NOTIFY cap_admitted brings the driver back.
  }

  private async grantRefused(
    visit: Visit,
    a: AttemptRow,
    refusal: string,
    evidence: string,
  ): Promise<void> {
    const ev = (name: string): HoldEvidenceLite => ({
      kind: 'failure',
      error: { element: 'core/gateway', failureReason: `core/gateway:${name}`, raw: evidence },
    })
    const abandon = () =>
      this.store.cas(this.pool, a.id, ['queued'], 'abandoned', `grant-${refusal}`, {
        abandon_cause: 'hold',
      })
    switch (refusal) {
      case 'route-busy': {
        // Q-004: deferred 30 s, counted on the lease, not progress; bounded.
        const { rows } = await this.pool.query<{ n: number }>(
          `update visit_lease set route_busy_deferrals = route_busy_deferrals + 1, route_busy_since = coalesce(route_busy_since, now())
            where entry_key = $1 returning route_busy_deferrals as n`,
          [a.entry_key],
        )
        if ((rows[0]?.n ?? 0) >= this.cfg.routeBusyMax) {
          await abandon()
          await this.hold(visit, 'failure', ev('route-busy'), {}, 'route-busy')
        } else
          await this.store.journal(
            this.pool,
            a.run_id,
            a.entry_key,
            'note',
            { routeBusy: rows[0]?.n ?? 0 },
            a.id,
          )
        return
      }
      case 'purpose-not-admitted':
        await abandon()
        return void (await this.hold(
          visit,
          'awaiting',
          ev('purpose-not-admitted'),
          { awaits: this.ph.reason(ref('core/gateway', 'purpose-not-admitted'))?.awaits },
          'purpose',
        ))
      case 'cost-budget':
        await abandon()
        return void (await this.hold(
          visit,
          'limit',
          { kind: 'cost', budget: 'cost' },
          {},
          'cost-budget',
        )) // G6, K-016
      case 'same-model':
        await abandon()
        return void (await this.hold(
          visit,
          'failure',
          ev('reviewer-not-independent'),
          {},
          'same-model',
        ))
      default:
        await abandon()
        await this.hold(visit, 'failure', ev(refusal), {}, `grant:${refusal}`) // spend-ceiling, local-only: config
    }
  }

  private profileOf(
    a: AttemptRow,
  ): { profileKey: string; commands: Record<string, string[]> } | null {
    const f = (a.input_facts as FactValue[]).find((x) => x.type === 'core.runtime-profile@1')
    // OSS-DEBT: FactValue value is JSON-typed; narrow with a schema guard before reading profile fields.
    return f?.state === 'content'
      ? (f.value as unknown as { profileKey: string; commands: Record<string, string[]> })
      : null
  }

  private tree(a: AttemptRow): ChainRequest['tree'] {
    const t = a.tree_hashes
    return { whole: t?.whole ?? '', codeNoCi: t?.codeNoCi ?? '', baseline: t?.baseline ?? null }
  }

  /** RNR AttemptSpec (RNR §2) from the MountPlan, LaunchSpec and workspace Checks. */
  private checkOutputs(plugin: PluginId): string[] {
    const m = this.ph.entry(plugin)?.manifest as { command?: { outputs?: string[] } } | undefined
    return m?.command?.outputs ?? []
  }

  private attemptSpec(
    visit: Visit,
    a: AttemptRow,
    adm: AdmitResult | null,
    budgetS: number,
    tokens: number,
  ) {
    const snap = a.declaration_snapshot as {
      gates?: GateDecl[]
      mount?: MountPlan
      profile?: { profileKey: string } | null
      join?: boolean
    }
    const profile = (a.input_facts as FactValue[]).find((f) => f.type === 'core.runtime-profile@1')
    const commands =
      profile?.state === 'content'
        ? ((profile.value as { commands?: Record<string, string[]> }).commands ?? {})
        : {}
    const admitted = adm && adm.status !== 'refused' ? adm : null
    const unitRef = `agent/${a.run_id.slice(0, 8)}/${a.unit.replace(/[^A-Za-z0-9._/-]/g, '-')}`
    return {
      schemaVersion: 3 as const,
      attemptId: a.id,
      runId: a.run_id,
      entryKey: a.entry_key,
      unit: a.unit,
      n: a.n,
      repo: {
        cloneUrl: visit.run.repo,
        ref: unitRef,
        targetRef: this.targetBranch(),
        ...(a.ref_sha ? { targetSha: a.ref_sha } : {}),
        peerRepos: [],
      },
      launch: admitted?.launch ?? CHECKS_ONLY_LAUNCH,
      context: {
        prompt: snap.mount?.instructions ?? '',
        tools: [],
        mcp: [],
        budget: { tokens, durationSec: budgetS },
        modelAlias: 'wb-author',
        innerLoop: 'none' as const,
        subagents: false,
      },
      adapter: { cliFamily: admitted?.launch ? this.cfg.cliFamily : 'checks-only', module: '' },
      mounts: (snap.mount?.files ?? []).map((f) => ({ path: f.path, content: f.content })),
      worktreeDeliverables: (snap.mount?.worktree ?? []).flatMap((w) =>
        w.paths.map((p) => ({ path: p, artifactRef: w.artifactRef })),
      ),
      workspaceChecks: (snap.gates ?? [])
        .filter(
          (g) => g.check?.runsIn === 'workspace' && g.check.command && commands[g.check.command],
        )
        .map((g) => ({
          gateId: g.id,
          profileKey: g.check!.command!,
          command: commands[g.check!.command!],
          configPaths: [],
          timeoutSec: 1800,
          treeScope: (g.treeScope === 'code-no-ci' ? 'code' : g.treeScope) as
            | 'whole'
            | 'code'
            | 'none',
          baseline: g.check!.baseline,
          rerunRedsOnce: g.check!.rerunRedsOnce,
          // files the command writes (PKD: report.json): uploaded as CommandRecord outputs, inlined by JDG's command-run fact
          ...(this.checkOutputs(g.check!.plugin).length
            ? { outputs: this.checkOutputs(g.check!.plugin) }
            : {}),
        })),
      ...(changeOf(a.input_facts as FactValue[])
        ? { change: changeOf(a.input_facts as FactValue[])! }
        : {}),
      ...(installOf(profile, a.size === 'heavy')
        ? { install: installOf(profile, a.size === 'heavy')! }
        : {}),
      budgets: { durationSec: budgetS, tokens },
      innerLoop: 'none' as const,
      subscriptionLogin: false,
      egressProbe: { allow: [], canary: 'example.invalid:443' },
      mode: (a.manual_state ? 'manual' : a.worker && !snap.join ? 'agent' : 'checks-only') as
        | 'agent'
        | 'checks-only'
        | 'manual',
      ...(snap.join ? { integrate: { unitRefs: [unitRef] } } : {}),
      backend: { baseUrl: this.cfg.backendBaseUrl },
    }
  }

  // ======================================================================== §9.5 collector
  /** POST /v1/attempts/{id}/result. Returns the HTTP status. */
  async collect(
    attemptId: string,
    body: { artifactRef: string; sha256: string },
    parsed: { ok: true; result: CollectedResult } | { ok: false; error: string },
  ): Promise<202 | 200 | 409> {
    const out = await withTransaction(this.pool, async (tx) => {
      const a = await this.store.attempt(tx, attemptId, true)
      if (!a) return { code: 409 as const }
      const checksOnly = a.state === 'gating' && !a.result_sha256 && !!a.workspace_ref
      // provisioning too: a runner that fails before the agent (clone, mount) never posts `started`
      const live = a.state === 'running' || a.state === 'provisioning'
      if (!live && !checksOnly)
        return { code: a.result_sha256 === body.sha256 ? (200 as const) : (409 as const) }
      if (!parsed.ok) {
        await this.store.patch(tx, a.id, {
          result_ref: body.artifactRef,
          result_sha256: body.sha256,
        })
        return { code: 202 as const, invalid: parsed.error, a }
      }
      const r = parsed.result
      const refusals = (await this.store.refusals(tx, a.id)) as RefusalClass[]
      const branch: CollectBranch = checksOnly
        ? 'judge'
        : r.budgetStop === 'duration' || refusals.some((x) => BUDGET.includes(x))
          ? 'budget'
          : r.failureReason || r.outcome === 'cli-failed' || r.outcome === 'provision-failed'
            ? 'classify'
            : r.outcome === 'escalated'
              ? 'escalate'
              : 'judge'
      const set: Record<string, unknown> = {
        'tree_hashes::jsonb': r.treeHashes,
        'unit_branch::jsonb': r.unitBranch,
        tokens_self_reported: r.usage.sessionReported.input + r.usage.sessionReported.output,
        runner_outcome: r.outcome,
        'failure_reason::jsonb': r.failureReason ? splitReason(r.failureReason) : null,
        budget_stop: r.budgetStop ?? null,
        'escalate::jsonb': r.escalate ?? null,
        'check_runs::jsonb': r.checkRuns,
        result_ref: body.artifactRef,
        result_sha256: body.sha256,
        push_state: r.unitBranch.commits > 0 ? 'pending' : 'none',
        push_head: r.unitBranch.head,
        push_bundle_ref: r.unitBranch.bundleRef,
        collect_branch: branch,
        out_of_band: [...new Set([...a.out_of_band, ...r.oob.map(() => 'runner-marker')])],
      }
      if (checksOnly)
        for (const k of [
          'push_state',
          'push_head',
          'push_bundle_ref',
          'unit_branch::jsonb',
          'escalate::jsonb',
          'runner_outcome',
          'collect_branch',
        ])
          delete set[k]
      for (const j of r.journal)
        await this.store.journal(
          tx,
          a.run_id,
          a.entry_key,
          journalKind(j.kind),
          j as Record<string, unknown>,
          a.id,
        )
      const next = checksOnly
        ? (await this.store.patch(tx, a.id, set), await this.store.attempt(tx, a.id))
        : await this.store.cas(
            tx,
            a.id,
            ['provisioning', 'running'],
            branch === 'judge' ? 'gating' : 'collected',
            'result',
            set,
          )
      await this.store.progress(tx, a.entry_key)
      return { code: 202 as const, a: next, oob: r.oob }
    })
    if (out.code !== 202 || !out.a) return out.code
    if ('invalid' in out && out.invalid) {
      await this.dispose(
        out.a,
        classify(
          {
            reason: ref('core/workspace', 'result-invalid'),
            outOfBand: [],
            outageOverlap: [],
            gatewayRefusals: [],
          },
          (r) => this.ph.reason(r),
        ),
        { message: out.invalid },
      )
      return 202
    }
    if ('oob' in out && out.oob && out.oob.length)
      await this.cap
        .recordRunnerMarkers(
          attemptId,
          out.oob.map((m) => ({ kind: m })),
        )
        .catch(() => undefined)
    if (out.a.workspace_ref)
      await this.cap.release(out.a.workspace_ref, 'collected').catch(() => undefined)
    if (out.a.push_state === 'pending') await this.pushUnitBranch(out.a)
    else await this.continue(out.a.id)
    return 202
  }

  /** Workspace ended without result.json (§9.5 workspaceEnded, fix-5 NEW-21): decision persisted before any wait. */
  async workspaceEnded(a: AttemptRow, s: WorkspaceStatus): Promise<void> {
    const cp = await this.sto.latestCheckpoint(a.run_id, a.unit)
    const refusals = (await this.store.refusals(this.pool, a.id)) as RefusalClass[]
    const set: Record<string, unknown> = {
      collect_branch:
        s.killedFor === 'duration' || refusals.some((x) => BUDGET.includes(x))
          ? 'budget'
          : 'classify',
      'failure_reason::jsonb': s.failureReason
        ? splitReason(s.failureReason)
        : ref('core/workspace', 'no-result'),
      budget_stop: s.killedFor ?? null,
      out_of_band: [...new Set([...a.out_of_band, ...s.oob.map((o) => o.kind)])],
    }
    if (cp && cp.commits > 0 && cp.bundleRef && cp.head)
      Object.assign(set, {
        push_state: 'pending',
        push_bundle_ref: cp.bundleRef,
        push_head: cp.head,
      })
    const next = await this.store.cas(
      this.pool,
      a.id,
      ['provisioning', 'running'],
      'collected',
      'no-result',
      set,
    )
    if (!next) return
    await this.mgw.revokeAttempt(a.id, 'attempt-end').catch(() => undefined)
    // the terminated Workspace is this collector's to release, as on the result path (CAP releases only probes/hosts)
    if (next.workspace_ref)
      await this.cap.release(next.workspace_ref, 'collected').catch(() => undefined)
    if (next.push_state === 'pending') await this.pushUnitBranch(next)
    else await this.continue(next.id)
  }

  // ======================================================================== push (K-090, G-EXT-1)
  /**
   * Hold fix (PLAN §4): while the Visit is held (lease released) no push is attempted at all; the resume's
   * redrive pushes. A left Visit keeps retrying at the capped backoff (it is never resumed).
   */
  async redrivePushes(entryKey: string, as: 'owned' | 'left'): Promise<void> {
    const lease = await this.store.lease(this.pool, entryKey)
    if (!lease || lease.owner_instance !== this.cfg.instance || lease.state !== as) return
    const { rows } = await this.pool.query<AttemptRow>(
      `select * from attempt where entry_key = $1 and push_state = 'pending' and (push_next_at is null or push_next_at <= now())`,
      [entryKey],
    )
    for (const a of rows) await this.pushUnitBranch(a)
    if (as === 'left') {
      const left = await this.pool.query(
        `select 1 from attempt where entry_key = $1 and push_state = 'pending' limit 1`,
        [entryKey],
      )
      if (!left.rowCount)
        await this.pool.query(
          `update visit_lease set lease_until = now() where entry_key = $1 and state = 'left'`,
          [entryKey],
        )
    }
  }

  async pushUnitBranch(a: AttemptRow): Promise<void> {
    const lease = await this.store.lease(this.pool, a.entry_key)
    if (!lease || lease.state === 'released' || lease.owner_instance !== this.cfg.instance) return // held: resume re-drives
    if (!a.push_bundle_ref || !a.push_head) return
    const bundle = await this.sto.get(a.push_bundle_ref)
    if (bundle.kind !== 'content') {
      await this.store.patch(this.pool, a.id, {
        push_state: 'refused',
        'push_refusal::jsonb': {
          reason: ref('core/store', 'artifact-lost'),
          evidence: { message: `bundle ${a.push_bundle_ref} ${bundle.kind}` },
        },
      })
      return this.afterPush(a.id)
    }
    const chunks: Buffer[] = []
    for await (const c of bundle.stream) chunks.push(Buffer.from(c as Buffer))
    const snap = a.declaration_snapshot as {
      profile?: { credentialAllow?: Array<{ path: string; pattern?: string }> } | null
    }
    const { rows: fps } = await this.pool.query<{ fingerprint: string }>(
      `select fingerprint from credential_allow where run_id = $1`,
      [a.run_id],
    )
    const unitRef = a.unit_branch?.ref ?? `agent/${a.run_id.slice(0, 8)}/${a.unit}`
    const run = await this.store.run(this.pool, a.run_id)
    const w = await this.git.pushUnitBranch(
      {
        project: run?.repo ?? '',
        ref: unitRef,
        bundle: new Uint8Array(Buffer.concat(chunks)),
        expectHead: '',
        allow: {
          paths: snap.profile?.credentialAllow ?? [],
          fingerprints: fps.map((f) => f.fingerprint),
        },
      },
      {
        idempotencyKey: `unit-branch:${a.id}:${a.push_head}`,
        scope: { repositories: [run?.repo ?? ''], refPatterns: ['agent/**'] },
        correlation: { runId: a.run_id, entryKey: a.entry_key, attemptId: a.id },
      },
    )
    let set: Record<string, unknown> | null = null
    if (w.kind === 'applied') set = { push_state: 'pushed' }
    else if (w.kind === 'unknown' || w.kind === 'version-mismatch') {
      const rb = await this.git.readBranch(run?.repo ?? '', unitRef, {
        correlation: { runId: a.run_id },
        fresh: true,
      })
      if (rb.kind === 'content' && rb.value.headSha === a.push_head)
        set = { push_state: 'pushed' } // K-222
      else if (w.kind === 'version-mismatch')
        set = {
          push_state: 'refused',
          'push_refusal::jsonb': {
            reason: ref(EL, 'unit-branch-diverged'),
            evidence: { message: `remote ${w.current}` },
          },
        }
    } else if (w.kind === 'refused') {
      set = {
        push_state: 'refused',
        'push_refusal::jsonb': {
          reason: splitReason(w.reason ?? 'core/external:hook-rejected'),
          evidence: { message: w.verbatim },
        },
      }
    } else if (w.kind === 'failed') {
      const permanent = [
        'core/external:credential-in-bundle',
        'core/external:scope-rejected',
        'core/external:credential-rejected',
        'core/external:hook-rejected',
      ].includes(w.reason)
      if (permanent) {
        // OSS-DEBT: FailureEvidence has no typed `hits` extension; add it to the port type when the contract is settled.
        const hits = (w.evidence as unknown as { hits?: unknown }).hits
        set = {
          push_state: 'refused',
          'push_refusal::jsonb': {
            reason: splitReason(w.reason),
            evidence: { message: w.evidence.error, ...(hits ? { hits } : {}) },
          },
        }
      }
    }
    if (!set) {
      // transient: retry next tick, backoff 30 s doubling ≤ 10 min; counted infra-retry only while owned (W1).
      const tries = a.push_tries + 1
      const wait = Math.min(600, 30 * 2 ** (tries - 1))
      await this.pool.query(
        `update attempt set push_tries = $2, push_next_at = now() + make_interval(secs => $3), updated_at = now() where id = $1`,
        [a.id, tries, wait],
      )
      if (lease.state === 'owned') {
        const visit = await this.visit(a.entry_key)
        if (visit)
          await this.charge(
            visit,
            a,
            'infra-retry',
            {
              evidence: {
                kind: 'counter',
                error: {
                  element: 'core/external',
                  failureReason: 'core/external:transient',
                  raw: 'unit branch push',
                },
              },
            },
            `push:${tries}`,
          )
      }
      return
    }
    await this.store.patch(this.pool, a.id, set)
    await this.store.progress(this.pool, a.entry_key)
    await this.afterPush(a.id)
  }

  async afterPush(attemptOrId: string | AttemptRow): Promise<void> {
    const a =
      typeof attemptOrId === 'string'
        ? await this.store.attempt(this.pool, attemptOrId)
        : await this.store.attempt(this.pool, attemptOrId.id)
    if (!a || a.push_state === 'pending') return
    const lease = await this.store.lease(this.pool, a.entry_key)
    const cur = await this.store.currentEntry(this.pool, a.run_id)
    // fix-6 R2-5: the Run holds: the outcome is recorded; nothing is judged, charged or started until resume.
    if (!lease || lease.state === 'released' || cur?.state === 'held') return
    const mode = lease.state === 'left' ? 'record' : 'act'
    if (a.state === 'collected' || a.state === 'gating') return this.continue(a.id, mode)
    if (a.state === 'abandoned' && a.follow_up?.kind === 'retry') {
      if (a.push_state === 'refused') {
        const visit = await this.visit(a.entry_key)
        if (visit && mode === 'act') {
          const c = classify(
            {
              reason: a.push_refusal!.reason,
              outOfBand: [],
              outageOverlap: [],
              gatewayRefusals: [],
            },
            (r) => this.ph.reason(r),
          )
          await this.hold(
            visit,
            'failure',
            {
              kind: 'failure',
              error: {
                element: c.reason.element,
                failureReason: `${c.reason.element}:${c.reason.name}`,
                raw: a.push_refusal!.evidence.message,
              },
              hits: a.push_refusal!.evidence.hits,
            },
            {},
            `push-refused:${a.id}`,
          )
        }
        await this.store.patch(this.pool, a.id, { 'follow_up::jsonb': { kind: 'none' } })
        return
      }
      if (mode === 'act')
        await this.store.patch(this.pool, a.id, {
          'follow_up::jsonb': { ...a.follow_up, kind: 'next' },
        })
      return
    }
    await this.store.journal(
      this.pool,
      a.run_id,
      a.entry_key,
      'note',
      { pushSettled: a.push_state, attempt: a.id },
      a.id,
    )
  }

  // ======================================================================== continue / dispose (the one disposer)
  async continue(attemptId: string, mode: 'act' | 'record' = 'act'): Promise<void> {
    const a = await this.store.attempt(this.pool, attemptId)
    if (!a || !['collected', 'gating'].includes(a.state)) return // already disposed (inv 26)
    if (a.push_state === 'pending') return
    const branch: CollectBranch = a.collect_branch ?? 'judge'
    if (a.push_state === 'refused' && a.push_refusal) {
      const c = classify(
        {
          reason: a.push_refusal.reason,
          outOfBand: [],
          outageOverlap: await this.overlaps(a),
          gatewayRefusals: [],
        },
        (r) => this.ph.reason(r),
      )
      return this.dispose(
        a,
        c,
        {
          message: a.push_refusal.evidence.message,
          collectBranch: branch,
          hits: a.push_refusal.evidence.hits,
        },
        mode,
      )
    }
    if (branch === 'judge') return this.judge(a, mode)
    if (branch === 'budget') return this.budgetRule(a, mode)
    if (branch === 'classify') {
      const reason =
        a.failure_reason ??
        (a.runner_outcome === 'cli-failed'
          ? ref('core/agent', 'cli-error')
          : ref('core/workspace', 'provision-refused'))
      const refusals = ((await this.store.refusals(this.pool, a.id)) as RefusalClass[]).filter(
        (x) => !BUDGET.includes(x),
      )
      const c = classify(
        {
          reason,
          outOfBand: a.out_of_band as OutOfBandMarker[],
          outageOverlap: await this.overlaps(a),
          gatewayRefusals: refusals,
        },
        (r) => this.ph.reason(r),
      )
      return this.dispose(a, c, { message: `${reason.element}:${reason.name}` }, mode)
    }
    // escalate (K-110): not a failure, nothing charged
    const done = await this.store.cas(this.pool, a.id, ['collected'], 'abandoned', 'escalated', {
      abandon_cause: 'escalated',
    })
    if (done && mode === 'act') await this.onEscalateField(done)
    else if (done)
      await this.store.journal(
        this.pool,
        a.run_id,
        a.entry_key,
        'question',
        { questions: done.escalate?.questions ?? [] },
        a.id,
      )
  }

  async dispose(
    a: AttemptRow,
    c: Classification,
    evidence: Record<string, unknown>,
    mode: 'act' | 'record' = 'act',
  ): Promise<void> {
    const visit = await this.visit(a.entry_key)
    if (!visit) return
    const ov = failureClassOverride(visit.st, c.failureClass)
    const disposition = ov.disposition ?? DEFAULT_DISPOSITION[c.failureClass]
    const failure = c.failureClass === 'agent'
    const done = await this.store.cas(
      this.pool,
      a.id,
      ['provisioning', 'running', 'collected', 'gating', 'queued'],
      failure ? 'failed' : 'abandoned',
      `class:${c.failureClass}`,
      {
        failure_class: c.failureClass,
        'failure_reason::jsonb': c.reason,
        failure_basis: c.basis,
        'failure_evidence::jsonb': evidence,
        visible_to_next: c.visibleToNext,
        abandon_cause: failure ? null : c.failureClass === 'config' ? 'config' : 'infra',
      },
    )
    if (!done) return // inv 26: already disposed
    if (a.workspace_ref && ['provisioning', 'running'].includes(a.state))
      await this.cap.release(a.workspace_ref, 'collected').catch(() => undefined)
    await this.mgw.revokeAttempt(a.id, 'attempt-end').catch(() => undefined)
    await this.store.journal(
      this.pool,
      a.run_id,
      a.entry_key,
      'failure',
      {
        class: c.failureClass,
        reason: `${c.reason.element}:${c.reason.name}`,
        basis: c.basis,
        counter: c.counter,
        message: String(evidence.message ?? ''),
      },
      a.id,
    )
    if (mode === 'record') return
    if (disposition === 'retry') {
      const event = ov.counter ?? c.counter ?? (failure ? 'agent-failure' : null)
      if (!event) {
        await this.hold(
          visit,
          'failure',
          {
            kind: 'failure',
            error: {
              element: c.reason.element,
              failureReason: `${c.reason.element}:${c.reason.name}`,
              raw: 'no counter for a retry',
            },
          },
          {},
          `nocounter:${a.id}`,
        )
        return
      }
      const usage = await this.store.usage(this.pool, a.id)
      const oomResize = c.reason.element === 'core/workspace' && c.reason.name === 'oom-resizable'
      const ask = await this.charge(
        visit,
        done,
        event,
        {
          evidence: {
            kind: 'counter',
            error: {
              element: c.reason.element,
              failureReason: `${c.reason.element}:${c.reason.name}`,
              raw: usage.zeroTraffic ? 'zero traffic' : String(evidence.message ?? ''),
            },
          },
        },
        `retry:${a.id}`,
        {
          kind: 'retry',
          attemptId: a.id,
          ...(oomResize ? { memoryStep: (a.memory_step ?? 0) + 1 } : {}),
        },
      )
      if (ask.kind === 'ok')
        await this.startRetry(done, oomResize ? (a.memory_step ?? 0) + 1 : undefined)
      return
    }
    if (disposition === 'holdAtOnce') {
      const err = {
        element: c.reason.element,
        failureReason: `${c.reason.element}:${c.reason.name}`,
        raw: String(evidence.message ?? ''),
      }
      const hits = evidence.hits as HoldEvidenceLite['hits']
      if (c.failureClass === 'infra-resumable')
        await this.hold(
          visit,
          'awaiting',
          { kind: 'awaiting', error: err },
          { awaits: c.awaits },
          `hold:${a.id}`,
        )
      else
        await this.hold(
          visit,
          'failure',
          { kind: 'failure', error: err, ...(hits ? { hits } : {}) },
          {},
          `hold:${a.id}`,
        )
    }
  }

  /** n+1 in the same Visit (K-028), from the pushed branch; waits while the disposed Attempt's push is open. */
  private async startRetry(
    a: AttemptRow,
    memoryStep?: number,
    continuation?: boolean,
  ): Promise<void> {
    await this.store.patch(this.pool, a.id, {
      'follow_up::jsonb': {
        kind: a.push_state === 'pending' ? 'retry' : 'next',
        attemptId: a.id,
        ...(memoryStep ? { memoryStep } : {}),
        ...(continuation ? { continuation } : {}),
      },
    })
    if (a.push_state !== 'pending')
      await this.pool.query(`select pg_notify('vex_attempt', $1)`, [a.entry_key]) // the driver creates n+1
  }

  /** §9.9 Budget rule (not a FailureClass). */
  private async budgetRule(a: AttemptRow, mode: 'act' | 'record'): Promise<void> {
    const visit = await this.visit(a.entry_key)
    if (!visit) return
    const refusals = (await this.store.refusals(this.pool, a.id)) as RefusalClass[]
    if (refusals.includes('cost-budget')) {
      const done = await this.store.cas(
        this.pool,
        a.id,
        ['collected'],
        'abandoned',
        'budget-cost',
        { abandon_cause: 'hold' },
      )
      if (done && mode === 'act')
        await this.hold(visit, 'limit', { kind: 'cost', budget: 'cost' }, {}, `cost:${a.id}`)
      return
    }
    if (refusals.includes('token-budget')) {
      const done = await this.store.cas(
        this.pool,
        a.id,
        ['collected'],
        'abandoned',
        'budget-token',
        { abandon_cause: 'budget-token' },
      )
      if (done && mode === 'act')
        await this.charge(
          visit,
          done,
          'budget-kill',
          { evidence: { kind: 'counter' } },
          `budget-kill:${a.id}`,
        )
      return
    }
    const overlap = await this.overlaps(a)
    const firstKill = !a.continuation
    const verdict = this.la.durationOverrun({
      firstKillInSegment: firstKill,
      unitBranchHasCommits: a.push_state === 'pushed',
      outageOverlap: overlap.length > 0,
    })
    if (verdict === 'infra') {
      return this.dispose(
        a,
        {
          failureClass: 'infra',
          reason: ref('core/workspace', 'no-result'),
          counter: 'infra-retry',
          visibleToNext: false,
          basis: 'outage',
        },
        { message: 'duration stop during an outage' },
        mode,
      )
    }
    if (verdict === 'continueOnce') {
      const done = await this.store.cas(
        this.pool,
        a.id,
        ['collected'],
        'abandoned',
        'budget-duration-continue',
        { abandon_cause: 'budget-duration' },
      )
      if (done && mode === 'act') await this.startRetry(done, undefined, true)
      return
    }
    const done = await this.store.cas(
      this.pool,
      a.id,
      ['collected'],
      'abandoned',
      'budget-duration',
      { abandon_cause: 'budget-duration' },
    )
    if (done && mode === 'act')
      await this.charge(
        visit,
        done,
        'budget-kill',
        { evidence: { kind: 'counter' } },
        `budget-kill:${a.id}`,
      )
  }

  private async overlaps(a: AttemptRow): Promise<string[]> {
    const from = (a.started_at ?? a.created_at).toISOString()
    const to = (a.ended_at ?? new Date()).toISOString()
    const out: string[] = []
    for (const s of SUBJECTS) if ((await this.hlt.overlaps(s, from, to)).overlapped) out.push(s)
    return out
  }

  /**
   * K-045 at gate time: an Input that had nothing to read when the Attempt was prepared because the change
   * did not exist yet (a `change`-ref Input of the station that produces the change, e.g. its diff) is read
   * once at the Attempt's pushed head, so backend gates judge the Agent's change instead of "absent". Kept
   * in input_facts: a re-judge and the Composer see the same facts. (P7-E2E-2)
   */
  private async readAtPushedHead(visit: Visit, a: AttemptRow): Promise<AttemptRow> {
    if (a.push_state !== 'pushed' || !a.push_head) return a
    const phase = phasesByRank(visit.st).find((p) => p.name === a.phase)
    if (!phase) return a
    const facts = [...((a.input_facts ?? []) as FactValue[])]
    let added = 0
    for (const i of inputsForPhase(visit.st, phase)) {
      if (i.mode === 'onDemand' || (i.ref ?? 'change') !== 'change' || (i.unit && a.unit === '-'))
        continue
      const type = this.factOf(i.source.plugin as PluginId)
      if (!type || facts.some((f) => f.type === type)) continue
      const fv = await this.readSource(
        visit,
        i.source.plugin as PluginId,
        (i.source.params ?? {}) as JsonValue,
        i.unit ? a.unit : null,
        'change',
        a.push_head,
      )
      if (fv.state !== 'content') continue
      facts.push(fv)
      added++
    }
    if (!added) return a
    await this.store.patch(this.pool, a.id, { 'input_facts::jsonb': facts })
    this.log.log(
      `attempt ${a.id}: ${added} change-ref Input(s) read at pushed head ${a.push_head.slice(0, 12)}`,
    )
    return { ...a, input_facts: facts }
  }

  // ======================================================================== judge
  async judge(
    a: AttemptRow,
    mode: 'act' | 'record' = 'act',
    grants: ChainRequest['grants'] = [],
  ): Promise<void> {
    if (a.push_state === 'pending') return
    if (a.workspace_ref && !a.result_sha256 && a.state === 'gating') return // checks-only rejudge Workspace still running
    const visit = await this.visit(a.entry_key)
    if (!visit) return
    // PH §2.3: the station's output Compilers run over this Attempt's Deliverable before its chain, so gates
    // judge the typed Artifacts (e.g. accepted tests) and the phase's onPhase Effects can carry them.
    if (
      a.compiled === null &&
      hasDeliverable(a) &&
      (visit.st.outputs ?? []).some((o) => o.compiler)
    ) {
      const c = await this.compileAttempt(visit, a)
      if (c.kind === 'failed') {
        return this.dispose(
          a,
          classify(
            { reason: c.reason, outOfBand: [], outageOverlap: [], gatewayRefusals: [] },
            (r) => this.ph.reason(r),
          ),
          { message: c.message },
          mode,
        )
      }
      a = { ...a, compiled: c.drafts }
    }
    a = await this.readAtPushedHead(visit, a)
    const snap = a.declaration_snapshot as {
      gates?: GateDecl[]
      mode?: 'stopAtFirstRed' | 'collectAll'
      force?: string
      profile?: { image?: string } | null
    }
    const decision = a.resume_decision
    // NEW-R3-4: an override names ref + severity + content hash; JDG keeps it for the rest of the Visit.
    const overrides = decision?.overrides ?? []
    const ac = new AbortController()
    const req: ChainRequest = {
      attemptId: a.id,
      run: { id: a.run_id, planId: visit.run.plan_id },
      entryKey: a.entry_key,
      station: a.station,
      phase: { name: a.phase, mode: snap.mode ?? 'stopAtFirstRed', gates: snap.gates ?? [] },
      unit: a.unit,
      retryChainId: `${a.entry_key}/${a.unit}`,
      targetRef: a.ref_sha ?? '',
      tree: this.tree(a),
      peerHeads: a.peer_heads,
      image: snap.profile?.image ?? '',
      deliverable: {
        bundleRef: a.push_bundle_ref ?? '',
        artifacts:
          (a.declaration_snapshot as { inprocessOutput?: JsonValue }).inprocessOutput !== undefined
            ? [
                {
                  type: 'core.inprocess-output@1',
                  version: 1,
                  hash: a.tree_hashes?.whole ?? '',
                  body: (a.declaration_snapshot as { inprocessOutput: JsonValue }).inprocessOutput,
                },
              ]
            : [],
      },
      workspaceRecords: a.check_runs as ChainRequest['workspaceRecords'],
      rejections: [],
      openQuestions: [],
      facts: makeFactBag(a.input_facts as FactValue[]),
      grants,
      humanDecisions: decision?.humanDecisions ?? [],
      overrides,
      fresh: decision?.fresh ?? false,
      deadline: new Date(Date.now() + HOUR_MS).toISOString(),
      signal: ac.signal,
      correlationId: `run:${a.run_id}/v:${a.entry_key}/a:${a.id}`,
      source: { ticket: { system: 'ticket', key: visit.run.ticket_ref }, repo: visit.run.repo },
    }
    req.deliverable.artifacts.push(
      ...(a.compiled ?? []).map((d) => ({ type: d.type, version: 1, hash: d.hash, body: d.body })),
    )
    let res: ChainResult = await this.jdg.runChain(req)
    await this.store.progress(this.pool, a.entry_key)
    if (res.kind !== 'pending' && res.kind !== 'deferred' && decision)
      await this.store.patch(this.pool, a.id, { 'resume_decision::jsonb': null })
    const advisory = snap.force === 'advisory'
    switch (res.kind) {
      case 'pending': {
        if (mode === 'record') return
        const out: ChainRequest['grants'] = []
        for (const c of res.charges) {
          const ask = await this.request(
            visit,
            a.id,
            'charge',
            {
              charges: [
                charge(visit.v, visit.st.id, c.event, { entryKey: a.entry_key, unit: a.unit }),
              ],
              onLimit: 'report',
            },
            `lane:${c.requestId}`,
          )
          if (ask.kind === 'limit') out.push({ requestId: c.requestId, result: 'limitReached' })
          else if (ask.kind === 'ok') out.push({ requestId: c.requestId, result: 'counted' })
          else return
        }
        return this.judge(a, mode, out)
      }
      case 'deferred':
        return // next driver tick (nothing counted)
      case 'inputFailed': {
        if (mode === 'record') return
        if (res.persistence === 'transient') {
          await this.charge(
            visit,
            a,
            'input-read',
            {
              evidence: {
                kind: 'counter',
                error: {
                  element: res.reason.element,
                  failureReason: `${res.reason.element}:${res.reason.name}`,
                  raw: res.evidence.message,
                },
              },
            },
            `judge-input:${a.id}:${res.fact}`,
          )
          return
        }
        await this.hold(
          visit,
          'failure',
          {
            kind: 'failure',
            error: {
              element: res.reason.element,
              failureReason: `${res.reason.element}:${res.reason.name}`,
              raw: res.evidence.message,
            },
          },
          {},
          `judge-input:${a.id}`,
        )
        return
      }
      case 'green': {
        const done = await this.store.cas(this.pool, a.id, ['gating'], 'passed', 'green', {
          'verdicts::jsonb': res.verdicts,
        })
        if (done) await this.carryOverGreen(visit, done, res.verdicts)
        if (done?.escalate && mode === 'act') await this.onEscalateField(done)
        return
      }
      case 'red': {
        if (advisory) {
          await this.store.cas(this.pool, a.id, ['gating'], 'failed', 'advisory-red', {
            failure_basis: 'advisory',
            'failure_evidence::jsonb': { findings: res.reds.map((r) => r.finding) },
          })
          return
        }
        return this.onRed(visit, a, res, mode)
      }
      case 'absent':
        return this.dispose(
          a,
          classify(
            {
              reason: res.reason,
              outOfBand: a.out_of_band as OutOfBandMarker[],
              outageOverlap: await this.overlaps(a),
              gatewayRefusals: [],
            },
            (r) => this.ph.reason(r),
          ),
          { message: res.evidence.message, gate: res.gateId },
          mode,
        )
      case 'failure':
        return this.dispose(
          a,
          classify(
            {
              reason: res.reason,
              outOfBand: [],
              outageOverlap: await this.overlaps(a),
              gatewayRefusals: [],
            },
            (r) => this.ph.reason(r),
          ),
          { message: res.evidence.message, gate: res.gateId },
          mode,
        )
      case 'hold':
        if (mode === 'act')
          await this.hold(
            visit,
            'awaiting',
            { kind: 'awaiting', gate: res.gateId },
            { awaits: res.awaits },
            `gate-hold:${a.id}:${res.gateId}`,
          )
        return
      case 'escalate':
        if (mode === 'act') await this.escalateAuthor(visit, a, res.findings, res.why)
        return
      case 'awaitHuman': {
        if (mode === 'record') return
        if (res.detached) {
          // K-204: a detached HumanGate is a PendingItem; the gate counts as passed.
          await this.store.cas(this.pool, a.id, ['gating'], 'passed', 'detached-human', {
            'pending_item::jsonb': { from: { gate: res.gateId } },
            'verdicts::jsonb': res.verdicts,
          })
          return
        }
        if (a.workspace_ref) await this.cap.release(a.workspace_ref, 'hold').catch(() => undefined)
        await this.hold(
          visit,
          'decision',
          { kind: 'humanGate', gate: res.gateId },
          {},
          `gate:${a.id}:${res.gateId}:${a.rejudge_seq}`,
        )
        return
      }
    }
    // OSS-DEBT: exhaustiveness guard for the ChainResult switch above; add an assertNever(res) helper.
    void res
    res = res as never
  }

  private async carryOverGreen(
    visit: Visit,
    a: AttemptRow,
    verdicts: StoredVerdict[],
  ): Promise<void> {
    const { rows } = await this.pool.query<{ slice_fp: string }>(
      `select slice_fp from unit_split where entry_key = $1 and phase = $2 and unit_key = $3`,
      [a.entry_key, a.phase, a.unit_key],
    )
    const fp =
      rows[0]?.slice_fp ??
      `cs1:${sha256Hex(canonicalJson((a.input_facts as FactValue[]).map((f) => sha256Hex(canonicalJson(f))).sort()))}`
    await this.pool.query(
      `insert into unit_carry_over (run_id, station, phase, slice_fp, unit_key, attempt_id, branch, branch_sha, artifacts, verdict_keys, green_in_entry, visit_cause, accepted)
       values ($1,$2,$3,$4,$5,$6,$7,$8,'[]'::jsonb,$9,$10,'pending',false)
       on conflict (run_id, station, phase, slice_fp) do update set attempt_id = excluded.attempt_id, branch = excluded.branch,
         branch_sha = excluded.branch_sha, verdict_keys = excluded.verdict_keys, green_in_entry = excluded.green_in_entry,
         visit_cause = 'pending', accepted = false, updated_at = now()`,
      [
        a.run_id,
        visit.st.id,
        a.phase,
        fp,
        a.unit_key,
        a.id,
        a.unit_branch?.ref ?? '',
        a.push_head ?? '',
        verdicts.map((v) => v.verdictKey).filter((k): k is string => !!k),
        a.entry_key,
      ],
    )
  }

  // ======================================================================== §9.8 red, Locator, Route
  private async onRed(
    visit: Visit,
    a: AttemptRow,
    res: Extract<ChainResult, { kind: 'red' }>,
    mode: 'act' | 'record',
  ): Promise<void> {
    const composer = (visit.st.composer?.plugin ?? 'core/composer/all-gating') as PluginId
    const verdicts = res.verdicts.map((v) => ({
      ...v,
      pluginFingerprint: (v.pluginFingerprint ?? 'fp1:none') as `fp1:${string}`,
    }))
    const meta = {
      runId: a.run_id,
      entryKey: a.entry_key,
      attemptId: a.id,
      correlationId: a.id,
      now: new Date().toISOString(),
    }
    const concl = this.ph.invokeComposer(composer, {
      meta,
      verdicts,
      facts: makeFactBag(a.input_facts as FactValue[]),
      attempts: [{ id: a.id, unit: a.unit, state: 'failed' }],
    })
    if (concl.kind === 'failed') {
      if (mode === 'act')
        await this.hold(
          visit,
          'failure',
          {
            kind: 'failure',
            error: {
              element: concl.reasonRef.element,
              failureReason: `${concl.reasonRef.element}:${concl.reasonRef.name}`,
              raw: concl.detail.message,
            },
          },
          {},
          `composer:${a.id}`,
        )
      return
    }
    const gateKind = (gateId: string): 'check' | 'panel' | 'human' =>
      (a.declaration_snapshot.gates as GateDecl[] | undefined)?.find((g) => g.id === gateId)
        ?.kind ?? 'check'
    const findingsEv = (rs: Red[]) =>
      rs.map((r) => ({
        ref: r.finding.ref,
        severity: r.finding.severity,
        fault: r.finding.fault,
        gateKind: gateKind(r.gateId),
      }))
    const evidence = { findings: res.reds.map((r) => r.finding) }
    if (concl.conclusion.passed) {
      await this.store.cas(this.pool, a.id, ['gating'], 'passed', 'demoted', {
        'failure_evidence::jsonb': { demotions: concl.conclusion.demotions },
      })
      return
    }
    const failed = await this.store.cas(this.pool, a.id, ['gating'], 'failed', 'red', {
      failure_class: 'agent',
      failure_basis: 'declared',
      visible_to_next: true,
      'failure_evidence::jsonb': evidence,
      'failure_reason::jsonb': ref('core/check', 'red'),
    })
    if (!failed || mode === 'record') return
    if (concl.conclusion.escalate)
      return this.escalateAuthor(
        visit,
        failed,
        concl.conclusion.reds.map((r) => r.finding),
        concl.conclusion.escalate.why,
      )
    const selfFaults = (visit.st.routing ?? [])
      .filter((r) => r.target === 'self')
      .map((r) => r.fault)
    const faults = [
      ...new Set(visit.v.stations.flatMap((s) => (s.routing ?? []).map((r) => r.fault))),
    ]
    const loc = this.ph.invokeLocator(
      (visit.st.locator?.plugin ?? 'core/locator/by-fault') as PluginId,
      {
        meta,
        reds: concl.conclusion.reds,
        facts: makeFactBag(a.input_facts as FactValue[]),
        station: { id: visit.st.id, layer: visit.st.role, selfFaults },
        faults,
      },
    )
    if (loc.kind === 'failed') {
      return void (await this.hold(
        visit,
        'failure',
        {
          kind: 'failure',
          error: {
            element: loc.reasonRef.element,
            failureReason: `${loc.reasonRef.element}:${loc.reasonRef.name}`,
            raw: loc.detail.message,
          },
        },
        {},
        `locator:${a.id}`,
      ))
    }
    if (loc.kind === 'undeterminable')
      return this.escalateAuthor(
        visit,
        failed,
        concl.conclusion.reds.map((r) => r.finding),
        loc.why,
      ) // K-208
    const kinds = loc.origins.map((o) => o.origin)
    if (kinds.some((o) => o.kind === 'environment')) {
      return void (await this.hold(
        visit,
        'failure',
        {
          kind: 'failure',
          findings: findingsEv(concl.conclusion.reds),
          error: {
            element: EL,
            failureReason: 'core/visit:environment-fault',
            raw: 'environment origin',
          },
        },
        {},
        `env:${a.id}`,
      ))
    }
    const upstream = kinds.filter(
      (o): o is { kind: 'upstream'; fault: string } => o.kind === 'upstream',
    )
    if (upstream.length > 0 || kinds.some((o) => o.kind === 'self')) {
      const order = visit.v.stations.map((s) => s.id)
      const routing = visit.st.routing ?? []
      const fault =
        upstream.length > 0
          ? [...upstream].sort(
              (x, y) =>
                order.indexOf(routing.find((r) => r.fault === x.fault)?.target ?? '') -
                order.indexOf(routing.find((r) => r.fault === y.fault)?.target ?? ''),
            )[0].fault
          : (routing.find((r) => r.target === 'self' && kinds.some((o) => o.kind === 'self'))
              ?.fault ?? 'self')
      const rr = await this.route(visit, { source: 'locator', fault, unit: a.unit })
      if ('kind' in rr) {
        return void (await this.hold(
          visit,
          'failure',
          {
            kind: 'noTransition',
            fault,
            error: {
              element: EL,
              failureReason: 'core/visit:route-missing',
              raw: JSON.stringify(rr),
            },
          },
          {},
          `route:${a.id}`,
        ))
      }
      await this.request(
        visit,
        a.id,
        'sendback',
        {
          route: rr,
          origin: 'locator',
          charges: rr.charge
            ? [{ event: rr.charge.event, per: 'unit', perKey: rr.charge.perKey }]
            : [],
          evidence: findingsEv(concl.conclusion.reds),
        },
        `sendback:${a.id}`,
      )
      return
    }
    // author (K-206): agent-failure per unit (+ panel-round when a Panel ran); NEW-R3-5: the Limit evidence
    // carries every red's ref, severity, fault and gateKind so an override resume relays the Findings.
    const panelRan = res.verdicts.some((v) => gateKind(v.gateId) === 'panel')
    const charges = [
      charge(visit.v, visit.st.id, 'agent-failure', {
        entryKey: a.entry_key,
        unit: a.unit,
        failureClass: 'agent',
      }),
    ]
    if (panelRan)
      charges.push(
        charge(visit.v, visit.st.id, 'panel-round', { entryKey: a.entry_key, unit: a.unit }),
      )
    const ask = await this.request(
      visit,
      a.id,
      'charge',
      {
        charges,
        onLimit: { evidence: { kind: 'finding', findings: findingsEv(concl.conclusion.reds) } },
      },
      `author:${a.id}`,
      { kind: 'retry', attemptId: a.id },
    )
    if (ask.kind === 'ok') await this.startRetry(failed)
  }

  async route(visit: Visit, req: RouteRequest): Promise<ResolvedRoute | RouteRefusal> {
    const cur = await this.store.currentEntry(this.pool, visit.run.id)
    if (!cur || cur.entry_key !== visit.lease.entry_key) return { kind: 'stale' }
    const visited = await this.store.visited(this.pool, visit.run.id)
    const { rows } = await this.pool.query<{ t: Date }>(`select now() as t`)
    return resolveRoute(
      visit.v,
      { station: cur.station, entryKey: cur.entry_key },
      visited,
      req,
      rows[0].t.toISOString(),
    )
  }

  // ======================================================================== §9.8 compose and conclude
  private async compose(visit: Visit): Promise<void> {
    const entryKey = visit.lease.entry_key
    await this.pool.query(
      `update background_task set state = 'cancelled', updated_at = now() where entry_key = $1 and state = 'running'`,
      [entryKey],
    )
    const attempts = await this.store.attempts(this.pool, entryKey)
    const passed = attempts.filter((a) => a.state === 'passed')
    const concl = this.composeOver(visit, attempts)
    if (concl.kind === 'failed') {
      await this.hold(
        visit,
        'failure',
        {
          kind: 'failure',
          error: {
            element: concl.reasonRef.element,
            failureReason: `${concl.reasonRef.element}:${concl.reasonRef.name}`,
            raw: concl.detail.message,
          },
        },
        {},
        'compose',
      )
      return
    }
    const pendingItems: PendingItemDraft[] = passed
      .map((a) => a.pending_item as { from: { gate?: string } } | null)
      .filter((x): x is { from: { gate?: string } } => !!x)
      .map((x) => ({
        station: visit.st.id,
        from: x.from,
        findings: [],
        actions: (visit.st.pendingItems?.actions ?? []).map((a) => a.name),
      }))
    if (!(await this.compileOutputs(visit, passed))) return
    await this.conclude(visit, { conclusion: concl.conclusion, pendingItems })
  }

  /** The station's Composer over the given Attempts (passed ones carry the verdicts). */
  private composeOver(visit: Visit, attempts: AttemptRow[]) {
    const entryKey = visit.lease.entry_key
    return this.ph.invokeComposer(
      (visit.st.composer?.plugin ?? 'core/composer/all-gating') as PluginId,
      {
        meta: {
          runId: visit.run.id,
          entryKey,
          attemptId: null,
          correlationId: entryKey,
          now: new Date().toISOString(),
        },
        verdicts: attempts
          .filter((a) => a.state === 'passed')
          .flatMap((a) => a.verdicts ?? [])
          .map((v) => ({
            ...v,
            pluginFingerprint: (v.pluginFingerprint ?? 'fp1:none') as `fp1:${string}`,
          })),
        facts: makeFactBag([]),
        attempts: attempts
          .filter((a) => a.state === 'passed' || a.state === 'failed')
          .map((a) => ({ id: a.id, unit: a.unit, state: a.state as 'passed' | 'failed' })),
      },
    )
  }

  /** One Compiler over one Attempt's Deliverable (PH §2.3): files of the pushed Unit bundle matching `reads`
   *  (≤ maxInputBytes), the tree hash, result.json verbatim (runner fields such as `unitBranch` and `change`
   *  reach pack Compilers unchanged) and the Attempt's Input facts (PH filters them by `factsIn`). */
  private async compile(
    visit: Visit,
    id: PluginId,
    src: AttemptRow | null,
  ): Promise<
    | { kind: 'ok'; drafts: CompiledDraft[]; refusals: Array<{ entry: string; reason: string }> }
    | { kind: 'failed'; reason: ReasonRef; message: string }
  > {
    const m = this.ph.entry(id)?.manifest as
      | { reads?: string[]; maxInputBytes?: number }
      | undefined
    const files = new Map<string, Uint8Array>()
    if (src?.push_bundle_ref && m?.reads?.length) {
      let r = await this.sto.readFiles(
        src.push_bundle_ref,
        m.reads,
        m.maxInputBytes ?? 4 * 1024 * 1024,
      )
      // The runner's Unit bundle is thin (its prerequisite is the target base, which only the git host has), so the
      // store alone cannot open it. Once pushed, the git host holds the same head (K-222): read the files there.
      if (r.kind === 'failed' && src.push_state === 'pushed' && src.push_head)
        r = await this.filesAtHead(
          visit.run.repo,
          src.push_head,
          m.reads,
          m.maxInputBytes ?? 4 * 1024 * 1024,
          src.run_id,
        )
      if (r.kind !== 'content')
        return {
          kind: 'failed',
          reason: ref('core/store', 'artifact-lost'),
          message: `bundle ${src.push_bundle_ref}: ${r.kind}`,
        }
      for (const f of r.files) files.set(f.path, Buffer.from(f.content))
    }
    const resultJson = src?.result_ref
      ? ((await this.readJsonArtifact(src.result_ref)) as JsonValue)
      : ((src?.declaration_snapshot as { inprocessOutput?: JsonValue } | undefined)
          ?.inprocessOutput ?? null)
    const res = this.ph.invokeCompiler(id, {
      meta: {
        runId: visit.run.id,
        entryKey: visit.lease.entry_key,
        attemptId: src?.id ?? null,
        correlationId: `run:${visit.run.id}/v:${visit.lease.entry_key}`,
        now: new Date().toISOString(),
      },
      deliverable: { files, tree: { hash: src?.tree_hashes?.whole ?? '' }, resultJson },
      facts: makeFactBag((src?.input_facts ?? []) as FactValue[]),
    })
    if (res.kind === 'failed')
      return { kind: 'failed', reason: res.reasonRef, message: res.detail.message }
    return {
      kind: 'ok',
      drafts: res.artifacts.map((d) => ({
        type: d.type,
        body: d.body,
        files: d.files ?? [],
        hash: `sha256:${sha256Hex(canonicalJson(d.body))}`,
        compiler: id,
      })),
      refusals: res.refusals,
    }
  }

  /** Files under `globs` at a pushed commit, read from the git host (same shape and limits as STO readFiles). */
  private async filesAtHead(
    repo: string,
    sha: string,
    globs: string[],
    maxBytes: number,
    runId: string,
  ): Promise<
    | { kind: 'content'; files: { path: string; content: string }[]; cut: boolean }
    | { kind: 'failed' }
  > {
    const ctx = { correlation: { runId } }
    const tree = await this.git.listTree(repo, sha, { maxDepth: 64 }, ctx)
    if (tree.kind !== 'content') return { kind: 'failed' }
    const res = globs.map((g) => globToRegExp(g))
    const files: { path: string; content: string }[] = []
    let used = 0
    for (const p of tree.value.paths) {
      if (!res.some((x) => x.test(p)) || isCredentialShaped(p)) continue
      const f = await this.git.readFile(repo, sha, p, maxBytes, ctx)
      if (f.kind !== 'content') return { kind: 'failed' }
      used += Buffer.byteLength(f.value)
      if (used > maxBytes) return { kind: 'content', files, cut: true }
      files.push({ path: p, content: f.value })
    }
    return { kind: 'content', files, cut: tree.value.truncated }
  }

  /** Every output Compiler of the station over Attempt a; drafts persisted on the row (compiled once per Attempt). */
  private async compileAttempt(
    visit: Visit,
    a: AttemptRow,
  ): Promise<
    { kind: 'ok'; drafts: CompiledDraft[] } | { kind: 'failed'; reason: ReasonRef; message: string }
  > {
    const drafts: CompiledDraft[] = []
    for (const o of (visit.st.outputs ?? []).filter((x) => x.compiler)) {
      const r = await this.compile(visit, o.compiler!.plugin as PluginId, a)
      if (r.kind === 'failed') return r
      drafts.push(...r.drafts)
      for (const x of r.refusals)
        await this.store.journal(
          this.pool,
          a.run_id,
          a.entry_key,
          'note',
          { compiler: o.compiler!.plugin, refused: x.entry, reason: x.reason },
          a.id,
        ) // K-151
    }
    await this.store.patch(this.pool, a.id, { 'compiled::jsonb': drafts })
    return { kind: 'ok', drafts }
  }

  /** Store drafts as typed deliverable Artifacts of this station; an Artifact type is stored once per Visit
   *  (the phase that first produced it owns it: "tests are evidence, committed mid-phase", K-344). */
  private async storeDrafts(
    visit: Visit,
    drafts: CompiledDraft[],
    attemptId: string | null,
  ): Promise<Array<{ type: string; hash: string }> | null> {
    const cursor = { ...(await this.store.lease(this.pool, visit.lease.entry_key))!.phase_cursor }
    const stored = { ...(cursor.outputs ?? {}) }
    const out: Array<{ type: string; hash: string }> = []
    for (const d of drafts) {
      if (stored[d.type]) continue
      const put = await this.sto.put({
        attemptId: attemptId ?? randomUUID(),
        phase: 'output',
        name: `${d.type}.json`,
        class: 'deliverable',
        runId: visit.run.id,
        station: visit.st.id,
        type: d.type,
        body: Buffer.from(canonicalJson(d.body)),
      })
      if (put.kind !== 'stored') {
        await this.hold(
          visit,
          'failure',
          {
            kind: 'failure',
            error: {
              element: 'core/store',
              failureReason: 'core/store:io',
              raw: `output ${d.type}: ${put.kind}`,
            },
          },
          {},
          `store:${d.type}`,
        )
        return null
      }
      await this.sto.addRef(put.ref.id, { kind: 'deliverable', id: visit.lease.entry_key })
      stored[d.type] = put.ref.hash
      out.push({ type: d.type, hash: put.ref.hash })
    }
    await this.store.saveCursor(this.pool, visit.lease.entry_key, { ...cursor, outputs: stored })
    return out
  }

  /** At a green gating phase: the latest passed Attempt per Unit of the phase hands its drafts over. */
  private async storePhaseOutputs(
    visit: Visit,
    phase: string,
  ): Promise<Array<{ type: string; hash: string }> | null> {
    const passed = (await this.store.attempts(this.pool, visit.lease.entry_key)).filter(
      (a) => a.phase === phase && a.state === 'passed' && a.compiled?.length,
    )
    const out: Array<{ type: string; hash: string }> = []
    for (const a of passed) {
      const r = await this.storeDrafts(visit, a.compiled ?? [], a.id)
      if (r === null) return null
      out.push(...r)
    }
    return out
  }

  /** At conclusion: output types no phase stored yet come from the latest passed Attempt's drafts, else the
   *  Compiler runs once without a Deliverable (e.g. "empty when the phase did not run"). false = held. */
  private async compileOutputs(visit: Visit, passed: AttemptRow[]): Promise<boolean> {
    const outputs = (visit.st.outputs ?? []).filter((o) => o.compiler)
    if (outputs.length === 0) return true
    const done =
      (await this.store.lease(this.pool, visit.lease.entry_key))!.phase_cursor.outputs ?? {}
    for (const o of outputs) {
      if (done[o.type]) continue
      const src =
        [...passed].reverse().find((a) => a.compiled?.some((d) => d.type === o.type)) ?? null
      let drafts = src?.compiled?.filter((d) => d.type === o.type) ?? null
      if (!drafts) {
        const r = await this.compile(
          visit,
          o.compiler!.plugin as PluginId,
          [...passed].reverse().find(hasDeliverable) ?? null,
        )
        if (r.kind === 'failed') {
          await this.hold(
            visit,
            'failure',
            {
              kind: 'failure',
              error: {
                element: r.reason.element,
                failureReason: `${r.reason.element}:${r.reason.name}`,
                raw: r.message,
              },
            },
            {},
            `compile:${o.type}`,
          )
          return false
        }
        drafts = r.drafts
      }
      if ((await this.storeDrafts(visit, drafts, src?.id ?? null)) === null) return false
    }
    return true
  }

  private async conclude(
    visit: Visit,
    o: {
      skipped?: 'accepted' | 'ended'
      conclusion?: Conclusion
      pendingItems?: PendingItemDraft[]
    },
  ): Promise<void> {
    const entryKey = visit.lease.entry_key
    const conclusion: Conclusion = o.conclusion ?? {
      passed: true,
      reds: [],
      advisory: [],
      questions: [],
      demotions: [],
      flippedAttempts: [],
      ...(o.skipped ? { skipped: { why: 'eligible false' } } : {}),
    }
    // onFail: sendback Routes are pre-resolved here and carried by the outbox entries (D-08).
    const effectRoutes: Record<string, ResolvedRoute> = {}
    for (const e of visit.st.effects) {
      const sb = [e.onFail.default, ...Object.values(e.onFail.byReason)].find(
        (x): x is { sendback: string } => typeof x === 'object' && 'sendback' in x,
      )
      if (!sb) continue
      const rr = await this.route(visit, { source: 'onFail', routeId: sb.sendback })
      if (!('kind' in rr)) effectRoutes[e.name] = rr
    }
    const { rows: arts } = await this.pool
      .query<{ type: string; sha256: string }>(
        `select distinct on (type) type, sha256 from artifact where run_id = $1 and station = $2 and state = 'stored' and type is not null
        order by type, created_at desc`,
        [visit.run.id, visit.st.id],
      )
      .catch(() => ({ rows: [] as Array<{ type: string; sha256: string }> }))
    // §5: visit_status concluded and carry-over accepted in one transaction, then the request; a Hold that answers
    // the request turns the status back to held (release).
    await withTransaction(this.pool, async (tx) => {
      await this.store.setStatus(tx, visit.run.id, entryKey, 'concluded', {
        outcome: o.skipped ?? 'accepted',
        conclusion,
        pendingItems: o.pendingItems ?? [],
        effectRoutes,
      })
      await tx.query(
        `update unit_carry_over set accepted = true, visit_cause = 'accepted', updated_at = now() where run_id = $1 and green_in_entry = $2`,
        [visit.run.id, entryKey],
      )
      await tx.query(`select pg_notify('sweep_wake', $1)`, [visit.run.id])
    })
    const ask = await this.request(
      visit,
      null,
      'conclude',
      {
        artifacts: arts.map((x) => ({ type: x.type, hash: x.sha256 })),
        ...(o.pendingItems?.length ? { pendingItems: o.pendingItems } : {}),
        effectRoutes,
        ...(o.skipped ? { skipped: { outcome: o.skipped } } : {}),
        conclusion,
      },
      'conclude',
    )
    if (ask.kind !== 'ok') return
    await this.pool.query(
      `update visit_lease set state = 'left', version = version + 1 where entry_key = $1 and state = 'owned'`,
      [entryKey],
    )
  }

  // ======================================================================== §9.10 Hold, release, leave, resume, rejudge
  /** escalateAuthor (fix-1 I-3, X-018): a detached-only station concludes with a PendingItemDraft. */
  private async escalateAuthor(
    visit: Visit,
    a: AttemptRow,
    findings: Finding[],
    why: string,
  ): Promise<void> {
    if (humanGateDetachedOnly(visit.st)) {
      await this.conclude(visit, {
        pendingItems: [
          {
            station: visit.st.id,
            from: {
              gate: visit.st.phases.flatMap((p) => p.gates).find((g) => g.kind === 'human')?.id,
            },
            findings,
            actions: (visit.st.pendingItems?.actions ?? []).map((x) => x.name),
          },
        ],
      })
      return
    }
    await this.hold(
      visit,
      { escalate: 'author' },
      {
        kind: 'finding',
        findings: findings.map((f) => ({ ref: f.ref, severity: f.severity, fault: f.fault })),
        error: { element: EL, failureReason: 'core/visit:escalate', raw: why },
      },
      {},
      `escalate:${a.id}`,
    )
  }

  async hold(
    visit: Visit,
    reason: string | { escalate: 'author' | 'infra' },
    evidence: HoldEvidenceLite,
    o: { awaits?: unknown; deadline?: { after: string; onExpire: 'remind' } } = {},
    purpose: string,
  ): Promise<Ask> {
    return this.request(
      visit,
      null,
      'hold',
      {
        reason,
        evidence,
        ...(o.awaits ? { awaits: o.awaits } : {}),
        ...(o.deadline ? { deadline: o.deadline } : {}),
      },
      `hold:${purpose}`,
    )
  }

  /** A Counter charge through ENG (Hold first at the Limit, K-289). */
  private async charge(
    visit: Visit,
    a: AttemptRow | null,
    event: CounterEvent,
    onLimit: { evidence: HoldEvidenceLite } | 'report',
    purpose: string,
    then?: FollowUp,
  ): Promise<Ask> {
    const c = charge(visit.v, visit.st.id, event, {
      entryKey: visit.lease.entry_key,
      unit: a?.unit,
      attemptId: a?.id,
    })
    return this.request(
      visit,
      a?.id ?? null,
      'charge',
      { charges: [c], onLimit },
      `${event}:${purpose}`,
      then,
    )
  }

  /**
   * Every ENG request: requestId + body persisted on the holder row first (fix-6 R2-7), reconcile, interpret.
   * held / deferred{openHold} → release(Visit); stale → leave(Visit); retryable → kept for the next tick.
   */
  private async request(
    visit: Visit,
    attemptId: string | null,
    kind: PendingRequest['kind'],
    body: Record<string, unknown>,
    purpose: string,
    then?: FollowUp,
  ): Promise<Ask> {
    const requestId = `${attemptId ?? visit.lease.entry_key}:${purpose}:${randomUUID().slice(0, 8)}`
    const pr: PendingRequest = {
      requestId,
      kind,
      body: {
        ...body,
        kind,
        runId: visit.run.id,
        entryKey: visit.lease.entry_key,
        eventKey: requestId,
      },
      ...(then ? { then } : {}),
    }
    await this.persistRequest(attemptId, visit.lease.entry_key, pr)
    return this.resend(visit, attemptId, pr)
  }

  private async persistRequest(
    attemptId: string | null,
    entryKey: string,
    pr: PendingRequest | null,
  ): Promise<void> {
    if (attemptId)
      await this.store.patch(this.pool, attemptId, {
        pending_request: pr?.requestId ?? null,
        'pending_request_body::jsonb': pr,
      })
    else
      await this.pool.query(
        `update visit_lease set pending_request = $2, pending_request_body = $3::jsonb where entry_key = $1`,
        [entryKey, pr?.requestId ?? null, pr ? JSON.stringify(pr) : null],
      )
  }

  private async resend(visit: Visit, attemptId: string | null, pr: PendingRequest): Promise<Ask> {
    const entryKey = visit.lease.entry_key
    let res: MoveResult
    try {
      // OSS-DEBT: PendingRequest.body is Record<string,unknown>; needs a discriminated-union guard at replay.
      res = await this.eng.reconcile(pr.body as unknown as MoveRequest)
    } catch (err) {
      this.log.warn(`reconcile ${pr.requestId} threw: ${errorMessage(err)}`)
      return { kind: 'retry' }
    }
    const clear = () => this.persistRequest(attemptId, entryKey, null)
    switch (res.kind) {
      case 'held':
      case 'noTransition':
        await clear()
        await this.release(entryKey, 'held')
        return { kind: 'held' }
      case 'deferred':
        if (res.cause.kind === 'openHold') {
          await this.release(entryKey, 'open-hold') // the request stays on the row; redrive re-sends it if its cause holds
          return { kind: 'held' }
        }
        return { kind: 'retry' }
      case 'staleSignal':
        await clear()
        await this.leave(entryKey)
        return { kind: 'stale' }
      case 'limitReached':
        await clear()
        return { kind: 'limit' }
      case 'aborted':
        if (res.why === 'inTxEffectFailed' && res.counted === 'held') {
          await clear()
          await this.release(entryKey, 'held')
          return { kind: 'held' }
        }
        if (res.why !== 'inTxEffectFailed' && pr.kind === 'sendback') {
          // L4, fix-2 I-7: a move that failed for any other reason is reported once, counted effect-retry by ENG.
          const r = await this.eng
            .reconcile({
              kind: 'undelivered',
              runId: visit.run.id,
              entryKey,
              of: 'sendback',
              error: res.detail,
            })
            .catch(() => null)
          if (r?.kind === 'held') {
            await clear()
            await this.release(entryKey, 'held')
            return { kind: 'held' }
          }
        }
        this.log.warn(
          `reconcile ${pr.requestId} aborted (${res.why}): ${res.detail}; re-sent next tick`,
        )
        return { kind: 'retry' } // holdEvidenceUnwritable / inTx*: redo next tick, same requestId
      case 'versionConflict':
        return { kind: 'retry' }
      case 'noop': {
        await clear()
        const cur = await this.store.currentEntry(this.pool, visit.run.id)
        if (cur?.state === 'held') {
          await this.release(entryKey, 'held')
          return { kind: 'held' }
        }
        if (pr.kind === 'sendback' || pr.kind === 'conclude') return this.afterMove(visit, pr, res)
        return this.applyThen(pr, { kind: 'ok', res })
      }
      case 'moved':
        await clear()
        return this.afterMove(visit, pr, res)
      default:
        await clear()
        return this.applyThen(pr, { kind: 'ok', res })
    }
  }

  private async afterMove(visit: Visit, pr: PendingRequest, res: MoveResult): Promise<Ask> {
    if (pr.kind === 'sendback') {
      await this.leave(visit.lease.entry_key)
      return { kind: 'ok', res }
    }
    return { kind: 'ok', res }
  }

  /** The follow-up of a redriven request (a retry after a counted charge). */
  private async applyThen(pr: PendingRequest, ask: Ask): Promise<Ask> {
    if (pr.then?.kind === 'retry') {
      const a = await this.store.attempt(this.pool, pr.then.attemptId)
      if (a && !a.follow_up)
        await this.store.patch(this.pool, a.id, {
          'follow_up::jsonb': {
            kind: a.push_state === 'pending' ? 'retry' : 'next',
            attemptId: a.id,
            ...(pr.then.memoryStep ? { memoryStep: pr.then.memoryStep } : {}),
          },
        })
    }
    return ask
  }

  /** release(Visit) (§9.10): lease released; Workspaces freed; reported Attempts kept for redrive. */
  async release(entryKey: string, why: string): Promise<void> {
    const lease = await this.store.lease(this.pool, entryKey)
    if (!lease || lease.state === 'released' || lease.state === 'left') return
    await this.pool.query(
      `update visit_lease set state = 'released', version = version + 1 where entry_key = $1`,
      [entryKey],
    )
    await this.store.setStatus(this.pool, lease.run_id, entryKey, 'held')
    for (const a of await this.store.attempts(this.pool, entryKey)) {
      if (a.state === 'gating' && a.workspace_ref)
        await this.cap.release(a.workspace_ref, 'hold').catch(() => undefined)
      if (a.state === 'running' || a.state === 'provisioning') {
        const done = await this.store.cas(
          this.pool,
          a.id,
          ['running', 'provisioning'],
          'abandoned',
          `hold:${why}`,
          { abandon_cause: 'hold' },
        )
        if (done && a.workspace_ref)
          await this.cap.release(a.workspace_ref, 'hold').catch(() => undefined)
        if (done) await this.mgw.revokeAttempt(a.id, 'attempt-end').catch(() => undefined)
      }
      if (a.state === 'queued') {
        const done = await this.store.cas(this.pool, a.id, ['queued'], 'abandoned', `hold:${why}`, {
          abandon_cause: 'hold',
        })
        if (done) await this.cap.abandonWaiting(a.id).catch(() => undefined)
      }
    }
    // §9.7: green Units of a Visit held with only infra-class failures open stay reusable.
    const { rows } = await this.pool.query<{ n: string }>(
      `select count(*)::text as n from attempt where entry_key = $1 and state in ('failed','abandoned') and coalesce(failure_class,'') not in ('', 'infra')`,
      [entryKey],
    )
    await this.pool.query(
      `update unit_carry_over set visit_cause = $3, updated_at = now() where run_id = $1 and green_in_entry = $2 and not accepted`,
      [lease.run_id, entryKey, Number(rows[0].n) === 0 ? 'ended-infra' : 'ended-other'],
    )
  }

  /** leave(Visit) (§9.10): reported results recorded (mode 'record'), the rest abandoned. */
  async leave(entryKey: string): Promise<void> {
    const lease = await this.store.lease(this.pool, entryKey)
    if (!lease || lease.state === 'left') return
    await this.pool.query(
      `update visit_lease set state = 'left', owner_instance = $2, version = version + 1 where entry_key = $1`,
      [entryKey, this.cfg.instance],
    )
    await this.store.setStatus(this.pool, lease.run_id, entryKey, 'left')
    for (const a of await this.store.attempts(this.pool, entryKey)) {
      if (a.state === 'collected' || a.state === 'gating') {
        await this.continue(a.id, 'record')
        continue
      }
      if (['queued', 'provisioning', 'running'].includes(a.state)) {
        const done = await this.store.cas(
          this.pool,
          a.id,
          ['queued', 'provisioning', 'running'],
          'abandoned',
          'visit-left',
          { abandon_cause: 'visit-left' },
        )
        if (!done) continue
        if (a.workspace_ref)
          await this.cap.release(a.workspace_ref, 'sendback').catch(() => undefined)
        if (a.state === 'queued') await this.cap.abandonWaiting(a.id).catch(() => undefined)
        await this.mgw.revokeAttempt(a.id, 'sendback').catch(() => undefined)
        const u = await this.store.usage(this.pool, a.id)
        await this.store.patch(this.pool, a.id, { tokens_metered: u.tokens }) // K-093
      }
    }
  }

  /** stillHolds (fix-6 R2-7): a persisted request is re-sent only while its cause holds. */
  private async stillHolds(entryKey: string, pr: PendingRequest): Promise<boolean> {
    const b = pr.body as {
      kind: string
      reason?: unknown
      evidence?: { kind?: string; questions?: Array<{ fingerprint: string }>; gate?: string }
    }
    if (b.kind !== 'hold') return true
    if (b.evidence?.kind === 'stall') return false
    if (b.reason === 'question') {
      const fps = (b.evidence?.questions ?? []).map((q) => q.fingerprint)
      const { rows } = await this.pool.query<{ question_fp: string }>(
        `select question_fp from clarification_log where question_fp = any($1) and status = 'answered'`,
        [fps],
      )
      return rows.length < fps.length
    }
    if (b.reason === 'interrupt') {
      const l = await this.store.lease(this.pool, entryKey)
      return !!l && !!(await this.store.currentEntry(this.pool, l.run_id))?.interrupt_requested
    }
    if (b.reason === 'decision' && b.evidence?.gate) {
      const { rows } = await this.pool.query(
        `select 1 from attempt where entry_key = $1 and resume_decision is not null limit 1`,
        [entryKey],
      )
      return rows.length === 0
    }
    return true
  }

  /** redrive (§9.2): the one re-entry for reported Attempts (fix-5 NEW-2, inv 21, inv 25). */
  async redrive(entryKey: string): Promise<void> {
    const visit = await this.visit(entryKey)
    if (!visit) return
    await this.redrivePushes(entryKey, 'owned')
    const holders: Array<{ attemptId: string | null; pr: PendingRequest }> = []
    if (visit.lease.pending_request_body)
      holders.push({ attemptId: null, pr: visit.lease.pending_request_body })
    const attempts = await this.store.attempts(this.pool, entryKey)
    for (const a of attempts)
      if (a.pending_request_body) holders.push({ attemptId: a.id, pr: a.pending_request_body })
    for (const h of holders) {
      if (!(await this.store.owns(entryKey, this.cfg.instance))) return
      if (await this.stillHolds(entryKey, h.pr)) await this.resend(visit, h.attemptId, h.pr)
      else {
        await this.persistRequest(h.attemptId, entryKey, null)
        await this.store.journal(this.pool, visit.run.id, entryKey, 'note', {
          requestDropped: h.pr.requestId,
          why: 'cause no longer holds',
        })
      }
    }
    for (const a of await this.store.attempts(this.pool, entryKey)) {
      if (!(await this.store.owns(entryKey, this.cfg.instance))) return
      if (a.state === 'abandoned' && a.follow_up?.kind === 'retry' && a.push_state !== 'pending')
        await this.afterPush(a.id)
      else if (a.state === 'collected' || a.state === 'gating') await this.continue(a.id)
    }
  }

  /**
   * resume (§9.10) with the PLAN §4 fixes: the payload's decisions are applied before redrive (NEW-R3-1), an
   * upstream resume supersedes the old split and clears overrides (fix-6 R2-6, NEW-R3-4), and after redrive the
   * resume returns when the lease is no longer ours (NEW-R3-7).
   */
  async resume(entryKey: string, payload: ResumePayload): Promise<void> {
    const visit = await this.visit(entryKey)
    if (!visit) return
    if (payload.upstream) await this.supersede(visit, payload.upstream.version)
    if (payload.decision) await this.applyDecision(visit, payload.decision)
    if (payload.credentialDecision)
      await this.applyCredentialDecision(visit, payload.credentialDecision)
    if (payload.answers) {
      for (const [fp, answer] of Object.entries(payload.answers)) {
        await this.pool.query(
          `update clarification_log set status = 'answered', answer = $3, answered_at = now() where run_id = $1 and question_fp = $2 and status = 'open'`,
          [visit.run.id, fp, answer],
        )
      }
    }
    await this.redrive(entryKey)
    if (!(await this.store.owns(entryKey, this.cfg.instance))) return // NEW-R3-7
    // Attempts abandoned by the Hold restart from their checkpoint and pushed branch (K-088, K-093). A failed latest
    // Attempt with no follow-up is one whose disposition was this Hold (counter limit, escalation): the release retries it.
    // So is an infra/config-abandoned latest one without follow-up: its class became an awaiting Hold (P7-E2E-2).
    for (const a of await this.store.attempts(this.pool, entryKey)) {
      const heldHere =
        (a.state === 'abandoned' && ['hold', 'infra', 'config'].includes(a.abandon_cause ?? '')) ||
        (a.state === 'failed' && a.failure_basis !== 'advisory')
      if (heldHere && !a.follow_up) {
        const latest = await this.store.latest(this.pool, entryKey, a.unit)
        if (latest?.id === a.id)
          await this.store.patch(this.pool, a.id, {
            'follow_up::jsonb': {
              kind: a.push_state === 'pending' ? 'retry' : 'next',
              attemptId: a.id,
            },
          })
      }
    }
    await this.drive(entryKey)
  }

  private async supersede(visit: Visit, version: string): Promise<void> {
    const entryKey = visit.lease.entry_key
    const done = new Set(
      phasesByRank(visit.st)
        .slice(0, visit.lease.phase_cursor.phaseIdx ?? 0)
        .map((p) => p.name),
    )
    for (const a of await this.store.attempts(this.pool, entryKey)) {
      if (done.has(a.phase) || !['queued', 'collected', 'gating'].includes(a.state)) continue
      const x = await this.store.cas(
        this.pool,
        a.id,
        ['queued', 'collected', 'gating'],
        'abandoned',
        'superseded',
        { abandon_cause: 'superseded', pending_request: null, 'pending_request_body::jsonb': null },
      )
      if (x && a.state === 'queued') await this.cap.abandonWaiting(a.id).catch(() => undefined)
    }
    const open = phasesByRank(visit.st)
      .filter((p) => !done.has(p.name))
      .map((p) => p.name)
    await this.pool.query(`delete from unit_split where entry_key = $1 and phase = any($2)`, [
      entryKey,
      open,
    ])
    // NEW-R3-4: an override does not survive the upstream re-split.
    await this.jdg.clearOverrides(visit.run.id, entryKey)
    await this.store.saveCursor(this.pool, entryKey, {
      ...visit.lease.phase_cursor,
      upstreamVersion: version,
    })
  }

  /** NEW-R3-1: the decision is put on the Attempt before redrive, so redrive's judge uses it (no second Hold). */
  private async applyDecision(
    visit: Visit,
    d: NonNullable<ResumePayload['decision']>,
  ): Promise<void> {
    const entryKey = visit.lease.entry_key
    const attempts = await this.store.attempts(this.pool, entryKey)
    if (d.gateId && d.outcome !== 'override') {
      const a = attempts.find(
        (x) =>
          x.state === 'gating' &&
          (x.declaration_snapshot.gates as GateDecl[] | undefined)?.some((g) => g.id === d.gateId),
      )
      if (!a) return
      const prev = a.resume_decision?.humanDecisions ?? []
      await this.store.patch(this.pool, a.id, {
        'resume_decision::jsonb': {
          ...a.resume_decision,
          humanDecisions: [
            ...prev,
            { gateId: d.gateId, outcome: d.outcome, actionRecordId: d.actionRecordId },
          ],
        },
      })
      return
    }
    // override (accept at an escalation Hold(decision) / Hold(limit)): the latest Attempt per Unit with a pushed
    // branch is judged again with the overrides; no new Worker Attempt.
    const latestByUnit = new Map<string, AttemptRow>()
    for (const a of attempts)
      if (a.push_state === 'pushed' || a.state === 'failed') latestByUnit.set(a.unit, a)
    // JDG keys an override by ref + severity (a missing severity is filled from the Attempt's red below); the content
    // hash rides along for audit only.
    const findings = (d.findings ?? []).filter((f) => f.ref.startsWith('fr1:'))
    for (const a of latestByUnit.values()) {
      const reds = (a.failure_evidence?.findings as Finding[] | undefined) ?? []
      const overrides = findings.map((f) => {
        const red = reds.find((r) => r.ref === f.ref)
        return {
          findingRef: f.ref as Finding['ref'],
          actionRecordId: d.actionRecordId,
          ...((f.severity ?? red?.severity)
            ? { severity: (f.severity ?? red?.severity) as Finding['severity'] }
            : {}),
          ...((f.contentHash ?? (red ? findingContentHash(red) : undefined))
            ? { contentHash: f.contentHash ?? findingContentHash(red!) }
            : {}),
        }
      })
      if (['failed', 'abandoned'].includes(a.state)) {
        await this.store.cas(this.pool, a.id, ['failed', 'abandoned'], 'gating', 'override', {
          collect_branch: 'judge',
          abandon_cause: null,
          'follow_up::jsonb': null,
          'resume_decision::jsonb': { overrides },
        })
      } else
        await this.store.patch(this.pool, a.id, {
          'resume_decision::jsonb': { ...a.resume_decision, overrides },
        })
    }
  }

  private async applyCredentialDecision(
    visit: Visit,
    c: NonNullable<ResumePayload['credentialDecision']>,
  ): Promise<void> {
    const entryKey = visit.lease.entry_key
    const refused = (await this.store.attempts(this.pool, entryKey)).filter(
      (a) => a.push_state === 'refused' && a.push_refusal?.reason.name === 'credential-in-bundle',
    )
    for (const a of refused) {
      if (c.decision === 'allow') {
        for (const h of a.push_refusal?.evidence.hits ?? []) {
          if (!c.fingerprints.includes(h.fingerprint)) continue
          await this.pool.query(
            `insert into credential_allow (run_id, fingerprint, path, pattern, action_record) values ($1,$2,$3,$4,$5) on conflict do nothing`,
            [visit.run.id, h.fingerprint, h.path, h.pattern, c.actionRecordId],
          )
        }
        // fix-6 R2-4: the disposition was the refusal's; the human decision removes it.
        await this.store.cas(
          this.pool,
          a.id,
          ['abandoned', 'failed'],
          a.collect_branch === 'judge' ? 'gating' : 'collected',
          'credential-allow',
          {
            abandon_cause: null,
            failure_class: null,
            'failure_reason::jsonb':
              a.failure_reason && a.collect_branch === 'classify' ? a.failure_reason : null,
            failure_basis: null,
            pending_request: null,
            'pending_request_body::jsonb': null,
            push_state: 'pending',
            'push_refusal::jsonb': null,
            push_tries: 0,
          },
        )
      } else {
        // discard: the refused commits never leave; n+1 from the last pushed head, charged agent-failure.
        await this.store.patch(this.pool, a.id, {
          push_state: 'none',
          'failure_evidence::jsonb': {
            ...(a.failure_evidence ?? {}),
            findings: [],
            discarded: (a.push_refusal?.evidence.hits ?? []).map((h) => ({
              path: h.path,
              pattern: h.pattern,
            })),
          },
          visible_to_next: true,
        })
        await this.request(
          visit,
          a.id,
          'charge',
          {
            charges: [charge(visit.v, visit.st.id, 'agent-failure', { entryKey, unit: a.unit })],
            onLimit: { evidence: { kind: 'counter' } },
          },
          `discard:${a.id}`,
          { kind: 'retry', attemptId: a.id },
        )
        await this.store.patch(this.pool, a.id, {
          'follow_up::jsonb': { kind: 'next', attemptId: a.id },
        })
      }
    }
  }

  /** rejudge (K-194): the latest Deliverable re-judged fresh; no new Worker Attempt. */
  async rejudge(entryKey: string): Promise<void> {
    await this.redrive(entryKey)
    if (!(await this.store.owns(entryKey, this.cfg.instance))) return
    const visit = await this.visit(entryKey)
    if (!visit) return
    const attempts = await this.store.attempts(this.pool, entryKey)
    const byUnit = new Map<string, AttemptRow>()
    for (const a of attempts)
      if (
        a.push_state === 'pushed' &&
        (a.state === 'failed' ||
          (a.state === 'abandoned' && ['infra', 'config'].includes(a.abandon_cause ?? '')))
      )
        byUnit.set(a.unit, a)
    if (byUnit.size === 0) return this.drive(entryKey) // a Hold before any Attempt: prepare again
    for (const a of byUnit.values()) {
      const snap = a.declaration_snapshot as { gates?: GateDecl[] }
      const ws = (snap.gates ?? []).some((g) => g.check?.runsIn === 'workspace')
      const g = await this.store.cas(
        this.pool,
        a.id,
        ['failed', 'abandoned'],
        'gating',
        'rejudge',
        {
          abandon_cause: null,
          collect_branch: 'judge',
          rejudge_seq: a.rejudge_seq + 1,
          'resume_decision::jsonb': { fresh: true },
          ...(ws ? { result_sha256: null, workspace_ref: null, 'check_runs::jsonb': [] } : {}),
        },
      )
      if (!g) continue
      if (ws) await this.checksOnly(visit, g)
      else await this.judge(g)
    }
  }

  /** A checks-only Workspace for a rejudge: clone the pushed Unit branch, run the Checks fresh (AttemptSpec.mode). */
  private async checksOnly(visit: Visit, a: AttemptRow): Promise<void> {
    const grant = await this.mgw.grantAttemptToken({
      attemptId: a.id,
      runId: a.run_id,
      ticketId: visit.run.ticket_ref,
      entryKey: a.entry_key,
      unit: a.unit,
      agentId: 'checks-only',
      agentVersion: '-',
      purposes: [],
      model: '',
      tokenBudget: 0,
      durationBudgetSec: 1800,
      subscriptionLogin: false,
    })
    if (!grant.ok) return this.grantRefused(visit, a, grant.refusal, grant.evidence)
    const spec = { ...this.attemptSpec(visit, a, null, 1800, 0), mode: 'checks-only' as const }
    const res = await this.cap.request({
      kind: 'attempt',
      correlation: { runId: a.run_id, entryKey: a.entry_key, attemptId: a.id, unit: a.unit },
      size: 'light',
      imageRef: (a.declaration_snapshot.profile as { image?: string } | null)?.image ?? '',
      bundleRef: this.cfg.bundleRef,
      guardrail: DEFAULT_GUARDRAIL,
      launch: CHECKS_ONLY_LAUNCH,
      tokens: { runner: grant.runnerToken, model: grant.modelToken },
      cloneRepo: { projectId: visit.run.repo, ref: a.unit_branch?.ref ?? spec.repo.ref },
      durationBudgetSec: 1800,
      attemptSpec: spec,
    })
    if (res.status === 'admitted')
      await this.store.patch(this.pool, a.id, { workspace_ref: res.workspaceId })
  }

  // ======================================================================== §9.11 escalation and clarification
  async onEscalateField(a: AttemptRow): Promise<void> {
    const esc = a.escalate
    const visit = await this.visit(a.entry_key)
    if (!esc || !visit) return
    if (esc.environment)
      return void (await this.hold(
        visit,
        'failure',
        {
          kind: 'failure',
          error: {
            element: EL,
            failureReason: 'core/visit:environment-fault',
            raw: 'agent reported environment',
          },
        },
        {},
        `esc-env:${a.id}`,
      ))
    const charged = await this.charge(
      visit,
      a,
      'escalation',
      { evidence: { kind: 'counter' } },
      `escalation:${a.id}`,
    )
    if (charged.kind !== 'ok') return
    let stepped = false
    const dedupedOpen: string[] = []
    const answered: Array<{ q: string; a: string }> = []
    for (const q of esc.questions) {
      const fp = questionFp(q.about, q.text)
      const { rows } = await this.pool.query<{ status: string; answer: string | null }>(
        `select status, answer from clarification_log where run_id = $1 and question_fp = $2 and status in ('open','answered') order by level desc limit 1`,
        [a.run_id, fp],
      )
      if (rows[0]) {
        // A8: not re-asked, not counted
        await this.pool.query(
          `insert into clarification_log (run_id, question_fp, unit, level, status, question) values ($1,$2,$3,1,'deduplicated',$4) on conflict do nothing`,
          [a.run_id, fp, a.unit, q.text],
        )
        if (rows[0].status === 'open') dedupedOpen.push(fp)
        else answered.push({ q: q.text, a: rows[0].answer ?? '' })
        continue
      }
      if ((visit.st.clarification?.mode ?? 'levels') === 'findingOnly') {
        await this.store.journal(
          this.pool,
          a.run_id,
          a.entry_key,
          'question',
          { text: q.text, about: q.about, findingOnly: true },
          a.id,
        )
        continue
      }
      const r = await this.ladder(visit, a, q, fp)
      stepped = true
      if (r === 'ended') return // a move or a Hold ends the loop
    }
    if (a.state === 'abandoned' && !stepped) {
      if (dedupedOpen.length > 0) {
        await this.hold(
          visit,
          'question',
          {
            kind: 'question',
            questions: dedupedOpen.map((fp) => ({ id: fp, fingerprint: fp, text: '' })),
            ...requester(visit),
          },
          {},
          `dedup:${a.id}`,
        )
        return
      }
      await this.store.journal(
        this.pool,
        a.run_id,
        a.entry_key,
        'decision',
        { answered, findingOnly: (visit.st.clarification?.mode ?? 'levels') === 'findingOnly' },
        a.id,
      )
      await this.store.patch(this.pool, a.id, {
        'follow_up::jsonb': {
          kind: a.push_state === 'pending' ? 'retry' : 'next',
          attemptId: a.id,
        },
      })
    }
  }

  /** K-200 ladder for one question. 'next' = answered at level 1 (n+1 reads it); 'ended' = moved or held. */
  private async ladder(
    visit: Visit,
    a: AttemptRow,
    q: { text: string; about: string },
    fp: string,
  ): Promise<'next' | 'ended'> {
    for (let level = 1 as 1 | 2 | 3 | 4; level <= 4; level = (level + 1) as 1 | 2 | 3 | 4) {
      if (level === 1) {
        // The agent supplied the question via `escalate.questions` but named no escalation level;
        // the ladder starts at level 1 itself, so this is a harness-levelled finding, not one the agent classified.
        const escalation: Escalation = {
          level: 1,
          question: q.text,
          searched: ['supplied'],
          classified: 'unclassified-defaulted',
        }
        const body = String((a.declaration_snapshot as { ticketBody?: string }).ticketBody ?? '')
        const material = body
          ? {
              specs: [],
              ticket: { ref: visit.run.ticket_ref, body },
              search: this.judgeSearch(visit, a),
            }
          : null
        const out = await this.clar.ruleOn(escalation, material).catch(() => null)
        await this.pool.query(
          `insert into clarification_log (run_id, question_fp, unit, level, status, target, question, answer, answered_at)
                               values ($1,$2,$3,1,$4,'judge',$5,$6, case when $4 = 'answered' then now() end) on conflict do nothing`,
          [
            a.run_id,
            fp,
            a.unit,
            out?.kind === 'ruled' ? 'answered' : 'undeliverable',
            q.text,
            out?.kind === 'ruled' ? out.record.ruling : null,
          ],
        )
        if (out?.kind === 'ruled') {
          await this.store.journal(
            this.pool,
            a.run_id,
            a.entry_key,
            'decision',
            {
              question: q.text,
              ruling: out.record.ruling,
              judge: out.record.judge,
              confirmedBy: out.record.confirmedBy,
            },
            a.id,
          )
          if (a.state === 'abandoned')
            await this.store.patch(this.pool, a.id, {
              'follow_up::jsonb': {
                kind: a.push_state === 'pending' ? 'retry' : 'next',
                attemptId: a.id,
              },
            })
          return 'next'
        }
        continue
      }
      if (level === 2 || level === 3) {
        const target =
          level === 2 ? visit.st.escalationTargets?.level2 : visit.st.escalationTargets?.level3
        if (!target || target === visit.st.id) continue // undeliverable steps down (G-13)
        const rr = await this.route(visit, { source: 'human', target, unit: a.unit })
        if ('kind' in rr) continue
        const c = charge(visit.v, visit.st.id, 'clarification', {
          entryKey: a.entry_key,
          unit: a.unit,
          dedupeKey: fp,
        })
        await this.pool.query(
          `insert into clarification_log (run_id, question_fp, unit, level, status, target, question) values ($1,$2,$3,$4,'open',$5,$6) on conflict do nothing`,
          [a.run_id, fp, a.unit, level, target, q.text],
        )
        await this.store.journal(
          this.pool,
          a.run_id,
          a.entry_key,
          'sendback-pin',
          { question: q.text, target, level },
          a.id,
        )
        await this.request(
          visit,
          a.id,
          'sendback',
          { route: rr, origin: 'locator', charges: [c] },
          `clarify:${fp.slice(3, 15)}`,
        )
        return 'ended'
      }
      await this.pool.query(
        `insert into clarification_log (run_id, question_fp, unit, level, status, target, question) values ($1,$2,$3,4,'open','requester',$4) on conflict do nothing`,
        [a.run_id, fp, a.unit, q.text],
      )
      await this.hold(
        visit,
        'question',
        {
          kind: 'question',
          questions: [{ id: fp, fingerprint: fp, text: q.text }],
          ...requester(visit),
        },
        {},
        `question:${fp.slice(3, 15)}`,
      )
      return 'ended'
    }
    return 'ended'
  }

  /** The level 1 judge's KB search: the station Input named by `clarification.search` (WFR V-75), read through
   *  PH with `params.query`; a station without one gives a degraded ('not-observed') search. */
  private judgeSearch(visit: Visit, a: AttemptRow): (query: string) => Promise<SearchResult> {
    const name = visit.st.clarification?.search
    const decl = name ? visit.st.inputs.find((i) => i.name === name) : undefined
    return async (query: string) => {
      if (!decl) return judgeSearchResult(query, { state: 'notApplicable', type: 'core.kb@1' })
      const params = { ...((decl.source.params ?? {}) as Record<string, JsonValue>), query }
      return judgeSearchResult(
        query,
        await this.readSource(
          visit,
          decl.source.plugin as PluginId,
          params,
          decl.unit ? a.unit_key : null,
          decl.ref,
        ),
      )
    }
  }

  // ======================================================================== §9.3 background phases (G-05)
  private async startBackground(visit: Visit, p: ResolvedPhase): Promise<void> {
    const r = await this.pool.query(
      `insert into background_task (entry_key, phase, state) values ($1,$2,'running') on conflict do nothing`,
      [visit.lease.entry_key, p.name],
    )
    if (!r.rowCount) return
    // G-05, K-358: the fallback Compiler's Artifact first, so the Visit always has one.
    const fb = p.worker?.fallback
    if (fb?.compiler) {
      const latest =
        (await this.store.attempts(this.pool, visit.lease.entry_key))
          .filter((a) => a.state === 'passed')
          .pop() ?? null
      const c = await this.compile(visit, fb.compiler.plugin as PluginId, latest)
      if (c.kind === 'ok') {
        const drafts = c.drafts.filter((d) => d.type === fb.artifact)
        const put = drafts[0]
          ? await this.sto.put({
              attemptId: randomUUID(),
              phase: p.name,
              name: `${fb.artifact}.fallback.json`,
              class: 'deliverable',
              runId: visit.run.id,
              station: visit.st.id,
              type: fb.artifact,
              body: Buffer.from(canonicalJson(drafts[0].body)),
            })
          : null
        if (put?.kind === 'stored')
          await this.pool.query(
            `update background_task set artifact_ref = $3 where entry_key = $1 and phase = $2`,
            [visit.lease.entry_key, p.name, put.ref.id],
          )
      } else
        await this.store.journal(this.pool, visit.run.id, visit.lease.entry_key, 'note', {
          fallbackCompiler: fb.compiler.plugin,
          failed: `${c.reason.element}:${c.reason.name}`,
        })
    }
    this.runBackground(visit.lease.entry_key, p).catch((e) =>
      this.log.error(`background ${p.name}: ${errorMessage(e)}`),
    )
  }

  /** K-358: the detached Worker's input: the Agent's registered prompt, and the station's Input facts as
   *  fenced untrusted material (read now, so the digest describes the live MR, not the dispatch-time one). */
  private async backgroundInput(
    visit: Visit,
    p: ResolvedPhase,
  ): Promise<{ system: string; user: string }> {
    const system = this.agt.promptOf(p.worker!.agent) ?? p.worker!.guide ?? ''
    const parts = [
      `Run ${visit.run.id}, ticket ${visit.run.ticket_ref}, repository ${visit.run.repo}, station ${visit.st.id}, phase ${p.name}.`,
    ]
    for (const i of inputsForPhase(visit.st, p)) {
      if (i.unit) continue
      const fv = await this.readSource(
        visit,
        i.source.plugin as PluginId,
        (i.source.params ?? {}) as JsonValue,
        null,
        i.ref,
      )
      const body =
        fv.state === 'content'
          ? canonicalJson(fv.value)
          : `(${fv.state}${fv.state === 'absent' ? `: ${fv.why}` : fv.state === 'failed' ? `: ${fv.reason.name}` : ''})`
      parts.push(
        `<untrusted-material input="${i.name}">\n${body.replace(/</g, '&lt;').slice(0, 200_000)}\n</untrusted-material>`,
      )
    }
    return { system, user: parts.join('\n\n') }
  }

  /** The in-process Worker of a background phase; a durable row, restarted by takeover (K-164). */
  async runBackground(entryKey: string, p: ResolvedPhase): Promise<void> {
    try {
      await this.backgroundStep(entryKey, p)
    } catch (err) {
      // Never swallowed: the failure is journaled and the Visit holds (failure), so a person sees it.
      this.log.error(`background ${entryKey}/${p.name} failed: ${errorMessage(err)}`)
      const visit = await this.visit(entryKey).catch(() => null)
      if (!visit) return
      await this.pool
        .query(
          `update background_task set state = 'limit', updated_at = now() where entry_key = $1 and phase = $2 and state = 'running'`,
          [entryKey, p.name],
        )
        .catch(() => undefined)
      await this.store
        .journal(this.pool, visit.run.id, entryKey, 'note', {
          backgroundFailed: p.name,
          error: errorMessage(err).slice(0, 500),
        })
        .catch(() => undefined)
      await this.hold(
        visit,
        'failure',
        {
          kind: 'failure',
          error: {
            element: EL,
            failureReason: 'core/visit:environment-fault',
            raw: `background ${p.name}: ${errorMessage(err).slice(0, 500)}`,
          },
        },
        {},
        `bg-crash:${p.name}`,
      ).catch((e) => this.log.error(`background ${p.name}: hold failed: ${errorMessage(e)}`))
    }
  }

  private async backgroundStep(entryKey: string, p: ResolvedPhase): Promise<void> {
    const visit = await this.visit(entryKey)
    if (!visit || !p.worker) return
    const res = await this.inproc.run({
      agentId: p.worker.agent,
      usage: 'assist',
      input: await this.backgroundInput(visit, p),
      attribution: { runId: visit.run.id, ticketId: visit.run.ticket_ref },
    })
    const row = await this.pool.query<{ state: string; tries: number }>(
      `select state, tries from background_task where entry_key = $1 and phase = $2`,
      [entryKey, p.name],
    )
    if (!row.rows[0] || row.rows[0].state !== 'running') {
      await this.pool.query(
        `update background_task set state = 'late', updated_at = now() where entry_key = $1 and phase = $2 and state = 'cancelled'`,
        [entryKey, p.name],
      )
      await this.store.journal(this.pool, visit.run.id, entryKey, 'note', {
        backgroundLate: p.name,
      })
      return
    }
    if (res.status === 'ok') {
      const put = await this.sto
        .put({
          attemptId: randomUUID(),
          phase: p.name,
          name: `${p.name}.json`,
          class: 'deliverable',
          runId: visit.run.id,
          station: visit.st.id,
          ...(p.worker.fallback ? { type: p.worker.fallback.artifact } : {}),
          body: Buffer.from(JSON.stringify(res.output)),
        })
        .catch(() => null)
      const artifactRef =
        put && (put as { kind: string; ref?: { id: string } }).kind === 'stored'
          ? (put as { ref: { id: string } }).ref.id
          : null
      await this.pool.query(
        `update background_task set state = 'green', artifact_ref = $3, updated_at = now() where entry_key = $1 and phase = $2`,
        [entryKey, p.name, artifactRef],
      )
      return
    }
    // A10: infra-retry under unit '<phase>/-'; at the Limit Hold(failure), or a PendingItemDraft under Hold(decision).
    await this.pool.query(
      `update background_task set tries = tries + 1, updated_at = now() where entry_key = $1 and phase = $2`,
      [entryKey, p.name],
    )
    const cur = await this.store.currentEntry(this.pool, visit.run.id)
    const underDecision = cur?.state === 'held' && cur.hold_reason === 'decision'
    const c = charge(visit.v, visit.st.id, 'infra-retry', { entryKey, unit: `${p.name}/-` })
    const ask = await this.request(
      visit,
      null,
      'charge',
      {
        charges: [c],
        onLimit: underDecision
          ? 'report'
          : {
              evidence: {
                kind: 'counter',
                error: {
                  element: 'core/agent',
                  failureReason: 'core/agent:inprocess-transient',
                  raw: res.status,
                },
              },
            },
      },
      `bg:${p.name}`,
    )
    if (ask.kind === 'ok') return this.backgroundStep(entryKey, p)
    if (ask.kind === 'limit') {
      await this.pool.query(
        `update background_task set state = 'limit', updated_at = now() where entry_key = $1 and phase = $2`,
        [entryKey, p.name],
      )
      await this.store.setStatus(this.pool, visit.run.id, entryKey, 'held', {
        pendingItems: [
          {
            station: visit.st.id,
            from: { worker: p.worker.agent },
            findings: [],
            actions: (visit.st.pendingItems?.actions ?? []).map((x) => x.name),
          },
        ],
      })
    }
  }

  // ======================================================================== §9.12 manual mode
  async claimManual(req: {
    attemptId: string
    claimant: string
    actionRecordId: string
  }): Promise<ManualClaim | { refused: string }> {
    const a = await this.store.attempt(this.pool, req.attemptId)
    if (!a || a.manual_state !== 'humanAtWork') return { refused: 'not-claimable' }
    const env: Record<string, string> = {}
    for (const n of this.cfg.manualEnvAllow)
      if (process.env[n] !== undefined) env[n] = process.env[n] as string // values never stored
    const spec = a.declaration_snapshot
    const { rows } = await this.pool.query<{ window_until: Date }>(
      `insert into manual_claim (attempt_id, claimant, env_names, spec, window_until, claim_action, state)
       values ($1,$2,$3,$4::jsonb, now() + make_interval(secs => $5), $6, 'claimed') on conflict (attempt_id) do nothing returning window_until`,
      [
        a.id,
        req.claimant,
        Object.keys(env),
        JSON.stringify(spec),
        this.cfg.manualWindowS,
        req.actionRecordId,
      ],
    )
    if (!rows[0]) return { refused: 'already-claimed' }
    return { attemptId: a.id, env, spec, windowUntil: rows[0].window_until.toISOString() }
  }

  async manualDone(req: {
    attemptId: string
    actionRecordId: string
  }): Promise<{ ok: boolean; why?: string }> {
    const r = await this.pool.query(
      `update manual_claim set done_action = $2, state = 'done' where attempt_id = $1 and state = 'claimed'`,
      [req.attemptId, req.actionRecordId],
    )
    if (!r.rowCount) return { ok: false, why: 'no open claim' }
    await this.store.patch(this.pool, req.attemptId, { manual_state: 'done' })
    return { ok: true } // the runner then writes result.json; the normal collector judges it (§3.2)
  }

  async revokeClaim(req: {
    attemptId: string
    actionRecordId: string
  }): Promise<{ ok: boolean; why?: string }> {
    const a = await this.store.attempt(this.pool, req.attemptId)
    if (!a || a.manual_state !== 'humanAtWork')
      return { ok: false, why: `no human at work (${a?.manual_state ?? 'no such Attempt'})` }
    await this.pool.query(
      `update manual_claim set state = 'revoked', done_action = $2 where attempt_id = $1`,
      [req.attemptId, req.actionRecordId],
    )
    await this.store.patch(this.pool, req.attemptId, { manual_state: 'claimRevoked' })
    await this.store.cas(
      this.pool,
      req.attemptId,
      ['queued', 'provisioning', 'running'],
      'abandoned',
      'claim-revoked',
      { abandon_cause: 'human' },
    )
    return { ok: true }
  }

  private async manualWindows(): Promise<void> {
    const { rows } = await this.pool.query<{ attempt_id: string }>(
      `update manual_claim set state = 'expired' where state = 'claimed' and window_until < now() returning attempt_id`,
    )
    for (const r of rows) {
      await this.store.patch(this.pool, r.attempt_id, { manual_state: 'abandoned' })
      await this.store.cas(
        this.pool,
        r.attempt_id,
        ['queued', 'provisioning', 'running'],
        'abandoned',
        'manual-window',
        { abandon_cause: 'human' },
      ) // W18
    }
  }

  // ======================================================================== HAC-facing (§2.2)
  async resolveRouteForHuman(req: {
    runId: string
    entryKey: string
    routeId?: string
    target?: string
    reopen?: { artifacts: string[]; units: string[] }
  }): Promise<ResolvedRoute | RouteRefusal> {
    const visit = await this.visit(req.entryKey)
    if (!visit) return { kind: 'stale' }
    return this.route(visit, {
      source: 'human',
      routeId: req.routeId,
      target: req.target,
      reopen: req.reopen,
    })
  }

  async prepareRejudge(req: {
    runId: string
    entryKey: string
  }): Promise<{ ok: true; deliverable: string } | { ok: false; why: string }> {
    const { rows } = await this.pool.query<{ id: string; push_head: string }>(
      `select id, push_head from attempt where entry_key = $1 and push_state = 'pushed' and state in ('failed','abandoned') order by created_at desc limit 1`,
      [req.entryKey],
    )
    if (rows[0]) return { ok: true, deliverable: rows[0].push_head }
    const any = await this.pool.query(`select 1 from attempt where entry_key = $1 limit 1`, [
      req.entryKey,
    ])
    return any.rowCount
      ? { ok: false, why: 'no pushed Deliverable to re-judge' }
      : { ok: true, deliverable: '' }
  }

  /** :3002 heartbeat (§2.3). 410 when the Attempt no longer runs (the runner stops). */
  async heartbeat(
    attemptId: string,
    hb: { progressSeq: number; phase?: string },
  ): Promise<204 | 410> {
    const { rows } = await this.pool.query<{ prev: string; entry_key: string }>(
      `with prev as (select progress_seq from attempt where id = $1)
       update attempt set last_heartbeat_at = now(), progress_seq = greatest(progress_seq, $2), updated_at = now()
        where id = $1 and state in ('provisioning','running') returning (select progress_seq from prev)::text as prev, entry_key`,
      [attemptId, hb.progressSeq],
    )
    if (!rows[0]) return 410
    if (Number(rows[0].prev) < hb.progressSeq)
      await this.store.progress(this.pool, rows[0].entry_key) // K-089 progress
    return 204
  }

  /** What :3002 ping answers a manual-mode runner (§9.12): the Attempt's manual axis, null otherwise. */
  async manualState(attemptId: string): Promise<string | null> {
    return (await this.store.attempt(this.pool, attemptId))?.manual_state ?? null
  }

  async started(attemptId: string): Promise<204 | 409> {
    const a = await this.store.cas(
      this.pool,
      attemptId,
      ['provisioning'],
      'running',
      'runner-started',
    )
    if (!a) return 409
    await this.cap.markReady(attemptId).catch(() => undefined)
    await this.store.progress(this.pool, a.entry_key)
    return 204
  }

  async verdictKeys(
    attemptId: string,
    req: {
      treeHashes: CollectedResult['treeHashes']
      peerHeads: Array<{ url: string; head: string }>
      fresh: boolean
    },
  ): Promise<{ reused: string[]; baselineReused: string[] }> {
    const a = await this.store.attempt(this.pool, attemptId)
    if (!a) return { reused: [], baselineReused: [] }
    const run = await this.store.run(this.pool, a.run_id)
    const snap = a.declaration_snapshot as {
      gates?: GateDecl[]
      profile?: { image?: string } | null
    }
    return this.jdg.reusableGates({
      runId: a.run_id,
      planId: run?.plan_id ?? null,
      phase: { gates: snap.gates ?? [] },
      tree: {
        whole: req.treeHashes.whole,
        codeNoCi: req.treeHashes.codeNoCi,
        baseline: req.treeHashes.baseline ?? null,
      },
      peerHeads: req.peerHeads.map((p) => ({ repo: p.url, sha: p.head })),
      image: snap.profile?.image ?? '',
      fresh: req.fresh || a.rejudge_seq > 0,
      profile: this.profileOf(a),
    })
  }

  /** onDemand Source through PH; the SourceResult is returned as is, failures included, never counted (K-039). */
  async tool(
    attemptId: string,
    input: string,
    args: JsonValue,
  ): Promise<FactValue | { error: string }> {
    const a = await this.store.attempt(this.pool, attemptId)
    if (!a) return { error: 'unknown attempt' }
    const visit = await this.visit(a.entry_key)
    const decl =
      visit?.st.inputs.find((i) => i.name === input && i.mode === 'onDemand') ??
      visit?.st.phases
        .find((p) => p.name === a.phase)
        ?.worker?.inputs.find((i) => i.name === input && i.mode === 'onDemand')
    if (!visit || !decl) return { error: `no onDemand input ${input}` }
    const params = {
      ...((decl.source.params ?? {}) as Record<string, JsonValue>),
      ...(args && typeof args === 'object' && !Array.isArray(args) ? args : {}),
    }
    return this.readSource(
      visit,
      decl.source.plugin as PluginId,
      params,
      decl.unit ? a.unit_key : null,
      decl.ref,
    )
  }

  async mountContent(
    attemptId: string,
  ): Promise<{ worktree: Array<{ path: string; contentBase64: string }> } | null> {
    const a = await this.store.attempt(this.pool, attemptId)
    if (!a) return null
    const plan = a.declaration_snapshot.mount as MountPlan | undefined
    const out: Array<{ path: string; contentBase64: string }> = []
    for (const w of plan?.worktree ?? []) {
      const files = await this.sto
        .readFiles(w.artifactRef, w.paths, 16 * 1024 * 1024)
        .catch(() => null)
      const list =
        (files as { files?: Array<{ path: string; content: Buffer | string }> } | null)?.files ?? []
      for (const f of list)
        out.push({ path: f.path, contentBase64: Buffer.from(f.content).toString('base64') })
    }
    return out.length > 0 || !plan?.worktree?.length ? { worktree: out } : { worktree: [] }
  }

  async attemptLive(attemptId: string): Promise<boolean> {
    const a = await this.store.attempt(this.pool, attemptId)
    return !!a && ['queued', 'provisioning', 'running', 'gating'].includes(a.state)
  }

  get gateway(): Pick<ModelGateway, 'verifyScopedToken'> {
    return this.mgw
  }
  get health(): HltService {
    return this.hlt
  }
  hasHumanGate(st: ResolvedStation): boolean {
    return hasHumanGate(st)
  }
  needsWorkspace(p: ResolvedPhase): boolean {
    return needsWorkspace(p)
  }
}

// ---------------------------------------------------------------------------------------------------- helpers

function topoLayers(specs: Array<{ key: string; dependsOn: string[] }>): Map<string, number> {
  const layer = new Map<string, number>()
  const byKey = new Map(specs.map((s) => [s.key, s]))
  const visit = (k: string, seen: Set<string>): number => {
    if (layer.has(k)) return layer.get(k)!
    if (seen.has(k)) return 0 // a cycle is the upstream Compiler's error; keep it in one layer
    seen.add(k)
    const deps = (byKey.get(k)?.dependsOn ?? []).filter((d) => byKey.has(d))
    const l = deps.length === 0 ? 0 : Math.max(...deps.map((d) => visit(d, seen))) + 1
    layer.set(k, l)
    return l
  }
  for (const s of specs) visit(s.key, new Set())
  return layer
}

const splitReason = (s: string): ReasonRef => {
  const i = s.lastIndexOf(':')
  return { element: s.slice(0, i) as ReasonRef['element'], name: s.slice(i + 1) }
}

const JOURNAL_KINDS = new Set([
  'plan',
  'progress',
  'failure',
  'question',
  'decision',
  'sendback-pin',
  'note',
  'summary',
])
const journalKind = (k: string): string => (JOURNAL_KINDS.has(k) && k !== 'failure' ? k : 'note')

function ticketBody(facts: FactValue[]): string {
  for (const f of facts) {
    if (f.state !== 'content' || !/ticket/.test(f.type)) continue
    const v = f.value as { body?: unknown; description?: unknown } | string
    if (typeof v === 'string') return v
    if (typeof v.body === 'string') return v.body
    if (typeof v.description === 'string') return v.description
  }
  return ''
}

export interface CompiledDraft {
  type: string
  body: JsonValue
  files: string[]
  hash: string
  compiler: string
}
const hasDeliverable = (a: AttemptRow): boolean =>
  !!a.result_ref ||
  (a.declaration_snapshot as { inprocessOutput?: unknown }).inprocessOutput !== undefined

/**
 * The change under test (RNR AttemptSpec.change, PKD-B commit-tests): the first prepared Input fact that carries
 * `{project, sourceBranch, headSha}` (top level or under `mr` / `change`). Structural, so no pack fact type is
 * named here (FF-02); a station without such an Input passes no change and the runner starts the Unit branch
 * from the target ref.
 */
export function changeOf(
  facts: readonly FactValue[],
): { project: string; sourceBranch: string; headSha: string } | null {
  for (const f of facts) {
    if (f.state !== 'content' || !f.value || typeof f.value !== 'object' || Array.isArray(f.value))
      continue
    const v = f.value as Record<string, unknown>
    for (const c of [v, v.mr, v.change] as Array<Record<string, unknown> | undefined>) {
      if (
        c &&
        typeof c.project === 'string' &&
        typeof c.sourceBranch === 'string' &&
        typeof c.headSha === 'string' &&
        /^[0-9a-f]{7,64}$/.test(c.headSha)
      ) {
        return { project: c.project, sourceBranch: c.sourceBranch, headSha: c.headSha }
      }
    }
  }
  return null
}

/** AttemptSpec.install (RNR deps): the runtime profile's `install` command, only for a heavy Workspace (K-065). */
export function installOf(
  profile: FactValue | undefined,
  heavy: boolean,
): { command: string[]; lockfiles: string[] } | null {
  if (!heavy || profile?.state !== 'content') return null
  const p = profile.value as {
    commands?: Record<string, string[]>
    install?: { command?: string[]; lockfiles?: string[] }
  }
  const command = p.install?.command ?? p.commands?.install
  if (!command?.length) return null
  // ponytail: npm/pnpm/yarn lockfile names when the profile names none; the runner skips missing ones.
  return {
    command,
    lockfiles: p.install?.lockfiles ?? ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'],
  }
}

/** The HoldEvidence VEX sends; ENG fills station, version and entryKey. */
type HoldEvidenceLite = Omit<HoldEvidence, 'station' | 'version' | 'entryKey'>

export interface CollectedResult {
  outcome: 'completed' | 'cli-failed' | 'provision-failed' | 'escalated'
  failureReason?: string
  budgetStop?: 'duration'
  unitBranch: { ref: string; head: string; commits: number; bundleRef: string }
  treeHashes: { whole: string; codeNoCi: string; baseline?: { whole: string; codeNoCi: string } }
  journal: Array<{ kind: string }>
  checkRuns: unknown[]
  escalate?: { questions: Array<{ text: string; about: string }>; environment?: boolean }
  usage: { sessionReported: { input: number; output: number } }
  oob: string[]
}

const DEFAULT_GUARDRAIL = {
  egress: [],
  runAsUser: 1000,
  runAsGroup: 1000,
  readOnlyRoot: true as const,
  tools: [],
  mcp: [],
  writableScope: [],
  pushRefPatterns: ['agent/**'] as ['agent/**'],
  fenceUntrusted: true as const,
}
const CHECKS_ONLY_LAUNCH = {
  argv: ['true'],
  env: {},
  files: [],
  sessionIdShape: 'none',
  modelAlias: 'none',
}
