import type { DbTime } from '../../../engine/shell'
import { policyOf } from './subject-policy'
import { mask } from './mask'
import type {
  CallContext,
  CallSpec,
  ExtFailureReason,
  FailureEvidence,
  OutboundWrapper,
  PortRead,
  RawResponse,
  Subject,
  WrapperResult,
  WriteContext,
  WriteOutcome,
} from './types'
import { globMatch, globToRegExp } from '../../../core/util/glob'

// Helpers every domain port shares: build a CallSpec from the subject table, map WrapperResult to
// PortRead / WriteOutcome, the local scope check (E5), and the idempotency marker (EXT §4.5).

// The value type of an exec's answer, distributed over its union (several `ok: true` shapes).
export type ValueOf<R> = R extends { ok: true; value: infer V } ? V : never

export function spec<R extends RawResponse<unknown>>(
  subject: Subject,
  op: string,
  kind: 'read' | 'write' | 'probe',
  exec: (signal: AbortSignal) => Promise<R>,
  cacheKey?: string,
): CallSpec<ValueOf<R>> {
  const p = policyOf(subject)
  return {
    subject,
    op,
    kind,
    timeoutMs: p.timeoutMs,
    retry: p.retry,
    cacheable: kind === 'read' && cacheKey !== undefined,
    ...(cacheKey !== undefined ? { cacheKey } : {}),
    exec: exec as (signal: AbortSignal) => Promise<RawResponse<ValueOf<R>>>,
  }
}

export function nowIso(): DbTime {
  return new Date().toISOString() as DbTime
}

// A read through the wrapper. `absentOn404` declares where the port contract allows `absent`.
export async function read<V>(
  wrapper: OutboundWrapper,
  s: CallSpec<V>,
  ctx: CallContext,
  why: 'not-found' | 'deleted' | 'not-yet' = 'not-found',
): Promise<PortRead<Exclude<V, typeof ABSENT>>> {
  const r = await wrapper.call(s, ctx)
  if (!r.ok) return { kind: 'failed', reason: r.reason, evidence: r.evidence }
  if (r.value === ABSENT) return { kind: 'absent', why }
  return {
    kind: 'content',
    value: r.value as Exclude<V, typeof ABSENT>,
    observedAt: r.observedAt ?? nowIso(),
    fromCache: r.fromCache,
  }
}

// Marker value an exec returns for "the thing is not there" (404 the port contract declares).
export const ABSENT: unique symbol = Symbol('absent')
export const ABSENT_RESPONSE: { ok: true; value: typeof ABSENT } = { ok: true, value: ABSENT }

// WrapperResult of a write → WriteOutcome, for writes whose success value needs no mapping.
export function writeOutcome<V>(
  r: WrapperResult<V>,
): V | Extract<WriteOutcome<never>, { kind: 'failed' | 'unknown' }> {
  if (r.ok) return r.value
  if (r.maybeApplied) return { kind: 'unknown', evidence: r.evidence }
  return { kind: 'failed', reason: r.reason, evidence: r.evidence }
}

export function failedRead<T>(
  subject: Subject,
  op: string,
  reason: ExtFailureReason,
  error: string,
  extra: Partial<FailureEvidence> = {},
): PortRead<T> {
  return {
    kind: 'failed',
    reason,
    evidence: { subject, op, error: mask(error), tries: 0, at: nowIso(), ...extra },
  }
}

export function failedWrite<T>(
  subject: Subject,
  op: string,
  reason: ExtFailureReason,
  error: string,
  extra: Partial<FailureEvidence> = {},
): WriteOutcome<T> {
  return {
    kind: 'failed',
    reason,
    evidence: { subject, op, error: mask(error), tries: 0, at: nowIso(), ...extra },
  }
}

// E5: checked locally before any network call. `ref` undefined = the op writes no ref.
export function scopeRefusal<T>(
  subject: Subject,
  op: string,
  w: WriteContext,
  repo: string,
  ref?: string,
): WriteOutcome<T> | null {
  const repoOk = w.scope.repositories.includes(repo)
  const refOk = ref === undefined || w.scope.refPatterns.some((p) => globMatch(p, ref))
  if (repoOk && refOk) return null
  return failedWrite(
    subject,
    op,
    'core/external:scope-rejected',
    !repoOk
      ? `repository ${repo} is not in the Run/Plan repository set`
      : `ref ${ref} matches no allowed ref pattern`,
    { repo, ...(ref !== undefined ? { ref } : {}) },
  )
}

export function marker(idempotencyKey: string): string {
  return `wb-effect:${idempotencyKey.slice(0, 20)}`
}

// For text that is flattened on read (ERPNext comments go through htmlToText, Jira through ADF): a
// visible line, so confirm-by-marker still finds it.
export function visibleMarker(idempotencyKey: string): string {
  return `[${marker(idempotencyKey)}]`
}

export function hiddenMarker(idempotencyKey: string): string {
  return `<!-- ${marker(idempotencyKey)} -->`
}

// Credential-scan path match (EXT credentialShapes / allow paths): the shared glob, and a pattern
// without '/' also matches the basename (gitignore-like), so `*.pem` matches `a/b/key.pem`.
// Ref scopes use plain `globMatch` (same semantics as VEX Unit paths).
export function pathOrBasenameMatch(pattern: string, path: string): boolean {
  const rx = globToRegExp(pattern)
  if (rx.test(path)) return true
  return !pattern.includes('/') && rx.test(path.slice(path.lastIndexOf('/') + 1))
}

// The status of an error thrown by an existing client (GitLabHttpError, FrappeStatusError,
// JiraHttpError, Nest HttpException), or undefined for a transport error.
export function statusOf(err: unknown): number | undefined {
  const e = err as { status?: unknown; statusCode?: unknown; getStatus?: () => number } | null
  if (!e || typeof e !== 'object') return undefined
  if (typeof e.getStatus === 'function') return e.getStatus()
  if (typeof e.status === 'number') return e.status
  if (typeof e.statusCode === 'number') return e.statusCode
  return undefined
}
