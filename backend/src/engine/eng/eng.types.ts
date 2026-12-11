import type { CounterCharge, CounterEvent, ResetRequest } from '../la/la.types'
import type { AwaitedFact, RuleFacts } from '../../visit/ph'
import type { Conclusion } from '../../visit/ph/sdk'
import type { HoldReason, ReopenSpec } from '../wfr/workflow-source'
import type { Queryable } from '../shell'

// ENG public types (ENG.md §2). ENG is the only writer of Run state; every write goes through reconcile.

export type RunId = string
export type EntryKey = string
export type EventKey = string
export type Principal = string
export type { HoldReason, ReopenSpec, CounterCharge, ResetRequest }

// VEX owns Route resolution (D-08). VEX lands in P3 and imports these from here (VEX -> ENG is a
// downward edge), so ENG never imports VEX.
export interface ResolvedRoute {
  routeId: string
  source: 'locator' | 'human' | 'onFail'
  fault: string | null
  target: string
  targetIsSelf: boolean
  reopen: { artifacts: string[]; units: string[] }
  charge: { event: 'downstream-sendback' | 'readiness-sendback'; perKey: string } | null
  versionRef: string
  resolvedAt: string
}
export interface PendingItemDraft {
  station: string
  from: { worker?: string; gate?: string }
  findings: unknown[]
  actions: string[]
  deadline?: { after: string; onExpire: 'remind' | 'dispose' }
}

export interface EffectEvidence {
  name: string
  entryKey: EntryKey
  outboxId?: number // absent for an in-tx Effect (it has no outbox row; resume re-runs the Visit)
  lastError: string
  effectRetry: number
  refusal?: string
}

export interface HoldEvidence {
  kind:
    | 'counter'
    | 'finding'
    | 'failure'
    | 'noTransition'
    | 'effect'
    | 'interrupt'
    | 'awaiting'
    | 'question'
    | 'stop'
    | 'cost'
    | 'outOfRepo'
    | 'stall'
    | 'humanGate'
    | 'compensation'
  station?: string // ENG fills station / version / entryKey
  version?: string
  entryKey?: EntryKey
  counter?: { event: CounterEvent; perKey: string; value: number; limit: number }
  findings?: Array<{
    ref: string
    severity: 'blocker' | 'major' | 'minor'
    fault?: string
    gateKind?: 'check' | 'panel' | 'human'
  }>
  upstream?: { artifact: { station: string; type: string }; version: string }
  superseded?: Array<{ holdId: string; reason: HoldReason; evidence: HoldEvidence }>
  error?: { element: string; failureReason: string; raw: string }
  signal?: { name: string; eventKey: EventKey }
  effect?: EffectEvidence
  hits?: Array<{ path: string; pattern: string; fingerprint: string }>
  questions?: Array<{ id: string; fingerprint: string; text: string }>
  fault?: string
  gate?: string
  owner?: Principal[]
  requester?: Principal // Hold(question): who may answer besides Operator / Admin (HAC check 4)
  budget?: 'cost'
  route?: { target: string; reopen?: ReopenSpec }
  actor?: Principal
  repo?: string
  artifacts?: string[] // Artifact ids the Hold cites; ENG takes a hold-evidence ref on each (K-095)
}

export type EffectOutcomeKind =
  | 'applied'
  | 'applied-by-operator'
  | 'transient'
  | 'mismatch'
  | 'refused'
  | 'holdAtOnce'
  | 'escalate'
  | 'dropped'

type Base = { runId: RunId; eventKey: EventKey }
export type MoveRequest =
  | (Base & {
      kind: 'signal'
      entryKey: EntryKey
      signal: string
      payload?: Record<string, unknown>
      facts: RuleFacts
      charges?: CounterCharge[]
      resets?: ResetRequest[]
    })
  | (Base & {
      kind: 'conclude'
      entryKey: EntryKey
      artifacts: Array<{ type: string; hash: string }>
      resets?: ResetRequest[]
      pendingItems?: PendingItemDraft[]
      effectRoutes?: Record<string, ResolvedRoute>
      skipped?: { outcome: 'accepted' | 'ended' }
      conclusion?: Conclusion
    }) // conclusion: VEX's Composer result for the Effects
  | (Base & {
      kind: 'phasePassed'
      entryKey: EntryKey
      phase: string
      artifacts?: Array<{ type: string; hash: string }>
      conclusion?: Conclusion
    })
  | (Base & {
      kind: 'hold'
      entryKey: EntryKey
      reason: HoldReason | { escalate: 'author' | 'infra' }
      evidence: HoldEvidence
      awaits?: AwaitedFact
      charges?: CounterCharge[]
      deadline?: { after: string; onExpire: 'remind' }
    })
  | (Base & {
      kind: 'charge'
      entryKey: EntryKey
      charges: CounterCharge[]
      resets?: Array<{ event: CounterEvent; perKey: string }>
      onLimit: { evidence: HoldEvidence } | 'report'
    })
  | (Base & {
      kind: 'sendback'
      entryKey: EntryKey
      route: ResolvedRoute
      origin: 'locator' | 'human' | 'onFail'
      charges?: CounterCharge[]
      evidence?: HoldEvidence['findings']
    })
  | (Base & {
      kind: 'release'
      entryKey: EntryKey
      holdId: string
      by: { kind: 'sweep' | 'engine' } | { kind: 'human'; principal: Principal; action: string }
      answers?: Record<string, string>
      upstreamVersion?: string
      target?: 'rejudge'
      override?: boolean
      actionRecordId?: string
      actionRecord?: Record<string, unknown> // HAC §5.3: the record content handed to act Effects as params.actionRecord (A-5)
      credentialDecision?: {
        decision: 'allow' | 'discard'
        fingerprints: string[]
        actionRecordId: string
      }
      fanout?: { id: string; members: Array<{ runId: RunId; entryKey: EntryKey }> }
      costLimit?: number
    }) // HAC raiseCostBudget (Admin): LA raises the Run's cost budget in this move's tx, before decide
  | (Base & {
      kind: 'human'
      entryKey: EntryKey
      action: 'advance' | 'kill' | 'stop' | 'repin' | 'comment'
      principal: Principal
      targetVersion?: number
      actionRecordId?: string
    })
  | (Base & { kind: 'dispatch'; entryKey: EntryKey })
  | (Base & { kind: 'deadline'; deadlineId: string; onExpire: 'remind' | 'dispose' })
  | (Base & {
      kind: 'effectOutcome'
      outboxId: number
      outcomeId?: number
      outcome: EffectOutcomeKind
      failureReason?: string
      needsRebase?: boolean
      lastError?: string
      evidence?: Record<string, unknown>
      try: number
    })
  | (Base & {
      kind: 'interruptRequest'
      upstream: { artifact: { station: string; type: string }; version: string }
    })
  | {
      kind: 'undelivered'
      runId: RunId
      entryKey: EntryKey
      of: 'sendback' | 'escalation'
      error: string
      eventKey?: undefined
    }

export type DeferralCause =
  | { kind: 'dispatchHold'; reason: string }
  | { kind: 'outage'; subject: string }
  | { kind: 'disk'; level: string }
  | { kind: 'throttled'; throttle: string }
  | { kind: 'declarationUnreadable'; error: string }
  | { kind: 'visitStage'; stage: 'effecting' | 'acting' }
  | { kind: 'shed'; level: number }
  | { kind: 'openHold'; holdId: string; reason: HoldReason }

export type ReleaseTarget =
  | { kind: 'originalVisit' }
  | { kind: 'station'; station: string; reopen?: ReopenSpec }
  | { kind: 'sendbackTarget'; station: string }
  | { kind: 'redoEffect'; outboxId: number }

export type MoveResult =
  | { kind: 'moved'; toStation: string; entryKey: EntryKey; outbox: number[] }
  | { kind: 'counted' }
  | {
      kind: 'limitReached'
      counter: { event: CounterEvent; perKey: string; value: number; limit: number }
    }
  | { kind: 'held'; holdId: string; reason: HoldReason }
  | {
      kind: 'released'
      target: ReleaseTarget | { kind: 'rejudge' } | { kind: 'accept' }
      outbox: number[]
      stage: 'working' | 'effecting' | 'acting'
    }
  | { kind: 'refused'; why: 'repinConflict' | 'visitStage' | 'planActNeedsFanout' | 'planConflict' }
  | { kind: 'recorded' }
  | { kind: 'deferred'; cause: DeferralCause }
  | {
      kind: 'noop'
      why: 'duplicateEventKey' | 'alreadyHeld' | 'alreadyTerminal' | 'alreadyDispatched'
    }
  | { kind: 'staleSignal' }
  | { kind: 'versionConflict' }
  | { kind: 'noTransition'; holdId: string }
  | {
      kind: 'aborted'
      why: 'holdEvidenceUnwritable' | 'inTxEffectFailed' | 'inTxVersionMismatch'
      detail: string
      effect?: string
      refusal?: string
      counted?: 'counted' | 'held'
    }

export interface MoveSummary {
  runId: RunId
  kind: string
  eventKey: EventKey | null
  fromStation: string
  toStation: string
  entryKey: EntryKey
  holdId?: string
  result: MoveResult['kind']
}
export interface ReconcileOptions {
  // HAC only: writes the decision record inside the move transaction (step 6).
  onDecision?: (tx: Queryable, move: MoveSummary) => Promise<string>
}

// ---- run row as stored (ENG §8.1) ----
export interface RunRow {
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
  visit_stage: 'working' | 'effecting' | 'acting'
  pending_effects: string[]
  hold_seq: number
  dispatch_gen: number
  dispatched_gen: number
  projection_due: boolean
  terminal_kind: 'success' | 'abort' | null
  version: string // bigint
  last_event_key: string | null
  plan_id: string | null
  plan_index: number | null
  interrupt_request: unknown
  entry_findings: unknown
  deferral_cause: unknown
  created_by: string
  ended_at: string | null
  schema_version: number
}
export interface HoldRow {
  id: string
  run_id: string
  entry_key: string
  reason: HoldReason
  evidence: HoldEvidence
  awaits: AwaitedFact | null
  release_target: ReleaseTarget
  seq: number
}
export interface OutboxRow {
  id: number
  consumer: 'ext' | 'vex' | 'cap' | 'eng'
  kind: string
  subject_kind: 'run' | 'plan' | 'pendingItem'
  subject_id: string
  run_id: string
  entry_key: string
  bound: 'visit' | 'none'
  effect_name: string
  artifact_hash: string
  idem_key: string
  act: { gate: string; action: string; actionRecordId?: string } | null
  payload: Record<string, unknown>
  on_fail: { default: OnFailAtom; byReason: Record<string, OnFailAtom> }
}
export type OnFailAtom = 'retry' | 'escalate' | 'end' | 'ignore' | 'refuse' | { sendback: string }

export const SCHEMA_VERSION = 1
export const ENG_ELEMENT = 'core/engine'
