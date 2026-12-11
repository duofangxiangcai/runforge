import { randomUUID } from 'node:crypto'
import { Inject, Injectable, Logger, Optional, ServiceUnavailableException } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import type { Pool } from 'pg'
import { PG_POOL } from '../../core/db/database.module'
import { ArtifactStore } from '../../edges/sto/artifact.store'
import { LedgerStore } from '../../edges/sto/ledger.store'
import {
  canonicalJson,
  PluginHost,
  type FactValue,
  type JsonValue,
  type RuleFacts,
} from '../../visit/ph'
import { withTransaction, type Queryable } from '../shell'
import type { ResolvedHumanPolicy, ResolvedStation, ResolvedWorkflow } from '../wfr/resolved'
import { factsInOf, pluginIdsOfRule } from '../wfr/expand'
import { UsersTableIdentity, WorkflowRegistry } from '../wfr/workflow-registry'
import type { ActionPolicy, RuleExpr } from '../wfr/workflow-source'
import { HacTerminals } from './hac-terminal'
import {
  admit,
  allowedHere,
  defaultRoles,
  type AdmitFacts,
  type CheckFail,
  type SignerPolicy,
} from './admit'
import {
  HAC_ASSIST_MODEL,
  HAC_ENGINE,
  HAC_EXTERNAL_EVIDENCE,
  HAC_OPERATOR_EFFECTS,
  HAC_PSEUDONYMS,
  HAC_SWEEP,
  HAC_VEX,
  SAT_ADVISOR,
  SAT_SWITCHES,
  type AdvisorDecidePort,
  type AssistModelPort,
  type ExternalEvidencePort,
  type HacMoveRequest,
  type MoveResult,
  type MoveSummary,
  type OperatorEffectActions,
  type PseudonymReversalPort,
  type ResolvedRoute,
  type RunEnginePort,
  type SatSwitchesPort,
  type SweepRoundPort,
  type VexHumanPort,
} from './hac.ports'
import type {
  AccountRole,
  ActionRequest,
  ActionResponse,
  EffectReport,
  HumanActionName,
  MemberResult,
  RecordKind,
  RefusalKind,
  ServerPrincipal,
} from './hac.types'
import { sha256Hex } from '../../core/util/sha256'
import { sleep } from '../../core/util/sleep'
import { parsePositiveEnv } from '../../core/util/env-number'

const SCHEMA_VERSION = 1

interface RunRow {
  id: string
  ticket_ref: string
  repo: string
  workflow_name: string
  workflow_version: number
  station: string
  entry_key: string
  visit_seq: number
  state: 'active' | 'held' | 'done' | 'cancelled'
  visit_stage: 'working' | 'effecting' | 'acting'
  plan_id: string | null
  entry_findings: Array<{ ref?: string }> | null
}
interface HoldRow {
  id: string
  reason: string
  entry_key: string
  since: string
  evidence: {
    gate?: string
    owner?: string[]
    budget?: string
    questions?: Array<{ id: string }>
    findings?: Array<{ ref: string }>
    hits?: Array<{ fingerprint: string }>
    error?: { failureReason?: string }
    [k: string]: unknown
  }
}

// What a record needs besides the request (HAC §6.1).
interface RecordCtx {
  kind: RecordKind
  applied: boolean
  runId?: string
  entryKey?: string
  station?: string
  workflowRef?: string
  planId?: string
  pendingItemId?: string
  ledgerRef?: unknown
  holdId?: string | null
  boundTo?: string | null
  boundFacts?: Record<string, string> | null
  externalEvidence?: unknown
  route?: unknown
  quorum?: unknown
  fanoutParentId?: string | null
  idemKey: string | null
  id?: string
}

// A run action after admit, ready to move (split so fan-out admits every member before any moves).
interface PreparedRun {
  req: ActionRequest
  run: RunRow
  hold: HoldRow | null
  v: ResolvedWorkflow
  gatePolicy: ResolvedHumanPolicy | null
  facts: AdmitFacts
  boundTo: string | null
  boundFacts: Record<string, string> | null
  externalEvidence: unknown
  signerIds: string[] // record ids of earlier signatures when this one decides a quorum
}

type Refusal = { fail: CheckFail; checks: CheckFail[] }
const refusal = (check: number, kind: RefusalKind, text: string): Refusal => {
  const fail = { check, kind, text }
  return { fail, checks: [fail] }
}

const RUN_ACTIONS: ReadonlySet<HumanActionName> = new Set([
  'resume',
  'accept',
  'sendback',
  'rejudge',
  'comment',
  'advance',
  'kill',
  'stop',
  'repin',
  'interrupt.reviseUpstream',
  'operator.sweepNow',
  'terminal.open',
  'terminal.close',
  'manual.claim',
  'manual.done',
  'manual.revoke',
  'raiseCostBudget',
])
const DECISIONS: ReadonlySet<HumanActionName> = new Set(['resume', 'accept', 'sendback', 'rejudge'])

// HAC §5: the one entry for every human change. Never writes ENG/STO/VEX tables itself: moves go
// through ENG.reconcile with an onDecision closure (HI-2), refusals are a separate tx (HI-3).
@Injectable()
export class HumanActionsService {
  private readonly logger = new Logger(HumanActionsService.name)
  private readonly identity: UsersTableIdentity

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly wfr: WorkflowRegistry,
    private readonly ph: PluginHost,
    private readonly ledger: LedgerStore,
    private readonly artifacts: ArtifactStore,
    private readonly config: ConfigService,
    private readonly terminals: HacTerminals,
    @Optional() @Inject(HAC_ENGINE) private readonly eng?: RunEnginePort,
    @Optional() @Inject(HAC_VEX) private readonly vex?: VexHumanPort,
    @Optional() @Inject(HAC_EXTERNAL_EVIDENCE) private readonly external?: ExternalEvidencePort,
    @Optional()
    @Inject(HAC_OPERATOR_EFFECTS)
    private readonly operatorEffects?: OperatorEffectActions,
    @Optional() @Inject(HAC_SWEEP) private readonly sweep?: SweepRoundPort,
    @Optional() @Inject(HAC_ASSIST_MODEL) private readonly model?: AssistModelPort,
    @Optional() @Inject(SAT_SWITCHES) private readonly satSwitches?: SatSwitchesPort,
    @Optional() @Inject(SAT_ADVISOR) private readonly advisor?: AdvisorDecidePort,
    @Optional() @Inject(HAC_PSEUDONYMS) private readonly pseudonyms?: PseudonymReversalPort,
  ) {
    this.identity = new UsersTableIdentity(pool)
  }

  private get adminRole(): AccountRole {
    return (this.config.get<string>('hac.adminAccountRole') ?? 'Admin') as AccountRole
  }

  // ============================================================== entry (HAC §5.1)

  async act(req: ActionRequest, who: ServerPrincipal, idemKey: string): Promise<ActionResponse> {
    const replay = await this.claim(idemKey)
    if (replay) return replay
    const started = Date.now()
    let res: ActionResponse
    try {
      res = await this.route(req, who, idemKey)
    } catch (err) {
      await this.pool.query(
        `delete from action_idempotency where idem_key = $1 and response is null`,
        [idemKey],
      )
      throw err
    }
    // A pseudonym's original (PII) goes back in this response only: never into the replay store or a record.
    const stored =
      'move' in res && (res.move as { original?: unknown } | null)?.original !== undefined
        ? { ...res, move: { ...(res.move as object), original: undefined } }
        : res
    await this.pool.query(
      `update action_idempotency set response = $2, at = now() where idem_key = $1`,
      [idemKey, stored],
    )
    this.logger.log(
      JSON.stringify({
        actionId: 'actionRecordId' in res ? res.actionRecordId : res.refusalRecordId,
        action: req.action,
        principal: who.userId,
        runId: 'run' in req.target ? req.target.run : undefined,
        entryKey: 'entryKey' in req.target ? req.target.entryKey : undefined,
        result: res.result,
        refusalKind: 'kind' in res ? res.kind : undefined,
        correlationId: idemKey,
        ms: Date.now() - started,
      }),
    )
    return res
  }

  // Idempotency-Key: the first request claims the key; a repeat waits for and returns its response.
  private async claim(idemKey: string): Promise<ActionResponse | null> {
    if (Math.random() < 0.01) {
      const ttl = this.config.get<string>('hac.idempotency.ttl') ?? '24 hours'
      await this.pool.query(`delete from action_idempotency where at < now() - $1::interval`, [ttl])
      await this.pool.query(
        `delete from assist_draft where used_by_record is null and created_at < now() - interval '24 hours'`,
      )
    }
    const ins = await this.pool.query(
      `insert into action_idempotency (idem_key) values ($1) on conflict do nothing returning idem_key`,
      [idemKey],
    )
    if (ins.rowCount) return null
    for (let i = 0; i < 120; i++) {
      const { rows } = await this.pool.query<{ response: ActionResponse | null; stale: boolean }>(
        `select response, at < now() - interval '2 minutes' as stale from action_idempotency where idem_key = $1`,
        [idemKey],
      )
      if (!rows[0]) return this.claim(idemKey)
      if (rows[0].response) return rows[0].response
      if (rows[0].stale) {
        // ponytail: a claimer that died mid-action is taken over after 2 min; ENG's eventKey dedupe
        // keeps a move that did commit from running twice.
        const took = await this.pool.query(
          `update action_idempotency set at = now()
            where idem_key = $1 and response is null and at < now() - interval '2 minutes'`,
          [idemKey],
        )
        if (took.rowCount) return null
      }
      await sleep(500)
    }
    throw new ServiceUnavailableException(
      'the first request with this Idempotency-Key is still running',
    )
  }

  private async route(
    req: ActionRequest,
    who: ServerPrincipal,
    idem: string,
  ): Promise<ActionResponse> {
    const t = req.target
    const wrongTarget = (): Promise<ActionResponse> =>
      this.refuse(
        req,
        who,
        idem,
        refusal(3, 'actionNotAllowedHere', `${req.action} does not take this target`),
      )
    if ('run' in t)
      return RUN_ACTIONS.has(req.action) ? this.actOnRun(req, who, idem) : wrongTarget()
    if ('plan' in t)
      return req.action.startsWith('plan.') ? this.actOnPlan(req, who, idem) : wrongTarget()
    if ('pendingItem' in t)
      return req.action === 'pendingItem.act'
        ? this.actOnPendingItem(req, who, idem)
        : wrongTarget()
    if ('ledger' in t)
      return req.action.startsWith('ledger.') ? this.actOnLedger(req, who, idem) : wrongTarget()
    if ('workflow' in t)
      return req.action.startsWith('dispatchHold.')
        ? this.actOnDispatchHold(req, who, idem)
        : wrongTarget()
    if ('quarantine' in t)
      return req.action.endsWith('Quarantine')
        ? this.actOnQuarantine(req, who, idem)
        : wrongTarget()
    if ('outbox' in t)
      return req.action.startsWith('operator.outbox')
        ? this.actOnOutbox(req, who, idem)
        : wrongTarget()
    if ('start' in t)
      return req.action === 'start' || req.action === 'startFresh'
        ? this.actOnStart(req, who, idem)
        : wrongTarget()
    if ('satSwitch' in t)
      return req.action.startsWith('satSwitch.')
        ? this.actOnSatSwitch(req, who, idem)
        : wrongTarget()
    if ('suggestion' in t)
      return req.action.startsWith('advisor.')
        ? this.actOnSuggestion(req, who, idem)
        : wrongTarget()
    if ('pseudonym' in t)
      return req.action === 'operator.reversePseudonym'
        ? this.actOnPseudonym(req, who, idem)
        : wrongTarget()
    return wrongTarget()
  }

  // ============================================================== records

  private async insertRecord(
    q: Queryable,
    req: ActionRequest,
    who: ServerPrincipal,
    c: RecordCtx,
    move?: unknown,
  ): Promise<string> {
    // K-199: Hold since / released copied from ENG's hold row in the same transaction (ENG stays the source).
    const h = c.holdId
      ? (
          await q.query<{ since: string; released_at: string | null }>(
            `select since, released_at from hold where id = $1`,
            [c.holdId],
          )
        ).rows[0]
      : undefined
    const { rows } = await q.query<{ id: string }>(
      `insert into action_record (id, person_user_id, person_account_roles, action, kind, applied, run_id, entry_key,
         station, workflow_ref, plan_id, pending_item_id, ledger_ref, reason, hold_id, hold_since, hold_released_at,
         bound_to, bound_facts, external_evidence, override, finding_rulings, chosen_artifacts, reading_trace, answers,
         route, quorum, assist_draft_ids, fanout_parent_id, move_result, idem_key, schema_version)
       values (coalesce($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
              $31, $32, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30)
       returning id`,
      [
        c.id ?? null,
        who.userId,
        who.accountRoles,
        req.action,
        c.kind,
        c.applied,
        c.runId ?? null,
        c.entryKey ?? null,
        c.station ?? null,
        c.workflowRef ?? null,
        c.planId ?? null,
        c.pendingItemId ?? null,
        c.ledgerRef === undefined ? null : JSON.stringify(c.ledgerRef),
        req.reason,
        c.holdId ?? null,
        c.boundTo ?? null,
        c.boundFacts ? JSON.stringify(c.boundFacts) : null,
        c.externalEvidence === undefined ? null : JSON.stringify(c.externalEvidence),
        req.override === true,
        req.findingRulings ? JSON.stringify(req.findingRulings) : null,
        req.chosenArtifacts ? JSON.stringify(req.chosenArtifacts) : null,
        req.readingTrace ? JSON.stringify(req.readingTrace) : null,
        req.answers ? JSON.stringify(req.answers) : null,
        c.route === undefined ? null : JSON.stringify(c.route),
        c.quorum === undefined ? null : JSON.stringify(c.quorum),
        req.assistDraftIds?.length ? req.assistDraftIds : null,
        c.fanoutParentId ?? null,
        move === undefined ? null : JSON.stringify(move),
        c.idemKey,
        SCHEMA_VERSION,
        h?.since ?? null,
        h?.released_at ?? null,
      ],
    )
    const id = rows[0].id
    if (req.assistDraftIds?.length) {
      await q.query(
        `update assist_draft set used_by_record = $1 where id = any($2::uuid[]) and used_by_record is null`,
        [id, req.assistDraftIds],
      )
    }
    return id
  }

  // HI-3: own transaction, after any rollback; changes nothing else.
  private async refuse(
    req: ActionRequest,
    who: ServerPrincipal,
    idem: string | null,
    r: Refusal,
    extra: { members?: MemberResult[]; fanoutParentId?: string } = {},
  ): Promise<Extract<ActionResponse, { result: 'refused' }>> {
    const { answers: _answers, reason: _reason, ...request } = req
    const { rows } = await this.pool.query<{ id: string }>(
      `insert into refusal_record (person_user_id, action, target, kind, text, checks, request, idem_key,
         fanout_parent_id, schema_version) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning id`,
      [
        who.userId,
        req.action,
        JSON.stringify(req.target),
        r.fail.kind,
        r.fail.text,
        JSON.stringify(r.checks),
        JSON.stringify({
          ...request,
          answered: req.answers ? Object.keys(req.answers) : undefined,
          members: extra.members,
        }),
        idem,
        extra.fanoutParentId ?? null,
        SCHEMA_VERSION,
      ],
    )
    return {
      result: 'refused',
      refusalRecordId: rows[0].id,
      kind: r.fail.kind,
      text: r.fail.text,
      ...(extra.members ? { members: extra.members } : {}),
    }
  }

  private async recordOnly(
    req: ActionRequest,
    who: ServerPrincipal,
    c: RecordCtx,
    quorum?: { have: number; need: number },
  ): Promise<ActionResponse> {
    const id = await withTransaction(this.pool, (tx) => this.insertRecord(tx, req, who, c))
    return { result: 'recorded', actionRecordId: id, ...(quorum ? { quorum } : {}) }
  }

  private noEngine(
    req: ActionRequest,
    who: ServerPrincipal,
    idem: string,
  ): Promise<ActionResponse> {
    return this.refuse(
      req,
      who,
      idem,
      refusal(
        3,
        'actionNotAllowedHere',
        'the run engine (ENG) is not available in this deployment',
      ),
    )
  }

  // ============================================================== run target

  private async loadRun(id: string): Promise<{ run: RunRow | null; hold: HoldRow | null }> {
    const { rows } = await this.pool.query<RunRow>(`select * from run where id = $1`, [id])
    if (!rows[0]) return { run: null, hold: null }
    const h = await this.pool.query<HoldRow>(
      `select * from hold where run_id = $1 and released_at is null`,
      [id],
    )
    return { run: rows[0], hold: h.rows[0] ?? null }
  }

  private async actOnRun(
    req: ActionRequest,
    who: ServerPrincipal,
    idem: string,
  ): Promise<ActionResponse> {
    const t = req.target as { run: string; entryKey: string }
    const prepared = await this.prepareRun(req, who, t.run, t.entryKey, false)
    if ('fail' in prepared) {
      await this.signerUnresolvable(prepared, t.run, idem)
      return this.refuse(req, who, idem, prepared)
    }
    if ('partial' in prepared) return prepared.partial
    const p = prepared.ready

    // §5.4: lead actions fan out to the Plan members.
    if (p.run.plan_id && req.action !== 'comment' && req.action !== 'raiseCostBudget') {
      const lead = await this.pool.query(`select 1 from plan where id = $1 and lead_run_id = $2`, [
        p.run.plan_id,
        p.run.id,
      ])
      const fanout = req.fanout ?? p.v.manualIntervention.fanout
      if (lead.rowCount && fanout === 'members') return this.fanout(p, who, idem)
    }
    return this.moveRun(p, who, idem, `human:${idem}`, idem, null, undefined)
  }

  // Reads the facts and runs admit (no writes). `memberOfFanout` = admitted as part of a lead's fan-out.
  private async prepareRun(
    req: ActionRequest,
    who: ServerPrincipal,
    runId: string,
    entryKey: string,
    memberOfFanout: boolean,
  ): Promise<Refusal | { partial: ActionResponse } | { ready: PreparedRun }> {
    const { run, hold } = await this.loadRun(runId)
    if (!run) return refusal(3, 'actionNotAllowedHere', `no Run ${runId}`)
    let v: ResolvedWorkflow
    try {
      v = await this.wfr.get({ name: run.workflow_name, version: run.workflow_version })
    } catch (err) {
      return refusal(
        3,
        'actionNotAllowedHere',
        `${run.workflow_name}@${run.workflow_version}: ${(err as Error).message}`,
      )
    }
    const station = v.stations.find((s) => s.id === run.station) ?? null
    const gatePolicy =
      hold?.evidence.gate && station ? findGatePolicy(station, hold.evidence.gate) : null
    const holdPolicy = hold
      ? (v.holdRelease.policies[hold.reason as keyof typeof v.holdRelease.policies] ?? null)
      : null
    const mi = v.manualIntervention
    const isIntervention =
      ['advance', 'kill', 'stop', 'repin'].includes(req.action) ||
      (req.action === 'sendback' && !hold)
    const humanPolicy: {
      policy: ResolvedHumanPolicy | null
      actions: Record<string, ActionPolicy | undefined> | null
    } = isIntervention
      ? { policy: mi.policy, actions: null }
      : DECISIONS.has(req.action) || req.action === 'comment'
        ? {
            policy: gatePolicy ?? (holdPolicy as ResolvedHumanPolicy | null),
            actions: (gatePolicy ?? holdPolicy)?.actions ?? null,
          }
        : { policy: null, actions: null }
    const actionPolicy =
      humanPolicy.actions?.[req.action] ??
      (isIntervention ? (mi[req.action as 'kill'] as ActionPolicy | undefined) : undefined) ??
      null

    const interventions = (['advance', 'kill', 'stop', 'repin', 'sendback'] as const).filter(
      (k) => mi[k] !== undefined,
    )
    const actEffects = actionPolicy?.act ?? []
    const effectsInScope = [...(station?.effects ?? []), ...v.effects]
    const planScopedAct = actEffects.some(
      (name) => effectsInScope.find((e) => e.name === name)?.scope === 'plan',
    )

    const state: CheckFail[] =
      RUN_ACTIONS.has(req.action) && !req.action.includes('.') && req.action !== 'raiseCostBudget'
        ? allowedHere(
            req.action,
            { state: run.state, visitStage: run.visit_stage, planId: run.plan_id },
            hold ? { reason: hold.reason, gate: hold.evidence.gate } : null,
            {
              policyActions: humanPolicy.actions ? Object.keys(humanPolicy.actions) : null,
              interventions,
              planScopedAct,
              fanoutContext: memberOfFanout || req.fanout === 'members',
            },
          )
        : this.runOperatorState(req, run, station, hold)

    let roles = defaultRoles(req.action, hold)
    if (actionPolicy?.accountRoles?.length)
      roles = { required: actionPolicy.accountRoles as AccountRole[] }
    if (req.action === 'interrupt.reviseUpstream') roles = this.interruptRoles(v, station, req)
    if (
      req.action === 'terminal.open' ||
      req.action === 'terminal.close' ||
      req.action === 'raiseCostBudget'
    )
      roles = { required: [this.adminRole] }
    // manual.*: the station's owners or Admin (the human who takes the work over, K-077)
    if (req.action.startsWith('manual.'))
      roles = { required: [this.adminRole], orPrincipals: station?.owner ?? [] }
    if (roles?.required.includes('Admin') && this.adminRole !== 'Admin')
      roles.required.push(this.adminRole)

    const signer: SignerPolicy | null =
      humanPolicy.policy && (DECISIONS.has(req.action) || isIntervention)
        ? {
            signers: humanPolicy.policy.signers,
            quorum: humanPolicy.policy.quorum,
            excludeExecutor: humanPolicy.policy.excludeExecutor,
            excludeBot: humanPolicy.policy.excludeBot,
            override: humanPolicy.policy.override,
          }
        : null

    // check 8
    const bound =
      gatePolicy && DECISIONS.has(req.action)
        ? await this.checkBoundTo(req, run, station, gatePolicy)
        : { fails: [], boundTo: null, boundFacts: null, external: undefined }
    // check 10
    const specific = await this.runSpecific(req, run, hold, v, who)
    const ruleFacts = await this.ruleFacts(req, who, run, hold)
    const admitRule = await this.evalRules(actionPolicy?.admit ?? [], ruleFacts)

    let quorum: AdmitFacts['quorum']
    let signerIds: string[] = []
    if (signer && signer.quorum > 1 && (req.action === 'accept' || req.action === 'sendback')) {
      const { rows } = await this.pool.query<{ id: string; person_user_id: string }>(
        `select id, person_user_id from action_record
          where run_id = $1 and entry_key = $2 and kind = 'sign' and not applied and action = $3
            and hold_id is not distinct from $4 and bound_to is not distinct from $5`,
        [run.id, run.entry_key, req.action, hold?.id ?? null, bound.boundTo],
      )
      signerIds = rows.map((r) => r.id)
      quorum = {
        need: signer.quorum,
        have: rows.length,
        alreadySigned: rows.some((r) => r.person_user_id === who.userId),
      }
    }

    const facts: AdmitFacts = {
      versionOk: entryKey === run.entry_key,
      versionText: `the Run moved on: current entry is ${run.entry_key}, the page showed ${entryKey}`,
      state,
      roles,
      policy: signer,
      signersResolvable: signer ? await this.resolvable(signer.signers) : true,
      executors: signer?.excludeExecutor ? await this.executors(run.entry_key) : [],
      questions:
        hold?.reason === 'question' ? (hold.evidence.questions ?? []).map((q) => q.id) : null,
      openFindingRefs: [
        ...(hold?.evidence.findings ?? []).map((f) => f.ref),
        ...(run.entry_findings ?? []).map((f) => f.ref ?? ''),
      ].filter(Boolean),
      boundTo: bound.fails,
      admitRule,
      specific,
      quorum,
    }
    const r = admit(req, who, facts)
    if (r.kind === 'refuse') return { fail: r.refusal, checks: r.checks }
    const base: RecordCtx = {
      kind: r.kind === 'partial' ? r.recordKind : 'decision',
      applied: false,
      runId: run.id,
      entryKey: run.entry_key,
      station: run.station,
      workflowRef: `${v.ref.name}@${v.ref.version}`,
      planId: run.plan_id ?? undefined,
      holdId: hold?.id ?? null,
      boundTo: bound.boundTo,
      boundFacts: bound.boundFacts,
      externalEvidence: bound.external,
      idemKey: null,
    }
    if (r.kind === 'partial') {
      if (memberOfFanout)
        return refusal(11, 'memberRefused', 'a partial signature or answer cannot fan out')
      return { partial: await this.recordOnly(req, who, base, r.quorum) }
    }
    return {
      ready: {
        req,
        run,
        hold,
        v,
        gatePolicy,
        facts,
        boundTo: bound.boundTo,
        boundFacts: bound.boundFacts,
        externalEvidence: bound.external,
        signerIds,
      },
    }
  }

  // Check 3 for the run-targeted non-HumanPolicy actions.
  private runOperatorState(
    req: ActionRequest,
    run: RunRow,
    station: ResolvedStation | null,
    hold: HoldRow | null,
  ): CheckFail[] {
    const ended = run.state === 'done' || run.state === 'cancelled'
    if (req.action === 'raiseCostBudget') {
      const limit = req.args?.limit
      if (ended) return [{ check: 3, kind: 'actionNotAllowedHere', text: 'the Run has ended' }]
      if (hold?.reason !== 'limit' || hold.evidence.budget !== 'cost') {
        return [
          {
            check: 3,
            kind: 'actionNotAllowedHere',
            text: 'raiseCostBudget releases a cost Hold(limit) only',
          },
        ]
      }
      if (run.visit_stage !== 'working')
        return [{ check: 3, kind: 'actionNotAllowedHere', text: `the Visit is ${run.visit_stage}` }]
      if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) {
        return [
          {
            check: 3,
            kind: 'actionNotAllowedHere',
            text: 'args.limit (the new cost budget, a positive number) is required',
          },
        ]
      }
      return []
    }
    if (req.action === 'interrupt.reviseUpstream') {
      const artifact = req.args?.artifact as { station?: string; type?: string } | undefined
      if (ended) return [{ check: 3, kind: 'actionNotAllowedHere', text: 'the Run has ended' }]
      if (!station?.interrupt)
        return [
          {
            check: 3,
            kind: 'actionNotAllowedHere',
            text: `station ${run.station} declares no interrupt`,
          },
        ]
      if (
        !station.interrupt.watch.some(
          (w) => w.artifact.station === artifact?.station && w.artifact.type === artifact?.type,
        )
      ) {
        return [
          {
            check: 3,
            kind: 'actionNotAllowedHere',
            text: 'args.artifact is not a watched upstream Artifact of this station',
          },
        ]
      }
      if (typeof req.args?.content !== 'string')
        return [
          {
            check: 3,
            kind: 'actionNotAllowedHere',
            text: 'args.content (the new version) is required',
          },
        ]
      return []
    }
    if (req.action === 'operator.sweepNow' && ended)
      return [{ check: 3, kind: 'actionNotAllowedHere', text: 'the Run has ended' }]
    if (req.action === 'terminal.open' && typeof req.args?.workspaceId !== 'string') {
      return [{ check: 3, kind: 'actionNotAllowedHere', text: 'args.workspaceId is required' }]
    }
    if (req.action.startsWith('manual.')) {
      if (ended) return [{ check: 3, kind: 'actionNotAllowedHere', text: 'the Run has ended' }]
      if (station?.mode !== 'manual')
        return [
          {
            check: 3,
            kind: 'actionNotAllowedHere',
            text: `station ${run.station} is not in manual mode`,
          },
        ]
      if (typeof req.args?.attemptId !== 'string')
        return [{ check: 3, kind: 'actionNotAllowedHere', text: 'args.attemptId is required' }]
    }
    return []
  }

  // Check 4 for interrupt.reviseUpstream (developer ruling 2026-11-19): an owner of the watched
  // Artifact's producing station, or a declared AccountRole (default Admin).
  private interruptRoles(
    v: ResolvedWorkflow,
    station: ResolvedStation | null,
    req: ActionRequest,
  ): AdmitFacts['roles'] {
    const artifact = req.args?.artifact as { station?: string } | undefined
    const request = station?.interrupt?.request
    const producer = v.stations.find((s) => s.id === artifact?.station)
    return {
      required: (request?.accountRoles?.length
        ? request.accountRoles
        : [this.adminRole]) as AccountRole[],
      orPrincipals: request?.owners === 'none' ? [] : (producer?.owner ?? []),
    }
  }

  // Check 10 for run actions.
  private async runSpecific(
    req: ActionRequest,
    run: RunRow,
    hold: HoldRow | null,
    v: ResolvedWorkflow,
    who: ServerPrincipal,
  ): Promise<CheckFail[]> {
    const fails: CheckFail[] = []
    if (req.action === 'repin') {
      if (typeof req.targetVersion !== 'number') {
        fails.push({ check: 10, kind: 'repinConflict', text: 'targetVersion is required' })
      } else {
        try {
          const target = await this.wfr.get({ name: run.workflow_name, version: req.targetVersion })
          if (!(await this.wfr.hasStation(target.ref, run.station))) {
            fails.push({
              check: 10,
              kind: 'repinConflict',
              text: `${run.workflow_name}@${req.targetVersion} has no station ${run.station}`,
            })
          }
        } catch (err) {
          fails.push({ check: 10, kind: 'repinConflict', text: (err as Error).message })
        }
      }
    }
    const credentialHold =
      hold?.reason === 'failure' &&
      hold.evidence.error?.failureReason === 'core/external:credential-in-bundle'
    if (req.credentialDecision) {
      if (!credentialHold || req.action !== 'resume') {
        fails.push({
          check: 10,
          kind: 'actionNotAllowedHere',
          text: 'credentialDecision only applies to resuming a credential-in-bundle Hold',
        })
      } else {
        const known = new Set((hold.evidence.hits ?? []).map((h) => h.fingerprint))
        const fps = req.credentialDecision.fingerprints
        if (!fps.length || fps.some((f) => !known.has(f))) {
          fails.push({
            check: 10,
            kind: 'actionNotAllowedHere',
            text: 'fingerprints must be a non-empty subset of the Hold evidence hits',
          })
        }
        const owners = v.stations.find((s) => s.id === run.station)?.owner ?? []
        const isOwner = owners.some(
          (p) =>
            p === `user:${who.userId}` ||
            (who.email && p.toLowerCase() === `email:${who.email.toLowerCase()}`),
        )
        if (!who.accountRoles.includes(this.adminRole) && !isOwner) {
          fails.push({
            check: 10,
            kind: 'accountRole',
            text: 'a credential decision needs Admin or the repository owner',
          })
        }
      }
    } else if (credentialHold && req.action === 'resume') {
      fails.push({
        check: 10,
        kind: 'actionNotAllowedHere',
        text: 'resuming a credential-in-bundle Hold needs a credentialDecision',
      })
    }
    return fails
  }

  // Check 8 (HI-5): the Artifact hash and bound facts shown to the person are still current; external
  // evidence is newer than the bound version, read fresh at action time.
  private async checkBoundTo(
    req: ActionRequest,
    run: RunRow,
    station: ResolvedStation | null,
    policy: ResolvedHumanPolicy,
  ): Promise<{
    fails: CheckFail[]
    boundTo: string | null
    boundFacts: Record<string, string> | null
    external: unknown
  }> {
    const fails: CheckFail[] = []
    const shown = (req.args?.boundTo ?? {}) as { artifact?: string; facts?: Record<string, string> }
    const cur = await this.readBound(run, station, policy)
    const boundTo = cur.artifact
    const artifactAt = cur.artifactAt
    if (cur.artifactRef && (!boundTo || shown.artifact !== boundTo)) {
      fails.push({
        check: 8,
        kind: 'boundToChanged',
        text: `${cur.artifactRef.station}/${cur.artifactRef.type} changed since the page was shown; reload and decide again`,
      })
    }
    let boundFacts: Record<string, string> | null = null
    if (cur.facts) {
      boundFacts = {}
      for (const [name, hash] of Object.entries(cur.facts)) {
        if (hash) boundFacts[name] = hash
        if (!hash || shown.facts?.[name] !== hash) {
          fails.push({
            check: 8,
            kind: 'boundToChanged',
            text: `bound input ${name} changed since the page was shown`,
          })
        }
      }
    }
    let external: unknown
    if (policy.evidence === 'externalFact') {
      const read = this.external
        ? await this.external
            .read({ runId: run.id, entryKey: run.entry_key, station: run.station })
            .catch((e: Error) => ({ ok: false as const, error: e.message }))
        : {
            ok: false as const,
            error: 'external evidence port (EXT) is not available in this deployment',
          }
      if (!read.ok) {
        fails.push({
          check: 8,
          kind: 'externalEvidenceUnreadable',
          text: `core/human-action:external-evidence-unreadable: ${read.error}`,
        })
      } else {
        external = read
        const floor = [read.headPushedAt, artifactAt]
          .filter(Boolean)
          .map((x) => Date.parse(String(x)))
        const approved = read.approvedAt ? Date.parse(read.approvedAt) : NaN
        if (!read.approvedAt || floor.some((f) => !(approved > f))) {
          fails.push({
            check: 8,
            kind: 'externalEvidenceStale',
            text: 'the external approval is older than the latest push; approve again on the current version',
          })
        }
      }
    }
    return { fails, boundTo, boundFacts, external }
  }

  // The current boundTo of a HumanPolicy (HAC §5.2 check 8): the newest stored Artifact of the bound
  // station/type and each bound input re-read through its Source. Check 8 compares against this, and
  // the Run page shows it (shownBoundTo) so the person's decision carries what they saw.
  private async readBound(
    run: RunRow,
    station: ResolvedStation | null,
    policy: ResolvedHumanPolicy,
  ): Promise<{
    artifactRef: { station: string; type: string } | undefined
    artifact: string | null
    artifactAt: string | null
    facts: Record<string, string | null> | null
  }> {
    const b = policy.boundTo
    const artifactRef = b ? ('station' in b ? b : b.artifact) : undefined
    const factNames = b && !('station' in b) ? (b.facts ?? []) : []
    let artifact: string | null = null
    let artifactAt: string | null = null
    if (artifactRef) {
      const { rows } = await this.pool.query<{ sha256: string; created_at: string }>(
        `select sha256, created_at from artifact where run_id = $1 and station = $2 and type = $3 and state = 'stored'
          order by created_at desc limit 1`,
        [run.id, artifactRef.station, artifactRef.type],
      )
      artifact = rows[0]?.sha256 ?? null
      artifactAt = rows[0]?.created_at ?? null
    }
    let facts: Record<string, string | null> | null = null
    if (factNames.length) {
      facts = {}
      for (const name of factNames) {
        const input = station?.inputs.find((i) => i.name === name)
        const value = input
          ? await this.readInput(run, input.source.plugin, input.source.params ?? {})
          : null
        facts[name] =
          value && value.state === 'content' ? sha256Hex(canonicalJson(value.value)) : null
      }
    }
    return { artifactRef, artifact, artifactAt, facts }
  }

  /** What the Run page shows as the open Hold's `boundTo` (the client sends it back as `args.boundTo`); null when
   *  the Run has no open Hold at a HumanGate that declares boundTo. */
  async shownBoundTo(
    runId: string,
  ): Promise<{ artifact?: string; facts?: Record<string, string> } | null> {
    const { run, hold } = await this.loadRun(runId)
    if (!run || !hold?.evidence.gate) return null
    let v: ResolvedWorkflow
    try {
      v = await this.wfr.get({ name: run.workflow_name, version: run.workflow_version })
    } catch {
      return null // a quarantined / missing version: the page still renders, the action is refused at admit
    }
    const station = v.stations.find((s) => s.id === run.station) ?? null
    const policy = station ? findGatePolicy(station, hold.evidence.gate) : null
    if (!policy?.boundTo) return null
    const cur = await this.readBound(run, station, policy)
    const out: { artifact?: string; facts?: Record<string, string> } = {}
    if (cur.artifact) out.artifact = cur.artifact
    if (cur.facts)
      out.facts = Object.fromEntries(
        Object.entries(cur.facts).filter((e): e is [string, string] => e[1] !== null),
      )
    return out
  }

  private readInput(
    run: RunRow,
    plugin: string,
    params: Record<string, unknown>,
  ): Promise<FactValue | null> {
    return this.invokeSource(plugin, params, {
      run: {
        id: run.id,
        ticket: { system: 'ticket', key: run.ticket_ref },
        repo: run.repo,
        planId: run.plan_id,
      },
      entryKey: run.entry_key,
      visit: {
        entryKey: run.entry_key,
        station: run.station,
        n: run.visit_seq,
        reentry: run.visit_seq > 1,
      },
    })
  }

  private async invokeSource(
    plugin: string,
    params: Record<string, unknown>,
    c: {
      run: {
        id: string
        ticket: { system: string; key: string }
        repo: string
        planId: string | null
      }
      entryKey: string | null
      visit: { entryKey: string; station: string; n: number; reentry: boolean } | null
    },
  ): Promise<FactValue | null> {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), 30_000)
    try {
      return await this.ph.invokeSource(
        plugin as never,
        {
          meta: {
            runId: c.run.id || null,
            entryKey: c.entryKey,
            attemptId: null,
            correlationId: randomUUID(),
            now: new Date().toISOString() as never,
          },
          run: c.run,
          visit: c.visit,
          unit: null,
          ref: { kind: 'change', sha: null },
          params: params as JsonValue,
          deadline: new Date(Date.now() + 30_000).toISOString() as never,
          signal: ctl.signal,
        } as never,
        { ledgerRead: this.ledger.ledgerReadView() },
      )
    } finally {
      clearTimeout(timer)
    }
  }

  // Start admit (§5.2 check 9 for start): the Input facts the start.admit Rules read are pre-fetched
  // before the Run exists, in probe mode (`params.mode: 'probe'`: a Source answers "nothing there" as
  // absent instead of failing), through the producing Source the entry station declares (else the
  // catalogue producer). Keyed by fact type for RuleFacts.inputs.
  private async startInputs(
    v: ResolvedWorkflow,
    s: { workflow: string; ticket?: string; repo: string },
  ): Promise<Record<string, FactValue>> {
    const rules = v.start.admit.flatMap(pluginIdsOfRule)
    const facts = new Set(
      rules.flatMap((id) =>
        factsInOf(
          (this.ph.entry(id as never)?.plugin.manifest as unknown as Record<string, unknown>) ??
            null,
        ),
      ),
    )
    const entry = v.stations.find((x) => x.id === v.start.entry)
    const sources = entry?.inputs.map((i) => i.source) ?? []
    const out: Record<string, FactValue> = {}
    for (const fact of facts) {
      if (fact.startsWith('core.')) continue // core rule facts come from RuleFacts itself
      const producer = this.ph.producerOf(
        fact as never,
        sources.map((x) => x.plugin as never),
      )
      if (!producer) continue // the Rule sees the fact missing and refuses (fail closed)
      const declared = sources.find((x) => x.plugin === producer)?.params ?? {}
      const value = await this.invokeSource(
        producer,
        { ...declared, mode: 'probe', repo: s.repo },
        {
          run: {
            id: '',
            ticket: { system: 'ticket', key: s.ticket ?? '' },
            repo: s.repo,
            planId: null,
          },
          entryKey: null,
          visit: null,
        },
      )
      if (value) out[fact] = value
    }
    return out
  }

  private async resolvable(signers: string[]): Promise<boolean> {
    if (signers.some((s) => s.startsWith('accountRole:'))) return true
    const res = await this.identity.resolvePrincipals(signers)
    return res.some((r) => r.active && !r.bot)
  }

  // VEX view vex_visit_executors(entry_key, principal); absent before VEX exists, and then there is
  // no Attempt whose executor could sign.
  private async executors(entryKey: string): Promise<string[]> {
    const { rows } = await this.pool.query<{ ok: string | null }>(
      `select to_regclass('vex_visit_executors')::text as ok`,
    )
    if (!rows[0]?.ok) return []
    const ex = await this.pool.query<{ principal: string }>(
      `select principal from vex_visit_executors where entry_key = $1`,
      [entryKey],
    )
    return ex.rows.map((r) => r.principal)
  }

  private async ruleFacts(
    req: ActionRequest,
    who: ServerPrincipal,
    run: RunRow | null,
    hold: HoldRow | null,
  ): Promise<RuleFacts> {
    const counters = run
      ? (
          await this.pool.query(
            `select event, per, per_key, raw, free, limit_value from counter where run_id = $1`,
            [run.id],
          )
        ).rows
      : []
    const plan = run?.plan_id
      ? (await this.pool.query(`select id, status, version from plan where id = $1`, [run.plan_id]))
          .rows[0]
      : undefined
    return {
      run: run
        ? {
            id: run.id,
            station: run.station,
            entryKey: run.entry_key,
            state: run.state,
            ticket: run.ticket_ref,
            repo: run.repo,
            workflow: run.workflow_name,
          }
        : null,
      ...(hold
        ? { hold: { id: hold.id, reason: hold.reason, evidence: hold.evidence as JsonValue } }
        : {}),
      counters: counters as JsonValue,
      ...(plan ? { plan: plan as JsonValue } : {}),
      action: {
        name: req.action,
        principal: who.userId,
        accountRoles: who.accountRoles,
        override: req.override === true,
        findingRulings: (req.findingRulings ?? []) as unknown as JsonValue,
        args: (req.args ?? {}) as JsonValue,
      },
      config: {},
    }
  }

  // Check 9: declared admit Rules, all must hold. A Rule that cannot be evaluated refuses (fail closed).
  private async evalRules(exprs: RuleExpr[], rf: RuleFacts): Promise<CheckFail[]> {
    if (!exprs.length) return []
    const bag = this.ph.ruleFactBag(rf)
    const fails: CheckFail[] = []
    const evalExpr = (e: RuleExpr): { ok: boolean; why?: string } => {
      if ('all' in e) {
        for (const x of e.all) {
          const r = evalExpr(x)
          if (!r.ok) return r
        }
        return { ok: true }
      }
      if ('any' in e) {
        const rs = e.any.map(evalExpr)
        return rs.some((r) => r.ok)
          ? { ok: true }
          : { ok: false, why: rs.map((r) => r.why).join('; ') }
      }
      if ('not' in e) {
        const r = evalExpr(e.not)
        return r.why && r.why.startsWith('error')
          ? r
          : { ok: !r.ok, why: `not(${r.why ?? 'rule'})` }
      }
      const out = this.ph.evalRule(e.plugin as never, bag, (e.params ?? {}) as JsonValue)
      if (out.kind === 'value')
        return out.value ? { ok: true } : { ok: false, why: `${e.plugin}: false` }
      if (out.kind === 'failed')
        return {
          ok: false,
          why: `error ${e.plugin}: fact ${out.fact} failed (${out.reason.element}:${out.reason.name})`,
        }
      return { ok: false, why: `error ${e.plugin}: ${out.reason.element}:${out.reason.name}` }
    }
    for (const e of exprs) {
      const r = evalExpr(e)
      if (!r.ok)
        fails.push({ check: 9, kind: 'admitRule', text: `admit Rule refused: ${r.why ?? 'false'}` })
    }
    return fails
  }

  // H1: a signer set that resolves to nobody at runtime puts the Run into Hold(failure) at once.
  private async signerUnresolvable(r: Refusal, runId: string, idem: string): Promise<void> {
    if (!r.fail.text.startsWith('core/human-action:signer-unresolvable') || !this.eng) return
    const { run } = await this.loadRun(runId)
    if (!run || run.state === 'done' || run.state === 'cancelled') return
    await this.eng
      .reconcile({
        kind: 'hold',
        runId,
        entryKey: run.entry_key,
        eventKey: `signer-unresolvable:${idem}`,
        reason: 'failure',
        evidence: {
          kind: 'failure',
          station: run.station,
          entryKey: run.entry_key,
          version: `${run.workflow_name}@${run.workflow_version}`,
          error: {
            element: 'core/human-action',
            failureReason: 'core/human-action:signer-unresolvable',
            raw: r.fail.text,
          },
        },
      })
      .catch((e: Error) =>
        this.logger.warn(`signer-unresolvable Hold for ${runId} not written: ${e.message}`),
      )
  }

  // §5.1 move part + §5.3 action → move.
  private async moveRun(
    p: PreparedRun,
    who: ServerPrincipal,
    idem: string,
    eventKey: string,
    recordIdem: string,
    fan: { id: string; members: Array<{ runId: string; entryKey: string }> } | null,
    fanoutParentId: string | undefined,
    leadRecordId?: string,
  ): Promise<ActionResponse> {
    const { req, run, hold } = p
    const refuse = (r: Refusal): Promise<ActionResponse> =>
      this.refuse(req, who, idem, r, { fanoutParentId })
    const principal = `user:${who.userId}`
    let route: ResolvedRoute | undefined

    if (req.action === 'operator.sweepNow') {
      if (!this.sweep)
        return refuse(
          refusal(3, 'actionNotAllowedHere', 'the sweep (SWP) is not available in this deployment'),
        )
      await this.sweep.requestRound({ runId: run.id }, principal)
      return this.applyOwnTx(req, who, this.runCtx(p, 'operator', recordIdem, fanoutParentId), {
        requested: 'sweepRound',
      })
    }
    if (req.action === 'terminal.open' || req.action === 'terminal.close') {
      if (!this.terminals.available)
        return refuse(
          refusal(
            3,
            'actionNotAllowedHere',
            'the debug terminal (CAP) is not available in this deployment',
          ),
        )
      const workspaceId =
        typeof req.args?.workspaceId === 'string' ? req.args.workspaceId : undefined
      if (req.action === 'terminal.close') {
        const closed = await this.terminals.closeFor(run.id, workspaceId)
        return this.applyOwnTx(req, who, this.runCtx(p, 'terminal', recordIdem, fanoutParentId), {
          closed,
        })
      }
      const owned = await this.pool
        .query(`select 1 from workspace where id = $1 and run_id = $2`, [workspaceId, run.id])
        .catch(() => ({ rowCount: 0 }))
      if (!owned.rowCount)
        return refuse(
          refusal(
            10,
            'actionNotAllowedHere',
            `Workspace ${workspaceId} is not a Workspace of this Run`,
          ),
        )
      const opened = await this.terminals.open(workspaceId!, run.id, who.userId)
      if (!opened.ok) return refuse(refusal(10, 'actionNotAllowedHere', opened.text))
      return this.applyOwnTx(
        req,
        who,
        this.runCtx(p, 'terminal', recordIdem, fanoutParentId),
        opened,
      )
    }
    if (req.action.startsWith('manual.'))
      return this.manual(p, who, refuse, recordIdem, fanoutParentId)
    if (req.action === 'comment') {
      const act = (p.gatePolicy?.actions.comment?.act ?? []).length > 0
      if (!act)
        return this.recordOnly(req, who, {
          ...this.runCtx(p, 'comment', recordIdem, fanoutParentId),
          applied: false,
        })
    }
    if (!this.eng) return this.noEngine(req, who, idem)

    if (req.action === 'sendback') {
      if (!this.vex)
        return refuse(
          refusal(
            3,
            'actionNotAllowedHere',
            'Route resolution (VEX) is not available in this deployment',
          ),
        )
      const r = await this.vex.resolveRoute({
        runId: run.id,
        entryKey: run.entry_key,
        source: 'human',
        target: req.route?.target,
        reopen: req.route?.reopen,
        routeId: typeof req.args?.routeId === 'string' ? req.args.routeId : undefined,
      })
      if (!r.ok) {
        const kind: RefusalKind =
          r.refusal.kind === 'stale' ? 'staleEntryKey' : 'actionNotAllowedHere'
        return refuse(
          refusal(
            3,
            kind,
            `send-back refused: ${r.refusal.kind}${r.refusal.detail ? ` (${r.refusal.detail})` : ''}`,
          ),
        )
      }
      route = r.route
    }
    if (req.action === 'rejudge' || (req.action === 'accept' && !hold?.evidence.gate)) {
      if (!this.vex)
        return refuse(
          refusal(
            3,
            'actionNotAllowedHere',
            'rejudge preparation (VEX) is not available in this deployment',
          ),
        )
      const r = await this.vex.prepareRejudge({ runId: run.id, entryKey: run.entry_key })
      if (!r.ok)
        return refuse(
          refusal(
            3,
            'actionNotAllowedHere',
            `nothing to ${req.action === 'accept' ? 'accept' : 'rejudge'}: ${r.why}`,
          ),
        )
    }

    const kind: RecordKind = DECISIONS.has(req.action)
      ? 'decision'
      : req.action === 'comment'
        ? 'comment'
        : 'intervention'
    const ctx: RecordCtx = {
      ...this.runCtx(p, kind, recordIdem, fanoutParentId),
      applied: true,
      route,
      quorum:
        p.facts.quorum && p.facts.quorum.need > 1
          ? { need: p.facts.quorum.need, signerRecordIds: p.signerIds }
          : undefined,
      id: leadRecordId,
    }
    const recordId = leadRecordId ?? randomUUID()
    ctx.id = recordId
    const onDecision = async (tx: Queryable, s: MoveSummary): Promise<string> => {
      const id = await this.insertRecord(tx, req, who, ctx, s)
      if (req.action === 'interrupt.reviseUpstream') {
        const a = req.args!.artifact as { station: string; type: string }
        await this.artifacts.putRevision(tx, {
          runId: run.id,
          station: a.station,
          type: a.type,
          content: Buffer.from(String(req.args!.content)),
          actionRecordId: id,
        })
      }
      return id
    }

    let move: HacMoveRequest
    const base = { runId: run.id, entryKey: run.entry_key, eventKey }
    switch (req.action) {
      case 'resume':
      case 'accept':
      case 'rejudge':
        move = {
          kind: 'release',
          ...base,
          holdId: hold!.id,
          by: { kind: 'human', principal, action: req.action },
          ...(req.answers ? { answers: req.answers } : {}),
          ...(req.action === 'rejudge' ? { target: 'rejudge' as const } : {}),
          ...(req.override ? { override: true } : {}),
          actionRecordId: recordId,
          // HAC §5.3 / A-5: the record content act Effects read (ENG adds id/gate/actor).
          actionRecord: {
            action: req.action,
            reason: req.reason,
            boundTo: p.boundTo,
            boundFacts: p.boundFacts,
          },
          ...(req.credentialDecision
            ? { credentialDecision: { ...req.credentialDecision, actionRecordId: recordId } }
            : {}),
          ...(fan ? { fanout: fan } : {}),
        }
        break
      case 'sendback':
        move = { kind: 'sendback', ...base, route: route!, origin: 'human' }
        break
      case 'raiseCostBudget':
        // ENG raises the budget (LA) in the release transaction, then releases the Hold like a resume.
        move = {
          kind: 'release',
          ...base,
          holdId: hold!.id,
          by: { kind: 'human', principal, action: 'resume' },
          actionRecordId: recordId,
          costLimit: req.args!.limit as number,
        }
        break
      case 'interrupt.reviseUpstream': {
        const a = req.args!.artifact as { station: string; type: string }
        move = {
          kind: 'interruptRequest',
          runId: run.id,
          eventKey: `interrupt:${idem}`,
          upstream: { artifact: a, version: sha256Hex(String(req.args!.content)) },
        }
        break
      }
      default:
        move = {
          kind: 'human',
          ...base,
          action: req.action as 'advance' | 'kill' | 'stop' | 'repin' | 'comment',
          principal,
          ...(req.action === 'repin' ? { targetVersion: req.targetVersion } : {}),
        }
    }

    let res: MoveResult
    try {
      res = await this.eng.reconcile(move, { onDecision })
    } catch (err) {
      // The move transaction rolled back (record included): a refusal, recorded on its own.
      return refuse(
        refusal(3, 'effectRefused', `the move did not commit: ${(err as Error).message}`),
      )
    }
    return this.fromMove(res, req, who, idem, recordIdem, fanoutParentId)
  }

  // VEX §9.12 / HAC §14: take over (claim), hand back (done) or revoke a manual-mode Attempt of the current
  // Visit. The record id is fixed first so VEX stores the admitted action that moved its axis; the claim's
  // env values go back in this response only, never into action_record (K-077).
  private async manual(
    p: PreparedRun,
    who: ServerPrincipal,
    refuse: (r: Refusal) => Promise<ActionResponse>,
    recordIdem: string,
    fanoutParentId: string | undefined,
  ): Promise<ActionResponse> {
    const { req, run } = p
    const vex = this.vex
    if (!vex?.claimManual || !vex.manualDone || !vex.revokeClaim)
      return refuse(
        refusal(3, 'actionNotAllowedHere', 'manual mode (VEX) is not available in this deployment'),
      )
    const attemptId = req.args!.attemptId as string
    const own = await this.pool
      .query(`select 1 from attempt where id = $1 and run_id = $2 and entry_key = $3`, [
        attemptId,
        run.id,
        run.entry_key,
      ])
      .catch(() => ({ rowCount: 0 }))
    if (!own.rowCount)
      return refuse(
        refusal(
          10,
          'actionNotAllowedHere',
          `Attempt ${attemptId} is not an Attempt of the current Visit`,
        ),
      )
    const id = randomUUID()
    const ctx = { ...this.runCtx(p, 'intervention', recordIdem, fanoutParentId), id }
    if (req.action === 'manual.claim') {
      const c = await vex.claimManual({
        attemptId,
        claimant: `user:${who.userId}`,
        actionRecordId: id,
      })
      if ('refused' in c)
        return refuse(refusal(10, 'actionNotAllowedHere', `manual claim refused: ${c.refused}`))
      const res = await this.applyOwnTx(req, who, ctx, {
        claimed: attemptId,
        envNames: Object.keys(c.env),
        windowUntil: c.windowUntil,
      })
      return res.result === 'applied'
        ? { ...res, move: { ...(res.move as object), env: c.env, spec: c.spec } }
        : res
    }
    const r =
      req.action === 'manual.done'
        ? await vex.manualDone({ attemptId, actionRecordId: id })
        : await vex.revokeClaim({ attemptId, actionRecordId: id })
    if (!r.ok)
      return refuse(
        refusal(
          10,
          'actionNotAllowedHere',
          `${req.action} refused: ${r.why ?? 'not possible now'}`,
        ),
      )
    return this.applyOwnTx(req, who, ctx, {
      [req.action === 'manual.done' ? 'done' : 'revoked']: attemptId,
    })
  }

  private runCtx(
    p: PreparedRun,
    kind: RecordKind,
    idemKey: string,
    fanoutParentId?: string,
  ): RecordCtx {
    return {
      kind,
      applied: true,
      runId: p.run.id,
      entryKey: p.run.entry_key,
      station: p.run.station,
      workflowRef: `${p.v.ref.name}@${p.v.ref.version}`,
      planId: p.run.plan_id ?? undefined,
      holdId: p.hold?.id ?? null,
      boundTo: p.boundTo,
      boundFacts: p.boundFacts,
      externalEvidence: p.externalEvidence,
      fanoutParentId: fanoutParentId ?? null,
      idemKey,
    }
  }

  // Actions that move nothing in ENG (operator, terminal): the record in its own tx after the call.
  private async applyOwnTx(
    req: ActionRequest,
    who: ServerPrincipal,
    c: RecordCtx,
    move: unknown,
  ): Promise<ActionResponse> {
    const id = await withTransaction(this.pool, (tx) => this.insertRecord(tx, req, who, c, move))
    return { result: 'applied', actionRecordId: id, move }
  }

  // Maps ENG's MoveResult (§5.1). `recordIdem` finds the record of a move that committed earlier.
  private async fromMove(
    res: MoveResult | { kind: 'applied'; outbox: number[] },
    req: ActionRequest,
    who: ServerPrincipal,
    idem: string,
    recordIdem: string,
    fanoutParentId?: string,
  ): Promise<ActionResponse> {
    const refuse = (kind: RefusalKind, text: string): Promise<ActionResponse> =>
      this.refuse(
        req,
        who,
        idem,
        refusal(kind === 'casLost' || kind === 'versionConflict' ? 2 : 3, kind, text),
        { fanoutParentId },
      )
    switch (res.kind) {
      case 'versionConflict':
        return refuse(
          'casLost',
          'the Run changed while the action was admitted; reload and act again',
        )
      case 'staleSignal':
        return refuse('staleEntryKey', 'the Visit this action targets is no longer current')
      case 'refused':
        return res.why === 'repinConflict'
          ? refuse(
              'repinConflict',
              'the target version conflicts with the Run (station missing or changed)',
            )
          : res.why === 'planActNeedsFanout'
            ? refuse(
                'planConflict',
                'this act needs the whole Plan: accept it on the lead with fanout members',
              )
            : res.why === 'planConflict'
              ? refuse(
                  'planConflict',
                  'the Plan is not in a state that allows this action (members still live, or merges decide it)',
                )
              : refuse(
                  'actionNotAllowedHere',
                  'the Visit has Effects out; stop is not possible until they are back',
                )
      case 'aborted':
        return refuse(
          'effectRefused',
          `${res.effect ? `${res.effect}: ` : ''}${res.refusal ?? res.detail}`,
        )
      case 'deferred': {
        const holdId = res.cause.kind === 'openHold' ? String(res.cause.holdId ?? '') : ''
        const holdReason =
          res.cause.kind === 'openHold' ? String(res.cause.reason ?? '') : res.cause.kind
        const text = `held by ${holdId ? `${holdReason} Hold ${holdId}` : res.cause.kind}; act again after it is released`
        const r = await this.refuse(req, who, idem, refusal(3, 'deferredByHold', text), {
          fanoutParentId,
        })
        return { result: 'deferred', refusalRecordId: r.refusalRecordId, holdId, holdReason, text }
      }
      case 'noop': {
        const { rows } = await this.pool.query<{ id: string }>(
          `select id from action_record where idem_key = $1`,
          [recordIdem],
        )
        if (rows[0]) return { result: 'applied', actionRecordId: rows[0].id, move: res }
        return refuse('actionNotAllowedHere', `nothing to do: ${res.why}`)
      }
      default:
        break
    }
    const { rows } = await this.pool.query<{ id: string }>(
      `select id from action_record where idem_key = $1`,
      [recordIdem],
    )
    if (!rows[0]) {
      // ENG committed a move without running onDecision (e.g. a comment that only records): record it.
      return refuse(
        'actionNotAllowedHere',
        `the engine answered ${res.kind} without a decision record`,
      )
    }
    const out: ActionResponse = { result: 'applied', actionRecordId: rows[0].id, move: res }
    if (res.kind === 'released' && res.stage === 'acting' && res.outbox.length) {
      out.effects = await this.waitForActs(res.outbox)
    }
    return out
  }

  // fix-1/fix-4: wait up to hac.act.syncWaitS for the act Effects' outcomes.
  private async waitForActs(outbox: number[]): Promise<EffectReport[]> {
    const waitS = parsePositiveEnv(this.config.get<string>('hac.act.syncWaitS'), 30)
    const until = Date.now() + waitS * 1000
    for (;;) {
      const { rows } = await this.pool.query<{
        id: string
        effect_name: string
        kind: string | null
        evidence: { text?: string; error?: string } | null
      }>(
        `select o.id::text, o.effect_name, last.kind, last.evidence
           from outbox o
           left join lateral (select kind, evidence from effect_outcome_v v where v.execution_id = o.id
                               order by v.id desc limit 1) last on true
          where o.id = any($1::bigint[])`,
        [outbox],
      )
      const decided = rows.every((r) => r.kind && r.kind !== 'transient')
      if (decided || Date.now() >= until) {
        return rows.map((r) => {
          if (!r.kind || r.kind === 'transient')
            return { effect: r.effect_name, outcome: 'pending' as const }
          if (r.kind === 'applied' || r.kind === 'applied-by-operator')
            return { effect: r.effect_name, outcome: 'applied' as const }
          return {
            effect: r.effect_name,
            outcome: 'refused' as const,
            text: r.evidence?.text ?? r.evidence?.error ?? r.kind,
          }
        })
      }
      await sleep(1000)
    }
  }

  // §5.4 fan-out: all-or-nothing admit, then provider-first moves, each in its own tx.
  private async fanout(
    lead: PreparedRun,
    who: ServerPrincipal,
    idem: string,
  ): Promise<ActionResponse> {
    const { rows: members } = await this.pool.query<{ run_id: string; entry_key: string }>(
      `select pm.run_id, r.entry_key from plan_member pm join run r on r.id = pm.run_id
        where pm.plan_id = $1 and pm.run_id <> $2 and r.state in ('active','held')
        order by (pm.role = 'provider') desc, pm.group_id, pm.index`,
      [lead.run.plan_id, lead.run.id],
    )
    const prepared: PreparedRun[] = []
    const refused: MemberResult[] = []
    for (const m of members) {
      const mreq: ActionRequest = {
        ...lead.req,
        target: { run: m.run_id, entryKey: m.entry_key },
        fanout: 'self',
      }
      const p = await this.prepareRun(mreq, who, m.run_id, m.entry_key, true)
      if ('ready' in p) prepared.push(p.ready)
      else if ('fail' in p)
        refused.push({
          runId: m.run_id,
          result: 'refused',
          recordId: '',
          kind: p.fail.kind,
          text: p.fail.text,
        })
      else
        refused.push({
          runId: m.run_id,
          result: 'refused',
          recordId: '',
          kind: 'memberRefused',
          text: 'partial action',
        })
    }
    if (refused.length) {
      return this.refuse(
        lead.req,
        who,
        idem,
        refusal(11, 'memberRefused', `${refused.length} Plan member(s) refused the action`),
        { members: refused },
      )
    }
    const fan = {
      id: idem,
      members: prepared.map((p) => ({ runId: p.run.id, entryKey: p.run.entry_key })),
    }
    const leadRecordId = randomUUID()
    const results: MemberResult[] = []
    for (const p of prepared) {
      const memberIdem = `${idem}#${p.run.id}`
      const r = await this.moveRun(
        p,
        who,
        idem,
        `human:${memberIdem}`,
        memberIdem,
        fan,
        leadRecordId,
      )
      results.push(
        r.result === 'applied' || r.result === 'recorded'
          ? { runId: p.run.id, result: 'applied', recordId: r.actionRecordId }
          : r.result === 'deferred'
            ? {
                runId: p.run.id,
                result: 'deferred',
                recordId: r.refusalRecordId,
                kind: 'deferredByHold',
                text: r.text,
              }
            : {
                runId: p.run.id,
                result: 'refused',
                recordId: r.refusalRecordId,
                kind: r.kind,
                text: r.text,
              },
      )
    }
    const leadRes = await this.moveRun(
      lead,
      who,
      idem,
      `human:${idem}`,
      idem,
      fan,
      undefined,
      leadRecordId,
    )
    return { ...leadRes, members: results } as ActionResponse
  }

  // ============================================================== plan target

  private async actOnPlan(
    req: ActionRequest,
    who: ServerPrincipal,
    idem: string,
  ): Promise<ActionResponse> {
    const t = req.target as { plan: string; planVersion: number }
    const { rows } = await this.pool.query<{
      id: string
      status: string
      version: string
      lead_run_id: string | null
    }>(`select id, status, version, lead_run_id from plan where id = $1`, [t.plan])
    const plan = rows[0]
    if (!plan)
      return this.refuse(req, who, idem, refusal(3, 'actionNotAllowedHere', `no Plan ${t.plan}`))
    const { run } = plan.lead_run_id ? await this.loadRun(plan.lead_run_id) : { run: null }
    const v = run
      ? await this.wfr
          .get({ name: run.workflow_name, version: run.workflow_version })
          .catch(() => null)
      : null
    const name = req.action.slice('plan.'.length) as 'confirmOrder'
    const decl = v?.multiRepo?.actions[name] ?? null
    const ALLOWED: Record<string, string[]> = {
      confirmOrder: ['active'],
      dropGroup: ['stalled'],
      closePartial: ['stalled'],
      retryMember: ['stalled'],
      reselectRepoSet: ['stalled'],
    }
    const state: CheckFail[] = !decl
      ? [
          {
            check: 3,
            kind: 'actionNotAllowedHere',
            text: `${req.action} is not declared by this workflow's multiRepo`,
          },
        ]
      : !ALLOWED[name].includes(plan.status)
        ? [
            {
              check: 3,
              kind: 'planConflict',
              text: `${req.action} is not allowed while the Plan is ${plan.status}`,
            },
          ]
        : []
    const facts = this.simpleFacts({
      versionOk: Number(plan.version) === t.planVersion,
      versionText: `the Plan moved on: version ${plan.version}, the page showed ${t.planVersion}`,
      state,
      roles: decl?.accountRoles?.length ? { required: decl.accountRoles as AccountRole[] } : null,
      admitRule: await this.evalRules(decl?.admit ?? [], await this.ruleFacts(req, who, run, null)),
    })
    const r = admit(req, who, facts)
    if (r.kind !== 'admit')
      return this.refuse(
        req,
        who,
        idem,
        r.kind === 'refuse'
          ? { fail: r.refusal, checks: r.checks }
          : refusal(3, 'actionNotAllowedHere', 'partial'),
      )
    if (!this.eng) return this.noEngine(req, who, idem)
    if (!this.eng.planAction)
      return this.refuse(
        req,
        who,
        idem,
        refusal(3, 'actionNotAllowedHere', 'Plan actions are not available in this engine build'),
      )
    const ctx: RecordCtx = {
      kind: 'planAction',
      applied: true,
      planId: plan.id,
      runId: run?.id,
      idemKey: idem,
    }
    const res = await this.eng
      .planAction(
        { planId: plan.id, action: name, principal: `user:${who.userId}`, args: req.args ?? {} },
        { onDecision: (tx, s) => this.insertRecord(tx, req, who, ctx, s) },
      )
      .catch((e: Error) => ({
        kind: 'aborted' as const,
        why: 'inTxEffectFailed' as const,
        detail: e.message,
      }))
    if (res.kind === 'versionConflict')
      return this.refuse(
        req,
        who,
        idem,
        refusal(2, 'versionConflict', 'the Plan changed; reload and act again'),
      )
    return this.fromMove(res, req, who, idem, idem)
  }

  private simpleFacts(
    p: Partial<AdmitFacts> & Pick<AdmitFacts, 'versionOk' | 'versionText'>,
  ): AdmitFacts {
    return {
      state: [],
      roles: null,
      policy: null,
      signersResolvable: true,
      executors: [],
      questions: null,
      openFindingRefs: [],
      boundTo: [],
      admitRule: [],
      specific: [],
      ...p,
    }
  }

  // ============================================================== PendingItem target (K-205)

  private async actOnPendingItem(
    req: ActionRequest,
    who: ServerPrincipal,
    idem: string,
  ): Promise<ActionResponse> {
    const t = req.target as { pendingItem: string; version: number }
    const { rows } = await this.pool.query<{
      id: string
      station: string
      run_id: string | null
      state: string
      version: number
      actions: string[]
    }>(`select id, station, run_id, state, version, actions from pending_item where id = $1`, [
      t.pendingItem,
    ])
    const item = rows[0]
    if (!item)
      return this.refuse(
        req,
        who,
        idem,
        refusal(3, 'actionNotAllowedHere', `no PendingItem ${t.pendingItem}`),
      )
    const action = typeof req.args?.action === 'string' ? req.args.action : ''
    const { run } = item.run_id ? await this.loadRun(item.run_id) : { run: null }
    const v = run
      ? await this.wfr
          .get({ name: run.workflow_name, version: run.workflow_version })
          .catch(() => null)
      : null
    const decl =
      v?.stations
        .find((s) => s.id === item.station)
        ?.pendingItems?.actions.find((a) => a.name === action) ?? null
    const state: CheckFail[] =
      item.state !== 'open'
        ? [{ check: 3, kind: 'actionNotAllowedHere', text: `the PendingItem is ${item.state}` }]
        : !item.actions.includes(action) || !decl
          ? [
              {
                check: 3,
                kind: 'actionNotAllowedHere',
                text: `"${action}" is not a declared action of this PendingItem`,
              },
            ]
          : []
    const facts = this.simpleFacts({
      versionOk: item.version === t.version,
      versionText: `the PendingItem moved on: version ${item.version}, the page showed ${t.version}`,
      state,
      roles: decl?.accountRoles?.length ? { required: decl.accountRoles as AccountRole[] } : null,
      admitRule: await this.evalRules(decl?.admit ?? [], await this.ruleFacts(req, who, run, null)),
    })
    const r = admit(req, who, facts)
    if (r.kind !== 'admit')
      return this.refuse(
        req,
        who,
        idem,
        r.kind === 'refuse'
          ? { fail: r.refusal, checks: r.checks }
          : refusal(3, 'actionNotAllowedHere', 'partial'),
      )
    if (!this.eng) return this.noEngine(req, who, idem)
    const ctx: RecordCtx = {
      kind: 'pendingItemAction',
      applied: true,
      pendingItemId: item.id,
      runId: run?.id,
      station: item.station,
      idemKey: idem,
    }
    const res = await this.eng
      .actOnPendingItem(
        { pendingItemId: item.id, version: t.version, action, principal: `user:${who.userId}` },
        { onDecision: (tx, s) => this.insertRecord(tx, req, who, ctx, s) },
      )
      .catch((e: Error) => ({
        kind: 'aborted' as const,
        why: 'inTxEffectFailed' as const,
        detail: e.message,
      }))
    if (res.kind === 'versionConflict')
      return this.refuse(
        req,
        who,
        idem,
        refusal(2, 'versionConflict', 'the PendingItem changed; reload and act again'),
      )
    return this.fromMove(res, req, who, idem, idem)
  }

  // ============================================================== Ledger target (K-238)

  private async actOnLedger(
    req: ActionRequest,
    who: ServerPrincipal,
    idem: string,
  ): Promise<ActionResponse> {
    const t = req.target as {
      ledger: { station: string; name: string; key: string }
      version: number
    }
    const { rows } = await this.pool.query<{
      version: number
      state: string
      run_id: string | null
      owner_station: string
    }>(
      `select version, state, run_id, owner_station from ledger_entry where ledger = $1 and key = $2`,
      [t.ledger.name, t.ledger.key],
    )
    const entry = rows[0]
    if (!entry)
      return this.refuse(
        req,
        who,
        idem,
        refusal(3, 'actionNotAllowedHere', `no Ledger entry ${t.ledger.name}/${t.ledger.key}`),
      )
    const { run } = entry.run_id ? await this.loadRun(entry.run_id) : { run: null }
    const v = run
      ? await this.wfr
          .get({ name: run.workflow_name, version: run.workflow_version })
          .catch(() => null)
      : null
    const verb = req.action.slice('ledger.'.length) as 'clear' | 'reopen' | 'promote'
    const ledgerDecl =
      v?.stations
        .find((s) => s.id === entry.owner_station)
        ?.ledgers.find((l) => l.name === t.ledger.name) ?? null
    const ap = ledgerDecl?.edit.actions[verb] ?? null
    const state: CheckFail[] = !ap
      ? [
          {
            check: 3,
            kind: 'actionNotAllowedHere',
            text: `${verb} is not in the edit.actions of Ledger ${t.ledger.name}`,
          },
        ]
      : t.ledger.station !== entry.owner_station
        ? [
            {
              check: 3,
              kind: 'actionNotAllowedHere',
              text: `Ledger ${t.ledger.name} belongs to station ${entry.owner_station}`,
            },
          ]
        : []
    const policy = ledgerDecl?.edit
    const facts = this.simpleFacts({
      versionOk: entry.version === t.version,
      versionText: `the Ledger entry moved on: version ${entry.version}, the page showed ${t.version}`,
      state,
      roles: ap?.accountRoles?.length ? { required: ap.accountRoles as AccountRole[] } : null,
      policy: policy
        ? {
            signers: policy.signers,
            quorum: 1,
            excludeExecutor: false,
            excludeBot: policy.excludeBot,
            override: false,
          }
        : null,
      signersResolvable: policy ? await this.resolvable(policy.signers) : true,
      admitRule: await this.evalRules(ap?.admit ?? [], await this.ruleFacts(req, who, run, null)),
    })
    const r = admit(req, who, facts)
    if (r.kind !== 'admit')
      return this.refuse(
        req,
        who,
        idem,
        r.kind === 'refuse'
          ? { fail: r.refusal, checks: r.checks }
          : refusal(3, 'actionNotAllowedHere', 'partial'),
      )
    const ctx: RecordCtx = {
      kind: 'ledgerEdit',
      applied: true,
      ledgerRef: t.ledger,
      runId: run?.id,
      idemKey: idem,
    }
    try {
      const id = await withTransaction(this.pool, async (tx) => {
        const recordId = await this.insertRecord(tx, req, who, ctx)
        const res = await this.ledger.editLedger(tx, {
          ledger: t.ledger.name,
          key: t.ledger.key,
          action: verb,
          expect: t.version,
          decisionRecordId: recordId,
        })
        if (res === 'version-mismatch') throw new VersionMismatch()
        return recordId
      })
      return { result: 'applied', actionRecordId: id, move: { kind: 'ledgerEdited', action: verb } }
    } catch (err) {
      if (err instanceof VersionMismatch)
        return this.refuse(
          req,
          who,
          idem,
          refusal(2, 'versionConflict', 'the Ledger entry changed; reload and act again'),
        )
      return this.refuse(
        req,
        who,
        idem,
        refusal(3, 'effectRefused', `ledger edit did not commit: ${(err as Error).message}`),
      )
    }
  }

  // ============================================================== switches and operator actions

  private async actOnDispatchHold(
    req: ActionRequest,
    who: ServerPrincipal,
    idem: string,
  ): Promise<ActionResponse> {
    const name = (req.target as { workflow: string }).workflow
    const v = await this.wfr.active(name).catch(() => null)
    const toggle = v?.dispatchHold.toggle
    const facts = this.simpleFacts({
      versionOk: true,
      versionText: '',
      specific: v
        ? []
        : [
            {
              check: 10,
              kind: 'workflowNotRegistered',
              text: `workflow ${name} has no active version`,
            },
          ],
      roles: toggle
        ? { required: toggle.accountRoles as AccountRole[] }
        : { required: [this.adminRole] },
      admitRule: await this.evalRules(
        toggle?.admit ?? [],
        await this.ruleFacts(req, who, null, null),
      ),
    })
    const r = admit(req, who, facts)
    if (r.kind !== 'admit')
      return this.refuse(
        req,
        who,
        idem,
        r.kind === 'refuse'
          ? { fail: r.refusal, checks: r.checks }
          : refusal(3, 'actionNotAllowedHere', 'partial'),
      )
    if (!this.eng) return this.noEngine(req, who, idem)
    const ctx: RecordCtx = { kind: 'switch', applied: true, workflowRef: name, idemKey: idem }
    let recordId: string | null = null
    const res = await this.eng.setDispatchHold(
      {
        workflow: name,
        on: req.action === 'dispatchHold.on',
        reason: req.reason,
        principal: `user:${who.userId}`,
      },
      { onDecision: async (tx, s) => (recordId = await this.insertRecord(tx, req, who, ctx, s)) },
    )
    if (res.kind === 'refused')
      return this.refuse(
        req,
        who,
        idem,
        refusal(1, 'reasonMissing', 'a reason is required to switch dispatchHold'),
      )
    if (!recordId)
      return this.refuse(
        req,
        who,
        idem,
        refusal(3, 'actionNotAllowedHere', 'the engine set dispatchHold without a decision record'),
      )
    return { result: 'applied', actionRecordId: recordId, move: res }
  }

  private async adminOnly(
    req: ActionRequest,
    who: ServerPrincipal,
    idem: string,
    extra: CheckFail[] = [],
  ): Promise<ActionResponse | null> {
    const r = admit(
      req,
      who,
      this.simpleFacts({
        versionOk: true,
        versionText: '',
        roles: { required: [this.adminRole] },
        specific: extra,
      }),
    )
    return r.kind === 'refuse'
      ? this.refuse(req, who, idem, { fail: r.refusal, checks: r.checks })
      : null
  }

  private async actOnQuarantine(
    req: ActionRequest,
    who: ServerPrincipal,
    idem: string,
  ): Promise<ActionResponse> {
    const id = (req.target as { quarantine: string }).quarantine
    const refused = await this.adminOnly(req, who, idem)
    if (refused) return refused
    const by = `user:${who.userId}`
    let move: unknown
    try {
      move =
        req.action === 'operator.revalidateQuarantine'
          ? await this.wfr.revalidateQuarantined(id, by)
          : (await this.wfr.dismissQuarantine(id, by, req.reason), { dismissed: id })
    } catch (err) {
      return this.refuse(req, who, idem, refusal(3, 'actionNotAllowedHere', (err as Error).message))
    }
    return this.applyOwnTx(
      req,
      who,
      { kind: 'operator', applied: true, idemKey: idem, ledgerRef: { quarantine: id } },
      move,
    )
  }

  // SAT kill switch (SAT §2, HAC §13): Admin; the change is recorded here (kind switch), SAT keeps the current row.
  private async actOnSatSwitch(
    req: ActionRequest,
    who: ServerPrincipal,
    idem: string,
  ): Promise<ActionResponse> {
    const service = (req.target as { satSwitch: string }).satSwitch
    const known = (
      await this.pool
        .query(`select 1 from sat_switch where service = $1`, [service])
        .catch(() => ({ rowCount: 0 }))
    ).rowCount
    const refused = await this.adminOnly(
      req,
      who,
      idem,
      known
        ? []
        : [{ check: 10, kind: 'actionNotAllowedHere', text: `no satellite service ${service}` }],
    )
    if (refused) return refused
    if (!this.satSwitches)
      return this.refuse(
        req,
        who,
        idem,
        refusal(
          3,
          'actionNotAllowedHere',
          'the satellites (SAT) are not available in this deployment',
        ),
      )
    const on = req.action === 'satSwitch.on'
    await this.satSwitches.set(service, on, `user:${who.userId}`, req.reason)
    return this.applyOwnTx(
      req,
      who,
      { kind: 'switch', applied: true, idemKey: idem, ledgerRef: { satSwitch: service } },
      { service, on },
    )
  }

  // Advisor suggestion accept/reject (F-141): any person; the suggestion's version is the expect.
  private async actOnSuggestion(
    req: ActionRequest,
    who: ServerPrincipal,
    idem: string,
  ): Promise<ActionResponse> {
    const t = req.target as { suggestion: string; version: number }
    const r = admit(req, who, this.simpleFacts({ versionOk: true, versionText: '' }))
    if (r.kind === 'refuse')
      return this.refuse(req, who, idem, { fail: r.refusal, checks: r.checks })
    if (!this.advisor)
      return this.refuse(
        req,
        who,
        idem,
        refusal(3, 'actionNotAllowedHere', 'the advisor (SAT) is not available in this deployment'),
      )
    const decision = req.action === 'advisor.accept' ? 'accept' : 'reject'
    const out = await this.advisor.decide(t.suggestion, decision, `user:${who.userId}`, t.version)
    if (out === 'stale')
      return this.refuse(
        req,
        who,
        idem,
        refusal(
          2,
          'versionConflict',
          `suggestion ${t.suggestion} is no longer at version ${t.version} or no longer proposed`,
        ),
      )
    return this.applyOwnTx(
      req,
      who,
      { kind: 'decision', applied: true, idemKey: idem, ledgerRef: { suggestion: t.suggestion } },
      { suggestion: t.suggestion, decision },
    )
  }

  // MGW D-13.7: Admin only, reason required (check 1); MGW writes pseudonym_reversal, HAC the action record (without
  // the original, which is returned in this response only).
  private async actOnPseudonym(
    req: ActionRequest,
    who: ServerPrincipal,
    idem: string,
  ): Promise<ActionResponse> {
    const t = (req.target as { pseudonym: { ticketId: string; pseudonym: string } }).pseudonym
    const refused = await this.adminOnly(req, who, idem)
    if (refused) return refused
    if (!this.pseudonyms)
      return this.refuse(
        req,
        who,
        idem,
        refusal(
          3,
          'actionNotAllowedHere',
          'the model gateway (MGW) is not available in this deployment',
        ),
      )
    let original: string
    try {
      original = await this.pseudonyms.reversePseudonym({
        ticketId: t.ticketId,
        pseudonym: t.pseudonym,
        actor: `user:${who.userId}`,
        reason: req.reason,
      })
    } catch (err) {
      return this.refuse(
        req,
        who,
        idem,
        refusal(10, 'actionNotAllowedHere', (err as Error).message),
      )
    }
    const res = await this.applyOwnTx(
      req,
      who,
      { kind: 'operator', applied: true, idemKey: idem, ledgerRef: { pseudonym: t } },
      { reversed: t.pseudonym },
    )
    return res.result === 'applied' ? { ...res, move: { ...(res.move as object), original } } : res
  }

  private async actOnOutbox(
    req: ActionRequest,
    who: ServerPrincipal,
    idem: string,
  ): Promise<ActionResponse> {
    const id = (req.target as { outbox: number }).outbox
    const { rows } = await this.pool.query<{ state: string; run_id: string }>(
      `select e.state, o.run_id from outbox o left join effect_execution e on e.id = o.id where o.id = $1`,
      [id],
    )
    const refused = await this.adminOnly(
      req,
      who,
      idem,
      rows[0] ? [] : [{ check: 10, kind: 'actionNotAllowedHere', text: `no outbox entry ${id}` }],
    )
    if (refused) return refused
    if (!this.operatorEffects)
      return this.refuse(
        req,
        who,
        idem,
        refusal(
          3,
          'actionNotAllowedHere',
          'the outbox drain (EXT.drain) is not available in this deployment',
        ),
      )
    const by = `user:${who.userId}`
    const out =
      req.action === 'operator.outboxRetryNow'
        ? await this.operatorEffects.retryNow(id, by, rows[0].state ?? 'pending')
        : await this.operatorEffects.markResolvedExternally(id, by, req.reason)
    if (!out.ok)
      return this.refuse(
        req,
        who,
        idem,
        refusal(10, 'actionNotAllowedHere', out.text ?? 'refused by the drain'),
      )
    return this.applyOwnTx(
      req,
      who,
      {
        kind: 'operator',
        applied: true,
        runId: rows[0].run_id,
        idemKey: idem,
        ledgerRef: { outbox: id },
      },
      out,
    )
  }

  private async actOnStart(
    req: ActionRequest,
    who: ServerPrincipal,
    idem: string,
  ): Promise<ActionResponse> {
    const s = (
      req.target as {
        start: { workflow: string; ticket?: string; repo: string; previousRunId?: string }
      }
    ).start
    const v = await this.wfr.active(s.workflow).catch(() => null)
    const specific: CheckFail[] = []
    if (!v)
      specific.push({
        check: 10,
        kind: 'workflowNotRegistered',
        text: `workflow ${s.workflow} has no active version`,
      })
    if (v && v.ticket.kind === 'real' && !s.ticket)
      specific.push({
        check: 10,
        kind: 'actionNotAllowedHere',
        text: 'this workflow needs a ticket',
      })
    if (req.action === 'startFresh') {
      const prev = s.previousRunId ? (await this.loadRun(s.previousRunId)).run : null
      if (!prev || prev.state !== 'cancelled') {
        specific.push({
          check: 10,
          kind: 'startFreshNotCancelled',
          text: 'start-fresh needs a previous Run that was cancelled',
        })
      }
    }
    const facts = this.simpleFacts({
      versionOk: true,
      versionText: '',
      roles: v?.start.accountRoles?.length
        ? { required: v.start.accountRoles as AccountRole[] }
        : null,
      admitRule: v
        ? await this.evalRules(v.start.admit, {
            ...(await this.ruleFacts(req, who, null, null)),
            inputs: await this.startInputs(v, s),
          })
        : [],
      specific,
    })
    const r = admit(req, who, facts)
    if (r.kind !== 'admit')
      return this.refuse(
        req,
        who,
        idem,
        r.kind === 'refuse'
          ? { fail: r.refusal, checks: r.checks }
          : refusal(3, 'actionNotAllowedHere', 'partial'),
      )
    if (!this.eng) return this.noEngine(req, who, idem)
    const ctx: RecordCtx = {
      kind: 'intervention',
      applied: true,
      workflowRef: `${v!.ref.name}@${v!.ref.version}`,
      idemKey: idem,
    }
    const res = await this.eng.createRun(
      {
        workflow: s.workflow,
        ticket:
          v!.ticket.kind === 'synthetic' || !s.ticket ? { synthetic: true } : { ref: s.ticket },
        repo: s.repo,
        by: { kind: 'human', principal: `user:${who.userId}` },
        ...(req.action === 'startFresh' ? { startFresh: { previousRunId: s.previousRunId! } } : {}),
      },
      {
        onDecision: (tx, sum) =>
          this.insertRecord(
            tx,
            req,
            who,
            {
              ...ctx,
              runId: sum.runId,
              entryKey: sum.entryKey,
              station: sum.toStation || undefined,
            },
            sum,
          ),
      },
    )
    if (res.kind === 'workflowNotRegistered')
      return this.refuse(
        req,
        who,
        idem,
        refusal(10, 'workflowNotRegistered', `workflow ${s.workflow} is not registered`),
      )
    if (res.kind === 'activeRunExists')
      return this.refuse(
        req,
        who,
        idem,
        refusal(
          10,
          'actionNotAllowedHere',
          `an active Run ${res.runId} already exists for this ticket and repository`,
        ),
      )
    const { rows } = await this.pool.query<{ id: string }>(
      `select id from action_record where idem_key = $1`,
      [idem],
    )
    if (!rows[0])
      return this.refuse(
        req,
        who,
        idem,
        refusal(3, 'actionNotAllowedHere', 'the engine created the Run without a decision record'),
      )
    return { result: 'applied', actionRecordId: rows[0].id, move: res }
  }

  // ============================================================== assist (K-136, K-203, HI-9)

  async assist(
    runId: string,
    body: { gate?: string; kind: 'translate' | 'draft'; input: string },
    who: ServerPrincipal,
  ): Promise<
    | { ok: true; draftId: string; text: string }
    | { ok: false; status: number; reason: string; text: string }
  > {
    const { run, hold } = await this.loadRun(runId)
    if (!run) return { ok: false, status: 404, reason: 'not-found', text: `no Run ${runId}` }
    const v = await this.wfr
      .get({ name: run.workflow_name, version: run.workflow_version })
      .catch(() => null)
    const station = v?.stations.find((s) => s.id === run.station) ?? null
    const gateId = body.gate ?? hold?.evidence.gate
    const policy = station && gateId ? findGatePolicy(station, gateId) : null
    if (!policy?.assist)
      return { ok: false, status: 422, reason: 'no-assist', text: 'this gate declares no assist' }
    if (!this.model)
      return {
        ok: false,
        status: 503,
        reason: 'core/human-action:assist-failed',
        text: 'the model gateway (MGW) is not available in this deployment',
      }
    const purpose =
      this.config.get<string>('hac.assist.purpose') ?? policy.assist.purpose ?? 'assist'
    const res = await this.model
      .call(
        {
          attribution: {
            runId,
            entryKey: run.entry_key,
            ticketId: run.ticket_ref,
            agentId: policy.assist.agent,
            agentVersion: v?.agents[policy.assist.agent]?.version ?? 'unknown',
          },
        },
        { purpose, kind: body.kind, input: body.input },
      )
      .catch((e: Error) => ({ ok: false as const, error: e.message }))
    if (!res.ok)
      return { ok: false, status: 503, reason: 'core/human-action:assist-failed', text: res.error }
    const { rows } = await this.pool.query<{ id: string }>(
      `insert into assist_draft (run_id, entry_key, gate, kind, input_hash, text, purpose, usage_log_id, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
      [
        runId,
        run.entry_key,
        gateId ?? null,
        body.kind,
        sha256Hex(body.input),
        res.text,
        purpose,
        res.usageLogId ?? null,
        who.userId,
      ],
    )
    return { ok: true, draftId: rows[0].id, text: res.text }
  }
}

class VersionMismatch extends Error {}

function findGatePolicy(station: ResolvedStation, gateId: string): ResolvedHumanPolicy | null {
  for (const p of station.phases) {
    const gates = [...p.gates, ...(p.worker?.units?.join?.gates ?? [])]
    const g = gates.find((x) => x.id === gateId)
    if (g) return g.human ?? null
  }
  return null
}
