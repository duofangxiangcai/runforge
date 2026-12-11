// MGW public contract (components/MGW.md §2). Everything another component imports from MGW is here.

export type Purpose = string

export type RefusalKind =
  | 'purpose-not-admitted'
  | 'spend-ceiling'
  | 'transient-exhausted'
  | 'stream-exhausted'
  | 'stream-cut-after-output'
  | 'balance-402'
  | 'content-filter-403'
  | 'model-refusal'
  | 'guardrail-rewrite'
  | 'cost-budget'
  | 'token-budget'
  | 'token-invalid'
  | 'token-scope'
  | 'tripwire'
  | 'same-model'
  | 'local-only'
  | 'resend-refused'
  | 'queue-deadline'
  | 'route-busy'
  | 'revoked'

// Refusals that are deterministic: never retried, never re-sent with the same request hash (inv 9).
export const DETERMINISTIC: ReadonlySet<RefusalKind> = new Set<RefusalKind>([
  'purpose-not-admitted',
  'spend-ceiling',
  'balance-402',
  'content-filter-403',
  'model-refusal',
  'guardrail-rewrite',
  'cost-budget',
  'token-budget',
  'token-invalid',
  'token-scope',
  'tripwire',
  'same-model',
  'local-only',
  'resend-refused',
])

export interface Attribution {
  purpose: Purpose
  ticketId?: string
  runId?: string
  entryKey?: string
  attemptId?: string
  unit?: string
  lane?: string
  roundKey?: string
  agentId: string
  agentVersion: string
}

export interface TokenUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export interface ModelMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
  cache?: boolean
  untrusted?: boolean
}

export interface ModelRequest {
  purpose: Purpose
  /** Requested model; omitted only when the purpose has exactly one route (no default model, K-125). */
  model?: string
  messages: ModelMessage[]
  maxOutputTokens: number
  tools?: unknown[]
  deadlineAt?: string
  reviewOf?: { attemptId: string }
  cacheKey?: string
}

export type ModelResult =
  | {
      ok: true
      text: string
      toolCalls?: unknown[]
      usage: TokenUsage
      usageLogId: string
      cached: boolean
    }
  | {
      ok: false
      refusal: RefusalKind
      deterministic: boolean
      usageLogId: string
      evidence: string
    }

export interface CallCtx {
  attribution: Omit<Attribution, 'purpose'>
  signal?: AbortSignal
}

export interface AttemptGrantRequest {
  attemptId: string
  runId: string
  ticketId: string
  entryKey: string
  unit: string
  agentId: string
  agentVersion: string
  purposes: Purpose[]
  model: string
  innerReviewerModel?: string
  tokenBudget: number
  durationBudgetSec: number
  subscriptionLogin: boolean
}

export type AttemptGrant =
  | {
      ok: true
      runnerToken: string
      modelToken: string
      aliases: Record<string, string>
      exp: string
    }
  | {
      ok: false
      refusal:
        | 'purpose-not-admitted'
        | 'spend-ceiling'
        | 'cost-budget'
        | 'same-model'
        | 'local-only'
        | 'route-busy'
      evidence: string
    }

export type TokenScope = 'heartbeat' | 'upload' | 'result' | 'model'

export type VerifiedToken =
  | {
      ok: true
      attemptId: string
      runId: string
      attribution: Attribution
      kind: 'runner' | 'model'
    }
  | { ok: false; refusal: 'token-invalid' | 'token-scope' | 'revoked' }

export interface PurposeListing {
  name: Purpose
  tools: boolean
  countsToBudget: boolean
  localOnly: boolean
}

export interface ModelGateway {
  call(ctx: CallCtx, req: ModelRequest): Promise<ModelResult>
  stream(ctx: CallCtx, req: ModelRequest, onDelta: (d: string) => void): Promise<ModelResult>
  grantAttemptToken(a: AttemptGrantRequest): Promise<AttemptGrant>
  revokeAttempt(attemptId: string, why: 'attempt-end' | 'sendback' | 'budget'): Promise<void>
  revokeRun(runId: string): Promise<{ tokens: number; aborted: number }>
  reserveLanes(r: {
    roundKey: string
    runId: string
    purpose: Purpose
    min: number
    max: number
    deadlineAt: string
  }): Promise<{ granted: number; leaseId: string } | { granted: 0; queued: true; position: number }>
  releaseLanes(leaseId: string): void
  listPurposes(): Promise<PurposeListing[]>
  routeIndependent(authorModel: string, reviewerModel: string, purpose: Purpose): Promise<boolean>
  verifyScopedToken(bearer: string, scope: TokenScope): Promise<VerifiedToken>
  reversePseudonym(req: {
    ticketId: string
    pseudonym: string
    actor: string
    reason: string
  }): Promise<string>
}

/** Nest token: the in-backend gateway (JDG, HAC, SAT, VEX, CAP). */
export const MODEL_GATEWAY_V2 = Symbol('MGW_MODEL_GATEWAY')

/**
 * Nest token: the Attempt token store MGW wraps (D-13.1; shape `MgwTokens` in gateway.service.ts).
 * Bound by RnrServerModule to RNR's AttemptTokens, so MGW never imports RNR (FF-10: no MGW <-> RNR cycle).
 */
export const MGW_TOKEN_STORE = Symbol('MGW_TOKEN_STORE')

/**
 * PH port `usage.read` (visit/ph core-plugins: core/source/purpose-admission). Shape is EXT PortRead.
 * The composer of PH_PORTS binds `{ 'usage.read': <this> }`.
 */
export const MGW_USAGE_READ = Symbol('MGW_USAGE_READ')
export type UsagePortRead =
  | {
      kind: 'content'
      value: { purpose: string; admitted: boolean; cause: string | null; since: string }
      observedAt: string
      fromCache: false
    }
  | { kind: 'absent'; why: 'not-found' }
  | { kind: 'failed'; reason: 'core/external:transient'; evidence: { message: string } }
export interface UsageReadPort {
  purposeAdmission(purpose: string): Promise<UsagePortRead>
}

/** Thrown by the AGT ModelRoutePort adapter (AGT expects a throw on failure). */
export class MgwRefusalError extends Error {
  constructor(
    readonly refusal: RefusalKind,
    readonly deterministic: boolean,
    readonly usageLogId: string,
    evidence: string,
  ) {
    super(`model gateway refused (${refusal}): ${evidence}`)
    this.name = 'MgwRefusalError'
  }
}
