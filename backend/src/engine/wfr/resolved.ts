import type { ResolvedCounterDecl } from '../la/la.types'
import type {
  ArtifactRef,
  Effect,
  Gate,
  HumanPolicy,
  Input,
  NotRunReason,
  OnFail,
  Phase,
  ReopenSpec,
  RuleExpr,
  SignalDecl,
  Slot,
  Station,
  Transition,
  Worker,
  WorkflowSource,
} from './workflow-source'

// WFR §5.20: the resolved form. Every '(resolved: required)' field is filled, so consumers (ENG,
// SWP, HAC, VEX) never apply a default themselves.

export type WorkflowName = string
export type VersionNo = number
export interface VersionRef {
  name: WorkflowName
  version: VersionNo
}
export const refString = (r: VersionRef): string => `${r.name}@${r.version}`

export type OnAbsentAction = 'red' | 'notRun' | 'hold'
export interface ResolvedOnAbsent {
  default: OnAbsentAction
  byReason: Partial<Record<NotRunReason, OnAbsentAction>>
}
export interface ResolvedOnFail {
  default: OnFail
  byReason: Record<string, OnFail>
}

export type ResolvedInput = Input &
  Required<Pick<Input, 'mode' | 'required' | 'visibleTo' | 'mountAt' | 'unit' | 'ref'>> & {
    phase?: string
  }

export type ResolvedHumanPolicy = HumanPolicy &
  Required<Pick<HumanPolicy, 'quorum' | 'excludeExecutor' | 'excludeBot' | 'override' | 'detached'>>

export type ResolvedGate = Omit<Gate, 'onAbsent' | 'human'> &
  Required<Pick<Gate, 'force' | 'disclose' | 'verdictScope'>> & {
    onAbsent: ResolvedOnAbsent
    human?: ResolvedHumanPolicy
  }

// WI-7: `single` and `units` resolve to one shape; a single Worker carries one implicit Unit.
export interface ResolvedUnits {
  implicit: boolean
  from: ArtifactRef | null
  order: 'parallel' | 'dag'
  join?: { integrate: 'merge'; gates: ResolvedGate[]; mode: 'stopAtFirstRed' | 'collectAll' }
  carryOver?: { slice: ArtifactRef }
}
export type ResolvedWorker = Omit<Worker, 'units' | 'inputs'> & {
  units: ResolvedUnits | null // null only for fanout: none (in-process call, no Workspace)
  inputs: ResolvedInput[]
  installBeforeAgent: boolean
  detached: boolean
  carryOver: boolean
  size: 'heavy' | 'light'
}

export type ResolvedPhase = Omit<Phase, 'gates' | 'worker' | 'onAbsent'> &
  Required<Pick<Phase, 'force' | 'mode' | 'safePoint' | 'background'>> & {
    gates: ResolvedGate[]
    worker?: ResolvedWorker
    onAbsent: ResolvedOnAbsent
  }

export type ResolvedEffect = Omit<Effect, 'onFail'> &
  Required<Pick<Effect, 'when' | 'scope' | 'confirm' | 'expect'>> & {
    onFail: ResolvedOnFail
    target: 'internal' | 'external'
  }

export type ResolvedStation = Omit<
  Station,
  'inputs' | 'phases' | 'effects' | 'ledgers' | 'composer' | 'outcomeSignals' | 'eligible'
> & {
  mode: 'auto' | 'manual'
  inputs: ResolvedInput[]
  phases: ResolvedPhase[] // ordered by rank
  composer: NonNullable<Station['composer']>
  effects: ResolvedEffect[]
  ledgers: Array<NonNullable<Station['ledgers']>[number] & { edit: ResolvedHumanPolicy }>
  outcomeSignals: { accepted: string; ended: string }
  eligible?: { rule: RuleExpr; whenFalse: 'accepted' | 'ended' }
}

export type TransitionOrigin =
  | 'declared'
  | 'routing'
  | 'self'
  | 'manualIntervention'
  | 'holdRelease'
  | 'repeat'
export type ResolvedTransition = Transition & { origin: TransitionOrigin; reopen?: ReopenSpec }

// The LA shape: ENG hands counterTable rows to LA unchanged.
export type ResolvedCounter = ResolvedCounterDecl

export interface StationIndexRow {
  dispatches: boolean
  hasGatingHumanGate: boolean
  hasDetachedHumanGate: boolean
  terminal?: 'success' | 'abort'
  visits: boolean
}

export interface PluginRecord {
  slot: Slot
  fingerprint: string
  failureReasons: string[]
  target?: 'internal' | 'external'
}
export interface AgentRecord {
  version: string
  kind: 'pod' | 'in-process' | 'reviewer'
}

export type ResolvedBody = Omit<
  WorkflowSource,
  'stations' | 'transitions' | 'signals' | 'effects' | 'manualIntervention' | 'holdRelease'
> & {
  signals: Array<SignalDecl & { unmatched: 'hold' | 'record' }>
  stations: ResolvedStation[]
  transitions: ResolvedTransition[]
  effects: ResolvedEffect[]
  repeats: NonNullable<WorkflowSource['repeats']>
  counters: NonNullable<WorkflowSource['counters']>
  throttles: NonNullable<WorkflowSource['throttles']>
  config: NonNullable<WorkflowSource['config']>
  start: WorkflowSource['start'] & { repoBinding: 'required' | 'absent' }
  manualIntervention: WorkflowSource['manualIntervention'] & {
    policy: ResolvedHumanPolicy
    fanout: 'members' | 'self'
  }
  holdRelease: {
    targets: NonNullable<NonNullable<WorkflowSource['holdRelease']>['targets']>
    policies: NonNullable<NonNullable<WorkflowSource['holdRelease']>['policies']>
    deadline: NonNullable<NonNullable<WorkflowSource['holdRelease']>['deadline']>
  }
  stationIndex: Record<string, StationIndexRow>
  counterTable: Record<string, Record<string, ResolvedCounter>>
  plugins: Record<string, PluginRecord>
  agents: Record<string, AgentRecord>
}

export interface ResolvedWorkflow extends ResolvedBody {
  ref: VersionRef
  contentHash: string
}
