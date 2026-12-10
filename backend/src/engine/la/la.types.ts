
// LA — loop accounting (LA.md §2). Types other components import. LA is a library: every write runs
// in the transaction the caller hands it.

export type RunId = string

// 00-glossary §11: the only Counter event names.
export const COUNTER_EVENTS = [
  'agent-failure',
  'downstream-sendback',
  'readiness-sendback',
  'escalation',
  'panel-round',
  'clarification',
  'lane-no-verdict',
  'budget-kill',
  'inner-revision',
  'infra-retry',
  'pressure-requeue',
  'takeover',
  'input-read',
  'effect-retry',
] as const
export type CounterEvent = (typeof COUNTER_EVENTS)[number]

export type CounterPer = 'attempt' | 'visit' | 'unit' | 'run' | 'chain' | 'artifact'
export type ResetCause = 'accepted' | 'humanDecision' | 'entryFromOtherStation' | 'humanAnswer'
// FailureClass is PH's catalogue; LA only compares it against `skip`.
export type FailureClass = string
export type OnFail = 'retry' | 'escalate' | 'end' | 'ignore' | 'refuse' | { sendback: string }

// WFR §5.10, after WFR merged the 00 §11 defaults (WFR §5.20 counterTable).
export interface ResolvedCounterDecl {
  event: CounterEvent
  per: CounterPer
  chain?: string[] // required iff per = chain
  window: 'all' | 'consecutive'
  resetOn: ResetCause[]
  skip: FailureClass[]
  free: number
  limit: number
  dedupe?: 'questionFingerprint'
  also?: Array<{ per: 'run'; limit: number }>
}

export interface CounterCharge {
  event: CounterEvent
  per: CounterPer
  perKey: string // ignored for per run / chain (LA derives those keys)
  failureClass?: FailureClass
  dedupeKey?: string // question fingerprint (LI-5b)
}

export type ResetRequest =
  | {
      cause: ResetCause | 'forwardExit'
      scope?: string // per_key prefix the reset is limited to
      from?: string
      to?: string
    }
  // fix-2 I-1: a loop that succeeded since the last charge restarts its consecutive window.
  | { event: CounterEvent; perKey: string }

export interface ChargeContext {
  runId: RunId
  station: string
  entryKey: string
  version: string
  counterTable: Partial<Record<CounterEvent, ResolvedCounterDecl>>
  hasGatingHumanGate: boolean
  hasDetachedHumanGate: boolean
  effectOnFail?: OnFail
}

export type EscalationTarget =
  | { kind: 'hold'; reason: 'decision' | 'limit' | 'failure' }
  | { kind: 'pendingItem' }
  | { kind: 'effectOnFail'; onFail: OnFail }
  | { kind: 'outerGate' }

export interface CounterKey {
  runId: RunId
  event: CounterEvent
  per: CounterPer
  perKey: string
}

export interface LaPreviewRow {
  key: CounterKey
  before: number
  after: number // raw value commit writes
  effective: number
  limit: number
  free: number
  op: 'inc' | 'reset' | 'skip' | 'dedupeHit'
  reached?: boolean
  failureClass?: FailureClass
  dedupeKey?: string
}

export interface LaPreview {
  rows: LaPreviewRow[]
  reached?: {
    counter: { event: CounterEvent; perKey: string; value: number; limit: number }
    target: EscalationTarget
  }
}

export type BudgetScope =
  | { kind: 'attempt'; attemptKey: string; runId: RunId }
  | { kind: 'lane'; laneKey: string; runId: RunId }
  | { kind: 'run'; runId: RunId }

export type BudgetKind = 'tokens' | 'cost' | 'duration' | 'readingTime' | 'context'

export interface BudgetQuery {
  scope: BudgetScope
  kind: 'tokens' | 'cost'
  used: number // UsageLog view sum, read by MGW (K-311)
  estimate: number
}

export type BudgetDecision =
  | { kind: 'allow'; remaining: number }
  | {
      kind: 'breach'
      budget: 'tokens' | 'cost'
      rule: 'abandonAndEscalate' | 'noNewDispatchHoldLimit'
      counter?: 'budget-kill'
    }

export type Principal = string

export type DeadlineSubject =
  | { kind: 'hold'; holdId: string }
  | { kind: 'humanGate'; entryKey: string; gate: string }
  | { kind: 'pendingItem'; id: string }
  | { kind: 'stall'; runId: RunId }

export interface DeadlineSpec {
  runId: RunId | null
  subject: DeadlineSubject
  after: string // Postgres interval text, e.g. '1 day', '4 hours'
  onExpire: 'remind' | 'dispose'
  dispose?: 'reclaimWorkspace' | 'dropPendingItem'
  audience: Principal[] // station owner first (K-183)
}

export interface DueDeadline {
  id: string
  runId: RunId | null
  subject: DeadlineSubject
  onExpire: 'remind' | 'dispose'
}

export type FireResult = { notify: boolean; audience: Principal[] } | { dispose: string }
