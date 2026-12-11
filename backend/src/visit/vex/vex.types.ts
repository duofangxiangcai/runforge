// VEX public types (VEX.md §2.1). FactValue / ReasonRef / Finding / Conclusion belong to PH, ChainResult to
// JDG. ResolvedRoute and PendingItemDraft are VEX's by design (D-08) but live in ENG's types file so ENG never
// imports VEX (VEX -> ENG is the downward edge); VEX re-exports them.
import type { CounterEvent } from '../../engine/la/la.types'
import type { PendingItemDraft, ResolvedRoute } from '../../engine/eng/eng.types'
import type { AwaitedFact, FailureClassName, ReasonRef } from '../ph'

export type { PendingItemDraft, ResolvedRoute }

export type AttemptState =
  | 'queued'
  | 'provisioning'
  | 'running'
  | 'collected'
  | 'gating'
  | 'passed'
  | 'failed'
  | 'abandoned'
export type Disposition = 'retry' | 'holdAtOnce' | 'notRun'
export type LeaseState = 'owned' | 'handover' | 'orphaned' | 'stalled' | 'released' | 'left'
export type CollectBranch = 'judge' | 'budget' | 'classify' | 'escalate'
export type PushState = 'none' | 'pending' | 'pushed' | 'refused'

/** CAP OobEvidence kinds plus relayed runner markers (CAP.md §2). Resizability is a reason, not a marker. */
export type OutOfBandMarker =
  | 'oom'
  | 'evicted'
  | 'vanished'
  | 'never-scheduled'
  | 'image-pull'
  | 'host-lost'
  | 'runner-marker'

/** core/gateway names of MGW refusals in an Attempt's UsageLog (MGW L3.4), Budget classes included. */
export type RefusalClass =
  | 'transient-exhausted'
  | 'purpose-not-admitted'
  | 'spend-ceiling'
  | 'balance-exhausted'
  | 'content-refused'
  | 'stream-cut-after-output'
  | 'local-only'
  | 'queue-deadline'
  | 'revoked'
  | 'reviewer-not-independent'
  | 'scoped-token-invalid'
  | 'credential-tripwire'
  | 'token-budget'
  | 'cost-budget'
export const BUDGET_REFUSALS: readonly RefusalClass[] = ['token-budget', 'cost-budget']

/** Exactly the four inputs of K-024 (D-04). No field carries log or error text (FF-14). */
export interface ClassifyInput {
  reason: ReasonRef
  outOfBand: OutOfBandMarker[]
  outageOverlap: string[] // subjects whose OutageWindow overlaps [started_at, ended_at]
  gatewayRefusals: RefusalClass[] // Budget classes excluded by the caller
}
export type ClassifyBasis = 'undeclared' | 'outage' | 'out-of-band' | 'gateway-refusal' | 'declared'
export interface Classification {
  failureClass: FailureClassName
  reason: ReasonRef
  counter: CounterEvent | null
  visibleToNext: boolean
  basis: ClassifyBasis
  awaits?: AwaitedFact
}

export type RouteRefusal =
  | { kind: 'route-missing'; fault: string; station: string; version: string }
  | { kind: 'target-invalid'; why: 'not-visited' | 'current' | 'terminal' | 'not-in-version' }
  | { kind: 'stale' }

export interface ManualClaim {
  attemptId: string
  env: Record<string, string>
  spec: unknown
  windowUntil: string
}

/** The persisted body of an ENG request (fix-6 R2-7): re-sent by redrive only while its cause holds. */
export interface PendingRequest {
  requestId: string
  kind: 'charge' | 'hold' | 'sendback' | 'conclude' | 'phasePassed'
  body: Record<string, unknown>
  /** what to do after an `ok` answer, replayed by redrive (e.g. start n+1 after a counted retry) */
  then?: FollowUp
}
export type FollowUp =
  | { kind: 'retry'; attemptId: string; memoryStep?: number; continuation?: boolean }
  | { kind: 'release' }
  | { kind: 'none' }

/** VEX's view of a resume dispatch payload (ENG release → outbox kind dispatch, mode resume). */
export interface ResumePayload {
  decision?: {
    gateId: string | null
    outcome: 'accepted' | 'sendback' | 'override'
    actionRecordId: string
    findings?: Array<{ ref: string; severity?: string; contentHash?: string }>
  }
  upstream?: { artifact: { station: string; type: string }; version: string }
  credentialDecision?: {
    decision: 'allow' | 'discard'
    fingerprints: string[]
    actionRecordId: string
  }
  answers?: Record<string, string>
}

export interface DispatchRow {
  id: number
  kind: 'dispatch' | 'rejudge' | 'cancelVisit'
  run_id: string
  entry_key: string
  payload: Record<string, unknown>
}

/** run_current_entry (ENG view) columns VEX reads. */
export interface CurrentEntry {
  run_id: string
  entry_key: string
  station: string
  state: 'active' | 'held' | 'done' | 'cancelled'
  hold_reason: string | null
  entry_cause: string | null
  reopen: { artifacts?: string[]; units?: 'faulted' | 'all' | string[] } | null
  entry_findings: Array<{ ref: string; locus?: { unit?: string; path?: string } }> | null
  interrupt_requested: boolean
  repo_scope: string[] | null
}
