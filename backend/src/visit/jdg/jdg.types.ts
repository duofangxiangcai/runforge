// JDG public interface (JDG.md §2). Finding / FactValue / Fingerprint / ReasonRef belong to PH.
import type {
  AwaitedFact,
  CounterEvent,
  Evidence,
  FactBag,
  FactTypeName,
  FactValue,
  Finding,
  FindingRef,
  Fingerprint,
  JsonValue,
  PluginId,
  ReasonRef,
  RuntimeProfileFact,
  Severity,
  TreeScope,
} from '../ph/sdk'
import type { CallerViews } from '../ph/plugin-host'

export type NotRunReason =
  | 'threw'
  | 'unparsable'
  | 'undecided'
  | 'no-verdict'
  | 'not-implemented'
  | 'input-absent'
export const NOT_RUN_REASONS: readonly NotRunReason[] = [
  'threw',
  'unparsable',
  'undecided',
  'no-verdict',
  'not-implemented',
  'input-absent',
]
export type OnAbsentMode = 'red' | 'notRun' | 'hold'
export interface OnAbsentDecl {
  default: OnAbsentMode
  byReason?: Partial<Record<NotRunReason, OnAbsentMode>>
  hold?: { awaits: AwaitedFact; deadline?: { after: string; onExpire: 'remind' } }
}

// WFR RuleExpr: a single rule or a combination; `when` is facts-only (K-157).
export type RuleExpr =
  | { rule: PluginId; params: JsonValue }
  | { all: RuleExpr[] }
  | { any: RuleExpr[] }
  | { not: RuleExpr }

export interface GateDecl {
  id: string // unique within the version: '<station>/<phase>/<gate>'
  kind: 'check' | 'panel' | 'human'
  force: 'gating' | 'advisory'
  when?: RuleExpr
  onAbsent: OnAbsentDecl
  disclose: boolean
  treeScope: TreeScope
  ciPaths?: string[]
  check?: {
    plugin: PluginId
    params?: JsonValue
    runsIn: 'backend' | 'workspace'
    command?: string // RuntimeProfile command key (workspace)
    facts: SourceBinding[]
    baseline: boolean
    rerunRedsOnce: boolean
  }
  panel?: PanelDecl
  human?: { policy: string; detached: boolean }
}
export interface SourceBinding {
  input: string
  plugin: PluginId
  params: JsonValue
  ref: 'change' | 'mergeBase' | 'merged'
}
export interface PanelDecl {
  lanes: LaneDecl[]
  minQuorum: number
  // `fact`: the fact type the material Input's Source produces (looked up in req.facts).
  material: Array<{ input: string; fact: FactTypeName; visibleTo: string[] }>
  laneDurationS: number
  rejections: boolean
  lateVerdicts: 'drop' | 'keep'
}
export interface LaneDecl {
  id: string
  selection: 'core' | { sizeAtLeast: number } | { when: RuleExpr }
  criteria: Array<{ id: string; text: string }>
  reviewerAgent: string
  reviewerFingerprint?: string // AGT fingerprint of the reviewer Agent (feeds the panel fingerprint)
}

export interface CommandRecord {
  gateId: string
  profileKey: string
  side: 'change' | 'baseline'
  exitCode: number | null
  outputs: Array<{ path: string; artifactRef: string; bytes: number }>
  oom: boolean
  evicted: boolean
  oomResizable?: boolean // CAP marker: the size can still be raised
  configRef: string // target ref sha the config was read from
  durationMs?: number
  rerun?: { firstExitCode: number }
  skipped?: 'reused'
}

export interface ChainRequest {
  attemptId: string
  run: { id: string | null; planId: string | null } // id null: SAT reuse outside the model (no reuse)
  entryKey: string
  station: string
  phase: { name: string; mode: 'stopAtFirstRed' | 'collectAll'; gates: GateDecl[] }
  unit: string | null
  retryChainId: string
  targetRef: string // sha of the target ref: config must come from it (D-13.4)
  tree: { whole: string; codeNoCi: string; baseline: { whole: string; codeNoCi: string } | null }
  peerHeads: Array<{ repo: string; sha: string }>
  image: string
  deliverable: {
    bundleRef: string
    artifacts: Array<{ type: string; version: number; hash: string; body?: JsonValue }>
    changedLines?: number // size fact for Lane selection by size
  }
  workspaceRecords: CommandRecord[]
  rejections: Array<{ findingRef: FindingRef; reason: string }>
  openQuestions: Array<{ fingerprint: string; text: string }>
  facts: FactBag
  grants: ChargeGrant[]
  humanDecisions: Array<{
    gateId: string
    outcome: 'accepted' | 'sendback'
    actionRecordId: string
  }>
  // NEW-R3-4: an override is keyed by ref + severity: a higher / other severity under the same ref is a new red,
  // a rewording is not. contentHash (findingContentHash) is recorded for audit only.
  overrides: Array<{
    findingRef: FindingRef
    actionRecordId: string
    severity?: Severity
    contentHash?: string
  }>
  fresh: boolean
  deadline: string
  signal: AbortSignal
  correlationId?: string
  // For judging-time Sources (SourceRequest.run) and their caller views (artifact/ledger/run read).
  source?: { ticket: { system: string; key: string }; repo: string }
  views?: CallerViews
}

export type ChainResult =
  | {
      kind: 'green'
      verdicts: StoredVerdict[]
      advisory: Finding[]
      facts: FactValue[]
      charges: ChargeRequest[]
    }
  | {
      kind: 'red'
      verdicts: StoredVerdict[]
      reds: RedOut[]
      advisory: Finding[]
      facts: FactValue[]
      charges: ChargeRequest[]
    }
  | {
      kind: 'absent'
      verdicts: StoredVerdict[]
      gateId: string
      notRun: NotRunReason
      reason: ReasonRef
      evidence: Evidence
    }
  | {
      kind: 'hold'
      verdicts: StoredVerdict[]
      gateId: string
      awaits: AwaitedFact
      deadline?: OnAbsentDecl['hold']
    }
  | {
      kind: 'escalate'
      verdicts: StoredVerdict[]
      gateId: string
      why: EscalateWhy
      findings: Finding[]
    }
  | {
      kind: 'awaitHuman'
      verdicts: StoredVerdict[]
      gateId: string
      policy: string
      detached: boolean
    }
  | {
      kind: 'failure'
      verdicts: StoredVerdict[]
      gateId: string
      reason: ReasonRef
      evidence: Evidence
    }
  | {
      kind: 'inputFailed'
      gateId: string
      fact: string
      reason: ReasonRef
      persistence: 'transient' | 'permanent'
      evidence: Evidence
    }
  | { kind: 'pending'; charges: ChargeRequest[] }
  | { kind: 'deferred'; retryAfterS: number }

export type EscalateWhy = 'check-escalate' | 'lane-no-verdict-at-limit' | 'panel-escalate'
export interface RedOut {
  gateId: string
  finding: Finding
  unit: string | null
}
export interface ChargeRequest {
  event: CounterEvent
  key: string
  requestId: string
}
export interface ChargeGrant {
  requestId: string
  result: 'counted' | 'limitReached'
}
export interface StoredVerdict {
  gateId: string
  pluginFingerprint: Fingerprint | string | null
  verdictKey: string | null
  outcome: 'passed' | 'red' | 'notRun'
  notRun?: NotRunReason
  findings: Finding[]
  facts: FactValue[]
  force: 'gating' | 'advisory'
  reused: boolean
  flipped: FindingRef[]
  overridden?: Array<{ findingRef: FindingRef; actionRecordId: string }>
  human?: { actionRecordId: string }
}

export interface VerdictKeyInput {
  gateId: string
  pluginFingerprint: string | null
  commandProfile: string | null
  commandArgv: string[]
  image: string
  treeScope: TreeScope
  treeHash: string
  peerHeads: Array<{ repo: string; sha: string }>
  runScope: string | null
}

export type RuntimeProfileView = Pick<RuntimeProfileFact, 'profileKey' | 'commands'>
export interface ValidationIssue {
  gateId: string
  code:
    | 'command-missing'
    | 'runs-in-mismatch'
    | 'collectall-non-check'
    | 'opinion-gating'
    | 'empty-chain'
    | 'onabsent-hold-without-awaits'
  message: string
}

// The MGW surface JDG uses (MGW.md §2). Bound by MGW under JDG_MODEL_GATEWAY.
export type RefusalKind = string
export interface LaneModelRequest {
  purpose: string
  messages: {
    role: 'system' | 'user' | 'assistant'
    content: string
    cache?: boolean
    untrusted?: boolean
  }[]
  maxOutputTokens: number
  deadlineAt?: string
  reviewOf?: { attemptId: string }
  cacheKey?: string
}
export type LaneModelResult =
  | { ok: true; text: string; usageLogId: string; cached?: boolean }
  | {
      ok: false
      refusal: RefusalKind
      deterministic: boolean
      usageLogId: string
      evidence: string
    }
export interface JdgModelGateway {
  call(
    ctx: {
      attribution: {
        runId?: string
        entryKey?: string
        attemptId?: string
        unit?: string
        lane?: string
        roundKey?: string
        agentId: string
        agentVersion: string
      }
      signal?: AbortSignal
    },
    req: LaneModelRequest,
  ): Promise<LaneModelResult>
  reserveLanes(r: {
    roundKey: string
    runId: string
    purpose: string
    min: number
    max: number
    deadlineAt: string
  }): Promise<{ granted: number; leaseId: string } | { granted: 0; queued: true; position: number }>
  releaseLanes(leaseId: string): void
}
export const JDG_MODEL_GATEWAY = 'JDG_MODEL_GATEWAY'

// RefusalKind → core/gateway reason (MGW L3.4) for the deterministic refusals: the Lane fails the gate
// and is never rerun. Transient ones (transient-exhausted, stream-*, queue-deadline) are a Lane
// noVerdict instead. cost-budget has no FailureReason (K-012); on a Lane it is the spend ceiling.
export const REFUSAL_TO_GATEWAY_REASON: Record<string, string> = {
  'purpose-not-admitted': 'purpose-not-admitted',
  'spend-ceiling': 'spend-ceiling',
  'cost-budget': 'spend-ceiling',
  'balance-402': 'balance-exhausted',
  'content-filter-403': 'content-refused',
  'model-refusal': 'content-refused',
  'guardrail-rewrite': 'content-refused',
  'resend-refused': 'content-refused',
  'token-invalid': 'scoped-token-invalid',
  'token-scope': 'scoped-token-invalid',
  tripwire: 'credential-tripwire',
  'same-model': 'reviewer-not-independent',
  'local-only': 'local-only',
  revoked: 'revoked',
}
