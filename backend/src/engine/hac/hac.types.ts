// HAC §2: the one action endpoint's contract. Closed vocabularies are arrays so the request schema,
// the DB CHECK and the types share one list.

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
  'manual.claim',
  'manual.done',
  'manual.revoke', // VEX §9.12: a human takes over / hands back a manual-mode Attempt
  'satSwitch.on',
  'satSwitch.off',
  'advisor.accept',
  'advisor.reject',
  'raiseCostBudget', // LA §3.3 / HAC: Admin raises a Run's cost budget and releases its Hold(limit, cost)
  'operator.reversePseudonym', // MGW §D-13.7: Admin reads back what a pseudonym stands for (reason required, recorded)
] as const
export type HumanActionName = (typeof HUMAN_ACTION_NAMES)[number]

export const REFUSAL_KINDS = [
  'staleEntryKey',
  'reasonMissing',
  'accountRole',
  'notASigner',
  'signerIsExecutor',
  'signerIsBot',
  'answerRequired',
  'answerNotAllowed',
  'actionNotAllowedHere',
  'admitRule',
  'externalEvidenceStale',
  'externalEvidenceUnreadable',
  'boundToChanged',
  'gateClosed',
  'findingUnknown',
  'repinConflict',
  'planConflict',
  'workflowNotRegistered',
  'startFreshNotCancelled',
  'casLost',
  'memberRefused',
  'versionConflict',
  'effectRefused',
  'deferredByHold',
] as const
export type RefusalKind = (typeof REFUSAL_KINDS)[number]

export const RECORD_KINDS = [
  'decision',
  'sign',
  'answer',
  'comment',
  'intervention',
  'planAction',
  'ledgerEdit',
  'pendingItemAction',
  'switch',
  'operator',
  'terminal',
] as const
export type RecordKind = (typeof RECORD_KINDS)[number]

export type ActionTarget =
  | { run: string; entryKey: string }
  | { plan: string; planVersion: number }
  | { pendingItem: string; version: number }
  | { ledger: { station: string; name: string; key: string }; version: number }
  | { workflow: string }
  | { quarantine: string }
  | { outbox: number }
  | { start: { workflow: string; ticket?: string; repo: string; previousRunId?: string } }
  | { satSwitch: string }
  | { suggestion: string; version: number }
  | { pseudonym: { ticketId: string; pseudonym: string } }

export interface FindingRuling {
  findingRef: string
  ruling: 'valid' | 'falsePositive' | 'deferred' | 'waived'
  note?: string
}

export interface ActionRequest {
  action: HumanActionName
  target: ActionTarget
  reason: string
  answers?: Record<string, string>
  override?: boolean
  findingRulings?: FindingRuling[]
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

export type EffectReport = {
  effect: string
  outcome: 'applied' | 'refused' | 'pending'
  text?: string
}

export type ActionResponse =
  | {
      result: 'applied'
      actionRecordId: string
      move: unknown
      members?: MemberResult[]
      effects?: EffectReport[]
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

// Account roles of the WorkflowSource vocabulary (WFR ACCOUNT_ROLES).
export type AccountRole = 'Admin' | 'Operator' | 'Developer' | 'Viewer'

export interface ServerPrincipal {
  userId: string
  email: string
  accountRoles: AccountRole[]
  bot: boolean
  active: boolean
}

// §2.1 HTTP mapping.
const CONFLICT: ReadonlySet<RefusalKind> = new Set([
  'staleEntryKey',
  'casLost',
  'versionConflict',
  'boundToChanged',
  'planConflict',
  'repinConflict',
])
const FORBIDDEN: ReadonlySet<RefusalKind> = new Set([
  'accountRole',
  'notASigner',
  'signerIsExecutor',
  'signerIsBot',
])

export function httpStatusOf(r: ActionResponse): number {
  if (r.result === 'applied' || r.result === 'recorded') return 200
  if (r.result === 'deferred') return 409
  if (CONFLICT.has(r.kind)) return 409
  if (FORBIDDEN.has(r.kind)) return 403
  return 422
}
