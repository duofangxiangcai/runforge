// EXT.ports shared contract (design EXT.md §2.1, §2.2). Every port in this directory speaks these
// shapes; callers (PH-hosted Sources/Effectors, CAP, MGW, HAC, CIO, SAT, EXT.drain) never see a raw
// HTTP status or a thrown transport error.
import type { DbTime } from '../../../engine/shell/clock'

export type { DbTime }

export type Subject =
  | 'gitlab-read'
  | 'gitlab-write'
  | 'gitlab-git'
  | 'ticket:erpnext'
  | 'ticket:jira'
  // The in-process ticket source (relay `internal`); it never leaves the backend but goes through
  // the same wrapper so one code path classifies every ticket call.
  | 'ticket:internal'
  | 'deploy'
  | 'wiki'
  | 'cluster'
  | 'registry'
  | 'notify'
  | `provider:${string}`

// A scheme-qualified principal (`user:alice`, `role:Admin`, `email:a@b`), core/identity/principal.ts.
export type Principal = string

export interface CorrelationIds {
  runId?: string
  entryKey?: string
  visitId?: string
  attemptId?: string
  podName?: string
  outboxId?: string
  effectExecutionId?: string
  usageLogId?: string
  planId?: string
}

export interface CallContext {
  correlation: CorrelationIds
  deadline?: DbTime
  cacheBucket?: number
  fresh?: boolean
  signal?: AbortSignal
}

export type ExtFailureReason =
  | 'core/external:transient'
  | 'core/external:timeout'
  | 'core/external:rate-limited'
  | 'core/external:outage'
  | 'core/external:retry-budget-spent'
  | 'core/external:credential-rejected'
  | 'core/external:scope-rejected'
  | 'core/external:hook-rejected'
  | 'core/external:malformed'
  | 'core/external:cut'
  | 'core/external:not-found'
  | 'core/external:compensation-unavailable'
  | 'core/external:field-rejected'
  | 'core/external:credential-in-bundle'
  | 'core/external:profile-unknown'
  | 'core/plugin-host:port-unconfigured'

// Persistence and class of each reason (EXT §6.1), for PH's catalogue and the drain's outcome table.
export const EXT_REASON_CLASS: Record<
  ExtFailureReason,
  { durability: 'transient' | 'permanent'; failureClass: 'infra' | 'config' }
> = {
  'core/external:transient': { durability: 'transient', failureClass: 'infra' },
  'core/external:timeout': { durability: 'transient', failureClass: 'infra' },
  'core/external:rate-limited': { durability: 'transient', failureClass: 'infra' },
  'core/external:outage': { durability: 'transient', failureClass: 'infra' },
  'core/external:retry-budget-spent': { durability: 'transient', failureClass: 'infra' },
  'core/external:credential-rejected': { durability: 'permanent', failureClass: 'config' },
  'core/external:scope-rejected': { durability: 'permanent', failureClass: 'config' },
  'core/external:hook-rejected': { durability: 'permanent', failureClass: 'config' },
  'core/external:malformed': { durability: 'permanent', failureClass: 'config' },
  'core/external:cut': { durability: 'permanent', failureClass: 'config' },
  'core/external:not-found': { durability: 'permanent', failureClass: 'config' },
  'core/external:compensation-unavailable': { durability: 'permanent', failureClass: 'config' },
  'core/external:field-rejected': { durability: 'permanent', failureClass: 'config' },
  'core/external:credential-in-bundle': { durability: 'permanent', failureClass: 'config' },
  'core/external:profile-unknown': { durability: 'permanent', failureClass: 'config' },
  'core/plugin-host:port-unconfigured': { durability: 'permanent', failureClass: 'config' },
}

// Credential / scope / hook refusals: the drain checks these first and always holds at once (K-226).
export const HOLD_AT_ONCE_REASONS: ReadonlySet<ExtFailureReason> = new Set([
  'core/external:credential-rejected',
  'core/external:scope-rejected',
  'core/external:hook-rejected',
])

export interface FailureEvidence {
  subject: Subject
  op: string
  httpStatus?: number
  error: string
  credentialId?: string
  source?: string
  tries: number
  outageWindowId?: string
  at: DbTime
  repo?: string
  ref?: string
  [extra: string]: unknown
}

export type PortRead<T> =
  | { kind: 'content'; value: T; observedAt: DbTime; fromCache: boolean }
  | { kind: 'absent'; why: 'not-found' | 'deleted' | 'not-yet' }
  | { kind: 'failed'; reason: ExtFailureReason; evidence: FailureEvidence }

export type WriteOutcome<T> =
  | { kind: 'applied'; value: T; externalVersion?: string; confirmedByReadBack: boolean }
  | { kind: 'version-mismatch'; current: string }
  | { kind: 'refused'; verbatim: string; needsRebase: boolean; reason?: string }
  | { kind: 'failed'; reason: ExtFailureReason; evidence: FailureEvidence }
  | { kind: 'unknown'; evidence: FailureEvidence }

export interface WriteScope {
  repositories: string[]
  refPatterns: string[]
  planId?: string
}

export interface WriteContext {
  idempotencyKey: string
  expect?: string
  scope: WriteScope
  correlation: CorrelationIds
  deadline?: DbTime
  signal?: AbortSignal
}

// ---- wrapper ----

export interface TransportRetryPolicy {
  maxRetries: number
  on429: { max: number; honourRetryAfterMaxS: number }
  backoff: { firstMs: number; factor: 2; jitter: boolean }
}

// What one try of an external call answered. `ok: true` carries any answer the port understands
// itself (including business refusals such as a 409 it maps to version-mismatch); `ok: false` is a
// status the wrapper classifies (401/403, 404, 429, 5xx, other 4xx).
export type RawResponse<T> =
  | { ok: true; value: T }
  | { ok: false; status: number; error: string; retryAfterS?: number }

export interface CallSpec<T> {
  subject: Subject
  op: string
  kind: 'read' | 'write' | 'probe'
  timeoutMs: number
  retry: TransportRetryPolicy
  cacheable: boolean
  cacheKey?: string
  exec(signal: AbortSignal): Promise<RawResponse<T>>
}

export type WrapperResult<T> =
  | { ok: true; value: T; fromCache: boolean; observedAt?: DbTime }
  | { ok: false; reason: ExtFailureReason; evidence: FailureEvidence; maybeApplied: boolean }

export type BreakerState = {
  state: 'closed' | 'open' | 'halfOpen'
  since: DbTime
  outageWindowId?: string
}

export interface OutboundWrapper {
  call<T>(spec: CallSpec<T>, ctx: CallContext): Promise<WrapperResult<T>>
  breakerState(subject: Subject): BreakerState
}

// Thrown by a port's `exec` to classify a failure that is not an HTTP status: never retried, never
// fed to the breaker (the system answered; the answer is unusable).
export class ExtPortError extends Error {
  constructor(
    readonly reason: ExtFailureReason,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'ExtPortError'
  }
}

// ---- HLT (the part of HealthApi EXT.ports calls, HLT.md §2) ----

export interface ExtHealthSink {
  raise(subject: string, cause: string, evidence: Record<string, unknown>): Promise<unknown>
  recover(subject: string, cause: string): Promise<unknown>
  openOutage(subject: string, at?: DbTime): Promise<{ windowId: string }>
  closeOutage(subject: string, at?: DbTime): Promise<void>
}

export const OUTBOUND_WRAPPER = Symbol('OUTBOUND_WRAPPER')
