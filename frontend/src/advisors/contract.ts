// The advisors' wire contract: what `GET /api/advisors/state` and the write routes under
// `/api/advisors` answer (backend `advisors/review/advisor-review.controller.ts`,
// `advisor-state.service.ts`, `data/advisor.repo.ts`). Rows are stored pseudonymised: a token such as
// `⟦PERSON_3⟧` or `⟦person from HD-117⟧` is shown as it is or as a role label (`tokens.ts`), never
// re-identified in the browser.

/** The one advisor slice 1 ships; its subjects are `ticket:<ref>`. */
export const TICKET_INVESTIGATOR = 'ticket-investigator'

/** The environment advisor; its one subject is the signed-in person's `env:me`. */
export const ENV_INVESTIGATOR = 'env-investigator'

export const ENV_SUBJECT = 'env:me'

export const ticketSubject = (ref: string): string => `ticket:${ref}`

export type AdvisorRunStatus =
  'queued' | 'running' | 'succeeded' | 'inconclusive' | 'failed' | 'cancelled' | 'killed'

export type SuggestionDecision =
  'open' | 'accepted' | 'rejected' | 'superseded' | 'superseded-by-intake' | 'skipped-at-accept'

/**
 * Kinds the model proposes, plus the two a person's answer or recorded result adds; `finding` is
 * the env investigator's one row per finding.
 */
export type SuggestionKind =
  | 'title'
  | 'description'
  | 'acceptance-criterion'
  | 'behaviour-gap'
  | 'cause-note'
  | 'split'
  | 'question'
  | 'probe'
  | 'answer'
  | 'probe-result'
  | 'finding'

/** One suggestion row. Named apart from the relay store's `Suggestion`, a different type. */
export interface AdvisorSuggestion {
  id: number
  runId: number
  seq: number
  kind: SuggestionKind | (string & {})
  effect: 'amend' | 'info' | (string & {})
  proposed: string
  rationale: string
  claimIds: string[]
  evidenceIds: number[]
  /** Post-check marks: `reclassified`, `no-precedence`, `suspected`, `probe-confirms`, ... */
  flags: string[]
  decision: SuggestionDecision
  /** Null when the viewer cannot read the ticket. */
  answer: string | null
  decidedBy: string | null
  decidedAt: string | null
  reason: string | null
}

export interface AdvisorEvidence {
  id: number
  runId: number
  citation: string
  kind: string
  /** Null for a `human` row when the viewer cannot read the ticket. */
  excerpt: string | null
  resolved: boolean
}

export interface AdvisorCommit {
  id: number
  runId: number
  ticketRef: string
  textHash: string
  block: string
  committedBy: string
  committedAt: string
  consumedAt: string | null
  supersededAt: string | null
}

export interface AdvisorClaim {
  id: string
  text: string
  kind: string
  status: 'confirmed' | 'contradicted' | 'suspected' | 'unverified' | (string & {})
  evidenceIds: number[]
}

export interface AdvisorRival {
  id: string
  hypothesis: string
  rank: number
  evidenceIds: number[]
}

/** The checked output of a run that ended with one (the investigator's post-checks). */
export interface AdvisorResult {
  verdict: string
  causeClass: string
  summary: string
  claims?: AdvisorClaim[]
  rivals?: AdvisorRival[]
  needs?: Array<{ capability: string; text: string }>
  duplicateOf?: string
  fixedBy?: string
  envOwner?: string
  thirdParty?: string
  checks?: {
    flags: string[]
    counts: Record<string, number>
    notChecked: Record<string, string>
  }
}

export const ENV_LINKS = [
  'sso-login',
  'workbench-role',
  'erpnext-credential',
  'erpnext-user',
  'erpnext-permissions',
  'network',
  'configuration',
] as const
export type EnvLink = (typeof ENV_LINKS)[number]
export type EnvLinkStatus = 'ok' | 'broken' | 'unknown' | 'not-applicable'
export type EnvFixWhere =
  'workbench-setting' | 'keycloak' | 'entra' | 'erpnext' | 'cluster' | 'proxy' | 'other'

export interface EnvFinding {
  id: string
  link: EnvLink
  title: string
  cause: string
  status: 'confirmed' | 'suspected'
  evidenceIds: number[]
  fix: { where: EnvFixWhere; text: string }
  owner?: string
}

/** The checked output of an `env-investigator` run (`AdvisorRun.result` for that agent). */
export interface EnvResult {
  summary: string
  chain: Array<{ link: EnvLink; status: EnvLinkStatus; evidenceIds: number[] }>
  findings: EnvFinding[]
  notChecked: Array<{ link: EnvLink; why: string }>
}

/** What a run read at its start; every field optional (a queued run has only `textHash`). */
export interface AdvisorSnapshot {
  textHash?: string
  repo?: string
  ref?: string
  sha?: string
  pack?: string
  /** Why a tool was not used, keyed by tool name. */
  notChecked?: Record<string, string>
  flags?: string[]
  [key: string]: unknown
}

export interface AdvisorRun {
  id: number
  agent: string
  subject: string
  status: AdvisorRunStatus
  errorClass: string | null
  /** A failure's reason, or what a live run waits for (`queued: bridge busy, 2 in flight`). */
  errorDetail: string | null
  snapshot: AdvisorSnapshot
  usage: { turns?: number; calls?: number; [key: string]: unknown }
  result: AdvisorResult | null
  startedBy: string
  createdAt: string
  claimedAt: string | null
  finishedAt: string | null
  cancelRequestedAt: string | null
  cancelRequestedBy: string | null
  /** The person whose cancel ended the run; null when the system ended it, or it has not ended. */
  stoppedBy: string | null
  suggestions: AdvisorSuggestion[]
  evidence: AdvisorEvidence[]
  /** Clear text a person accepted; empty when the viewer cannot read the ticket. */
  commits: AdvisorCommit[]
}

export interface AdvisorCapability {
  id: string
  tools: string[]
  permission: string
  credential: string
  built: boolean
  defaultOn: boolean
  offReason?: string
  settingKey?: string
  on: boolean
}

export interface AdvisorLock {
  reason: string
  jobRunId?: number
}

/** `GET /api/advisors/state?subject=…`: everything the panel shows, from one route. */
export interface AdvisorState {
  agent: string
  subject: string
  run: AdvisorRun | null
  viewer: { canRead: boolean; reason: string | null }
  lock: AdvisorLock | null
  switches: { masterOn: boolean; hardOff: boolean; on: Record<string, boolean> }
  capabilities: AdvisorCapability[]
  slotHolders: Array<{
    runId: number
    subject: string
    startedBy: string
    claimedAt: string | null
  }>
  capUsage: { used: number; cap: number; resetsAt: string }
  /** Why no run could reach a model now (no model route, `CONNECTOR_SECRET_KEY` unset), or null. */
  unavailable: string | null
  bridge: { lastAdvisorAnswerAt: string | null }
  /** Display only; null without a run or when the viewer cannot read the ticket. */
  newCommentsSinceRun: number | null
  /**
   * The ticket text's hash as the viewer reads it now, against the run's `snapshot.textHash` (the
   * stale state). Null when it could not be read: unknown, never fresh and never stale.
   */
  currentTextHash: string | null
  /**
   * The run's time budget in ms (its own at the claim, else the definition's bridge budget), for
   * "about N min left". Null without a run.
   */
  budgetMs: number | null
}

export const PROBE_RESULTS = ['confirms', 'contradicts', 'neither'] as const
export type ProbeResult = (typeof PROBE_RESULTS)[number]

/** The routes under `/api/advisors`. Every write is refused (403/409) with the server's reason. */
export interface AdvisorService {
  state(subject: string): Promise<AdvisorState>
  /** `extra` is for `env:` subjects only: a question (at most 500 characters) or a follow-up. */
  start(
    subject: string,
    force?: boolean,
    extra?: { question?: string; followUpOf?: number },
  ): Promise<{ runId: number }>
  cancel(runId: number): Promise<{ runId: number }>
  decide(id: number, decision: 'accepted' | 'rejected', reason?: string): Promise<AdvisorSuggestion>
  answer(
    id: number,
    text: string,
  ): Promise<{ suggestion: AdvisorSuggestion; amend: AdvisorSuggestion }>
  record(id: number, result: ProbeResult, text: string): Promise<unknown>
  copied(id: number): Promise<unknown>
  commit(runId: number, suggestionIds: number[]): Promise<{ commit: AdvisorCommit }>
  /** The run's open rows end `skipped-at-accept` (the accept-time review; best effort). */
  skipOpen(runId: number): Promise<{ runId: number; closed: number }>
  postComment(runId: number): Promise<{ posted: number }>
}
