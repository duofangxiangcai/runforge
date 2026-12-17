// Hand-mirrored from backend/src/workflow/bff/workflow-view.contract.ts (the house pattern — see
// src/aiOps/contract.ts and src/eval/contract.ts). Keep the field names identical; a rename on one
// side is a compile error on the other only if it is made here too.

export interface EvalCoverageView {
  capability: string
  covered: boolean
  passed: number | null
  total: number | null
}
// A station's role as the backend serves it (decoupling step 4, decision 10): only what the
// frontend reads. Behaviour asks the traits, never the station id; `roleOf.ts` reads one.
export interface RoleTraitsView {
  parking?: 'person' | 'admin'
  terminal?: 'success' | 'abort'
  produces?: 'spec' | 'plan' | 'change' | 'verdict' | 'documentation'
  approval?: 'work-order'
  ladder?: 'rung' | 'gate'
  gateOwner?: string
}
// `name` is null for an id no role names (its traits are empty).
export interface RoleView {
  name: string | null
  source: 'declared' | 'v0-rule' | 'visit' | 'degraded'
  traits: RoleTraitsView
  tokens: { stage?: 'station-0' | 'station-1' | 'station-2' }
}
export interface StationView {
  id: string
  // Mirrors StationKind in backend/src/workflow/descriptor/workflow-descriptor.schema.ts — the
  // frontend cannot import it, so widen this union by hand when that one widens.
  kind: 'human-gate' | 'agent-run' | 'automatic-check' | 'approval'
  capability: string | null
  entryFrom: string[]
  stalenessHours: number | null
  effectiveStalenessHours: number
  terminal: boolean
  outcome: 'success' | 'abort' | null
  // The team's station number (0 spec ... 6 documentation; release_gate shares release's 5). A label
  // only: the rail never orders by it. null = the station has none. Optional in this mirror only,
  // like `waitingCount`: a backend older than the field omits it, and that reads as no number.
  number?: number | null
  activeCount: number
  totalCount: number
  // How many of the `activeCount` runs wait for a person at a gate this station holds itself (today
  // only station 0's acceptance at `spec`, off the predicate behind `RunRowView.specAwaitsAcceptance`).
  // Optional in this mirror only: a backend older than the field omits it, and the rail reads that as
  // zero rather than printing "undefined waiting".
  waitingCount?: number
  noticeCount: number
  evalCoverage: EvalCoverageView | null
  // The line's WIP limit for this station, null when none is set. Optional in this mirror only: a
  // backend older than the field omits it, and that reads as no limit.
  wipLimit?: number | null
  // The station's role and its traits (step 4). Optional in this mirror only: a backend older than
  // the field omits them, and `roleOf` then reads the role as unknown.
  role?: RoleView
  traits?: RoleTraitsView
}
export interface TransitionView {
  from: string
  to: string
  trigger: string
  guard: string | null
}
export interface RuntimeView {
  contractVersion: string
  maxRetries: number
  ticketStatusAdapter: string
  sweepIntervalMinutes: number
  // 'unavailable': the GitLab port is not bound (nothing configured or the binding failed).
  gitlabPort: 'real' | 'mock' | 'unavailable'
  deployPort: 'real' | 'mock'
  gitlabWebhookSecretSet: boolean
  erpnextWebhookSecretSet: boolean
  lastReconcileAt: string | null
  // True when the backend's durable audit read behind `lastReconcileAt` failed and it was degraded to
  // null — the health bar must say the time is unknown, never "never", which is a confident claim that
  // the engine has not reconciled at all.
  lastReconcileUnavailable: boolean
}
export interface PipelineView {
  runtime: RuntimeView
  stations: StationView[]
  transitions: TransitionView[]
  // True when the backend's durable audit read behind every station's `noticeCount` failed and was
  // degraded rather than 500ing the whole pipeline read — the rail must say alert counts are
  // unavailable, never render a confident zero. Notice counts ONLY: `lastReconcileAt` is a separate
  // query with its own `runtime.lastReconcileUnavailable`.
  noticesUnavailable: boolean
}
export interface MrLinkView {
  iid: string
  url: string
  headSha: string
  commitUrl: string | null
}
export interface DeployRefView {
  buildId: string
  verdict: 'success' | 'failed' | 'unknown'
  buildUrl: string | null
}
// Mirror of the backend's workflow-view.contract.ts WorkflowSummaryView. `label` equals `name`
// today — the descriptor has nowhere to store a display name, so the tab strip translates by `name`
// and falls back to showing it verbatim.
export interface WorkflowSummaryView {
  name: string
  label: string
}
export interface RunRowView {
  id: number
  ticketRef: string
  ticketUrl: string | null
  repo: string
  // Which line this run is pinned to. Stations like `intake` and `done` exist on every line, so
  // without this a mixed page cannot tell two same-named stations apart.
  workflowRef: string
  station: string
  // Null when the run's station is no longer present in the loaded descriptor (a manifest edit
  // dropped or renamed it) — the row must not be relabelled with an invented kind.
  stationKind: StationView['kind'] | null
  stationEnteredAt: string | null
  // Null for the same reason: with no station in the descriptor there is no threshold to report,
  // and inventing one would render the run as stale or fresh by guesswork.
  effectiveStalenessHours: number | null
  stalenessHours: number | null
  retryCount: number
  // Null when this row's `workflowRef` resolves to no loaded descriptor. Same reason as
  // `stationKind`: a made-up number would read as "no retries allowed", which is a lie.
  maxRetries: number | null
  mrs: MrLinkView[]
  // Place in the run's work-order plan ("work order n of N"); null for a run without a plan. Optional in this mirror only, so older fixtures and an older backend still type-check.
  planSequence?: number | null
  planSize?: number | null
  deploy: DeployRefView | null
  noticeKinds: ('stale' | 'blocked')[]
  // What this run's attempts cost: the sum of `harness_attempt.tokens_used` over EVERY attempt of
  // the run (`AttemptRepo.tokenTotalsForJobRuns`, one aggregate per page). Null means no attempt of
  // this run reported a figure, which is not zero; zero is a measurement and stays a number.
  //
  // It is a lower bound exactly when `attemptsWithoutUsage` is above zero, and exact when it is
  // zero. The detail dialog's "Tokens used" tile prints this same field, so one run has one token
  // figure wherever it is shown. The Station tab's per-visit breakdown is a different population:
  // it reads the one attempt joined to each visit, so adding those figures up can come out below
  // this total, and neither number is wrong.
  tokensUsed: number | null
  // How many SETTLED attempts of this run reported no figure at all (an attempt still at work counts
  // in `attemptsRunning` instead). What those attempts would have contributed is recorded nowhere,
  // so this is what makes the shortfall behind `tokensUsed` countable instead of merely admitted. 0
  // for a run with no attempt rows at all: nothing was reported and nothing failed to report either.
  attemptsWithoutUsage: number
  // True while the run stands at `spec` and station 0's gate is open and undecided for its current
  // visit: the review panel has judged the specifications and a person has to accept them (not on a
  // passed attempt alone, since 2026-10-17: the panel judges first). Read only for rows at `spec`.
  specAwaitsAcceptance: boolean
  updatedAt: string
  // The stations of `station_history` in order of entry, one per visit. Optional in this mirror only:
  // a backend older than the field omits it, and the mini track then marks the current station alone.
  stationTrail?: string[]
  // How many attempts of this run are still queued, provisioning, running or gating. Those have
  // reported no token figure yet, which is not the same as having reported none: `attemptsWithoutUsage`
  // counts settled attempts only. Optional: an older backend omits it.
  attemptsRunning?: number
  // True while the run waits for a person at its current station: a human gate or an approval
  // station with a way out (not `intake`, which the sweep passes by itself), a hold at a station a
  // person can advance (`release` with no release target bound, `qa` with no pipeline), a manual
  // attempt waiting for its person, or an open station-0 gate. The same rule the manual-tasks page
  // lists its tasks by. Optional, as above.
  heldForPerson?: boolean
  // What the run's open multi-repo plan waits on a person for, and since when (design record
  // 2026-10-26, §6): the desk's "awaiting Close" / "waiting on set" badge. Optional, as above.
  planBadge?: PlanBadgeView | null
  // The role of `station` (step 4). Optional in this mirror only, for an older backend.
  role?: RoleView
}
export interface PlanBadgeView {
  kind: 'awaiting-close' | 'waiting-on-set'
  since: string
}
// One writer's agent record slot within an attempt, and what it actually has on disk. Mirrors the
// backend's workflow-view.contract.ts RecordSlotView -- an attempt used to have at most one writer,
// so "does a transcript exist" was a boolean about the attempt; station 2 provisions a Pod per
// module under one attempt id, so the same question is now a list, one entry per slot that reported
// anything.
export interface RecordSlotView {
  slot: string
  hasTranscript: boolean
  hasSessionState: boolean
}

// Mirror of the backend's workflow-view.contract.ts StationHistoryView.
export interface StationHistoryView {
  station: string
  enteredAt: string
  leftAt: string | null
  revisit: boolean
  attemptId: number | null
  attemptNo: number | null
  cliRef: string | null
  tokensUsed: number | null
  wallClockMs: number | null
  errorClass: string | null
  // Mirrors the BFF: the attempt's lifecycle state, and what a settled station-2 schedule recorded
  // about how it ended (null elsewhere).
  attemptState: string | null
  attemptDetail: string | null
  agentSessionId: string | null
  // The writers of this attempt's slot that reported an agent record, and what each one reported.
  // Empty both for a visit with no attempt and for an attempt whose record store read failed -- the
  // two degrade identically, since neither offers anything to download.
  recordSlots: RecordSlotView[]
  mr: MrLinkView | null
  // Who ended this visit: `person` when the move out of it was a person's action (advance, approve,
  // resume, send-back, kill), `engine` when the engine moved on by itself, null while the visit is
  // open or for a visit recorded before the field. Optional: an older backend omits it.
  leftBy?: 'person' | 'engine' | null
  // When the visit's attempt was dispatched (left `queued`), which can be later than its creation
  // when it waited for a free agent slot. Null when there is no attempt or it is still queued.
  attemptStartedAt?: string | null
}
export interface FailureView {
  id: number
  station: string
  signal:
    | 'agent-escalated'
    | 'agent-error'
    | 'qa-failed'
    | 'human-rejected'
    | 'killed'
    | 'no-route'
    // Station 2's automatic retry (ruling 2026-09-29): recorded so the next attempt reads why.
    | 'station2-retry-requested'
    // Its end: the third consecutive failure, suspended for a person (ruling 2026-09-29).
    | 'station2-retry-cap-reached'
    // The workspace could not be provisioned (a clone or provision stage failed): not the agent's
    // failure, and the run is blocked until a person fixes the credential or the target branch.
    | 'infrastructure-error'
    // Station 5's failures (WP-40.22): a release that cannot be verified (deploy or verification,
    // never a code defect).
    | 'deploy-failed'
    | 'verification-failed'
    | 'rollback-failed'
    // Station 6's visit could not start or its write was refused (2026-10-13).
    | 'documentation-failed'
    // The review's red head pipeline, sent back to station 2 like qa's red (route-speed T7).
    | 'review-pipeline-failed'
    // Release moved on with nothing deployed: no deploy binding is declared (route-speed B10).
    | 'release-without-binding'
    // The provider of a together pair moved under this consumer (`peer-interface-moved.ts`).
    | 'peer-interface-moved'
    // The toolchain-image line's red rounds: a refused triage outcome, a branch image that fails
    // the contract check.
    | 'triage-refused'
    | 'contract-failed'
  reason: string
  at: string
  errorClass: string
  owningCapability: string | null
}
export interface NoticeView {
  id: string
  jobRunId: number | null
  station: string | null
  kind: 'stale' | 'blocked'
  dwellHours: number | null
  thresholdHours: number | null
  // Who is holding a locally-claimed attempt that has sat past its claim threshold. A true TS-
  // optional field: every pre-existing NoticeView-typed literal across this codebase predates it and
  // constructs one without it at all, so this stays optional rather than required-but-nullable.
  holder?: string | null
  at: string
}
// Mirrors HeldReason in backend/src/core/docs/station6/station6-shapes.ts. `reasons` is widened to
// `unknown[]` rather than pulling in ForcedReason (which itself pulls in Layer) — this page never
// branches on a forced reason's own shape, only on the outcome's kind.
export type HeldReason =
  | { kind: 'review-refused-twice'; detail: string }
  | { kind: 'needs-a-person'; reasons: unknown[] }
  | { kind: 'chain-capped'; cap: number }

// Mirrors DroppedCandidate in the same backend file.
export interface DroppedCandidate {
  subject: string
  because: string
}

// Mirrors Station6Outcome in backend/src/core/docs/station6/station6-shapes.ts — five members,
// field-for-field. The frontend cannot import it, so widen this union by hand when that one widens.
export type Station6Outcome =
  | { kind: 'written'; commit: string; wiki: string; pages: string[] }
  | { kind: 'nothing-to-document'; dropped: DroppedCandidate[] }
  | { kind: 'held'; because: HeldReason; chain: string; draft: string }
  | { kind: 'write-refused'; detail: string; chain: string; draft: string }
  | { kind: 'not-started'; because: string }

// Mirrors HeldDraftEnd in the same backend file: how a held draft ended (a person confirmed or
// discarded it, or the retention ended its chain), appended to the record after the run's own
// `held` row. `by` is the person; the time is the row's occurredAt.
export type HeldDraftEnd =
  | { kind: 'confirmed'; chain: string; draft: string; by: string; commit: string }
  | { kind: 'discarded'; chain: string; draft: string; by: string }
  | { kind: 'expired'; chain: string; ttlDays: number }

// Mirrors Station6RecordedOutcome: what one row of the station 6 record holds.
export type Station6RecordedOutcome = Station6Outcome | HeldDraftEnd

// Mirror of the backend's workflow-view.contract.ts Station6RecordView. The work order is not
// repeated here — the caller already has it as RunDetailView.run.ticketRef.
export interface Station6RecordView {
  occurredAt: string
  outcome: Station6RecordedOutcome
  // Present only for a 'written' outcome, and only when the backend's KB_GITLAB_BASE_URL is
  // configured — absent, never an empty array, when there is nothing to link to.
  pageLinks?: { path: string; url: string }[]
}

// Mirror of the backend's workflow-view.contract.ts RunHoldView and run-hold.ts RunHoldKind: why the
// run waits for a person at its current station. The page labels `kind`; `reason` is English prose
// from the sweep.
export type RunHoldKind =
  | 'qa-no-pipeline'
  | 'review-ci-pending'
  | 'station3-spec-fault'
  | 'station3-sendback-refused'
  | 'release-no-probe'
  | 'release-unbound'
  | 'release-no-deploy'
  | 'release-unverified'
  | 'infrastructure-outage'
  | 'provider-rework'
export interface RunHoldView {
  kind: RunHoldKind
  reason: string
  since: string
}
// Mirror of the backend's workflow-view.contract.ts AwaitingPersonView: a person the run waits for
// INSIDE a station, at a gate that station holds itself. `since` is when the gate opened for the
// current visit, which is when the wait for a person began.
export interface AwaitingPersonView {
  station: string
  stationEntryKey: string
  gate: 'spec-acceptance'
  since: string
}
// Mirror of the backend's workflow-view.contract.ts PersonWaitView: one wait for a person inside a
// visit, at station 0's gate or at a hold that asks a person to act, for any visit of the run, the
// closed ones included (run 43, 2026-10-20). `until` is when it ended inside the visit, null when
// nothing ended it before the visit did.
export interface PersonWaitView {
  station: string
  stationEntryKey: string
  cause: 'spec-acceptance' | 'hold'
  since: string
  until: string | null
}
// The work-order plan of the run's ticket. A group whose `run` is null has not started: it waits for
// the previous group's release. The MR is the first one the run recorded. Only a `multiRepo` plan
// has a set panel.
export interface RunPlanView {
  id: number
  status: 'open' | 'completed' | 'cancelled'
  multiRepo: boolean
  // The run whose acceptance created the plan: an umbrella member's page links to it.
  leadRunId: number | null
  groups: {
    order: number
    modules: string[]
    run: { id: number; station: string; mrIid: string | null; mrUrl: string | null } | null
  }[]
}
// A round the run is busy with while no agent of its own writes: the review panel judging a passed
// spec or plan attempt, or a station-2 schedule running module and integration Pods. Read from the
// unsettled `harness_panel_round` row of the current visit. `stale` is true once its heartbeat is
// older than the takeover threshold (the process that ran it is gone; the engine will settle it).
export interface ActiveRoundView {
  kind: 'review-panel' | 'station2-schedule'
  station: string
  attemptId: number
  attemptNo: number
  startedAt: string
  heartbeatAt: string | null
  stale: boolean
}
// The automatic retry budget of the current station, where the station has one (station 2's
// consecutive agent-fixable failures, ruling 2026-09-29). `consecutive` counts the failures in a row
// that count toward `cap`; `restarts` the backend restarts walked over, toward `restartCap`.
export interface RetryBudgetView {
  station: string
  consecutive: number
  cap: number
  restarts: number
  restartCap: number
}
// The latest refusal or failure of an Approve at the review gate, with GitLab's message, so the page
// can say why the last Approve did not merge. Null when the last Approve succeeded or none was tried.
export interface ApproveRefusalView {
  at: string
  kind: string
  message: string | null
  by: string | null
}
// Another JobRun for the same ticket, in any repository (a newer one started after this one
// finished, or an older one this one followed).
export interface RelatedRunView {
  id: number
  station: string
  createdAt: string
  // The role of `station` (step 4). Optional in this mirror only, for an older backend.
  role?: RoleView
}
export interface RunDetailView {
  run: RunRowView
  version: number
  lastEventKey: string | null
  createdAt: string
  // When the sweep found the run's ticket deleted in ERPNext (design record 2026-10-15, 7.1); null
  // while the ticket reads. Such a run is in no list, count or occupancy of the pipeline page; its
  // page says the ticket was deleted and offers no way to it. Optional: an older backend sends none.
  ticketGoneAt?: string | null
  history: StationHistoryView[]
  failures: FailureView[]
  notices: NoticeView[]
  // True when the durable audit read backing `notices` (and the row's own `noticeKinds`) failed and
  // was degraded to empty rather than taking the whole detail read down with it. A caller must not
  // read an empty `notices`/`noticeKinds` as "nothing is stale" without checking this first.
  noticesUnavailable: boolean
  // The visit this run currently stands on (backend's currentStationEntryKey(run), verbatim).
  // Echo this back on advance/send-back/kill rather than deriving it from `history`'s last entry
  // -- that derivation is only correct as long as `history` mirrors stationHistory 1:1 and in
  // order, which is an invariant of this read, not of this type.
  stationEntryKey: string
  // Set while the run stands at `spec` and station 0's gate is open and undecided for its current
  // visit: the run moves on only once a person accepts the specifications there. Carries the work
  // order key because it is the only way to that gate. Null everywhere else, and while the review
  // panel still judges a passed attempt (`activeRound`).
  awaitingSpecAcceptance: { workOrder: string } | null
  // The same fact said about the VISIT: which visit waits for a person, at which gate, since when.
  // Null whenever `awaitingSpecAcceptance` is. Optional in this mirror only, for a backend older than
  // the field; `buildTraveller` reads a missing one as null.
  awaitingPerson?: AwaitingPersonView | null
  // Every station6Pass outcome recorded for this run's ticket (backend's Station6RecordRepo,
  // keyed by ticketRef — a work order can span more than one JobRun via rollback/re-release, so
  // this can include outcomes from a JobRun other than the one being viewed). Newest last.
  docsHistory: Station6RecordView[]
  // True when the backend's read behind `docsHistory` failed and was degraded to an empty array
  // rather than taking the whole detail read down with it. An empty `docsHistory` must not be read
  // as "nothing recorded yet" without checking this first -- same posture as `noticesUnavailable`.
  docsHistoryUnavailable: boolean
  hold: RunHoldView | null
  // Whether the run can be unblocked: it stands at `blocked` and its workflow version draws the
  // edge out of it. A run pinned to an older version cannot, and the server would refuse.
  unblockAllowed: boolean
  // Run analysis D: where a resume takes a suspended run (P4), the pipeline a retry would run again
  // for a run blocked because CI failed on the runner (P5), and whether a cancelled run may be
  // started fresh (P14). Optional in this mirror: an older backend omits them, and the page offers
  // neither action then.
  resumesAt?: string | null
  retryPipeline?: { pipelineId: string; station: string } | null
  skipStationAllowed: boolean
  startFreshAllowed?: boolean
  // Null when the run has no work-order plan. Optional in this mirror for an older backend.
  plan?: RunPlanView | null
  // The fields below were added after run 41 (2026-10-17). All optional in this mirror: an older
  // backend omits them, and every reader treats a missing one as null (or empty).
  activeRound?: ActiveRoundView | null
  retryBudget?: RetryBudgetView | null
  // The branch the run's newest attempt worked on, with the station and attempt that pushed it, read
  // from the detail rather than the lazily loaded timeline so the Overview shows it at once.
  branch?: { branch: string; station: string; attemptNo: number } | null
  lastApproveRefusal?: ApproveRefusalView | null
  otherRuns?: RelatedRunView[]
  // The workbench project the run works for and its version line (design record 2026-11-04, §5.2):
  // a project ticket's lead and the members of its plan. `key` is null when the project no longer
  // reads. Optional for an older backend; missing or null is a run for no project.
  project?: { id: number; key: string | null; line: string | null } | null
  // Every wait for a person at a station's own gate or hold, the closed visits included, oldest
  // first (run 43, 2026-10-20). Optional for an older backend; `buildTraveller` reads a missing one
  // as none.
  personWaits?: PersonWaitView[]
  // True when a read behind `personWaits` failed, so the list may lack waits and "Waiting on people"
  // may read too low. Optional for an older backend, read as false.
  personWaitsUnavailable?: boolean
  // The role of every station of the pinned version and of every history id (step 4). Optional in
  // this mirror only: an older backend omits it, and `roleOf` then reads each role as unknown.
  stationRoles?: Record<string, RoleView>
}
export interface GateVerdictView {
  gate: string
  passed: boolean
  detail: string | null
  // The gate could not start because a tool is not in the image; set by the Pod's runner.
  toolchainMissing?: true
}

// Hand-mirrored from backend/src/workflow/bff/manual-task.contract.ts (the house pattern -- see the
// header note at the top of this file). Keep the field names identical.

export type ManualTaskKind = 'approval' | 'manual-station' | 'human-gate'

export type ManualTaskAction =
  | 'advance'
  | 'approve'
  | 'reject'
  | 'complete'
  | 'sendBack'
  | 'kill'
  | 'editHandoff'
  | 'reassign'
  | 'openTerminal'
  // Offered only on the row for a run parked at `SUSPENDED_STATION` (`suspension` is non-null).
  | 'resume'
  // The subject-specific answers of the panels a row can open (see `ManualTaskSubject`).
  | 'reviewApprove'
  | 'reviewSendBack'
  | 'acceptSpec'
  | 'rejectSpec'
  // The way out of `blocked`, offered only where the run's workflow version draws the edge; shown
  // to admins only.
  | 'unblock'

// What a row is WAITING FOR, decided once on the server so the page never re-derives it from a
// station string. `generic` is every wait that has no panel of its own.
export type ManualTaskSubject =
  'suspension' | 'review' | 'spec-acceptance' | 'release-confirm' | 'generic'

// The last refusal a reviewer's approval ran into, shown on the row that is still waiting.
export interface ApprovalRefusal {
  kind: string
  reviewer: string
  mrIid: number
  at: string
  // GitLab's own answer (run 41: the token lacked "Merge Request (Update)"), stored with the refusal
  // from 2026-10-17 on; absent or null on an older one and where GitLab said nothing.
  message?: string | null
  // The sweep refused to count a merge that already happened. False (absent from an older backend)
  // for an Approve refused before any merge, which left the merge request open.
  afterMerge?: boolean
}

// A multi-repo pair member's held Approve (backend `ManualTask.pairHold`): `refuse` disables Approve
// with the reason; `rerun` replaces it with Re-run checks, the send-back to implementing.
export type PairHold = { kind: 'refuse'; reason: string } | { kind: 'rerun'; reason: string }

// Three states, not a boolean `mine`. Ownership genuinely has three values under this design's
// access rule (approvals are assigned, human gates and manual stations are open to anyone), and a
// boolean cannot draw the one that matters most: work anybody may pick up and nobody has.
export type Assignment =
  { kind: 'assigned'; principal: string } | { kind: 'claimed'; by: string } | { kind: 'unclaimed' }

// One row of the clarification log as it reaches the wire (backend ClarificationLogKind).
export interface SuspensionRound {
  seq: number
  kind: 'question' | 'answer'
  level: number | null
  question: string | null
  answer: string | null
  at: string
  // Present only on a question that was logged and never put to anyone (left behind when the work
  // order moved or suspended, or raised by the harness). History, not a question to answer.
  loggedOnly?: true
}

// The suspension a `SUSPENDED_STATION` row is parked under.
export interface SuspensionContext {
  // Carried straight from the backend's ClarificationState.suspendedUnit, never collapsed to ''.
  // null means no unit was recorded -- a state distinct from "the unit is the empty string".
  unitKey: string | null
  rounds: SuspensionRound[]
  remainingCeiling: number
  // Whether this suspension may be passed as reviewer failures (the panel escalated with nothing
  // but lanes that produced no verdict), and why not when it may not. Decided on the server by the
  // same check the write runs; the page only shows it.
  reviewerFailureExit: { allowed: true } | { allowed: false; reason: string }
  // Whether the integration can be re-run alone on the existing module branches (no module Agent
  // runs), and why not. Decided on the server by the check the resume runs; the page only shows it.
  integrationOnly: { allowed: true } | { allowed: false; reason: string }
  // Why the run is parked; mirrors the backend's `suspensionCauseOf`, the function the stall notice
  // uses. Decides what the task card asks: a clarification wants an answer, a stopped station (a
  // retry cap, a failed release) a decision on how it goes on.
  cause: SuspensionCause
  // The record behind `cause`, for the card to quote: the question of a clarification, else the
  // failure the engine recorded on the move into the suspended visit, else the note the door wrote.
  // Null when nothing on record says. Optional in this mirror: an older backend omits it.
  causeRecord?: SuspensionCauseRecord | null
  // `rounds` holds only the rounds of THIS suspension; earlier ones (already answered, from another
  // visit) move here so the card never shows an old question as the current one. Optional, as above.
  earlierRounds?: SuspensionRound[]
  // Run analysis D-P4: whether a resume needs a written answer (only a suspension that asked a
  // person something does), and the station a resume takes the run to (null when none). Optional
  // in this mirror: an older backend omits them, and the page then asks for an answer as before.
  answerRequired?: boolean
  resumesAt?: string | null
  // Run analysis D-P12: for a stop on the wall clock, the station and the limit it ran under, which
  // a resume may raise for this run. Null for every other stop.
  wallClock?: { station: string; maxWallClockMs: number } | null
}

// Mirror of the backend's `SuspensionCauseCode` and `SuspensionCause`
// (harness/gate/escalation/suspension-cause.ts).
export type SuspensionCauseCode =
  | 'plan-escalation'
  | 'plan-returned-red'
  | 'missing-integration'
  | 'missing-module-input'
  | 'missing-gate-commands'
  | 'infrastructure'
  // An Agent said the harness, its brief or the CI/runtime environment is wrong; the run waits for a
  // platform operator's answer to its question.
  | 'environment'
  | 'clarification'
  | 'implementing-stopped'
  | 'qa-retry-cap'
  | 'review-retry-cap'
  | 'hold'
  | 'release-failure'
  | 'documentation-failed'
  | 'unblocked'
  | 'other'
export interface SuspensionCause {
  code: SuspensionCauseCode
  // The station the run was suspended from. Null when unknown.
  from: string | null
  // For `missing-gate-commands`: the gates the station declares that its runtime profile has no
  // command for, the station, and the profile. Absent for every other cause.
  gateCommands?: { station: string; gates: string[]; profile: string }
}

// `failureId` and `signal` name the failure row behind the cause, null when there is none;
// `reason` is its text, or the question, or the note.
export interface SuspensionCauseRecord {
  failureId: number | null
  signal: string | null
  reason: string | null
}

export interface ManualTask {
  jobRunId: number
  workflowRef: string
  ticketRef: string
  ticketUrl: string | null
  repo: string
  station: string
  // Null when the run's station is no longer in the loaded descriptor -- the row must not be
  // relabelled with an invented kind. Same rule as RunRowView.stationKind.
  stationKind: StationView['kind'] | null
  kind: ManualTaskKind
  assignment: Assignment
  dueAt: string | null
  waitingSince: string
  waitedMs: number
  // The server's verdict against the deployment threshold. Never re-derived by the caller, so the
  // page and the warning log cannot disagree.
  overdue: boolean
  // Echoed back on every write against this task; a write carrying a key the run has left is
  // refused rather than applied to a station nobody was looking at.
  stationEntryKey: string
  actions: ManualTaskAction[]
  // Whether this task belongs to the calling identity -- orthogonal to `assignment`, which
  // describes the STATE (assigned/claimed/unclaimed) rather than whose it is. An approval is
  // always the caller's own; a claimed manual station is the caller's own only when its
  // `assignment.by` matches the signed-in user, which this page cannot test for itself --
  // `assignment.by` is a bare identifier, with no comparison against "who is asking" available on
  // this side of the read. Filter the "assigned to me" group on THIS field, never on
  // `assignment.kind === 'assigned'` alone: that is the exact drift a review round caught -- a
  // manual station the viewer had personally claimed vanished from their own list and surfaced
  // only under "all". Computed once, server-side, by the same rule that decides membership in the
  // `mine` group (backend's `inGroup`/`resolvesToCaller` in manual-tasks.service.ts).
  mine: boolean
  // Non-null exactly for the row parked at `SUSPENDED_STATION`, decided by the server (same rule as
  // `overdue` and `mine`).
  suspension: SuspensionContext | null
  subject: ManualTaskSubject
  workOrder: string | null
  approvalRefusal: ApprovalRefusal | null
  // Absent when Approve is not held, which is every task but a held pair review.
  pairHold?: PairHold
  // The role of `station` (step 4). Optional in this mirror only, for an older backend.
  role?: RoleView
}

export interface MrState {
  iid: string
  url: string
  state: 'opened' | 'merged' | 'closed' | 'locked'
  headSha: string
  commitUrl: string | null
}

// The run page's history (4.4). One entry per recorded fact, from the stores the live-run recording
// reads plus the review audit and the clarification log. `title` is a machine word (an event kind,
// a signal, a decision, a journal kind), never prose: the page translates it. `data` is the source
// record as stored, redacted like the recording and cut at 16 KB (`dataTruncated`), except for a
// `review` entry, whose `data` is a `ReviewEntryData` (7.5): every persisted review, the round
// outcomes that used to be `journal` entries among them (same ids), the review panel's rounds,
// station 4's answers and a reviewer's "not a problem".
export type TimelineEntryKind =
  | 'run-created'
  | 'station-entered'
  | 'attempt-started'
  | 'attempt-ended'
  | 'attempt-event'
  | 'journal'
  | 'gate-verdict'
  | 'failure'
  | 'approval'
  | 'review'
  | 'send-back'
  | 'clarification'
  | 'spec-decision'
  | 'notice'
  | 'audit'
  | 'run-action'

// Which filter of the page's history an entry falls under: an agent's work, an automatic check, a
// person's decision, a failure, or the engine's own bookkeeping.
export type TimelineCategory = 'agent' | 'check' | 'person' | 'failure' | 'system'

export type TimelineTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger'

// Which review an entry of kind `review` is (7.5): station 1's mechanical checks before the panel
// (`pre-panel`, station 0's version and pre-panel checks too), the inner review inside an attempt
// at `spec` and `planning` (`inner-review`: one entry per lane and run, `lane` null for a run its
// pre-panel checks stopped; older attempts have none), the planning panel (`panel`), station 0's
// review panel (`station0-panel`), and a person (`human`).
export type ReviewStage = 'pre-panel' | 'inner-review' | 'panel' | 'station0-panel' | 'human'

// One finding of a review.
export interface ReviewFindingView {
  // The finding's id within its round (`F1`), a scenario id for a station-4 residual, a check for
  // a station-3 finding; null where the record names none.
  id: string | null
  text: string
  // `blocker`, `major`, `minor`; `note` for a lane's remark, `lane-failure` for a lane that could
  // not judge; null where the record grades nothing.
  severity: string | null
  lane: string | null
  location: string | null
  suggestion: string | null
  // `answer` | `not-applicable` (station 0's gate), `declined` (the authoring Agent, `rulingNote`
  // its reason), `not-a-problem` (station 4, on a station-3 finding), `pass` | `fail` (a residual
  // scenario at station 4); null when nobody ruled on it.
  ruling: string | null
  rulingNote: string | null
}

// The `data` of a `review` entry. `verdict` is the entry's `title`: `fix-round`, `accepted`,
// `returned-red`, `escalated`, `round-failed`, `red`, `green`, `revision-requested`,
// `not-a-problem`, and station 4's `approve`, `approve-refused`, `send-back`, `comment`.
export interface ReviewEntryData {
  stage: ReviewStage
  lane: string | null
  verdict: string
  // The panel round or the fix round's count, where one is recorded.
  round: number | null
  findings: ReviewFindingView[]
  // What a person wrote: station 4's comment or send-back sentence, station 0's feedback.
  comment: string | null
  // The record(s) the entry was built from. Over the 16 KB cut it is a prefix of its JSON text (a
  // string), and the fields above stay readable.
  source: unknown
}

export interface TimelineEntryView {
  // Stable across reads, unique within the view (`attempt:12:started`, `event:12:3`, ...).
  id: string
  // Null when the source records no time of its own (a gate verdict of an attempt still at work, a
  // journal entry written before provenance stamping). The page lists such entries with their visit,
  // after the timed ones. An ended attempt's gate verdicts stand at its end, a review panel round at
  // its close (since 2026-10-17).
  at: string | null
  kind: TimelineEntryKind
  category: TimelineCategory
  station: string | null
  stationEntryKey: string | null
  attemptId: number | null
  actor: string | null
  title: string
  tone: TimelineTone
  data: unknown
  dataTruncated: boolean
}

// Every attempt of the run, not only the last one per visit, with what it was given and what it
// produced. The record slots say which transcripts can be read.
export interface TimelineAttemptView {
  id: number
  station: string
  stationEntryKey: string | null
  attemptNo: number
  mode: string
  state: string
  cliRef: string
  harnessVersion: string
  runtimeProfile: string
  limits: { maxWallClockMs: number; maxTokens?: number }
  workspaceRef: string | null
  branch: string | null
  targetRef: string | null
  mrIid: string | null
  publishedAt: string | null
  createdAt: string
  updatedAt: string
  wallClockMs: number | null
  tokensUsed: number | null
  errorClass: string | null
  gateVerdicts: GateVerdictView[]
  diffSummary: Record<string, unknown> | null
  claimedBy: string | null
  manualSignal: string | null
  manualActor: string | null
  agentSessionId: string | null
  recordSlots: RecordSlotView[]
}

export interface RunTimelineView {
  jobRunId: number
  attempts: TimelineAttemptView[]
  // Oldest first; entries without a time keep their source order after the timed ones of their visit.
  entries: TimelineEntryView[]
  // Audit rows are included for admins only, the activity page's rule.
  auditIncluded: boolean
  // The journal sits at its storage ceiling, or the audit read hit its limit: entries MAY be missing.
  journalTruncated: boolean
  auditTruncated: boolean
  // The sources whose read failed (`attempt-events`, `review-audit`, ...). An empty history must not
  // read as an uneventful one.
  unavailable: string[]
  // Whether the caller may read this run's transcripts and session states: the record read's own
  // access rule (an admin, or a person on the ticket). Offer no download when false: it would 403.
  mayReadRecords: boolean
  // Every review agent's run of the run, oldest first (recorded from 2026-10-20 on). Absent from a
  // backend older than the record. At most the newest 1 000; `reviewCallsTruncated` says older ones
  // were left out.
  reviewCalls?: ReviewCallView[]
  reviewCallsTruncated?: boolean
}

// One review agent's run (design record 2026-10-15, addendum of 2026-10-20): one call of one panel
// lane. Listed with the timeline (`RunTimelineView.reviewCalls`); what it was given and answered is
// read by `GET /workflow/runs/:id/review-calls/:callId` under the transcripts' access rule.
export interface ReviewCallUsageView {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheCreationTokens?: number
  // In US dollars, as the claude CLI reports it; the API and the HTTP family report none.
  costUsd?: number
  // The provider's own time for the call, beside the panel's wall clock (`durationMs`).
  providerMs?: number
  turns?: number
}

export interface ReviewCallFindingView {
  severity: string
  location: string
  issue: string
  suggestion: string
}

export interface ReviewCallView {
  id: number
  // The attempt whose artifact the lane judged (qa's for the merge-readiness review).
  attemptId: number | null
  // `station0`, `station1` or `merge-readiness`.
  caller: string
  // The gate call's audit record and its iteration (1-based); null without a gate call.
  callId: string | null
  iteration: number | null
  lane: string
  // The how-manieth call of the lane in its round; the re-ask and the rerun count on.
  tryNo: number
  reask: boolean
  // `cli` or `anthropic` (the Messages API) on the Anthropic seam, `http` or `http-tools` on the
  // HTTP family.
  transport: string | null
  model: string | null
  instance: string | null
  startedAt: string
  durationMs: number
  // `verdict`, `unparsable`, `no-verdict` or `threw`.
  outcome: string
  status: 'green' | 'red' | null
  findings: ReviewCallFindingView[]
  notes: string | null
  error: string | null
  usage: ReviewCallUsageView | null
  promptBytes: number | null
  hasPrompt: boolean
  hasAnswer: boolean
  hasTranscript: boolean
}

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
