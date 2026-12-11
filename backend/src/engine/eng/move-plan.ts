import type {
  CounterCharge,
  DeadlineSpec,
  DeadlineSubject,
  ResetRequest,
  ChargeContext,
} from '../la/la.types'
import type { AwaitedFact } from '../../visit/ph'
import type {
  DeferralCause,
  EventKey,
  HoldEvidence,
  HoldReason,
  MoveResult,
  ReleaseTarget,
  RunRow,
} from './eng.types'
import type { Queryable } from '../shell'

// The MovePlan (ENG §5.1): what decide() produced, applied by applyPlan in the fixed step order.

export interface OutboxInsert {
  consumer: 'ext' | 'vex' | 'cap' | 'eng'
  kind: 'effect' | 'dispatch' | 'rejudge' | 'cancelVisit' | 'revokeRun' | 'notify'
  subjectKind: 'run' | 'plan' | 'pendingItem'
  subjectId: string
  entryKey: string
  bound: 'visit' | 'none'
  effectName: string
  artifactHash: string
  act?: { gate: string; action: string }
  payload: Record<string, unknown>
  onFail: Record<string, unknown>
  onlyIfNotify?: boolean // deadline remind: kept only if LA.fire said notify (step 4)
}
export const idemKeyOf = (
  o: Pick<OutboxInsert, 'subjectKind' | 'subjectId' | 'entryKey' | 'effectName' | 'artifactHash'>,
): string => `${o.subjectKind}:${o.subjectId}|${o.entryKey}|${o.effectName}|${o.artifactHash}`

export interface InTxStep {
  name: string // Effect name (for aborted.effect)
  run(tx: Queryable): Promise<void> // throws InTxEffectFailed / InTxVersionMismatch
}
export class InTxEffectFailed extends Error {
  constructor(
    readonly effect: string,
    readonly refusal: string,
  ) {
    super(`in-tx Effect ${effect} failed: ${refusal}`)
  }
}
export class InTxVersionMismatch extends Error {
  constructor(readonly effect: string) {
    super(`in-tx Effect ${effect}: second version mismatch`)
  }
}

export interface HistoryInsert {
  kind: string
  from: string | null
  to: string | null
  entryKey: string
  eventKey: EventKey | null
  byKind: 'person' | 'engine'
  by: string | null
  payload: Record<string, unknown>
}
export interface HoldInsert {
  id: string
  entryKey: string
  reason: HoldReason
  evidence: HoldEvidence
  awaits: AwaitedFact | null
  releaseTarget: ReleaseTarget
  seq: number
  eventKey: EventKey | null
}
export interface HoldClose {
  holdId: string
  byKind: 'person' | 'sweep' | 'engine' | 'visitLeft' | 'superseded'
  by: string | null
}

export interface MovePlan {
  expectedVersion: string
  run: RunRow // the Run after the move (step 1 writes every mutable column)
  history: HistoryInsert | null
  holdClose: HoldClose[]
  holdInsert: HoldInsert | null
  la: { charges: CounterCharge[]; resets: ResetRequest[]; ctx: ChargeContext } | null
  fire: string | null // deadline id fired in step 4
  deadlines: Array<{ schedule: DeadlineSpec } | { cancel: DeadlineSubject }>
  inTx: InTxStep[]
  decision: boolean
  outbox: OutboxInsert[]
  cancelled: number[]
  resumed: number[]
  deferral: {
    entryKey: string
    cause: DeferralCause
    gen?: number
    mode?: 'enter' | 'resume'
    reopen?: unknown
    extra?: Record<string, unknown>
  } | null
  result: MoveResult
  actRows: number // outbox inserts that carry `act` (get the action record id at step 7)
}

// Step order of the move transaction (ENG §5.1). applyPlan records the steps it ran; FF-26 checks
// the trace against this list.
export const STEP_ORDER = ['cas', 'history', 'hold', 'la', 'inTx', 'decision', 'outbox'] as const
export type Step = (typeof STEP_ORDER)[number]
