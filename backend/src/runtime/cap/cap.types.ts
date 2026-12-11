// CAP public contract (CAP.md §2). Callers: VEX (request/status/adopt/release/...), AGT and SAT
// (non-attempt kinds), HAC (DebugTerminalPort), ENG via the outbox row {consumer cap, kind revokeRun}.
import type { GuardrailProfile, LaunchSpec, FileChange, UndoLog } from '../agt/agt.types'

export type { FileChange, UndoLog }

export type WorkspaceKind = 'attempt' | 'docs-run' | 'advisor' | 'probe'
export type Size = 'light' | 'heavy'
export type WorkspaceImpl = 'pod' | 'sessionhost-slot'
export type DbTime = string
export interface Correlation {
  runId?: string
  entryKey?: string
  attemptId?: string
  unit?: string
}

// Computed by code, never by a model (K-064).
export interface Resources {
  cpuRequestMilli: number
  cpuLimitMilli: number
  memRequestMi: number
  memLimitMi: number
  pidsLimit: number
  ephemeralRequestMi: number
  ephemeralLimitMi: number
}

export interface WorkspaceRequest {
  kind: WorkspaceKind
  correlation: Correlation // attemptId required iff kind = 'attempt' (K-299)
  size: Size
  memEnlargeStep?: number // set by VEX only for an OOM re-entry (K-063)
  imageRef: string
  bundleRef: string // harness bundle image (by digest), copied into /harness/bundle
  guardrail: GuardrailProfile
  launch: LaunchSpec
  tokens: { runner: string; model: string } // opaque; /harness/token (runner) and /harness/model-token (CLI)
  cloneRepo?: { projectId: string; ref: string } // read-only clone grant CAP asks EXT for
  durationBudgetSec: number
  deadlineAt?: DbTime // non-attempt kinds: wait limit (K-299)
  // RNR's AttemptSpec (built by VEX), mounted read-only at /harness/attempt.json. Added at
  // implementation: the file contract needs it and only VEX has it.
  attemptSpec?: Record<string, unknown>
  // SessionHost: host this Attempt in a slot instead of its own Pod (AGT checked the Agent has an
  // inner-loop review capability; CAP re-checks `launch` is a hosted shape by this flag only).
  sessionHost?: boolean
}

export type QueueCause =
  | 'capacity'
  | 'per-run-max'
  | 'backfill-lock'
  | 'image-unprobed'
  | 'shed'
  | 'cluster-outage'

export type AdmitResult =
  | { status: 'admitted'; workspaceId: string; name: string }
  | { status: 'queued'; waitingId: string; cause: QueueCause } // K-290: nothing counted
  | { status: 'busy'; cause: 'non-attempt-wait-limit' } // K-299, CP10
  | { status: 'refused'; reason: CapFailureReason } // config at once (CP7, K-099)

export type WorkspaceState =
  | 'waiting'
  | 'admitted'
  | 'creating'
  | 'pending'
  | 'ready'
  | 'terminated'
  | 'releasing'
  | 'destroyed'
  | 'warm-idle'

export type RunnerMarker = { kind: string; [k: string]: unknown }

export type OobEvidence =
  | { kind: 'oom'; container: 'workspace' | 'gate'; memLimitMi: number | null }
  | { kind: 'evicted'; nodeCondition: string }
  | { kind: 'vanished' }
  | { kind: 'never-scheduled'; graceSec: number }
  | { kind: 'image-pull'; cause: 'registry-5xx' | 'missing' | 'auth' | 'stalled' }
  | { kind: 'host-lost'; hostId: string }
  | { kind: 'runner-marker'; marker: RunnerMarker }

export type CapFailureReason =
  | 'core/workspace:provision-transient'
  | 'core/workspace:provision-refused'
  | 'core/workspace:session-host-lost'
  | 'core/workspace:rebuild-beyond-grace'
  | 'core/workspace:clone-grant-unavailable'
  | 'core/workspace:cluster-credential-rejected'
  | 'core/workspace:networkpolicy-missing'
  | 'core/workspace:gate-only-unsupported'
  | 'core/workspace:image-contract-rejected'
  | 'core/workspace:clone-grant-reused'
  | 'core/workspace:oom-resizable'
  | 'core/workspace:oom-at-ceiling'
  | 'core/workspace:oom-mem-unreadable'
  | 'core/workspace:evicted'
  | 'core/workspace:image-pull-transient'
  | 'core/workspace:image-missing'
  | 'core/workspace:image-auth'
  | 'core/workspace:image-refused'
  | 'core/workspace:image-probe-rejected'
  | 'core/workspace:image-probe-transient'
  | 'core/workspace:capacity-impossible'
  | 'core/workspace:cleanup-failed'

export interface WorkspaceStatus {
  workspaceId: string
  name: string
  impl: WorkspaceImpl
  state: WorkspaceState
  oob: OobEvidence[]
  failureReason?: CapFailureReason
  observedAt: DbTime
  killedFor?: 'duration'
}

export interface OomProposal {
  canEnlarge: boolean
  nextStep?: number
  nextMemLimitMi?: number
  reason?: 'at-cap' | 'mem-unreadable'
  note: string
}

export type ReleaseReason =
  | 'collected'
  | 'hold'
  | 'sendback'
  | 'stop'
  | 'kill'
  | 'budget'
  | 'orphan'
  | 'requeue'

export interface CapacityPort {
  request(req: WorkspaceRequest): Promise<AdmitResult>
  status(workspaceId: string): Promise<WorkspaceStatus | 'cluster-unreadable'>
  adopt(attemptId: string): Promise<WorkspaceStatus | 'none'>
  release(workspaceId: string, why: ReleaseReason): Promise<void>
  abandonWaiting(attemptId: string): Promise<void>
  proposeOomResize(attemptId: string, req: WorkspaceRequest): Promise<OomProposal>
  maxAdmissibleSize(kind: WorkspaceKind): Promise<Resources>
  applyChangeSet(workspaceId: string, changes: FileChange[]): Promise<UndoLog>
  recordRunnerMarkers(attemptId: string, markers: RunnerMarker[]): Promise<void>
  // pending -> ready: VEX calls it when the runner's `started` arrives (state machine "runner 已发出
  // started（经 VEX）"; the call is not named in CAP §2, added at implementation).
  markReady(attemptId: string): Promise<void>
}

export interface RevokeReport {
  scopedTokens: number
  cloneGrants: number
  workspacesReleased: number
  lanesAborted: number
}
export interface RunCredentials {
  revokeRun(runId: string, why: 'kill' | 'stop'): Promise<RevokeReport>
}

export type ImageProbeState = 'unprobed' | 'probing' | 'ok' | 'rejected' | 'failed'
export interface ImageProbePort {
  state(imageRef: string): Promise<{ state: ImageProbeState; reason?: CapFailureReason }>
}

export type TerminalTarget = { kind: 'workspace' } | { kind: 'ssh'; host: string; port: number }
export interface TerminalStream {
  stdin: WritableStream<Uint8Array>
  stdout: ReadableStream<Uint8Array>
  closed: Promise<'released' | 'actor' | 'error'>
}
export interface DebugTerminalPort {
  open(
    workspaceId: string,
    target: TerminalTarget,
    actor: { accountId: string },
  ): Promise<TerminalStream>
  closeAllFor(workspaceId: string): Promise<void>
}

export const CAPACITY_PORT = Symbol('CAPACITY_PORT')
export const RUN_CREDENTIALS = Symbol('RUN_CREDENTIALS')
export const IMAGE_PROBE_PORT = Symbol('IMAGE_PROBE_PORT')
export const DEBUG_TERMINAL_PORT = Symbol('DEBUG_TERMINAL_PORT')

// NOTIFY channel: a waiting_set row was admitted; payload = attempt id or waiting id. The caller
// re-calls `request()` with fresh tokens to claim the reserved Workspace (tokens are never stored).
export const CAP_ADMITTED_CHANNEL = 'cap_admitted'
