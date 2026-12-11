import { randomUUID } from 'node:crypto'
import type { ArtifactStore } from '../../edges/sto/artifact.store'
import type { LedgerStore } from '../../edges/sto/ledger.store'
import type { PluginHost, RuleFacts } from '../../visit/ph'
import type { Conclusion, FactBag, JsonValue, PluginId } from '../../visit/ph/sdk'
import { DEFAULT_COUNTERS, type LoopAccounting } from '../la/loop-accounting'
import type {
  ChargeContext,
  CounterCharge,
  EscalationTarget,
  LaPreview,
  ResetRequest,
  ResolvedCounterDecl,
} from '../la/la.types'
import {
  refString,
  type ResolvedEffect,
  type ResolvedStation,
  type ResolvedWorkflow,
} from '../wfr/resolved'
import type { ReopenSpec, RuleExpr } from '../wfr/workflow-source'
import { audience } from '../wfr/workflow-registry'
import {
  ENG_ELEMENT,
  SCHEMA_VERSION,
  type DeferralCause,
  type EffectEvidence,
  type HoldEvidence,
  type HoldReason,
  type HoldRow,
  type MoveRequest,
  type MoveResult,
  type OnFailAtom,
  type OutboxRow,
  type PendingItemDraft,
  type ReleaseTarget,
  type ResolvedRoute,
  type RunRow,
} from './eng.types'
import { loadArtifact, runInternalEffect } from './internal-effect'
import {
  idemKeyOf,
  InTxEffectFailed,
  type InTxStep,
  type MovePlan,
  type OutboxInsert,
} from './move-plan'
import { sha256Hex } from '../../core/util/sha256'
import { isUuid } from '../../core/util/uuid'
import type { Queryable } from '../shell'

// decide() (ENG §5.2): reads only, returns the MovePlan (or a no-write result). Branches only on
// stationIndex flags, StationRole traits and declared fields, never on station / workflow / plugin
// ids (EI-7, FF-02).

export interface DecideDeps {
  tx: Queryable
  ph: PluginHost
  la: LoopAccounting
  ledger: LedgerStore
  artifacts: ArtifactStore
  inOutage: (subject: string) => boolean
  remindTimezone: string
  multiRepo: boolean // WORKFLOW_MULTI_REPO (K-280)
}

/** No-write outcome: unwinds decide() (deferred, noop, refused, limitReached …). */
export class Short {
  constructor(readonly result: MoveResult) {}
}
class RuleError extends Error {
  constructor(
    readonly reason: string,
    readonly detail: string,
  ) {
    super(`${reason}: ${detail}`)
  }
}

export const HOLD_RANK: Record<HoldReason, number> = {
  stopped: 4,
  failure: 3,
  outOfRepo: 3,
  limit: 3,
  decision: 2,
  question: 1,
  interrupt: 1,
  awaiting: 1,
}
const DISPATCH_SUBJECTS = ['cluster', 'gitlab-git'] as const
const PLAN_MEMBER_MOVED = 'plan-member-moved' // engine-reserved Signal (WFR §5.4, G-18)

/** §5.3, pure (K-195). */
export function releaseTarget(
  reason: HoldReason,
  ev: HoldEvidence,
  v: Pick<ResolvedWorkflow, 'holdRelease'>,
): ReleaseTarget {
  for (const row of v.holdRelease.targets) {
    if (row.reason !== reason) continue
    if (row.counter !== undefined && row.counter !== ev.counter?.event) continue
    if (row.fault !== undefined && row.fault !== ev.fault) continue
    if (row.effect !== undefined && row.effect !== ev.effect?.name) continue
    if (row.atStation !== undefined && row.atStation !== ev.station) continue
    if (row.target === 'sendbackTarget') {
      if (!ev.route) continue
      return { kind: 'sendbackTarget', station: ev.route.target }
    }
    if (row.target === 'originalVisit') return { kind: 'originalVisit' }
    return {
      kind: 'station',
      station: row.target.station,
      ...(row.target.reopen ? { reopen: row.target.reopen } : {}),
    }
  }
  if (reason === 'failure' && ev.effect?.outboxId)
    return { kind: 'redoEffect', outboxId: ev.effect.outboxId }
  return { kind: 'originalVisit' }
}

const parseReason = (s: string): { element: string; name: string } => {
  const i = s.lastIndexOf(':')
  return i < 0
    ? { element: ENG_ELEMENT, name: s }
    : { element: s.slice(0, i), name: s.slice(i + 1) }
}

/** A Repeat's `over` value as a list of instances: an array, or an object holding one (e.g. `{levels: [...]}`). */
function overList(v: unknown): unknown[] {
  if (Array.isArray(v)) return v
  if (v && typeof v === 'object') for (const x of Object.values(v)) if (Array.isArray(x)) return x
  return []
}

export class Decider {
  readonly plan: MovePlan
  private readonly cur: RunRow
  private h0: HoldRow | null
  private readonly charges: CounterCharge[] = []
  private readonly resets: ResetRequest[] = []
  private readonly outboxIds = new Map<number, OutboxRow>()

  constructor(
    private readonly d: DecideDeps,
    private readonly run: RunRow,
    private readonly v: ResolvedWorkflow,
    openHold: HoldRow | null,
    private readonly eventKey: string | null,
  ) {
    this.cur = { ...run, pending_effects: [...run.pending_effects] }
    this.h0 = openHold
    this.plan = {
      expectedVersion: run.version,
      run: this.cur,
      history: null,
      holdClose: [],
      holdInsert: null,
      la: null,
      fire: null,
      deadlines: [],
      inTx: [],
      decision: false,
      outbox: [],
      cancelled: [],
      resumed: [],
      deferral: null,
      result: { kind: 'recorded' },
      actRows: 0,
    }
  }

  // ------------------------------------------------------------------ entry

  async decide(
    req:
      | Exclude<MoveRequest, { kind: 'undelivered' }>
      | { kind: 'undelivered'; runId: string; entryKey: string; of: string; error: string }
      | InTxAbortRequest,
  ): Promise<MovePlan> {
    const r = this.cur
    await this.loadPlanFact()
    await this.loadRunContext()
    if (req.kind === 'effectOutcome') {
      const o = await this.outboxRow(req.outboxId)
      if (o.subject_kind === 'pendingItem') return this.finish(await this.itemOutcome(req, o))
      if (r.state === 'done' || r.state === 'cancelled')
        return this.finish(await this.endedOutcome(req, o))
    }
    if (r.state === 'done' || r.state === 'cancelled')
      throw new Short({ kind: 'noop', why: 'alreadyTerminal' })
    if (r.schema_version !== SCHEMA_VERSION) {
      await this.holdPlan(
        'failure',
        this.errEv('undecodable-record', `schema_version ${r.schema_version}`),
      )
      return this.finish()
    }
    if (!this.st(r.station)) {
      await this.holdPlan(
        'failure',
        this.errEv('station-missing', `${r.station} not in ${refString(this.v.ref)}`),
      )
      return this.finish()
    }
    if (
      r.state === 'held' &&
      (req.kind === 'conclude' ||
        req.kind === 'phasePassed' ||
        (req.kind === 'charge' && req.onLimit !== 'report') ||
        (req.kind === 'sendback' && req.origin === 'locator'))
    ) {
      throw this.deferOpenHold()
    }
    switch (req.kind) {
      case 'signal':
        await this.signal(req.signal, req.facts, req.charges ?? [], req.resets ?? [])
        break
      case 'conclude':
        await this.conclude(req)
        break
      case 'phasePassed':
        await this.phasePassed(req)
        break
      case 'hold':
        await this.holdReq(req)
        break
      case 'charge':
        await this.chargeReq(req)
        break
      case 'sendback':
        await this.sendback(
          req.route,
          req.charges ?? [],
          req.evidence,
          req.origin === 'human' ? 'person' : 'engine',
        )
        break
      case 'release':
        await this.release(req)
        break
      case 'human':
        await this.human(req)
        break
      case 'dispatch':
        await this.dispatchReq()
        break
      case 'deadline':
        await this.deadline(req)
        break
      case 'effectOutcome':
        await this.effectOutcome(req, await this.outboxRow(req.outboxId))
        break
      case 'interruptRequest':
        r.interrupt_request = req.upstream
        this.history('interruptRequested', r.station, r.station, { upstream: req.upstream })
        this.plan.result = { kind: 'recorded' }
        break
      case 'undelivered':
        await this.effectRetryCharge(null, `core/engine:undelivered`, req.error, 'undelivered')
        break
      case 'inTxAbort':
        await this.effectRetryCharge(req.effect, req.refusal, req.refusal, 'effectRetry')
        break
    }
    return this.finish()
  }

  private finish(_?: unknown): MovePlan {
    if (this.charges.length || this.resets.length) {
      this.plan.la = {
        charges: this.charges,
        resets: this.resets,
        ctx: this.ctx(this.laOnFail ?? 'escalate'),
      }
    }
    return this.plan
  }

  // ------------------------------------------------------------------ helpers

  private st(id: string): ResolvedStation | undefined {
    return this.v.stations.find((s) => s.id === id)
  }
  private station(): ResolvedStation {
    const s = this.st(this.cur.station)
    if (!s) throw new Error(`station ${this.cur.station} missing`)
    return s
  }
  private traits(s: ResolvedStation) {
    return this.v.stationRoles.find((x) => x.name === s.role)?.traits ?? {}
  }
  traitsHas(s: ResolvedStation, capability: string): boolean {
    return (this.traits(s).capabilities ?? []).includes(capability as never)
  }
  /** Set when this move must run the Plan relay (§6.1); RunEngine runs it in the same transaction. */
  relay: 'created' | 'memberMoved' | null = null
  private outcomeEvidence: Record<string, unknown> | null = null
  private ignoredEffect: Record<string, unknown> | null = null // an onFail-ignore Effect that failed in this move
  private planFact: JsonValue | undefined

  private async loadPlanFact(): Promise<void> {
    const { rows } = await this.d.tx.query<{ is_lead: boolean; members: JsonValue }>(
      `select p.lead_run_id = $1 as is_lead,
              coalesce(jsonb_agg(jsonb_build_object('groupId', m.group_id, 'runId', m.run_id, 'repo', m.repo, 'state', r.state,
                       'station', r.station, 'noRunReason', m.no_run_reason)) filter (where m.plan_id is not null), '[]') as members
         from plan p left join plan_member m on m.plan_id = p.id left join run r on r.id = m.run_id
        where p.lead_run_id = $1 or p.id = $2 group by p.id, p.lead_run_id limit 1`,
      [this.run.id, this.run.plan_id],
    )
    if (rows[0])
      this.planFact = {
        isLead: rows[0].is_lead,
        isMember: !rows[0].is_lead,
        members: rows[0].members,
      }
  }

  private humanGates(s: ResolvedStation) {
    return s.phases.flatMap((p) => p.gates).filter((g) => g.kind === 'human')
  }
  private gatingHumanGate(s: ResolvedStation): string | null {
    return this.humanGates(s).find((g) => g.force === 'gating' && !g.human?.detached)?.id ?? null
  }
  private detachedHumanGate(s: ResolvedStation): string | null {
    return this.humanGates(s).find((g) => g.human?.detached)?.id ?? null
  }

  ctx(effectOnFail?: OnFailAtom): ChargeContext {
    const s = this.st(this.cur.station)
    const declared = (this.v.counterTable[this.cur.station] ?? {}) as unknown as Record<
      string,
      ResolvedCounterDecl
    >
    const table: ChargeContext['counterTable'] = { ...DEFAULT_COUNTERS }
    for (const [k, c] of Object.entries(declared)) {
      table[k as keyof typeof table] = {
        ...c,
        dedupe: c.dedupe ? 'questionFingerprint' : undefined,
      } as ResolvedCounterDecl
    }
    return {
      runId: this.run.id,
      station: this.cur.station,
      entryKey: this.cur.entry_key,
      version: refString(this.v.ref),
      counterTable: table,
      hasGatingHumanGate: !!(s && this.gatingHumanGate(s)),
      hasDetachedHumanGate: !!(s && this.detachedHumanGate(s)),
      effectOnFail,
    }
  }

  private laOnFail: OnFailAtom | undefined
  private async preview(charges: CounterCharge[], effectOnFail?: OnFailAtom): Promise<LaPreview> {
    if (!charges.length) return { rows: [] }
    if (effectOnFail !== undefined) this.laOnFail = effectOnFail
    return this.d.la.preview(
      this.d.tx,
      [...this.charges, ...charges],
      [],
      this.ctx(effectOnFail ?? this.laOnFail ?? 'escalate'),
    )
  }

  private errEv(name: string, raw: string, kind: HoldEvidence['kind'] = 'failure'): HoldEvidence {
    return { kind, error: { element: ENG_ELEMENT, failureReason: `${ENG_ELEMENT}:${name}`, raw } }
  }

  private history(
    kind: string,
    from: string | null,
    to: string | null,
    payload: Record<string, unknown> = {},
    opts: { noEventKey?: boolean; by?: { kind: 'person' | 'engine'; who: string | null } } = {},
  ): void {
    this.plan.history = {
      kind,
      from,
      to,
      entryKey: this.cur.entry_key,
      eventKey: opts.noEventKey ? null : this.eventKey,
      byKind: opts.by?.kind ?? 'engine',
      by: opts.by?.who ?? null,
      // a move's one history row keeps an ignored Effect failure even when the move goes on (enter, …)
      payload: this.ignoredEffect ? { ...payload, ignoredEffect: this.ignoredEffect } : payload,
    }
    if (!opts.noEventKey && this.eventKey) this.cur.last_event_key = this.eventKey
  }

  private async outboxRow(id: number): Promise<OutboxRow> {
    const hit = this.outboxIds.get(id)
    if (hit) return hit
    const { rows } = await this.d.tx.query<OutboxRow>(`select * from outbox where id = $1`, [id])
    if (!rows[0]) throw new Error(`outbox row ${id} not found`)
    this.outboxIds.set(id, rows[0])
    return rows[0]
  }

  private bag(facts?: RuleFacts, runExtra?: Record<string, unknown>): FactBag {
    const base: RuleFacts = facts ?? {
      run: {
        id: this.run.id,
        station: this.cur.station,
        state: this.cur.state,
        visitStage: this.cur.visit_stage,
        repeat: this.repeatCurrent as unknown as JsonValue,
        mergeSha: this.mergeSha,
        entryKey: this.cur.entry_key,
        workflow: refString(this.v.ref),
        repo: this.run.repo,
      },
      counters: {},
      config: {},
      ...(this.planFact !== undefined ? { plan: this.planFact } : {}),
    }
    const rf: RuleFacts = runExtra
      ? {
          ...base,
          run: {
            ...((base.run ?? {}) as Record<string, JsonValue>),
            ...(runExtra as Record<string, JsonValue>),
          },
        }
      : base
    return this.d.ph.ruleFactBag(rf)
  }

  /** Repeat progress for the generated Repeat Transitions; marks the finishing instance done (in-tx). */
  private async repeatProgress(signal: string): Promise<Record<string, unknown> | undefined> {
    const reps = this.v.repeats.filter(
      (rp) => rp.body[rp.body.length - 1] === this.cur.station && rp.exitSignal === signal,
    )
    if (!reps.length) return undefined
    const out: Record<string, { remaining: number }> = {}
    for (const rp of reps) {
      const { rows } = await this.d.tx.query<{
        expansion_entry_key: string
        index: number
        state: string
      }>(
        `select expansion_entry_key, index, state from repeat_instance where run_id = $1 and repeat_id = $2
           and expansion_entry_key = (select expansion_entry_key from repeat_instance where run_id = $1 and repeat_id = $2
                                       order by expansion_entry_key desc limit 1)
         order by index`,
        [this.run.id, rp.id],
      )
      const open = rows.filter((x) => x.state === 'pending' || x.state === 'running')
      out[rp.id] = { remaining: Math.max(0, open.length - 1) }
      const cur = open[0]
      if (cur) {
        const runId = this.run.id
        this.plan.inTx.push({
          name: `repeat:${rp.id}:done`,
          run: async (tx) => {
            await tx.query(
              `update repeat_instance set state = 'done' where run_id = $1 and repeat_id = $2
                            and expansion_entry_key = $3 and index = $4`,
              [runId, rp.id, cur.expansion_entry_key, cur.index],
            )
          },
        })
      }
    }
    return { repeats: out }
  }

  private evalExpr(e: RuleExpr | undefined, bag: FactBag): boolean {
    if (!e) return true
    if ('all' in e) return e.all.every((x) => this.evalExpr(x, bag))
    if ('any' in e) return e.any.some((x) => this.evalExpr(x, bag))
    if ('not' in e) return !this.evalExpr(e.not, bag)
    const out = this.d.ph.evalRule(e.plugin as PluginId, bag, (e.params ?? {}) as JsonValue)
    if (out.kind === 'value') return out.value
    throw new RuleError(
      `${out.reason.element}:${out.reason.name}`,
      out.kind === 'error' ? out.detail.message : `fact ${out.fact} failed`,
    )
  }

  private effectsWhen(
    s: ResolvedStation,
    when: (w: ResolvedEffect['when']) => boolean,
    bag: FactBag,
  ): ResolvedEffect[] {
    return s.effects.filter((e) => when(e.when) && this.evalExpr(e.rule, bag))
  }

  private isInTx(e: ResolvedEffect): boolean {
    return e.target === 'internal' && e.onFail.default === 'retry'
  }

  /** Splits Effects into in-tx steps (EI-8) and outbox rows; returns the outbox idem keys. */
  private placeEffects(
    effects: ResolvedEffect[],
    opts: {
      entryKey: string
      hashOf: (e: ResolvedEffect) => string
      act?: { gate: string; action: string }
      routes?: Record<string, ResolvedRoute>
      subject?: { kind: 'run' | 'pendingItem' | 'plan'; id: string }
      params?: Record<string, unknown>
      members?: Array<{ runId: string; entryKey: string }>
      conclusion?: Conclusion | null
    },
  ): string[] {
    const keys: string[] = []
    for (const e of effects) {
      const hash = opts.hashOf(e)
      const subject = opts.subject ?? { kind: 'run' as const, id: this.run.id }
      if (this.isInTx(e)) {
        this.plan.inTx.push(
          this.inTxEffect(
            e,
            opts.entryKey,
            hash,
            { ...this.runParams(), ...(opts.params ?? {}) },
            opts.conclusion ?? null,
          ),
        )
        continue
      }
      const row: OutboxInsert = {
        consumer: e.target === 'internal' ? 'eng' : 'ext',
        kind: 'effect',
        subjectKind: subject.kind,
        subjectId: subject.id,
        entryKey: opts.entryKey,
        bound: subject.kind === 'pendingItem' ? 'none' : 'visit',
        effectName: e.name,
        artifactHash: hash,
        payload: {
          effector: {
            plugin: e.effector.plugin,
            major: e.effector.major ?? null,
            fingerprint: this.v.plugins[e.effector.plugin]?.fingerprint ?? null,
          },
          params: { ...(e.effector.params ?? {}), ...this.runParams(), ...(opts.params ?? {}) },
          artifact: e.from && hash ? { type: e.from.type, hash: hash.split('|')[0] } : null,
          conclusion: opts.conclusion ?? null,
          mergeSha: this.mergeSha,
          when: e.when,
          confirm: e.confirm,
          expect: e.expect,
          onFail: e.onFail,
          compensate: e.compensate ?? null,
          from: e.from ?? null,
          route: opts.routes?.[e.name] ?? null,
          correlationId: `${this.run.id}/${opts.entryKey}`,
          station: this.cur.station,
          ticketRef: this.run.ticket_ref,
          repo: this.run.repo,
          ...(opts.members ? { members: opts.members } : {}),
        },
        onFail: e.onFail as unknown as Record<string, unknown>,
        ...(opts.act ? { act: opts.act } : {}),
      }
      this.plan.outbox.push(row)
      if (opts.act) this.plan.actRows++
      keys.push(idemKeyOf(row))
    }
    return keys
  }

  private inTxEffect(
    e: ResolvedEffect,
    entryKey: string,
    hash: string,
    params?: Record<string, unknown>,
    conclusion: Conclusion | null = null,
  ): InTxStep {
    const run = this.run
    const v = this.v
    const d = this.d
    const writerStation = this.cur.station
    return {
      name: e.name,
      run: async (tx) => {
        const artifact =
          e.from && hash ? await loadArtifact(tx, d.artifacts, run.id, e.from.type, hash) : null
        await runInternalEffect({
          ph: d.ph,
          ledger: d.ledger,
          tx,
          v,
          run,
          effect: e,
          entryKey,
          artifactHash: hash,
          writerStation,
          multiRepo: d.multiRepo,
          artifact,
          params,
          conclusion,
        })
      },
    }
  }

  private artifactHashFor(artifacts: Array<{ type: string; hash: string }> | undefined) {
    return (e: ResolvedEffect): string =>
      e.from ? (artifacts?.find((a) => a.type === e.from?.type)?.hash ?? '') : ''
  }

  private pendingAdd(keys: string[]): void {
    for (const k of keys)
      if (!this.cur.pending_effects.includes(k)) this.cur.pending_effects.push(k)
  }

  private deferOpenHold(): Short {
    const h = this.h0
    return new Short({
      kind: 'deferred',
      cause: h
        ? { kind: 'openHold', holdId: h.id, reason: h.reason }
        : { kind: 'visitStage', stage: 'effecting' },
    })
  }

  // ------------------------------------------------------------------ holdPlan (rank rule, fix-4)

  async holdPlan(
    reason: HoldReason,
    ev: HoldEvidence,
    opts: {
      awaits?: HoldRow['awaits']
      historyKind?: string
      noEventKey?: boolean
      deadline?: { after: string; onExpire: 'remind' }
    } = {},
  ): Promise<string> {
    const r = this.cur
    const h0 = this.h0
    const evidence: HoldEvidence = {
      ...ev,
      station: r.station,
      version: refString(this.v.ref),
      entryKey: r.entry_key,
    }
    if (h0) {
      if (h0.reason === 'stopped' || HOLD_RANK[reason] < HOLD_RANK[h0.reason])
        throw this.deferOpenHold()
      const { superseded: inner, ...h0ev } = h0.evidence
      evidence.superseded = [{ holdId: h0.id, reason: h0.reason, evidence: h0ev }, ...(inner ?? [])]
      this.plan.holdClose.push({ holdId: h0.id, byKind: 'superseded', by: null })
      this.plan.deadlines.push({ cancel: { kind: 'hold', holdId: h0.id } })
      this.h0 = null
    }
    const id = randomUUID()
    r.hold_seq += 1
    r.state = 'held'
    this.plan.holdInsert = {
      id,
      entryKey: r.entry_key,
      reason,
      evidence,
      awaits: reason === 'awaiting' ? (opts.awaits ?? null) : null,
      releaseTarget: releaseTarget(reason, evidence, this.v),
      seq: r.hold_seq,
      eventKey: opts.noEventKey ? null : this.eventKey,
    }
    this.holdEvidenceRefs(id, evidence)
    // G-08: the station's onHold Effects, keyed by the new Hold.
    const s = this.st(r.station)
    if (s) {
      const eff = this.effectsWhen(
        s,
        (w) => typeof w === 'object' && 'onHold' in w && w.onHold === reason,
        this.bag(),
      )
      this.placeEffects(eff, { entryKey: r.entry_key, hashOf: () => id })
    }
    const dl = opts.deadline ?? this.v.holdRelease.deadline[reason]
    if (dl && (dl.onExpire === 'remind' || dl.onExpire === 'dispose')) {
      const decl = dl as {
        after: string
        onExpire: 'remind' | 'dispose'
        dispose?: 'reclaimWorkspace' | 'dropPendingItem'
        audience?: string[]
      }
      this.plan.deadlines.push({
        schedule: {
          runId: this.run.id,
          subject: { kind: 'hold', holdId: id },
          after: decl.after,
          onExpire: decl.onExpire,
          ...(decl.dispose ? { dispose: decl.dispose } : {}),
          audience: audience(this.v, r.station, undefined, [
            ...(ev.owner ?? []),
            ...(decl.audience ?? []),
          ]),
        },
      })
    }
    this.history(
      opts.historyKind ?? 'hold',
      r.station,
      r.station,
      { reason, holdId: id },
      { noEventKey: opts.noEventKey },
    )
    this.plan.result =
      opts.historyKind === 'noTransition'
        ? { kind: 'noTransition', holdId: id }
        : { kind: 'held', holdId: id, reason }
    return id
  }

  /** K-095: a Hold that cites Artifacts holds a reference on each, so retention never reclaims its evidence. */
  private holdEvidenceRefs(holdId: string, ev: HoldEvidence): void {
    const ids = (ev.artifacts ?? []).filter(isUuid)
    const up = ev.upstream
    if (!ids.length && !up) return
    const artifacts = this.d.artifacts
    const runId = this.run.id
    this.plan.inTx.push({
      name: 'holdEvidenceRef',
      run: async (tx) => {
        const { rows } = await tx.query<{ id: string }>(
          `select id from artifact where state = 'stored' and (id = any($1::uuid[])
            or ($2::text is not null and station = $2 and type = $3 and sha256 = $4
                and (run_id = $5 or run_id = (select p.lead_run_id from plan p join run r on r.plan_id = p.id where r.id = $5))))`,
          [
            ids,
            up?.artifact.station ?? null,
            up?.artifact.type ?? null,
            up?.version ?? null,
            runId,
          ],
        )
        for (const r of rows)
          await artifacts.addRef(r.id, { kind: 'hold-evidence', id: holdId }, tx)
      },
    })
  }

  private async noTransitionPlan(signal: string): Promise<void> {
    await this.holdPlan(
      'failure',
      {
        kind: 'noTransition',
        signal: { name: signal, eventKey: this.eventKey ?? '' },
        error: {
          element: ENG_ELEMENT,
          failureReason: `${ENG_ELEMENT}:no-transition`,
          raw: `no Transition from ${this.cur.station} on ${signal}`,
        },
      },
      { historyKind: 'noTransition', noEventKey: true },
    )
  }

  /** Where a reached Limit goes (LA destination). */
  private async toTarget(t: EscalationTarget, ev: HoldEvidence, o?: OutboxRow): Promise<void> {
    switch (t.kind) {
      case 'hold':
        await this.holdPlan(t.reason, ev)
        return
      case 'outerGate':
        await this.holdPlan('limit', ev)
        return
      case 'effectOnFail':
        if (o) {
          await this.applyOnFail(t.onFail as OnFailAtom, o, ev.effect?.refusal)
        } else {
          await this.holdPlan('failure', ev)
        }
        return
      case 'pendingItem': {
        // fix-3: a pendingItem destination concludes the Visit as accepted with the evidence as a PendingItem.
        const s = this.station()
        await this.concludeCore({
          pendingItems: [
            {
              station: s.id,
              from: {},
              findings: [ev],
              actions: (s.pendingItems?.actions ?? []).map((a) => a.name),
            },
          ],
        })
      }
    }
  }

  // ------------------------------------------------------------------ enterPlan / dispatch

  private async enterPlan(
    target: string,
    reopen: ReopenSpec | undefined,
    opts: {
      viaSendback: boolean
      cause: string
      findings?: unknown
      by?: { kind: 'person' | 'engine'; who: string | null }
    },
  ): Promise<void> {
    const r = this.cur
    const prev = r.station
    const ts = this.st(target)
    if (!ts) {
      await this.holdPlan(
        'failure',
        this.errEv('station-missing', `${target} not in ${refString(this.v.ref)}`),
      )
      return
    }
    if (this.h0) {
      this.plan.holdClose.push({ holdId: this.h0.id, byKind: 'visitLeft', by: null })
      this.plan.deadlines.push({ cancel: { kind: 'hold', holdId: this.h0.id } })
      this.h0 = null
    }
    r.visit_seq += 1
    r.entry_key = `${this.run.id}/${r.visit_seq}`
    r.station = target
    r.dispatch_gen += 1
    r.pending_effects = []
    r.visit_stage = 'working'
    r.entry_findings = opts.findings ?? null
    r.state = 'active'
    if (target !== prev) this.resets.push({ cause: 'entryFromOtherStation' })
    if (!opts.viaSendback) this.resets.push({ cause: 'forwardExit', from: prev, to: target })
    const idx = this.v.stationIndex[target]
    if (idx?.terminal) {
      r.state = 'done'
      r.terminal_kind = idx.terminal
      const runId = this.run.id
      const artifacts = this.d.artifacts
      this.plan.inTx.push({
        name: 'markRunEnded',
        run: async (tx) => {
          const { rows } = await tx.query<{ t: string }>(`select now()::text as t`)
          r.ended_at = rows[0].t
          await tx.query(`update run set ended_at = now() where id = $1`, [runId])
          await artifacts.markRunEnded(runId, rows[0].t, tx)
        },
      })
    }
    this.history(
      'enter',
      prev,
      target,
      { entryCause: opts.cause, reopen: reopen ?? null },
      { by: opts.by },
    )
    this.plan.result = { kind: 'moved', toStation: target, entryKey: r.entry_key, outbox: [] }
    this.repeatExpand(prev, target)
    const bag = this.bag()
    this.placeEffects(
      this.effectsWhen(ts, (w) => w === 'onEnter', bag),
      { entryKey: r.entry_key, hashOf: () => '' },
    )
    this.projection(ts)
    if (!idx?.terminal) await this.dispatchDecision('enter', reopen)
  }

  /** createRun: the first entry (entryKey <runId>/1). */
  async enterFirst(by: { kind: 'person' | 'engine'; who: string | null }): Promise<MovePlan> {
    await this.enterPlan(this.cur.station, undefined, { viaSendback: true, cause: 'dispatch', by })
    return this.finish()
  }

  /** actOnPendingItem: the action's act Effects (internal in-tx, external to the outbox, subject the item). */
  pendingItemActs(effects: ResolvedEffect[], itemId: string, actionKey: string): number {
    return this.placeEffects(effects, {
      entryKey: this.cur.entry_key,
      subject: { kind: 'pendingItem', id: itemId },
      hashOf: (e) => `${this.artifactHashFor(undefined)(e)}|${actionKey}`,
    }).length
  }

  /** K-229: ticket projection of the current station's status; synthetic tickets have none. */
  private projection(s: ResolvedStation): void {
    const status = this.traits(s).ticketProjection
    const r = this.cur
    if ((!status && !r.projection_due) || this.run.ticket_synthetic) return
    r.projection_due = false
    this.plan.outbox.push({
      consumer: 'ext',
      kind: 'effect',
      subjectKind: 'run',
      subjectId: this.run.id,
      entryKey: r.entry_key,
      bound: 'visit',
      effectName: 'ticket-projection',
      artifactHash: `p${Number(this.run.version) + 1}`,
      payload: {
        projection: {
          ticketRef: this.run.ticket_ref,
          state: status ?? s.id,
          round: Number(this.run.version) + 1,
        },
      },
      onFail: { default: 'ignore', byReason: {} },
    })
  }

  /** K-270: one expansion per entry into a Repeat body from outside. */
  private repeatExpand(prev: string, target: string): void {
    for (const rp of this.v.repeats) {
      if (rp.body[0] !== target || rp.body.includes(prev)) continue
      const runId = this.run.id
      const entryKey = this.cur.entry_key
      const prefetched = this.overValues(rp.over.plugin)
      const d = this.d
      const run = this.run
      const station = target
      const visitSeq = this.cur.visit_seq
      this.plan.inTx.push({
        name: `repeat:${rp.id}`,
        run: async (tx) => {
          let items = prefetched
          if (!items.length) {
            // No pre-fetched 'over' fact (an engine-made entry): read the Source here (ENG → PH, read only).
            const { rows } = await tx.query<{ t: string }>(
              `select to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as t`,
            )
            const f = await d.ph.invokeSource(
              rp.over.plugin as PluginId,
              {
                meta: {
                  runId: run.id,
                  entryKey,
                  attemptId: null,
                  correlationId: `${run.id}/${entryKey}`,
                  now: rows[0].t,
                },
                run: {
                  id: run.id,
                  ticket: { system: 'ticket', key: run.ticket_ref },
                  repo: run.repo,
                  planId: run.plan_id,
                },
                visit: { entryKey, station, n: visitSeq, reentry: false },
                unit: null,
                ref: { kind: 'change', sha: null },
                params: (rp.over.params ?? {}) as JsonValue,
                deadline: new Date(Date.parse(rows[0].t) + 5000).toISOString(),
                signal: AbortSignal.timeout(5000),
              },
              {
                ledgerRead: d.ledger.ledgerReadView(),
                artifactRead: d.artifacts.artifactReadView(run.id),
              },
            )
            if (f.state === 'failed')
              throw new InTxEffectFailed(`repeat:${rp.id}`, `${f.reason.element}:${f.reason.name}`)
            items = f.state === 'content' ? overList(f.value) : []
          }
          let i = 0
          for (const params of items) {
            await tx.query(
              `insert into repeat_instance (run_id, repeat_id, expansion_entry_key, index, params, state)
             values ($1, $2, $3, $4, $5, 'pending') on conflict do nothing`,
              [runId, rp.id, entryKey, i++, JSON.stringify(params)],
            )
          }
        },
      })
    }
  }
  private repeatFacts: RuleFacts | undefined
  private overValues(plugin: string): unknown[] {
    // The 'over' Source result pre-fetched in the move's facts (SWP), by the fact type the Source produces.
    const m = this.d.ph.entry(plugin as PluginId)?.plugin.manifest
    const type = m && m.slot === 'Source' ? m.produces.name : null
    for (const f of Object.values(this.repeatFacts?.inputs ?? {})) {
      if (f && f.state === 'content' && (!type || f.type === type)) {
        const list = overList(f.value)
        if (list.length) return list
      }
    }
    return []
  }

  /** The current Repeat instance of the station's body (`params.level` for S5, `core.run@1.repeat`). */
  private repeatCurrent: { id: string; index: number; params: JsonValue } | null = null
  /** The merge commit a downstream station pins to (the latest applied outcome evidence carrying mergeSha). */
  private mergeSha: string | null = null
  private async loadRunContext(): Promise<void> {
    const ids = this.v.repeats.filter((rp) => rp.body.includes(this.cur.station)).map((rp) => rp.id)
    if (ids.length) {
      const { rows } = await this.d.tx.query<{
        repeat_id: string
        index: number
        params: JsonValue
      }>(
        `select repeat_id, index, params from repeat_instance where run_id = $1 and repeat_id = any($2) and state in ('pending','running')
          order by expansion_entry_key desc, index limit 1`,
        [this.run.id, ids],
      )
      if (rows[0])
        this.repeatCurrent = { id: rows[0].repeat_id, index: rows[0].index, params: rows[0].params }
    }
    const { rows } = await this.d.tx.query<{ sha: string | null }>(
      `select payload->'evidence'->>'mergeSha' as sha from run_history where run_id = $1 and payload->'evidence' ? 'mergeSha'
        order by seq desc limit 1`,
      [this.run.id],
    )
    this.mergeSha = rows[0]?.sha ?? null
  }

  /** Server-side Run context every Effect gets in its params (PKD/PKT `params.run`, S5 `level` / `mergeSha`). */
  private runParams(): Record<string, unknown> {
    return {
      run: {
        id: this.run.id,
        ticket: this.run.ticket_ref,
        repo: this.run.repo,
        station: this.cur.station,
        entryKey: this.cur.entry_key,
        planId: this.run.plan_id,
      },
      ...(this.repeatCurrent
        ? {
            level: this.repeatCurrent.params,
            repeat: { id: this.repeatCurrent.id, index: this.repeatCurrent.index },
          }
        : {}),
      ...(this.mergeSha ? { mergeSha: this.mergeSha } : {}),
    }
  }

  private async dispatchDecision(
    mode: 'enter' | 'resume',
    reopen?: ReopenSpec,
    extra: Record<string, unknown> = {},
  ): Promise<'dispatched' | 'deferred' | 'none' | 'already'> {
    const r = this.cur
    const idx = this.v.stationIndex[r.station]
    if (!idx?.visits) return 'none'
    if (r.dispatched_gen === r.dispatch_gen) return 'already'
    const tx = this.d.tx
    // A deferred resume keeps its mode, reopen and payload (decision, answers, upstream, credentialDecision) with the
    // deferral row, so the later SWP `dispatch` move re-sends exactly this dispatch (dispatchReq).
    const defer = (cause: DeferralCause): 'deferred' => {
      r.deferral_cause = cause
      this.plan.deferral = {
        entryKey: r.entry_key,
        cause,
        gen: r.dispatch_gen,
        mode,
        reopen: reopen ?? null,
        extra,
      }
      return 'deferred'
    }
    const dh = await tx.query<{ is_on: boolean; reason: string }>(
      `select is_on, reason from dispatch_hold where workflow_name = $1`,
      [this.v.ref.name],
    )
    if (dh.rows[0]?.is_on) return defer({ kind: 'dispatchHold', reason: dh.rows[0].reason })
    if (await this.d.la.costExhausted(tx, this.run.id)) {
      await this.holdPlan('limit', { kind: 'cost', budget: 'cost' })
      return 'deferred'
    }
    const disk = await tx
      .query<{
        level: string
      }>(
        `select level from sto_disk_pressure where to_regclass('sto_disk_pressure') is not null limit 1`,
      )
      .catch(() => ({ rows: [] as Array<{ level: string }> }))
    if (disk.rows[0] && disk.rows[0].level !== 'ok')
      return defer({ kind: 'disk', level: disk.rows[0].level })
    const shedView = await tx.query<{ v: string | null }>(
      `select to_regclass('v_shed_level')::text as v`,
    )
    if (shedView.rows[0].v) {
      const shed = await tx.query<{ level: number }>(`select level from v_shed_level limit 1`)
      if ((shed.rows[0]?.level ?? 0) >= 4) return defer({ kind: 'shed', level: shed.rows[0].level })
    }
    for (const s of DISPATCH_SUBJECTS)
      if (this.d.inOutage(s)) return defer({ kind: 'outage', subject: s })
    for (const t of this.v.throttles.filter((x) => x.subject === 'dispatch')) {
      const key = t.scope === 'run' ? this.run.id : this.v.ref.name
      const u = await tx.query<{ used: number }>(
        `select used from throttle_usage where throttle = $1 and scope_key = $2 and day = current_date`,
        [t.name, key],
      )
      if ((u.rows[0]?.used ?? 0) >= t.max) return defer({ kind: 'throttled', throttle: t.name })
      this.plan.inTx.push({
        name: `throttle:${t.name}`,
        run: async (q) => {
          await q.query(
            `insert into throttle_usage (throttle, scope_key, day, used) values ($1, $2, current_date, 1)
                       on conflict (throttle, scope_key, day) do update set used = throttle_usage.used + 1`,
            [t.name, key],
          )
        },
      })
    }
    const ek = this.eventKey ?? `dispatch:${r.entry_key}:${r.dispatch_gen}`
    if (this.run.plan_id) {
      // K-287: the member's writable scope rides in the dispatch payload.
      const ws = await tx.query<{ writable_scope: JsonValue }>(
        `select writable_scope from plan_member where run_id = $1 or (plan_id = $2 and index = $3) limit 1`,
        [this.run.id, this.run.plan_id, this.run.plan_index],
      )
      if (ws.rows[0]) extra = { ...extra, writableScope: ws.rows[0].writable_scope }
    }
    this.plan.outbox.push({
      consumer: 'vex',
      kind: 'dispatch',
      subjectKind: 'run',
      subjectId: this.run.id,
      entryKey: r.entry_key,
      bound: 'visit',
      effectName: 'dispatch',
      artifactHash: ek,
      payload: {
        runId: this.run.id,
        entryKey: r.entry_key,
        station: r.station,
        reopen: reopen ?? null,
        ref: refString(this.v.ref),
        eventKey: ek,
        mode,
        backendOnly: !idx.dispatches,
        ...extra,
      },
      onFail: {},
    })
    r.dispatched_gen = r.dispatch_gen
    r.deferral_cause = null
    this.plan.deferral = null
    return 'dispatched'
  }

  // ------------------------------------------------------------------ branches

  private async signal(
    signal: string,
    facts: RuleFacts | undefined,
    charges: CounterCharge[],
    resets: ResetRequest[],
    internal = false,
  ): Promise<void> {
    const r = this.cur
    this.repeatFacts = facts
    if (signal === PLAN_MEMBER_MOVED && this.traitsHas(this.station(), 'planLead'))
      this.relay = 'memberMoved' // K-284
    const decl = this.v.signals.find((s) => s.name === signal)
    const generated = this.v.transitions.some((t) => t.signal === signal && t.origin !== 'declared')
    if (!decl && !generated) return this.noTransitionPlan(signal)
    if (!internal && r.visit_stage !== 'working' && signal !== 'ticket-cancelled') {
      throw new Short({
        kind: 'deferred',
        cause: { kind: 'visitStage', stage: r.visit_stage as 'effecting' | 'acting' },
      })
    }
    this.charges.push(...charges)
    this.resets.push(...resets)
    let bag: FactBag
    let t
    try {
      bag = this.bag(facts, await this.repeatProgress(signal))
      t = this.v.transitions.find(
        (x) =>
          (x.from === r.station || x.from === '*') &&
          x.signal === signal &&
          this.evalExpr(x.when, bag),
      )
    } catch (err) {
      if (!(err instanceof RuleError)) throw err
      await this.holdPlan('failure', {
        kind: 'failure',
        signal: { name: signal, eventKey: this.eventKey ?? '' },
        error: {
          element: parseReason(err.reason).element,
          failureReason: err.reason,
          raw: err.detail,
        },
      })
      return
    }
    // onFact Effects of every station and the workflow level (WFR §5.4 "every delivery").
    const isFact = (w: ResolvedEffect['when']) =>
      typeof w === 'object' && 'onFact' in w && w.onFact === signal
    const factEffects = [
      ...this.v.stations.flatMap((s) => this.effectsWhen(s, isFact, bag)),
      ...this.v.effects.filter((e) => isFact(e.when) && this.evalExpr(e.rule, bag)),
    ]
    const fromEntry = r.entry_key
    if (!t && decl?.unmatched === 'record') {
      this.placeEffects(factEffects, { entryKey: fromEntry, hashOf: () => this.eventKey ?? '' })
      this.history('fact', r.station, r.station, { signal })
      this.plan.result = { kind: 'recorded' }
      return
    }
    if (!t) return this.noTransitionPlan(signal)
    if (t.charge) {
      const p = await this.preview([{ event: t.charge.counter, per: 'chain', perKey: '' }])
      this.charges.push({ event: t.charge.counter, per: 'chain', perKey: '' })
      if (p.reached) {
        return this.toTarget(p.reached.target, {
          kind: 'counter',
          counter: p.reached.counter,
          signal: { name: signal, eventKey: this.eventKey ?? '' },
          route: { target: t.to, ...(t.reopen ? { reopen: t.reopen } : {}) },
        })
      }
    }
    this.placeEffects(factEffects, { entryKey: fromEntry, hashOf: () => this.eventKey ?? '' })
    await this.enterPlan(t.to, t.reopen, { viaSendback: !!t.charge, cause: 'dispatch' })
  }

  private outcomeSignal(kind: 'accepted' | 'ended'): Promise<void> {
    const s = this.station()
    return this.signal(
      s.outcomeSignals[kind] ?? kind,
      undefined,
      [],
      kind === 'accepted' ? [{ cause: 'accepted' }] : [],
      true,
    )
  }

  private async conclude(req: Extract<MoveRequest, { kind: 'conclude' }>): Promise<void> {
    this.resets.push(...(req.resets ?? []))
    if (req.skipped) return this.outcomeSignal(req.skipped.outcome)
    await this.concludeCore(req)
  }

  private async concludeCore(req: {
    artifacts?: Array<{ type: string; hash: string }>
    pendingItems?: PendingItemDraft[]
    effectRoutes?: Record<string, ResolvedRoute>
    conclusion?: Conclusion
  }): Promise<void> {
    const r = this.cur
    const s = this.station()
    const items = req.pendingItems ?? []
    const owned = new Set(
      items.length ? (s.pendingItems?.actions ?? []).flatMap((a) => a.act ?? []) : [],
    )
    const acc = this.effectsWhen(s, (w) => w === 'onAccept', this.bag()).filter(
      (e) => !owned.has(e.name),
    )
    for (const p of items) this.pendingItemStep(p)
    const keys = this.placeEffects(acc, {
      entryKey: r.entry_key,
      hashOf: this.artifactHashFor(req.artifacts),
      routes: req.effectRoutes,
      conclusion: req.conclusion ?? null,
    })
    this.pendingAdd(keys)
    if (r.pending_effects.length === 0) return this.outcomeSignal('accepted')
    r.visit_stage = 'effecting'
    this.history('accept', r.station, r.station, { pending: keys })
    this.plan.result = { kind: 'recorded' }
  }

  private pendingItemStep(p: PendingItemDraft, extra?: Record<string, unknown>): void {
    const ledger = this.d.ledger
    const la = this.d.la
    const run = this.run
    const decl = this.st(p.station)?.pendingItems
    // The item's Deadline (K-204/PI: remind the owner, or dispose) is scheduled through LA in the same move.
    const dl =
      p.deadline ??
      (decl?.deadline &&
      (decl.deadline.onExpire === 'remind' || decl.deadline.onExpire === 'dispose')
        ? (decl.deadline as {
            after: string
            onExpire: 'remind' | 'dispose'
            dispose?: 'reclaimWorkspace' | 'dropPendingItem'
            audience?: string[]
          })
        : undefined)
    const owners = audience(
      this.v,
      p.station,
      undefined,
      (dl as { audience?: string[] } | undefined)?.audience,
    )
    this.plan.inTx.push({
      name: 'createPendingItem',
      run: async (tx) => {
        const id = randomUUID()
        const deadlineId = dl
          ? await la.scheduleDeadline(tx, {
              runId: run.id,
              subject: { kind: 'pendingItem', id },
              after: dl.after,
              onExpire: dl.onExpire,
              ...(dl.onExpire === 'dispose'
                ? {
                    dispose:
                      (dl as { dispose?: 'reclaimWorkspace' | 'dropPendingItem' }).dispose ??
                      'dropPendingItem',
                  }
                : {}),
              audience: owners,
            })
          : undefined
        await ledger.createPendingItem(tx, {
          id,
          station: p.station,
          from: p.from,
          findings: extra ? [...p.findings, extra] : p.findings,
          actions: p.actions,
          runId: run.id,
          ticketRef: run.ticket_ref,
          workspaceRule: decl?.workspace,
          deadlineId,
        })
      },
    })
  }

  private async phasePassed(req: Extract<MoveRequest, { kind: 'phasePassed' }>): Promise<void> {
    const r = this.cur
    const s = this.station()
    const eff = this.effectsWhen(
      s,
      (w) => typeof w === 'object' && 'onPhase' in w && w.onPhase === req.phase,
      this.bag(),
    )
    const keys = this.placeEffects(eff, {
      entryKey: r.entry_key,
      hashOf: this.artifactHashFor(req.artifacts),
      conclusion: req.conclusion ?? null,
    })
    this.pendingAdd(keys)
    this.history('phase', r.station, r.station, { phase: req.phase, pending: keys })
    this.plan.result = { kind: 'recorded' }
  }

  private async holdReq(req: Extract<MoveRequest, { kind: 'hold' }>): Promise<void> {
    const p = await this.preview(req.charges ?? [])
    this.charges.push(...(req.charges ?? []))
    let reason: HoldReason
    let awaits = req.awaits ?? null
    if (typeof req.reason === 'object') {
      reason = 'limit'
      const t = p.reached?.target ?? this.d.la.destination(req.reason.escalate, this.ctx())
      if (t.kind === 'hold') reason = t.reason
      else if (t.kind === 'pendingItem') return this.toTarget(t, req.evidence)
    } else {
      reason = req.reason
      // EI-19: the failure class decides the reason.
      const fr = req.evidence.error?.failureReason
      const cat = fr ? this.d.ph.reason(parseReason(fr) as never) : null
      if (cat?.failureClass === 'infra-resumable') {
        reason = 'awaiting'
        awaits = req.awaits ?? cat.awaits ?? null
      } else if (cat?.failureClass === 'config') reason = 'failure'
      if (p.reached?.target.kind === 'hold') reason = p.reached.target.reason
    }
    const ev: HoldEvidence = p.reached
      ? { ...req.evidence, counter: p.reached.counter }
      : req.evidence
    await this.holdPlan(reason, ev, { awaits, deadline: req.deadline })
  }

  private async chargeReq(req: Extract<MoveRequest, { kind: 'charge' }>): Promise<void> {
    this.resets.push(...(req.resets ?? []))
    const p = await this.preview(req.charges)
    if (p.reached && req.onLimit === 'report')
      throw new Short({ kind: 'limitReached', counter: p.reached.counter })
    this.charges.push(...req.charges)
    if (p.reached && req.onLimit !== 'report') {
      return this.toTarget(p.reached.target, {
        ...req.onLimit.evidence,
        counter: p.reached.counter,
      })
    }
    this.history('counted', this.cur.station, this.cur.station, { charges: req.charges })
    this.plan.result = { kind: 'counted' }
  }

  private async sendback(
    route: ResolvedRoute,
    charges: CounterCharge[],
    findings: HoldEvidence['findings'],
    byKind: 'person' | 'engine',
  ): Promise<void> {
    const r = this.cur
    const reopen: ReopenSpec = {
      artifacts: route.reopen.artifacts,
      units: route.reopen.units[0] as ReopenSpec['units'],
    }
    if (route.targetIsSelf) {
      const p = await this.preview(charges)
      this.charges.push(...charges)
      if (p.reached)
        return this.toTarget(p.reached.target, {
          kind: 'counter',
          counter: p.reached.counter,
          findings,
        })
      return this.enterPlan(r.station, reopen, {
        viaSendback: true,
        cause: 'sendback',
        findings: findings ?? null,
        by: { kind: byKind, who: null },
      })
    }
    const counted = route.charge ? charges : []
    const p = await this.preview(counted)
    this.charges.push(...counted)
    if (p.reached) {
      return this.toTarget(p.reached.target, {
        kind: 'counter',
        counter: p.reached.counter,
        fault: route.fault ?? undefined,
        findings,
        route: { target: route.target, reopen },
      })
    }
    const t = this.v.transitions.find(
      (x) => x.from === r.station && x.signal === 'sendback' && x.to === route.target,
    )
    if (!t) return this.noTransitionPlan('sendback')
    await this.enterPlan(route.target, reopen, {
      viaSendback: true,
      cause: 'sendback',
      findings: findings ?? null,
      by: { kind: byKind, who: null },
    })
  }

  /**
   * fix-6 R2-1 + NEW-R3-2 + NEW-R3-3: a release that stays in the Visit reopens the Effects of the Holds it
   * superseded (and, for rejudge, its own Effect) whose keys the Run still waits for — except an Effect that was
   * refused: re-running a refused act without a new human decision would retry what the outside rejected.
   */
  private async reopenEffects(
    h: HoldRow,
    opts: { includeOwn: boolean; exclude?: number },
  ): Promise<void> {
    const cands = [
      ...(h.evidence.superseded ?? []).map((s) => s.evidence),
      ...(opts.includeOwn ? [h.evidence] : []),
    ]
    for (const ev of cands) {
      const eff = ev.effect
      if (!eff?.outboxId || eff.refusal || eff.outboxId === opts.exclude) continue
      const o = await this.outboxRow(eff.outboxId)
      if (!this.cur.pending_effects.includes(o.idem_key)) continue
      if (!this.plan.resumed.includes(o.id)) this.plan.resumed.push(o.id)
    }
  }

  private closeHold(h: HoldRow, by: Extract<MoveRequest, { kind: 'release' }>['by']): void {
    this.plan.holdClose.push({
      holdId: h.id,
      byKind: by.kind === 'human' ? 'person' : by.kind,
      by: by.kind === 'human' ? by.principal : null,
    })
    this.plan.deadlines.push({ cancel: { kind: 'hold', holdId: h.id } })
    this.h0 = null
    this.cur.state = 'active'
  }

  private actsFor(
    s: ResolvedStation,
    gateId: string | undefined,
    action: string,
  ): ResolvedEffect[] {
    const gate = gateId ? s.phases.flatMap((p) => p.gates).find((g) => g.id === gateId) : undefined
    const names =
      (gate?.human?.actions as Record<string, { act?: string[] } | undefined> | undefined)?.[action]
        ?.act ?? []
    return s.effects.filter((e) => names.includes(e.name))
  }

  private async release(req: Extract<MoveRequest, { kind: 'release' }>): Promise<void> {
    const r = this.cur
    const h = this.h0
    if (!h || h.id !== req.holdId) throw new Short({ kind: 'staleSignal' })
    if (req.by.kind === 'sweep' && h.reason !== 'awaiting') throw new Short({ kind: 'staleSignal' })
    if (req.by.kind === 'engine' && h.reason !== 'interrupt')
      throw new Short({ kind: 'staleSignal' })
    const byPerson =
      req.by.kind === 'human' ? { kind: 'person' as const, who: req.by.principal } : undefined
    if (h.reason === 'question') {
      const qs = h.evidence.questions ?? []
      if (!qs.every((q) => req.answers?.[q.id] !== undefined)) {
        this.history(
          'comment',
          r.station,
          r.station,
          { answers: req.answers ?? {} },
          { by: byPerson },
        )
        this.plan.result = { kind: 'recorded' }
        return
      }
      this.resets.push({ cause: 'humanAnswer' })
    }
    if (req.by.kind === 'human') this.resets.push({ cause: 'humanDecision' })
    const stage = (): 'working' | 'effecting' | 'acting' => r.visit_stage
    const actionKey = req.actionRecordId ?? this.eventKey ?? ''

    if (req.target === 'rejudge') {
      // NEW-R3-2: reopen the superseded Effects and the Hold's own Effect before the rejudge.
      await this.reopenEffects(h, { includeOwn: true })
      this.closeHold(h, req.by)
      this.plan.outbox.push({
        consumer: 'vex',
        kind: 'rejudge',
        subjectKind: 'run',
        subjectId: this.run.id,
        entryKey: r.entry_key,
        bound: 'visit',
        effectName: 'rejudge',
        artifactHash: this.eventKey ?? '',
        payload: {
          runId: this.run.id,
          entryKey: r.entry_key,
          holdId: h.id,
          actionRecordId: req.actionRecordId ?? null,
        },
        onFail: {},
      })
      this.history(
        'release',
        r.station,
        r.station,
        { holdId: h.id, target: 'rejudge' },
        { by: byPerson },
      )
      this.plan.result = {
        kind: 'released',
        target: { kind: 'rejudge' },
        outbox: [],
        stage: stage(),
      }
      return
    }

    if (req.by.kind === 'human' && req.by.action === 'accept') {
      await this.reopenEffects(h, { includeOwn: false })
      const s = this.station()
      if (h.evidence.gate) {
        const acts = this.actsFor(s, h.evidence.gate, 'accept')
        if (this.run.plan_id && acts.some((e) => e.scope === 'plan') && !req.fanout) {
          throw new Short({ kind: 'refused', why: 'planActNeedsFanout' })
        }
        this.closeHold(h, req.by)
        const params = {
          actionRecord: {
            id: req.actionRecordId ?? null,
            gate: h.evidence.gate,
            actor: req.by.principal,
            ...(req.actionRecord ?? {}),
          },
        }
        // §6.1: `scope: plan` acts of a Plan member run once for the whole fan-out (subject the Plan, key 'fanout:' + id).
        const planActs =
          this.run.plan_id && req.fanout ? acts.filter((e) => e.scope === 'plan') : []
        const runActs = acts.filter((e) => !planActs.includes(e))
        const keys = this.placeEffects(runActs, {
          entryKey: r.entry_key,
          act: { gate: h.evidence.gate, action: 'accept' },
          params,
          hashOf: (e) => `${this.artifactHashFor(undefined)(e)}|${actionKey}`,
        })
        if (planActs.length && req.fanout && this.run.plan_id) {
          const members = req.fanout.members
          const bound = sha256Hex(members.map((m) => `${m.runId}:${m.entryKey}`).join(','))
          keys.push(
            ...this.placeEffects(planActs, {
              entryKey: `fanout:${req.fanout.id}`,
              act: { gate: h.evidence.gate, action: 'accept' },
              params,
              members,
              subject: { kind: 'plan', id: this.run.plan_id },
              hashOf: () => bound,
            }),
          )
        }
        this.history(
          'release',
          r.station,
          r.station,
          { holdId: h.id, action: 'accept', gate: h.evidence.gate },
          { by: byPerson },
        )
        if (keys.length) {
          r.visit_stage = 'acting'
          this.pendingAdd(keys) // NEW-R3-8: += act keys, never an assignment
        } else {
          this.resumeWithDecision(h.evidence.gate, req.actionRecordId)
        }
        this.plan.result = {
          kind: 'released',
          target: { kind: 'accept' },
          outbox: [],
          stage: stage(),
        }
        return
      }
      this.closeHold(h, req.by)
      r.dispatch_gen += 1
      await this.dispatchDecision('resume', undefined, {
        decision: {
          gateId: null,
          outcome: 'override',
          actionRecordId: req.actionRecordId ?? null,
          findings: h.evidence.findings ?? [],
        },
      })
      this.history(
        'release',
        r.station,
        r.station,
        { holdId: h.id, action: 'accept', override: true },
        { by: byPerson },
      )
      this.plan.result = {
        kind: 'released',
        target: { kind: 'accept' },
        outbox: [],
        stage: stage(),
      }
      return
    }

    const target = releaseTarget(h.reason, h.evidence, this.v)
    if (h.reason === 'interrupt') r.interrupt_request = null
    switch (target.kind) {
      case 'originalVisit': {
        await this.reopenEffects(h, { includeOwn: false })
        this.closeHold(h, req.by)
        r.dispatch_gen += 1
        const extra: Record<string, unknown> = {}
        if (h.reason === 'interrupt' && h.evidence.upstream)
          extra.upstream = {
            artifact: h.evidence.upstream.artifact,
            version: req.upstreamVersion ?? h.evidence.upstream.version,
          }
        if (req.credentialDecision) extra.credentialDecision = req.credentialDecision
        // Level-4 answers (keyed by question fingerprint) reach VEX, which marks clarification_log answered.
        if (h.reason === 'question' && req.answers) extra.answers = req.answers
        if (r.visit_stage === 'working') await this.dispatchDecision('resume', undefined, extra)
        if (this.plan.holdInsert) break // the cost budget is still breached: the release ends in a new Hold(limit)
        this.history('release', r.station, r.station, { holdId: h.id, target }, { by: byPerson })
        this.plan.result = { kind: 'released', target, outbox: [], stage: stage() }
        break
      }
      case 'redoEffect': {
        await this.reopenEffects(h, { includeOwn: false, exclude: target.outboxId })
        this.closeHold(h, req.by)
        this.plan.resumed.push(target.outboxId)
        if (r.visit_stage === 'working') {
          r.dispatch_gen += 1
          await this.dispatchDecision('resume')
          if (this.plan.holdInsert) break
        }
        this.history('release', r.station, r.station, { holdId: h.id, target }, { by: byPerson })
        this.plan.result = { kind: 'released', target, outbox: [], stage: stage() }
        break
      }
      case 'station': {
        const t = this.v.transitions.find(
          (x) => x.from === r.station && x.signal === 'hold-released' && x.to === target.station,
        )
        if (!t) return this.noTransitionPlan('hold-released')
        await this.enterPlan(target.station, target.reopen ?? t.reopen, {
          viaSendback: false,
          cause: 'release',
          findings: h.evidence.findings ?? null,
          by: byPerson,
        })
        break
      }
      case 'sendbackTarget': {
        const t = this.v.transitions.find(
          (x) => x.from === r.station && x.signal === 'sendback' && x.to === target.station,
        )
        if (!t) return this.noTransitionPlan('sendback')
        await this.enterPlan(target.station, h.evidence.route?.reopen, {
          viaSendback: true,
          cause: 'sendback',
          findings: h.evidence.findings ?? null,
          by: byPerson,
        })
        break
      }
    }
  }

  private resumeWithDecision(gate: string, actionRecordId?: string): void {
    const r = this.cur
    r.dispatch_gen += 1
    const ek = this.eventKey ?? `resume:${r.entry_key}:${r.dispatch_gen}`
    this.plan.outbox.push({
      consumer: 'vex',
      kind: 'dispatch',
      subjectKind: 'run',
      subjectId: this.run.id,
      entryKey: r.entry_key,
      bound: 'visit',
      effectName: 'dispatch',
      artifactHash: `${ek}:${r.dispatch_gen}`,
      payload: {
        runId: this.run.id,
        entryKey: r.entry_key,
        station: r.station,
        ref: refString(this.v.ref),
        eventKey: ek,
        mode: 'resume',
        backendOnly: !this.v.stationIndex[r.station]?.dispatches,
        decision: { gateId: gate, outcome: 'accepted', actionRecordId: actionRecordId ?? null },
      },
      onFail: {},
    })
    r.dispatched_gen = r.dispatch_gen
  }

  private async human(req: Extract<MoveRequest, { kind: 'human' }>): Promise<void> {
    const r = this.cur
    const by = { kind: 'person' as const, who: req.principal }
    switch (req.action) {
      case 'advance':
        return this.signal('human-advanced', undefined, [], [{ cause: 'humanDecision' }])
      case 'kill': {
        if (this.h0)
          this.plan.holdClose.push({ holdId: this.h0.id, byKind: 'visitLeft', by: req.principal })
        r.state = 'cancelled'
        this.revoke()
        const runId = this.run.id
        const artifacts = this.d.artifacts
        this.plan.inTx.push({
          name: 'markRunEnded',
          run: async (tx) => {
            await tx.query(`update run set ended_at = now() where id = $1`, [runId])
            const { rows } = await tx.query<{ t: string }>(`select now()::text as t`)
            await artifacts.markRunEnded(runId, rows[0].t, tx)
          },
        })
        this.history('cancel', r.station, r.station, {}, { by })
        this.plan.result = { kind: 'recorded' }
        return
      }
      case 'stop':
        if (r.visit_stage !== 'working') throw new Short({ kind: 'refused', why: 'visitStage' })
        await this.holdPlan('stopped', { kind: 'stop', actor: req.principal })
        this.revoke()
        return
      case 'repin': {
        if (req.targetVersion === undefined)
          throw new Short({ kind: 'refused', why: 'repinConflict' })
        throw new RepinNeeded(req.targetVersion)
      }
      case 'comment': {
        const s = this.station()
        const acts = this.actsFor(s, this.h0?.evidence.gate, 'comment')
        this.placeEffects(acts, {
          entryKey: r.entry_key,
          act: { gate: this.h0?.evidence.gate ?? '', action: 'comment' },
          hashOf: (e) =>
            `${this.artifactHashFor(undefined)(e)}|${req.actionRecordId ?? this.eventKey}`,
        })
        this.history('comment', r.station, r.station, {}, { by })
        this.plan.result = { kind: 'recorded' }
      }
    }
  }

  /** Called by the engine after hasStation(name@target) holds (WFR is async; decide stays a plan builder). */
  repin(target: number, principal: string): void {
    const r = this.cur
    r.workflow_version = target
    this.history(
      'repin',
      r.station,
      r.station,
      { from: this.run.workflow_version, to: target },
      { by: { kind: 'person', who: principal } },
    )
    this.plan.result = { kind: 'recorded' }
  }

  private revoke(): void {
    const r = this.cur
    for (const [consumer, kind] of [
      ['vex', 'cancelVisit'],
      ['cap', 'revokeRun'],
    ] as const) {
      this.plan.outbox.push({
        consumer,
        kind,
        subjectKind: 'run',
        subjectId: this.run.id,
        entryKey: r.entry_key,
        bound: 'none',
        effectName: kind,
        artifactHash: this.eventKey ?? '',
        payload: { runId: this.run.id, entryKey: r.entry_key },
        onFail: {},
      })
    }
  }

  private async dispatchReq(): Promise<void> {
    if (this.cur.visit_stage !== 'working')
      throw new Short({ kind: 'noop', why: 'alreadyDispatched' })
    // The dispatch this generation deferred (a resume with its decision / answers), else a plain enter.
    const { rows } = await this.d.tx.query<{
      mode: 'enter' | 'resume' | null
      reopen: ReopenSpec | null
      extra: Record<string, unknown> | null
    }>(
      `select mode, reopen, extra from dispatch_deferral where run_id = $1 and entry_key = $2 and gen = $3`,
      [this.run.id, this.cur.entry_key, this.cur.dispatch_gen],
    )
    const saved = rows[0]
    const res = await this.dispatchDecision(
      saved?.mode ?? 'enter',
      saved?.reopen ?? undefined,
      saved?.extra ?? {},
    )
    if (res === 'already' || res === 'none')
      throw new Short({ kind: 'noop', why: 'alreadyDispatched' })
    if (res === 'deferred') {
      if (this.plan.holdInsert) return // cost Hold written by dispatchDecision
      this.plan.result = { kind: 'deferred', cause: this.cur.deferral_cause as DeferralCause }
      return // no history row: the dispatch eventKey is retried next round (EI-9)
    }
    this.history('dispatched', this.cur.station, this.cur.station, {})
    this.plan.result = {
      kind: 'moved',
      toStation: this.cur.station,
      entryKey: this.cur.entry_key,
      outbox: [],
    }
  }

  private async deadline(req: Extract<MoveRequest, { kind: 'deadline' }>): Promise<void> {
    const r = this.cur
    const { rows } = await this.d.tx.query<{
      day: string
      audience: string[]
      dispose: string | null
      subject: { kind: string; id?: string }
    }>(
      `select to_char(now() at time zone $2, 'YYYY-MM-DD') as day, audience, dispose, subject from deadline where id = $1`,
      [req.deadlineId, this.d.remindTimezone],
    )
    if (!rows[0]) throw new Short({ kind: 'noop', why: 'alreadyTerminal' })
    this.plan.fire = req.deadlineId
    if (req.onExpire === 'remind') {
      this.plan.outbox.push({
        consumer: 'ext',
        kind: 'notify',
        subjectKind: 'run',
        subjectId: this.run.id,
        entryKey: r.entry_key,
        bound: 'none',
        effectName: 'remind',
        artifactHash: `${req.deadlineId}:${rows[0].day}`,
        onlyIfNotify: true,
        payload: {
          audience: rows[0].audience,
          deadlineId: req.deadlineId,
          station: r.station,
          holdReason: this.h0?.reason ?? null,
        },
        onFail: { default: 'ignore', byReason: {} },
      })
    } else if (rows[0].dispose === 'dropPendingItem' && rows[0].subject.id) {
      const id = rows[0].subject.id
      const ledger = this.d.ledger
      this.plan.inTx.push({
        name: 'dropPendingItem',
        run: (tx) => ledger.disposePendingItem(tx, id),
      })
    } else if (rows[0].dispose === 'reclaimWorkspace') {
      this.plan.outbox.push({
        consumer: 'cap',
        kind: 'revokeRun',
        subjectKind: 'run',
        subjectId: this.run.id,
        entryKey: r.entry_key,
        bound: 'none',
        effectName: 'reclaimWorkspace',
        artifactHash: req.deadlineId,
        payload: { runId: this.run.id, deadlineId: req.deadlineId },
        onFail: {},
      })
    }
    this.history('comment', r.station, r.station, {
      deadline: req.deadlineId,
      onExpire: req.onExpire,
    })
    this.plan.result = { kind: 'recorded' }
  }

  // ------------------------------------------------------------------ Effect outcomes

  private effEv(o: OutboxRow, lastError: string, refusal?: string): HoldEvidence {
    const effect: EffectEvidence = {
      name: o.effect_name,
      entryKey: o.entry_key,
      outboxId: Number(o.id),
      lastError,
      effectRetry: 0,
      ...(refusal ? { refusal } : {}),
    }
    return { kind: 'effect', effect }
  }

  // `ignored`: an onFail-ignore Effect that failed. The Run moves on as if applied (EXT §4.4), but the
  // history says what failed and why, never "applied" (a port-unconfigured or a real error stays visible).
  private async asApplied(o: OutboxRow, ignored?: { error: string }): Promise<void> {
    const r = this.cur
    r.pending_effects = r.pending_effects.filter((k) => k !== o.idem_key)
    if (ignored)
      this.ignoredEffect = { outboxId: o.id, effect: o.effect_name, error: ignored.error }
    this.history('effectOutcome', r.station, r.station, {
      outboxId: o.id,
      applied: !ignored,
      evidence: this.outcomeEvidence ?? null,
    })
    this.plan.result = { kind: 'recorded' }
    if (r.pending_effects.length) return
    if (r.visit_stage === 'effecting') return this.outcomeSignal('accepted')
    if (r.visit_stage === 'acting') {
      r.visit_stage = 'working'
      // NEW-R3-8: the last key to land may be an onPhase Effect (no act); the decision is the accept's.
      const act = o.act?.action === 'accept' && o.act.gate ? o.act : await this.acceptAct()
      this.resumeWithDecision(act?.gate ?? '', act?.actionRecordId)
    }
  }

  /** The act of the accept that put this Visit into `acting`: the Run's latest accept act row. */
  private async acceptAct(): Promise<OutboxRow['act']> {
    const { rows } = await this.d.tx.query<{ act: OutboxRow['act'] }>(
      `select act from outbox where run_id = $1 and act->>'action' = 'accept' and coalesce(act->>'gate', '') <> ''
        order by id desc limit 1`,
      [this.run.id],
    )
    return rows[0]?.act ?? null
  }

  private async effectOutcome(
    req: Extract<MoveRequest, { kind: 'effectOutcome' }>,
    o: OutboxRow,
  ): Promise<void> {
    const r = this.cur
    if (o.subject_kind === 'plan' && !r.pending_effects.includes(o.idem_key)) {
      this.history('effectOutcome', r.station, r.station, { outboxId: o.id, stale: true })
      this.plan.result = { kind: 'recorded' }
      return
    }
    if (o.subject_kind === 'run' && o.bound === 'visit' && o.entry_key !== r.entry_key) {
      this.history('effectOutcome', r.station, r.station, { outboxId: o.id, stale: true })
      this.plan.result = { kind: 'recorded' }
      return
    }
    const of = o.on_fail
    switch (req.outcome) {
      case 'applied':
      case 'applied-by-operator':
        this.outcomeEvidence = req.evidence ?? null
        this.resets.push({ event: 'effect-retry', perKey: r.entry_key })
        if (o.effect_name === 'ticket-projection') r.projection_due = false
        if (this.v.multiRepo && o.effect_name === this.v.multiRepo.createdBy) this.relay = 'created' // §6.1 first members
        return this.asApplied(o)
      case 'mismatch':
        this.history('effectOutcome', r.station, r.station, { outboxId: o.id, mismatch: true })
        this.plan.result = { kind: 'recorded' }
        return
      case 'transient': {
        const c: CounterCharge = { event: 'effect-retry', per: 'visit', perKey: r.entry_key }
        const p = await this.preview([c], of.default)
        this.charges.push(c)
        if (!p.reached) {
          this.history('effectRetry', r.station, r.station, { outboxId: o.id, try: req.try })
          this.plan.result = { kind: 'counted' }
          return
        }
        this.plan.cancelled.push(Number(o.id))
        return this.applyOnFail(of.default, o, undefined, req.lastError, p.reached.counter.value)
      }
      case 'refused': {
        // onFail ignore (ticket projection, notifications): a refusal never touches the Run either (EXT §4.4)
        const f =
          (req.failureReason && of.byReason[req.failureReason]) ||
          (req.needsRebase ? { sendback: 'rebase' } : of.default === 'ignore' ? 'ignore' : 'refuse')
        return this.applyOnFail(
          f,
          o,
          req.lastError ?? req.failureReason ?? 'refused',
          req.lastError,
        )
      }
      case 'holdAtOnce': {
        const repo = req.evidence?.repo as string | undefined
        if (
          req.failureReason === 'core/external:scope-rejected' &&
          repo &&
          repo !== this.run.repo
        ) {
          await this.holdPlan('outOfRepo', {
            kind: 'outOfRepo',
            repo,
            error: {
              element: ENG_ELEMENT,
              failureReason: `${ENG_ELEMENT}:repo-out-of-scope`,
              raw: req.lastError ?? '',
            },
          })
          return
        }
        await this.holdPlan('failure', {
          ...this.effEv(o, req.lastError ?? ''),
          error: {
            element: parseReason(req.failureReason ?? '').element,
            failureReason: req.failureReason ?? '',
            raw: req.lastError ?? '',
          },
        })
        return
      }
      case 'escalate':
        if (req.failureReason === 'core/external:compensation-unavailable') {
          await this.holdPlan('failure', {
            ...this.effEv(o, req.lastError ?? ''),
            kind: 'compensation',
          })
          return
        }
        return this.applyOnFail(
          (req.failureReason && of.byReason[req.failureReason]) || of.default,
          o,
          undefined,
          req.lastError,
        )
      case 'dropped':
        if (r.pending_effects.includes(o.idem_key)) {
          r.pending_effects = r.pending_effects.filter((k) => k !== o.idem_key)
          return this.applyOnFail('refuse', o, req.lastError ?? 'dropped')
        }
        this.history('effectOutcome', r.station, r.station, { outboxId: o.id, dropped: true })
        this.plan.result = { kind: 'recorded' }
    }
  }

  private async applyOnFail(
    f: OnFailAtom,
    o: OutboxRow,
    refusal?: string,
    lastError?: string,
    retries = 0,
  ): Promise<void> {
    const ev = this.effEv(o, lastError ?? refusal ?? '', refusal)
    if (ev.effect) ev.effect.effectRetry = retries
    if (typeof f === 'object') {
      const route = o.payload.route as ResolvedRoute | null
      if (!route) {
        await this.holdPlan('failure', ev)
        return
      }
      return this.sendback(
        route,
        route.charge
          ? [{ event: route.charge.event, per: 'chain', perKey: route.charge.perKey }]
          : [],
        undefined,
        'engine',
      )
    }
    switch (f) {
      case 'retry':
      case 'escalate':
        await this.holdPlan('failure', ev)
        return
      case 'end':
        return this.outcomeSignal('ended')
      case 'ignore':
        if (o.effect_name === 'ticket-projection') this.cur.projection_due = true
        return this.asApplied(o, { error: refusal ?? lastError ?? 'failed' })
      case 'refuse': {
        const s = this.station()
        if (o.act?.gate) {
          await this.holdPlan('decision', { ...ev, gate: o.act.gate })
          return
        }
        const gating = this.gatingHumanGate(s)
        if (gating) {
          await this.holdPlan('decision', { ...ev, gate: gating })
          return
        }
        const detached = this.detachedHumanGate(s)
        if (detached) {
          this.pendingItemStep(
            {
              station: s.id,
              from: { gate: detached },
              findings: [],
              actions: (s.pendingItems?.actions ?? []).map((a) => a.name),
            },
            { effect: o.effect_name, refusal },
          )
          return this.asApplied(o)
        }
        await this.holdPlan('failure', ev)
      }
    }
  }

  /** fix-4: a PendingItem's act outcome settles or reopens the item; the Run is never charged or moved (K-205). */
  private async itemOutcome(
    req: Extract<MoveRequest, { kind: 'effectOutcome' }>,
    o: OutboxRow,
  ): Promise<void> {
    const r = this.cur
    const ledger = this.d.ledger
    const id = o.subject_id
    if (req.outcome === 'applied' || req.outcome === 'applied-by-operator') {
      this.plan.inTx.push({
        name: 'settlePendingItem',
        run: (tx) => ledger.settlePendingItem(tx, id),
      })
      this.plan.deadlines.push({ cancel: { kind: 'pendingItem', id } })
    } else if (req.outcome === 'transient') {
      const c: CounterCharge = {
        event: 'effect-retry',
        per: 'artifact',
        perKey: `pendingItem:${id}`,
      }
      const ctx = this.ctx('escalate')
      ctx.counterTable['effect-retry'] = { ...DEFAULT_COUNTERS['effect-retry'], per: 'artifact' }
      const p = await this.d.la.preview(this.d.tx, [c], [], ctx)
      this.plan.la = { charges: [c], resets: [], ctx }
      if (p.reached)
        this.plan.inTx.push({
          name: 'reopenPendingItem',
          run: (tx) =>
            ledger.reopenPendingItem(tx, id, {
              effect: o.effect_name,
              failureReason: req.failureReason,
              lastError: req.lastError,
            }),
        })
    } else if (req.outcome !== 'mismatch') {
      this.plan.inTx.push({
        name: 'reopenPendingItem',
        run: (tx) =>
          ledger.reopenPendingItem(tx, id, {
            effect: o.effect_name,
            failureReason: req.failureReason,
            lastError: req.lastError,
          }),
      })
    }
    this.history('effectOutcome', r.station, r.station, {
      outboxId: o.id,
      pendingItem: id,
      outcome: req.outcome,
    })
    this.plan.result = { kind: 'recorded' }
  }

  /** K-263: Effects of a terminal entry never reopen the Run; a failure at its Limit is a HealthAlert. */
  private async endedOutcome(
    req: Extract<MoveRequest, { kind: 'effectOutcome' }>,
    o: OutboxRow,
  ): Promise<void> {
    const r = this.cur
    const failed =
      !['applied', 'applied-by-operator', 'mismatch', 'transient'].includes(req.outcome) &&
      o.on_fail.default !== 'ignore'
    this.history('effectOutcome', r.station, r.station, {
      outboxId: o.id,
      outcome: req.outcome,
      afterEnd: true,
      failed,
    })
    this.plan.result = { kind: 'recorded' }
    if (failed)
      this.endedFailure = {
        outboxId: Number(o.id),
        effect: o.effect_name,
        failureReason: req.failureReason ?? req.outcome,
      }
  }
  endedFailure: { outboxId: number; effect: string; failureReason: string } | null = null

  /** §5.4 tx2 (in-tx Effect aborted) and L4 'undelivered': effect-retry per visit, Limit → Hold(failure). */
  private async effectRetryCharge(
    effect: string | null,
    failureReason: string,
    raw: string,
    kind: string,
  ): Promise<void> {
    const r = this.cur
    const c: CounterCharge = { event: 'effect-retry', per: 'visit', perKey: r.entry_key }
    const p = await this.preview([c], 'escalate')
    this.charges.push(c)
    if (p.reached) {
      await this.holdPlan(
        'failure',
        {
          kind: effect ? 'effect' : 'failure',
          ...(effect
            ? {
                effect: {
                  name: effect,
                  entryKey: r.entry_key,
                  lastError: raw,
                  effectRetry: p.reached.counter.value,
                },
              }
            : {}),
          counter: p.reached.counter,
          error: { element: parseReason(failureReason).element, failureReason, raw },
        },
        { noEventKey: true },
      )
      return
    }
    this.history(kind, r.station, r.station, { effect, raw }, { noEventKey: true })
    this.plan.result = { kind: 'counted' }
  }
}

export interface InTxAbortRequest {
  kind: 'inTxAbort'
  runId: string
  entryKey: string
  effect: string
  refusal: string
}

export class RepinNeeded extends Error {
  constructor(readonly target: number) {
    super('repin')
  }
}
