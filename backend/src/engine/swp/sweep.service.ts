import { Logger } from '@nestjs/common'
import { hostname } from 'node:os'
import type { Pool } from 'pg'
import { errorMessage } from '../../core/util/error-message'
import type { HltService } from '../../edges/hlt/hlt.service'
import type { AlertCause } from '../../edges/hlt/alert-causes'
import type { TicketPort } from '../../edges/ext/ports/ticket/ticket.port'
import {
  makeFactBag,
  type AwaitedFact,
  type FactTypeName,
  type FactValue,
  type InvocationMeta,
  type PluginHost,
  type PluginId,
  type SourceManifest,
  type SourceRequest,
} from '../../visit/ph'
import type { LoopAccounting } from '../la/loop-accounting'
import { notify, type DrainLoop, type DrainLoops, type WakeHub } from '../shell'
import type { ResolvedInput, ResolvedStation, ResolvedWorkflow } from '../wfr/resolved'
import type { WorkflowRegistry } from '../wfr/workflow-registry'
import { factsInOf, pluginIdsOfRule } from '../wfr/expand'
import {
  attemptSignal,
  effectOutcomes,
  evalRuleExpr,
  factEventKey,
  observed,
  type AttemptRowView,
  type EffectOutcomeView,
} from './signals'
import type { MoveResult } from '../eng/eng.types'
import type { SweepEngine, SweepMove } from './swp.types'
import { HOUR_MS } from '../../core/util/duration'
import { isUuid } from '../../core/util/uuid'

// SWP (SWP §1-§6): one SweepSlot per non-terminal Run (plus one per intake workflow), run by a
// bounded pool under the single-row sweep lease. Each slot round reads the Run's facts through PH
// Sources, derives Signals and calls ENG.reconcile for each; SWP never writes Run state. The timer is
// authoritative (SI-1); webhooks and NOTIFYs only set `wake`.

export interface SweepOptions {
  timerS: number // swp.timer (M-46)
  tickS: number // swp.tick
  pool: number // swp.pool
  roundTimeoutS: number // swp.roundTimeout
  noProgressLimitS: number // swp.noProgressLimit (K-243)
  sourceFailuresForAlert: number // swp.sourceFailuresForAlert
  gitlabReadsPerRunPerDay: number // swp.gitlabReadsPerRunPerDay (L0-L1 §6, default not measured: G-02)
  slotLeaseS: number
}

export const DEFAULT_SWEEP_OPTIONS: SweepOptions = {
  timerS: 600,
  tickS: 15,
  pool: 4,
  roundTimeoutS: 60,
  noProgressLimitS: 1800,
  sourceFailuresForAlert: 3,
  gitlabReadsPerRunPerDay: 400,
  slotLeaseS: 120,
}

export interface SweepDeps {
  pool: Pool
  ph: PluginHost
  wfr: Pick<WorkflowRegistry, 'get' | 'active' | 'list'>
  engine: SweepEngine
  la: Pick<LoopAccounting, 'due'> | null
  hlt: Pick<HltService, 'raise' | 'recover' | 'inOutage'> | null
  tickets: Pick<TicketPort, 'probeDeleted'> | null
  loops: DrainLoops | null
  wake: WakeHub | null
}

interface SlotRow {
  slot_key: string
  run_id: string | null
  wake: boolean
  outcome_hw: string
  no_progress_since: Date | null
}

interface RunRow {
  id: string
  ticket_ref: string
  ticket_synthetic: boolean
  repo: string
  workflow_name: string
  workflow_version: number
  station: string
  entry_key: string
  visit_seq: number
  state: 'active' | 'held' | 'done' | 'cancelled'
  pending_effects: string[]
  dispatch_gen: number
  dispatched_gen: number
  last_event_key: string | null
  plan_id: string | null
  interrupt_request: { upstream?: { version?: string } } | null
}

type RoundEnd =
  | { kind: 'ok' }
  | { kind: 'skip'; why: string }
  | { kind: 'deleted' }
  | { kind: 'conflict' }

// Port name → the breaker / OutageWindow subject a read on it goes to (EXT §2.1 Subject).
const PORT_SUBJECT: Record<string, string> = {
  'gitHost.read': 'gitlab-read',
  'configRepo.read': 'gitlab-read',
  'deployObservation.read': 'deploy',
  'wiki.read': 'wiki',
}
const GITLAB_READ_PORTS = new Set(['gitHost.read', 'configRepo.read'])
const CREDENTIAL_REASONS = new Set([
  'port-auth',
  'credential-rejected',
  'core/external:credential-rejected',
])
const WAKE_CHANNELS = ['sweep_wake', 'run_created'] as const
const HOUSEKEEPING_MS = HOUR_MS

const iso = (d: Date): string => d.toISOString()

export class SweepService {
  private readonly logger = new Logger('Sweep')
  private readonly holder = `${hostname()}:${process.pid}`
  private loop: DrainLoop | null = null
  private unsub: Array<() => void> = []
  private lastHousekeeping = 0
  private readonly opts: SweepOptions

  constructor(
    private readonly d: SweepDeps,
    opts: Partial<SweepOptions> = {},
  ) {
    this.opts = { ...DEFAULT_SWEEP_OPTIONS, ...opts }
  }

  // ------------------------------------------------------------------ lifecycle

  async start(): Promise<void> {
    await this.reconcileSlots()
    if (this.d.wake) {
      for (const ch of WAKE_CHANNELS)
        this.unsub.push(await this.d.wake.subscribe(ch, (p) => void this.onWake(p)))
    }
    if (this.d.loops) {
      this.loop = await this.d.loops.start({
        name: 'swp.sweep',
        intervalS: this.opts.tickS,
        liveness: true,
        step: () => this.step(),
      })
    }
  }

  async stop(): Promise<void> {
    for (const u of this.unsub) u()
    this.unsub = []
    await this.loop?.stop()
    this.loop = null
    await this.d.pool
      .query(`update sweep_lease set until = now() where id = 1 and holder = $1`, [this.holder])
      .catch(() => undefined)
  }

  // Startup reconciliation (SWP §7.1): a slot for every non-terminal Run, every ended Run whose
  // Effects are not settled, and every workflow started by intake.
  async reconcileSlots(): Promise<void> {
    await this.d.pool.query(
      `insert into sweep_slot (slot_key, run_id)
       select 'run:' || r.id, r.id from run r
        where r.state in ('active','held') or ${this.unsettledSql('r.id')}
       on conflict (slot_key) do nothing`,
    )
    for (const w of await this.d.wfr.list()) {
      if (w.active === null) continue
      const v = await this.d.wfr.active(w.name).catch(() => null)
      // A version row WFR never validated (no `start`) is an alert on that workflow, never a crash.
      if (!v?.start) {
        this.logger.warn(
          `workflow ${w.name}@${w.active}: resolved version unreadable (no start); no intake slot`,
        )
        await this.d.hlt?.raise(`workflow:${w.name}`, 'version-quarantined', {
          version: w.active,
          why: 'resolved body has no start',
        })
        continue
      }
      if (v.start.by === 'intake') {
        await this.d.pool.query(
          `insert into sweep_slot (slot_key) values ($1) on conflict (slot_key) do nothing`,
          [`intake:${w.name}`],
        )
      }
    }
  }

  // An outbox Effect of the Run not yet terminal, or an outcome row of it ENG has not consumed.
  private unsettledSql(runCol: string): string {
    return `(exists (select 1 from outbox o left join effect_execution e on e.id = o.id
                      where o.run_id = ${runCol} and o.consumer = 'ext' and o.kind = 'effect'
                        and coalesce(e.state, 'pending') in ('pending','inFlight','confirming'))
             or exists (select 1 from effect_outcome_v v
                         where v.run_id = ${runCol}
                           and not exists (select 1 from run_history h
                                            where h.run_id = ${runCol} and h.event_key = 'outcome:' || v.id)))`
  }

  // NOTIFY sweep_wake / run_created: '<runId>' wakes (or creates) that Run's slot, 'plan:<id>' every
  // member's slot, '' only kicks the loop (the writer already set `wake`).
  private async onWake(payload: string): Promise<void> {
    try {
      if (payload.startsWith('plan:')) {
        await this.d.pool.query(
          `update sweep_slot set wake = true where run_id in (select id from run where plan_id = $1::uuid)`,
          [payload.slice(5)],
        )
      } else if (isUuid(payload)) {
        await this.d.pool.query(
          `insert into sweep_slot (slot_key, run_id, wake)
           select 'run:' || id, id, true from run where id = $1::uuid
           on conflict (slot_key) do update set wake = true`,
          [payload],
        )
      }
    } catch (err) {
      this.logger.warn(`wake ${payload}: ${errorMessage(err)}`)
    }
    this.loop?.kick()
  }

  // HAC "Sweep now" and internal wake (K-251): coalesced while another holder runs the sweep.
  async requestRound(
    target: { runId: string } | { intake: string } | 'all',
    _by: string,
  ): Promise<
    | { kind: 'scheduled' }
    | { kind: 'coalesced'; retryInMs: number }
    | { kind: 'busy'; holder: string }
  > {
    let delay = 1_000
    for (let i = 0; i <= 6; i++) {
      const { rows } = await this.d.pool.query<{ holder: string | null; free: boolean }>(
        `select holder, (until is null or until < now() or holder = $1) as free from sweep_lease where id = 1`,
        [this.holder],
      )
      if (!rows[0] || rows[0].free) {
        if (target === 'all') await this.d.pool.query(`update sweep_slot set wake = true`)
        else if ('runId' in target) await this.onWake(target.runId)
        else
          await this.d.pool.query(`update sweep_slot set wake = true where slot_key = $1`, [
            `intake:${target.intake}`,
          ])
        this.loop?.kick()
        return { kind: 'scheduled' }
      }
      if (i === 6) return { kind: 'busy', holder: rows[0].holder ?? '' }
      await new Promise((r) => setTimeout(r, delay))
      delay = Math.min(delay * 2, 15_000)
    }
    return { kind: 'coalesced', retryInMs: delay }
  }

  // ------------------------------------------------------------------ scheduler

  private async holdLease(): Promise<boolean> {
    const { rows } = await this.d.pool.query(
      `insert into sweep_lease (id, holder, until) values (1, $1, now() + interval '60 seconds')
       on conflict (id) do update set holder = $1, until = now() + interval '60 seconds'
        where sweep_lease.holder = $1 or sweep_lease.until is null or sweep_lease.until < now()
       returning holder`,
      [this.holder],
    )
    return rows.length > 0
  }

  // One step: claim up to `pool` due slots (SKIP LOCKED, leased), run them in parallel, each in its
  // own try/catch and timeout (SI-5). Returns how many it ran; 0 = nothing due.
  async step(): Promise<number> {
    if (!(await this.holdLease())) return 0
    await this.housekeeping()
    const { rows } = await this.d.pool.query<SlotRow>(
      `with picked as (
         select slot_key, wake from sweep_slot
          where (next_due_at <= now() or wake) and (lease_until is null or lease_until < now())
          order by wake desc, next_due_at
          limit $1 for update skip locked)
       update sweep_slot s set lease_until = now() + make_interval(secs => $2), leased_by = $3, wake = false
         from picked where s.slot_key = picked.slot_key
       returning s.slot_key, s.run_id, picked.wake, s.outcome_hw, s.no_progress_since`,
      [this.opts.pool, this.opts.slotLeaseS, this.holder],
    )
    await Promise.all(rows.map((slot) => this.runSlot(slot)))
    return rows.length
  }

  private async housekeeping(): Promise<void> {
    const now = Date.now()
    // Due Deadlines wake their Run's slot (SWP §5 scheduler); the round fires them.
    if (this.d.la) {
      const due = await this.d.la.due(20).catch(() => [])
      const runs = [...new Set(due.map((x) => x.runId).filter((x): x is string => !!x))]
      if (runs.length)
        await this.d.pool.query(
          `update sweep_slot set wake = true where run_id = any($1::uuid[])`,
          [runs],
        )
    }
    if (now - this.lastHousekeeping < HOUSEKEEPING_MS) return
    this.lastHousekeeping = now
    // sweep_read_usage is kept 30 d (SWP §7.4); webhook_inbox is STO's retention class 'webhook-inbox'.
    await this.d.pool.query(`delete from sweep_read_usage where day < current_date - 30`)
  }

  async runSlot(slot: SlotRow): Promise<void> {
    const ac = new AbortController()
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ac.abort()
        reject(new Error(`round timeout after ${this.opts.roundTimeoutS}s`))
      }, this.opts.roundTimeoutS * 1000)
    })
    try {
      let end = await Promise.race([this.round(slot, ac.signal), timeout])
      // CAS lost: re-derive once now, the rest waits for the next round (K-247).
      if (end.kind === 'conflict') end = await Promise.race([this.round(slot, ac.signal), timeout])
      if (end.kind === 'deleted') return
      await this.d.pool.query(
        `update sweep_slot set lease_until = null, leased_by = null, last_round_at = now(),
                next_due_at = now() + make_interval(secs => $2 * timer_factor)
                ${end.kind === 'skip' ? '' : ', last_error = null, last_error_at = null, no_progress_since = null, consecutive_errors = 0'}
          where slot_key = $1`,
        [slot.slot_key, this.opts.timerS],
      )
    } catch (err) {
      await this.slotFailed(slot, errorMessage(err))
    } finally {
      clearTimeout(timer)
    }
  }

  // leased → erroring; past noProgressLimit → Hold(failure){stall, error} (K-243, T2).
  private async slotFailed(slot: SlotRow, error: string): Promise<void> {
    this.logger.warn(`slot ${slot.slot_key} round failed: ${error}`)
    const { rows } = await this.d.pool.query<{ since: Date; stalled: boolean; n: number }>(
      `update sweep_slot set lease_until = null, leased_by = null, last_round_at = now(),
              last_error = $2, last_error_at = now(),
              no_progress_since = coalesce(no_progress_since, now()),
              consecutive_errors = consecutive_errors + 1,
              next_due_at = now() + make_interval(secs => least($3, 30 * power(2, least(consecutive_errors, 10))))
        where slot_key = $1
        returning no_progress_since as since, now() - no_progress_since >= make_interval(secs => $4) as stalled,
                  consecutive_errors as n`,
      [slot.slot_key, error.slice(0, 2000), this.opts.timerS, this.opts.noProgressLimitS],
    )
    const r = rows[0]
    if (!r?.stalled || !slot.run_id) return
    const run = await this.loadRun(slot.run_id)
    if (!run || run.state === 'done' || run.state === 'cancelled') return
    await this.d.engine
      .reconcile({
        kind: 'hold',
        runId: run.id,
        entryKey: run.entry_key,
        eventKey: `stall:${slot.slot_key}:${iso(new Date(r.since))}`,
        reason: 'failure',
        evidence: {
          kind: 'stall',
          error: {
            element: 'core/sweep',
            failureReason: 'no-progress',
            raw: `${error.slice(0, 500)} (since ${iso(new Date(r.since))}, ${r.n} rounds)`,
          },
        },
      })
      .catch((err) => this.logger.warn(`stall hold for ${run.id} failed: ${errorMessage(err)}`))
  }

  // ------------------------------------------------------------------ rounds

  private async round(slot: SlotRow, signal: AbortSignal): Promise<RoundEnd> {
    return slot.run_id ? this.runRound(slot, slot.run_id, signal) : this.intakeRound(slot, signal)
  }

  private loadRun(id: string): Promise<RunRow | undefined> {
    return this.d.pool
      .query<RunRow>(
        `select id, ticket_ref, ticket_synthetic, repo, workflow_name, workflow_version, station, entry_key,
                visit_seq, state, pending_effects, dispatch_gen, dispatched_gen, last_event_key, plan_id,
                interrupt_request
           from run where id = $1`,
        [id],
      )
      .then((r) => r.rows[0])
  }

  private async dbNow(): Promise<Date> {
    const { rows } = await this.d.pool.query<{ now: Date }>(`select clock_timestamp() as now`)
    return rows[0].now
  }

  async runRound(slot: SlotRow, runId: string, signal: AbortSignal): Promise<RoundEnd> {
    const run = await this.loadRun(runId)
    if (!run) {
      await this.d.pool.query(`delete from sweep_slot where slot_key = $1`, [slot.slot_key])
      return { kind: 'deleted' }
    }
    const outs = await this.outcomesOf(run, slot)

    // Ended Runs still settle their Effects (ENG endedOutcomePlan / itemOutcomePlan).
    if (run.state === 'done' || run.state === 'cancelled') {
      const r = await this.deliverOutcomes(run, slot, outs)
      if (r === 'conflict') return { kind: 'conflict' }
      if (outs.length === 0) {
        const { rowCount } = await this.d.pool.query(
          `delete from sweep_slot where slot_key = $1 and not ${this.unsettledSql('$2::uuid')}`,
          [slot.slot_key, run.id],
        )
        if (rowCount) return { kind: 'deleted' }
      }
      return { kind: 'ok' }
    }

    const v = await this.d.wfr.get({ name: run.workflow_name, version: run.workflow_version })
    const station = (v.stations ?? []).find((s) => s.id === run.station)
    if (!station)
      throw new Error(`station ${run.station} not in ${run.workflow_name}@${run.workflow_version}`)
    const now = await this.dbNow()
    const meta: InvocationMeta = {
      runId: run.id,
      entryKey: run.entry_key,
      attemptId: null,
      correlationId: `swp:${run.id}:${now.getTime()}`,
      now: iso(now) as InvocationMeta['now'],
    }
    const reader = new FactReader(this, run, station, meta, signal)
    const moves: SweepMove[] = []

    // 1. Attempt rows (K-276).
    const att = attemptSignal(await this.attemptRows(run), {
      entryKey: run.entry_key,
      dispatches: !!(
        v.stationIndex[run.station]?.visits || v.stationIndex[run.station]?.dispatches
      ), // backend-only Visits too
      dispatchGen: run.dispatch_gen,
      dispatchedGen: run.dispatched_gen,
    })
    if (att.kind === 'dispatch')
      moves.push({
        kind: 'dispatch',
        runId: run.id,
        entryKey: run.entry_key,
        eventKey: att.eventKey,
      })
    if (att.kind === 'completed') await notify(this.d.pool, 'vex_attempt', run.id) // SWP only wakes VEX

    // 2. Station Derivers over their Input facts (SI-2, K-274).
    for (const d of station.derivers ?? []) {
      const facts: FactValue[] = []
      for (const name of d.facts) {
        const input = station.inputs.find((i) => i.name === name)
        if (!input) continue
        const f = await reader.read(input)
        if (f.kind === 'skip') return { kind: 'skip', why: f.why }
        facts.push(f.fact)
      }
      const out = this.d.ph.invokeDeriver(d.deriver.plugin as PluginId, {
        meta,
        facts: makeFactBag(facts),
        run: { id: run.id, station: run.station, lastEventKey: run.last_event_key },
      })
      if (out.kind === 'signal' || out.kind === 'signals') {
        const list =
          out.kind === 'signal' ? [{ signal: out.signal, eventKey: out.eventKey }] : out.signals
        for (const s of list)
          moves.push(this.signalMove(run, s.signal, s.eventKey, reader.byType(), v))
      } else if (out.kind === 'failed') {
        const row = this.d.ph.reason(out.reasonRef)
        if ((row?.persistence ?? 'permanent') === 'transient')
          return { kind: 'skip', why: `deriver ${d.deriver.plugin}: ${out.reason}` }
        moves.push({
          kind: 'hold',
          runId: run.id,
          entryKey: run.entry_key,
          eventKey: factEventKey('deriver-failed', run.entry_key, d.deriver.plugin, out.reasonRef),
          reason: row?.awaits ? 'awaiting' : 'failure',
          ...(row?.awaits ? { awaits: row.awaits } : {}),
          evidence: {
            kind: row?.awaits ? 'awaiting' : 'failure',
            error: {
              element: out.reasonRef.element,
              failureReason: out.reasonRef.name,
              raw: `${d.deriver.plugin}: ${out.detail.message}`,
            },
          },
        })
      }
    }

    // 3. The open Hold: awaiting released by the sweep when observed (SI-7), interrupt by the engine.
    const hold = await this.openHold(run.id)
    if (hold?.reason === 'awaiting' && hold.awaits) {
      const producer = this.d.ph.producerOf(
        hold.awaits.fact,
        station.inputs.map((i) => i.source.plugin as PluginId),
      )
      if (producer) {
        const f = await reader.readPlugin(
          producer,
          hold.awaits.request?.params ?? {},
          hold.awaits.request,
        )
        if (f.kind === 'skip') return { kind: 'skip', why: f.why }
        const bag = makeFactBag([...reader.all(), f.fact])
        if (observed(this.d.ph, hold.awaits, bag)) {
          await this.d.pool.query(
            `insert into fact_observed (run_id, hold_id, fact, via) values ($1, $2, $3, $4) on conflict (hold_id) do nothing`,
            [run.id, hold.id, hold.awaits.fact, slot.wake ? 'webhook' : 'timer'],
          )
          moves.push({
            kind: 'release',
            runId: run.id,
            entryKey: run.entry_key,
            eventKey: `release:${hold.id}`,
            holdId: hold.id,
            by: { kind: 'sweep' },
          })
        }
      }
    }
    if (hold?.reason === 'interrupt' && station.interrupt) {
      for (const w of station.interrupt.watch) {
        const f = await reader.readPlugin(w.source.plugin, w.source.params ?? {})
        if (f.kind === 'skip') return { kind: 'skip', why: f.why }
      }
      if (evalRuleExpr(this.d.ph, station.interrupt.upstreamDone, makeFactBag(reader.all()))) {
        moves.push({
          kind: 'release',
          runId: run.id,
          entryKey: run.entry_key,
          eventKey: `release:${hold.id}`,
          holdId: hold.id,
          by: { kind: 'engine' },
          ...(run.interrupt_request?.upstream?.version
            ? { upstreamVersion: run.interrupt_request.upstream.version }
            : {}),
        })
      }
    }

    // 4. Plan lead: member moves (ENG relays in that move, ENG §6.1).
    if (run.plan_id) {
      const { rows } = await this.d.pool.query<{
        lead: string | null
        run_id: string
        station: string
        entry_key: string
      }>(
        `select p.lead_run_id as lead, m.run_id, r.station, r.entry_key
           from plan p join plan_member m on m.plan_id = p.id join run r on r.id = m.run_id
          where p.id = $1 and m.run_id <> p.lead_run_id
          order by m.group_id, m.index`,
        [run.plan_id],
      )
      if (rows.length && rows[0].lead === run.id) {
        const members = rows.map((r) => ({
          runId: r.run_id,
          station: r.station,
          entryKey: r.entry_key,
        }))
        moves.push({
          ...this.signalMove(
            run,
            'plan-member-moved',
            factEventKey('plan-member-moved', run.plan_id, members),
            reader.byType(),
            v,
          ),
          payload: { members },
        } as SweepMove)
      }
    }

    // 5. Ticket deleted at the source (fix-2 I-10): global Signal, the kill path.
    if (!run.ticket_synthetic && this.d.tickets) {
      const r = await this.d.tickets.probeDeleted([run.ticket_ref], {
        correlation: { runId: run.id },
        signal,
      })
      if (r.kind === 'content' && r.value.deleted.includes(run.ticket_ref)) {
        moves.push(
          this.signalMove(
            run,
            'ticket-cancelled',
            `ticket-cancelled:${run.ticket_ref}`,
            reader.byType(),
            v,
          ),
        )
      }
    }

    for (const m of moves) {
      const res = await this.d.engine.reconcile(m)
      if (res.kind === 'versionConflict') return { kind: 'conflict' }
    }
    if ((await this.deliverOutcomes(run, slot, outs)) === 'conflict') return { kind: 'conflict' }

    // 6. Due Deadlines of this Run (remind / dispose). One key per deadline per DB day.
    for (const dl of (await this.d.la?.due(20)) ?? []) {
      if (dl.runId !== run.id) continue
      await this.d.engine.reconcile({
        kind: 'deadline',
        runId: run.id,
        deadlineId: dl.id,
        eventKey: `deadline:${dl.id}:${iso(now).slice(0, 10)}`,
        onExpire: dl.onExpire,
      })
    }
    return { kind: 'ok' }
  }

  private signalMove(
    run: RunRow,
    signal: string,
    eventKey: string,
    inputs: Record<string, FactValue>,
    v: ResolvedWorkflow,
  ): SweepMove {
    return {
      kind: 'signal',
      runId: run.id,
      entryKey: run.entry_key,
      eventKey,
      signal,
      facts: {
        run: {
          id: run.id,
          station: run.station,
          entryKey: run.entry_key,
          ticketRef: run.ticket_ref,
          repo: run.repo,
        },
        counters: {},
        config: v.config,
        inputs,
      },
    }
  }

  // Outcome rows of this Run, its PendingItems, and plan rows whose key the Run still waits for.
  private async outcomesOf(run: RunRow, slot: SlotRow): Promise<EffectOutcomeView[]> {
    const { rows } = await this.d.pool.query<EffectOutcomeView>(
      `select v.id, v.outbox_id, v.run_id, v.outcome, v.failure_reason, v.needs_rebase, v.last_error, v.evidence, v.try
         from effect_outcome_v v
        where v.id > $2
          and ((v.subject_kind in ('run','pendingItem') and v.run_id = $1)
               or (v.subject_kind = 'plan' and v.subject_id = $3 and v.idem_key = any($4::text[])))
          and not exists (select 1 from run_history h where h.run_id = $1 and h.event_key = 'outcome:' || v.id)
        order by v.id limit 100`,
      [run.id, slot.outcome_hw, run.plan_id, run.pending_effects],
    )
    return rows
  }

  // In id order. outcome_hw advances past every delivered row but never past one ENG answered
  // deferred{openHold} (fix-4): it is re-delivered after the Hold's release.
  private async deliverOutcomes(
    run: RunRow,
    slot: SlotRow,
    outs: EffectOutcomeView[],
  ): Promise<'ok' | 'conflict'> {
    if (!outs.length) return 'ok'
    let hw = Number(slot.outcome_hw)
    let blocked = false
    for (const m of effectOutcomes(outs, run.id)) {
      const res: MoveResult = await this.d.engine.reconcile(m)
      if (res.kind === 'versionConflict') return 'conflict'
      if (res.kind === 'deferred') blocked = true
      if (!blocked) hw = Math.max(hw, m.outcomeId ?? hw)
    }
    await this.d.pool.query(
      `update sweep_slot set outcome_hw = greatest(outcome_hw, $2) where slot_key = $1`,
      [slot.slot_key, hw],
    )
    return 'ok'
  }

  private async attemptRows(run: RunRow): Promise<AttemptRowView[]> {
    // VEX publishes vex_attempt_view (P3); before it is deployed there are no Attempt rows.
    const { rows: has } = await this.d.pool.query<{ ok: boolean }>(
      `select to_regclass('vex_attempt_view') is not null as ok`,
    )
    if (!has[0].ok) return []
    const { rows } = await this.d.pool.query<AttemptRowView>(
      `select attempt_id, entry_key, unit, state from vex_attempt_view where run_id = $1 and entry_key = $2`,
      [run.id, run.entry_key],
    )
    return rows
  }

  private async openHold(runId: string) {
    const { rows } = await this.d.pool.query<{
      id: string
      reason: string
      awaits: AwaitedFact | null
    }>(`select id, reason, awaits from hold where run_id = $1 and released_at is null`, [runId])
    return rows[0]
  }

  // Intake (SWP §5): new tickets → createRun; an active Run for (ticket, repo) skips (SI-8).
  async intakeRound(slot: SlotRow, signal: AbortSignal): Promise<RoundEnd> {
    const name = slot.slot_key.slice('intake:'.length)
    const v = await this.d.wfr.active(name)
    if (!v || v.start?.by !== 'intake' || !v.start.intake) {
      await this.d.pool.query(`delete from sweep_slot where slot_key = $1`, [slot.slot_key])
      return { kind: 'deleted' }
    }
    const intake = v.start.intake
    const now = await this.dbNow()
    const src = intake.source.plugin
    const r = await this.d.ph.invokeSource(src as PluginId, {
      meta: {
        runId: null,
        entryKey: null,
        attemptId: null,
        correlationId: `swp:intake:${name}:${now.getTime()}`,
        now: iso(now) as InvocationMeta['now'],
      },
      run: { id: '', ticket: { system: '', key: '' }, repo: intake.repo ?? '', planId: null },
      visit: null,
      unit: null,
      ref: { kind: 'change', sha: null },
      params: (intake.source.params ?? {}) as SourceRequest['params'],
      deadline: iso(
        new Date(now.getTime() + this.opts.roundTimeoutS * 1000),
      ) as SourceRequest['deadline'],
      signal,
    })
    if (r.state === 'failed') {
      await this.sourceFailed(src, r)
      return { kind: 'skip', why: `intake source ${src}: ${r.reason.name}` }
    }
    await this.sourceOk(src)
    if (r.state !== 'content') return { kind: 'ok' }
    const list = Array.isArray(r.value)
      ? r.value
      : ((r.value as { tickets?: unknown[] }).tickets ?? [])
    for (const t of list as Array<Record<string, unknown>>) {
      const ref = String(t.ref ?? t.key ?? t.id ?? '') // PKD intake-tickets emits `key`
      if (!ref) continue
      const repo = intake.repoFrom === 'fixed' ? (intake.repo ?? '') : String(t.repo ?? '')
      // The admit Rules see the ticket and the other facts they declare (default: the repo's runtime binding),
      // read the way HAC's start reads them; a fact with no producer stays missing and the Rule fails closed.
      const extra = await this.admitInputs(v, r.type as FactTypeName, ref, repo, now, signal)
      const bag = makeFactBag([{ state: 'content', type: r.type, value: t as never }, ...extra])
      if (!v.start.admit.every((rule) => evalRuleExpr(this.d.ph, rule, bag))) continue
      const res = await this.d.engine.createRun({
        workflow: name,
        ticket: { ref },
        repo,
        by: {
          kind: 'intake',
          eventKey: factEventKey('intake', ref, t.version ?? t.modifiedUtc ?? null),
        },
      })
      if (res.kind === 'created') await this.onWake(res.runId) // its slot exists from now on
    }
    return { kind: 'ok' }
  }

  private async admitInputs(
    v: ResolvedWorkflow,
    ticketType: FactTypeName,
    ref: string,
    repo: string,
    now: Date,
    signal: AbortSignal,
  ): Promise<FactValue[]> {
    const facts = new Set(
      v.start.admit
        .flatMap(pluginIdsOfRule)
        .flatMap((id) =>
          factsInOf(
            (this.d.ph.entry(id as PluginId)?.plugin.manifest as unknown as Record<
              string,
              unknown
            >) ?? null,
          ),
        ),
    )
    const entry = v.stations.find((x) => x.id === v.start.entry)
    const sources = entry?.inputs.map((i) => i.source) ?? []
    const out: FactValue[] = []
    for (const fact of facts) {
      if (fact.startsWith('core.') || fact === ticketType) continue
      const producer = this.d.ph.producerOf(
        fact as FactTypeName,
        sources.map((x) => x.plugin as PluginId),
      )
      if (!producer) continue
      const declared = (sources.find((x) => x.plugin === producer)?.params ?? {}) as Record<
        string,
        unknown
      >
      out.push(
        await this.d.ph.invokeSource(producer, {
          meta: {
            runId: null,
            entryKey: null,
            attemptId: null,
            correlationId: `swp:intake-admit:${ref}`,
            now: iso(now) as InvocationMeta['now'],
          },
          run: { id: '', ticket: { system: 'ticket', key: ref }, repo, planId: null },
          visit: null,
          unit: null,
          ref: { kind: 'change', sha: null },
          params: { ...declared, mode: 'probe', repo } as SourceRequest['params'],
          deadline: iso(
            new Date(now.getTime() + this.opts.roundTimeoutS * 1000),
          ) as SourceRequest['deadline'],
          signal,
        }),
      )
    }
    return out
  }

  // ------------------------------------------------------------------ source health (SWP §7.2)

  async sourceFailed(subject: string, f: Extract<FactValue, { state: 'failed' }>): Promise<void> {
    const cause: AlertCause = CREDENTIAL_REASONS.has(f.reason.name)
      ? 'credential-rejected'
      : 'read-failed'
    const { rows } = await this.d.pool.query<{ n: number }>(
      `insert into sweep_source_health (subject, cause, consecutive_failures, first_failed_at, last_failed_at)
       values ($1, $2, 1, now(), now())
       on conflict (subject, cause) do update set consecutive_failures = sweep_source_health.consecutive_failures + 1,
              last_failed_at = now()
       returning consecutive_failures as n`,
      [subject, cause],
    )
    if (cause === 'credential-rejected' || rows[0].n >= this.opts.sourceFailuresForAlert) {
      await this.d.hlt?.raise(subject, cause, {
        reason: f.reason,
        message: f.detail.message,
        rounds: rows[0].n,
      })
    }
  }

  async sourceOk(subject: string): Promise<void> {
    const { rows } = await this.d.pool.query<{ cause: AlertCause }>(
      `delete from sweep_source_health where subject = $1 returning cause`,
      [subject],
    )
    for (const r of rows) await this.d.hlt?.recover(subject, r.cause)
  }

  // GitLab read budget (L0-L1 §6): at 100 % the slot's timer doubles (max 4x = 40 min) and one
  // read-budget alert per Run per day. An engine throttle, not a Counter.
  async chargeRead(runId: string): Promise<void> {
    const { rows } = await this.d.pool.query<{ reads: number }>(
      `insert into sweep_read_usage (run_id, day, subject, reads) values ($1, current_date, 'gitlab-read', 1)
       on conflict (run_id, day, subject) do update set reads = sweep_read_usage.reads + 1
       returning reads`,
      [runId],
    )
    const reads = rows[0].reads
    const budget = this.opts.gitlabReadsPerRunPerDay
    const factor = reads >= 2 * budget ? 4 : reads >= budget ? 2 : 1
    await this.d.pool.query(`update sweep_slot set timer_factor = $2 where run_id = $1`, [
      runId,
      factor,
    ])
    if (reads === budget) await this.d.hlt?.raise(`run:${runId}`, 'read-budget', { reads, budget })
  }

  subjectsOf(plugin: string): { subjects: string[]; gitlab: boolean } {
    const m = this.d.ph.entry(plugin as PluginId)?.plugin.manifest as SourceManifest | undefined
    const ports = m?.slot === 'Source' ? m.ports : []
    return {
      subjects: ports.map((p) => PORT_SUBJECT[p]).filter((s): s is string => !!s),
      gitlab: ports.some((p) => GITLAB_READ_PORTS.has(p)),
    }
  }

  get ph(): PluginHost {
    return this.d.ph
  }
  get hlt() {
    return this.d.hlt
  }
}

type Read = { kind: 'fact'; fact: FactValue } | { kind: 'skip'; why: string }

// One round's reads: every Source at most once per round, outage short-circuit (SI-9), failure is
// never empty (SI-4): transient → skip the round; credential → alert and skip (G10); any other
// permanent failure is kept as a failed fact so the Deriver's host answers it (→ Hold request).
class FactReader {
  private readonly facts = new Map<string, FactValue>()

  constructor(
    private readonly s: SweepService,
    private readonly run: RunRow,
    private readonly station: ResolvedStation,
    private readonly meta: InvocationMeta,
    private readonly signal: AbortSignal,
  ) {}

  read(input: ResolvedInput): Promise<Read> {
    return this.readPlugin(input.source.plugin, input.source.params ?? {}, undefined, input.ref)
  }

  async readPlugin(
    plugin: string,
    params: unknown,
    request?: { repo: string; ref: SourceRequest['ref']; unit: string | null },
    refKind: SourceRequest['ref']['kind'] = 'change',
  ): Promise<Read> {
    const key = `${plugin}\u0000${JSON.stringify(params)}\u0000${JSON.stringify(request ?? null)}`
    const have = this.facts.get(key)
    if (have) return { kind: 'fact', fact: have }
    const { subjects, gitlab } = this.s.subjectsOf(plugin)
    const out = subjects.find((sub) => this.s.hlt?.inOutage(sub))
    if (out) return { kind: 'skip', why: `outage ${out}` } // SI-9: dropped, nothing counted
    if (gitlab) await this.s.chargeRead(this.run.id)
    const f = await this.s.ph.invokeSource(plugin as PluginId, {
      meta: this.meta,
      run: {
        id: this.run.id,
        ticket: {
          system: this.run.ticket_synthetic ? 'synthetic' : 'ticket',
          key: this.run.ticket_ref,
        },
        repo: request?.repo ?? this.run.repo,
        planId: this.run.plan_id,
      },
      visit: {
        entryKey: this.run.entry_key,
        station: this.station.id,
        n: this.run.visit_seq,
        reentry: false,
      },
      unit: request?.unit ?? null,
      ref: request?.ref ?? { kind: refKind, sha: null },
      params: params as SourceRequest['params'],
      deadline: new Date(
        Date.parse(this.meta.now) + 60_000,
      ).toISOString() as SourceRequest['deadline'],
      signal: this.signal,
    })
    if (f.state === 'failed') {
      if (f.persistence === 'transient' || CREDENTIAL_REASONS.has(f.reason.name)) {
        await this.s.sourceFailed(plugin, f)
        return { kind: 'skip', why: `source ${plugin}: ${f.reason.element}:${f.reason.name}` }
      }
    } else {
      await this.s.sourceOk(plugin)
    }
    this.facts.set(key, f)
    return { kind: 'fact', fact: f }
  }

  all(): FactValue[] {
    return [...this.facts.values()]
  }

  byType(): Record<string, FactValue> {
    const o: Record<FactTypeName, FactValue> = {}
    for (const f of this.facts.values()) o[f.type] = f
    return o
  }
}
