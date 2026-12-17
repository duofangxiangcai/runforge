// The contract the pipeline, run and manual-task pages speak with the engine's HAC surface: the read
// views below and the action contract at the end. Hand-mirrored from backend/src/engine/hac (the
// house pattern -- see src/aiOps/contract.ts and src/eval/contract.ts): keep the field names
// identical.

// ---- HAC read views (P5) ------------------------------------------------------------------------
// Mirrors backend/src/engine/hac (hac.views.ts, hac.schema.ts `hac.views`, hac.types.ts). The
// backend answers raw view rows in snake_case; `runViewsApi.ts` turns each row's top-level keys
// into camelCase (jsonb contents stay as stored). There are no pseudo-stations any more: where a
// run stands is its `station` plus `state`, and a held run says why in `holdReason`; an ended run
// says how in `terminalKind`.

export type HoldReason =
  'decision' | 'question' | 'limit' | 'failure' | 'stopped' | 'outOfRepo' | 'awaiting' | 'interrupt'
export type RunState = 'active' | 'held' | 'done' | 'cancelled'
export type VisitStage = 'working' | 'effecting' | 'acting'
export type TerminalKind = 'success' | 'abort'

// node-pg's interval: only the non-zero parts are present.
export interface PgInterval {
  years?: number
  months?: number
  days?: number
  hours?: number
  minutes?: number
  seconds?: number
  milliseconds?: number
}

export interface DeferralCause {
  kind: string
  [key: string]: unknown
}

// hac_run_list_v (GET /api/runs)
export interface RunListRow {
  runId: string
  ticketRef: string
  ticketSynthetic: boolean
  repo: string
  workflowRef: string
  workflowName: string
  workflowVersion: number
  station: string
  entryKey: string
  state: RunState
  visitStage: VisitStage
  terminalKind: TerminalKind | null
  planId: string | null
  holdId: string | null
  holdReason: HoldReason | null
  holdSince: string | null
  heldFor: PgInterval | null
  deferralCause: DeferralCause | null
  deferredSince: string | null
  openAlerts: number
  createdAt: string
  endedAt: string | null
}

// ENG HoldEvidence (engine/eng/eng.types.ts), the parts the page reads by name.
export interface HoldEvidence {
  kind: string
  station?: string
  entryKey?: string
  counter?: { event: string; perKey: string; value: number; limit: number }
  findings?: Array<{
    ref: string
    severity: 'blocker' | 'major' | 'minor'
    fault?: string
    gateKind?: string
  }>
  error?: { element: string; failureReason: string; raw: string }
  questions?: Array<{ id: string; fingerprint: string; text: string }>
  gate?: string
  repo?: string
  budget?: 'cost' // Hold(limit) reached by the Run's cost budget: Admin raiseCostBudget releases it
  // Added by GET /api/runs/:id when the Hold's gate declares `boundTo` (HAC §5.2 check 8): the bound
  // Artifact sha256 and bound input hashes, sent back unchanged as `args.boundTo` with a decision.
  boundTo?: { artifact?: string; facts?: Record<string, string> }
  [key: string]: unknown
}

export interface CounterRow {
  event: string
  per: string
  perKey: string
  raw: number
  free: number
  limitValue: number | null
  reachedAt: string | null
  lastClass: string | null
  updatedAt: string
}

// hlt_open_alerts (GET /api/health-alerts; the Run page's `alerts`)
export interface HealthAlertRow {
  id: string
  subject: string
  cause: string
  since: string
  lastSeen: string
  notify: string
  runbookUrl: string
  evidence: Record<string, unknown>
}

export interface RefusalRow {
  id: string
  at: string
  personUserId: string
  action: string
  kind: RefusalKind
  text: string
  checks: unknown
}

export interface DecisionRow {
  id: string
  at: string
  personUserId: string
  action: string
  kind: string
  applied: boolean
  entryKey: string | null
  station: string | null
  reason: string
  holdId: string | null
  holdSince: string | null
  holdReleasedAt: string | null
  override: boolean | null
  findingRulings: unknown
  quorum: unknown
  route: unknown
  moveResult: unknown
}

export interface EffectRow {
  id: string | number
  kind: string
  effectName: string | null
  entryKey: string | null
  createdAt: string
  state: string | null
  tries: number | null
  lastError: string | null
  externalRef: string | null
  nextAttemptAt: string | null
  finishedAt: string | null
  cancelled: boolean
}

export interface HistoryRow {
  seq: number
  kind: string
  fromStation: string | null
  toStation: string | null
  entryKey: string | null
  enteredByKind: string | null
  enteredBy: string | null
  payload: unknown
  at: string
}

// hac_run_page_v + its lists (GET /api/runs/:id). `attempts`, `cost` and `ticketMark` are other
// owners' views (VEX, MGW, EXT); null while that view is not deployed.
export interface RunPageView extends RunListRow {
  runVersion: string
  createdBy: string
  pendingEffects: string[]
  entryFindings: unknown
  interruptRequest: unknown
  lastEventKey: string | null
  holdEvidence: HoldEvidence | null
  releaseTarget: unknown
  holdAwaits: unknown
  holdEntryKey: string | null
  counters: CounterRow[]
  alerts: HealthAlertRow[]
  refusals: RefusalRow[]
  decisions: DecisionRow[]
  effects: EffectRow[]
  history: HistoryRow[]
  attempts: Record<string, unknown>[] | null
  cost: Record<string, unknown>[] | null
  ticketMark: Record<string, unknown>[] | null
  // CAP `workspace` rows of this Run (the debug terminal's `args.workspaceId`).
  workspaces: RunWorkspaceRow[] | null
  // MGW v_usage_by_attempt for this Run's Attempts (null from a backend without it).
  usage: AttemptUsageRow[] | null
}

export interface AttemptUsageRow {
  attemptId: string
  tokensIn: string | number
  tokensOut: string | number
  tokens: string | number
  cost: string | number // numeric: pg returns it as a string
}

// JDG Verdicts of a Run (GET /api/runs/:id/verdicts): keyed (reusable) and unkeyed (human gates, scope none).
export interface VerdictRow {
  kind: 'keyed' | 'unkeyed'
  verdictKey: string | null
  chainId: string | null
  gateId: string
  attemptId: string | null
  producedBy: string | null
  pluginFingerprint: string | null
  side: 'change' | 'baseline' | null
  treeHash: string | null
  outcome: 'passed' | 'red' | 'notRun'
  notRunReason: string | null
  findings: unknown[]
  facts: unknown[]
  flipped: unknown[]
  createdAt: string
}

export interface GateAuditEvent {
  id: string | number
  gateId: string
  event: string
  detail: Record<string, unknown>
  at: string
}

export interface PanelLaneRow {
  chainId: string
  roundNo: number
  lane: string
  try: 1 | 2
  status: 'open' | 'verdict' | 'noVerdict' | 'refused' | 'notRun' | 'aborted'
  cause: string | null
  verdict: unknown
  usageRef: string | null
  startedAt: string | null
  finishedAt: string | null
  late: boolean
}

export interface PanelStateRow {
  chainId: string
  gateId: string
  lanesRun: string[]
  openFindings: unknown[]
  rejections: unknown[]
  roundNo: number
  roundState: 'idle' | 'reviewing' | 'folding'
  deferredSince: string | null
  lanes: PanelLaneRow[]
}

// GET /api/attempts/:id/gate-audit: the Attempt's gate_audit events and its Visit's Panel rounds.
export interface GateAuditView {
  attemptId: string
  runId: string
  entryKey: string
  audit: GateAuditEvent[]
  panels: PanelStateRow[]
}

// VEX Journal entry (GET /api/runs/:id/journal).
export interface JournalRow {
  seq: string | number
  entryKey: string
  attemptId: string | null
  kind:
    'plan' | 'progress' | 'failure' | 'question' | 'decision' | 'sendback-pin' | 'note' | 'summary'
  body: unknown
  compactedInto: string | number | null
  at: string
}

export interface RunWorkspaceRow {
  id: string
  name: string
  kind: string
  state: string
  entryKey: string | null
  unit: string | null
  [key: string]: unknown
}

// hac_board_v (GET /api/board): active and held runs counted per workflow, station, state, reason.
export interface BoardRow {
  workflowName: string
  station: string
  state: RunState
  holdReason: HoldReason | null
  runs: number
  oldestHold: string | null
}

// hac_pending_item_v (GET /api/pending-items), including those of ended Runs.
export interface PendingItemRow {
  id: string
  station: string
  runId: string | null
  ticketRef: string | null
  fromKind: string
  findings: unknown
  actions: unknown
  state: 'open' | 'acting' | 'settled' | 'disposed'
  lastEvidence: unknown
  version: number
  createdAt: string
  doneAt: string | null
  deadlineId: string | null
  runState: RunState | null
  workflowRef: string | null
}

// GET /api/workflows
export interface WorkflowsView {
  workflows: Array<{ name: string; active: number | null; quarantined: number }>
  quarantines: Array<{
    sourceId: string
    name: string
    errors: unknown
    alertId: string | null
    state: string
  }>
  dispatchHolds: Array<{
    workflowName: string
    isOn: boolean
    reason: string | null
    setBy: string | null
    setAt: string | null
    actionRecordId: string | null
  }>
}

// GET /api/workflows/:name/definition: the active version's line definition (WFR §5.20 resolved
// form), as the pipeline page draws it. Stations come in the order the line declares them.
export interface WorkflowDefinitionStation {
  id: string
  role: string
  mode: 'auto' | 'manual'
  // A station a run ends at; an abort terminal is drawn off the line.
  terminal: 'success' | 'abort' | null
  entry: boolean
  humanGate: boolean
  dispatches: boolean
}

export interface WorkflowDefinitionTransition {
  from: string
  to: string
  signal: string
  origin: string
}

export interface WorkflowDefinitionView {
  name: string
  version: number
  entry: string
  stations: WorkflowDefinitionStation[]
  transitions: WorkflowDefinitionTransition[]
}

// GET /api/plans/:id
export interface PlanMemberRow {
  groupId: string
  index: number
  repo: string
  role: string
  predecessor: string | null
  runId: string | null
  noRunReason: string | null
  station: string | null
  state: RunState | null
  entryKey: string | null
  holdReason: HoldReason | null
  holdSince: string | null
}

export interface PlanView {
  id: string
  leadRunId: string
  status: string
  repos: unknown
  groups: unknown
  version: string
  members: PlanMemberRow[]
}

// ---- HAC action contract (POST /api/actions; backend/src/engine/hac/hac.types.ts) --------------

export const HUMAN_ACTION_NAMES = [
  'resume',
  'accept',
  'sendback',
  'rejudge',
  'comment',
  'advance',
  'kill',
  'stop',
  'repin',
  'start',
  'startFresh',
  'plan.confirmOrder',
  'plan.dropGroup',
  'plan.closePartial',
  'plan.retryMember',
  'plan.reselectRepoSet',
  'pendingItem.act',
  'interrupt.reviseUpstream',
  'ledger.clear',
  'ledger.reopen',
  'ledger.promote',
  'dispatchHold.on',
  'dispatchHold.off',
  'operator.revalidateQuarantine',
  'operator.dismissQuarantine',
  'operator.outboxRetryNow',
  'operator.outboxDrop',
  'operator.sweepNow',
  'terminal.open',
  'terminal.close',
  'raiseCostBudget',
] as const
export type HumanActionName = (typeof HUMAN_ACTION_NAMES)[number]

export type RefusalKind =
  | 'staleEntryKey'
  | 'reasonMissing'
  | 'accountRole'
  | 'notASigner'
  | 'signerIsExecutor'
  | 'signerIsBot'
  | 'answerRequired'
  | 'answerNotAllowed'
  | 'actionNotAllowedHere'
  | 'admitRule'
  | 'externalEvidenceStale'
  | 'externalEvidenceUnreadable'
  | 'boundToChanged'
  | 'gateClosed'
  | 'findingUnknown'
  | 'repinConflict'
  | 'planConflict'
  | 'workflowNotRegistered'
  | 'startFreshNotCancelled'
  | 'casLost'
  | 'memberRefused'
  | 'versionConflict'
  | 'effectRefused'
  | 'deferredByHold'

export type ActionTarget =
  | { run: string; entryKey: string }
  | { plan: string; planVersion: number }
  | { pendingItem: string; version: number }
  | { ledger: { station: string; name: string; key: string }; version: number }
  | { workflow: string }
  | { quarantine: string }
  | { outbox: number }
  | { start: { workflow: string; ticket?: string; repo: string; previousRunId?: string } }

export interface ActionRequest {
  action: HumanActionName
  target: ActionTarget
  reason: string
  answers?: Record<string, string>
  override?: boolean
  findingRulings?: Array<{
    findingRef: string
    ruling: 'valid' | 'falsePositive' | 'deferred' | 'waived'
    note?: string
  }>
  chosenArtifacts?: Array<{ type: string; hash: string }>
  readingTrace?: Array<{ artifactHash: string; path?: string; seconds: number }>
  route?: { target: string; reopen?: { artifacts?: string[]; units?: 'faulted' | 'all' } }
  targetVersion?: number
  fanout?: 'members' | 'self'
  assistDraftIds?: string[]
  args?: Record<string, unknown>
  credentialDecision?: { decision: 'allow' | 'discard'; fingerprints: string[] }
}

export interface MemberResult {
  runId: string
  result: 'applied' | 'refused' | 'deferred'
  recordId: string
  kind?: RefusalKind
  text?: string
}

export type ActionResponse =
  | {
      result: 'applied'
      actionRecordId: string
      move: unknown
      members?: MemberResult[]
      effects?: Array<{ effect: string; outcome: 'applied' | 'refused' | 'pending'; text?: string }>
    }
  | { result: 'recorded'; actionRecordId: string; quorum?: { have: number; need: number } }
  | {
      result: 'refused'
      refusalRecordId: string
      kind: RefusalKind
      text: string
      members?: MemberResult[]
    }
  | {
      result: 'deferred'
      refusalRecordId: string
      holdId: string
      holdReason: string
      text: string
    }
