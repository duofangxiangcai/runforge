// Effector helpers. EffectRequest carries no Run context, so the enqueuing side (ENG / EXT.drain)
// merges it into `params.run` ({ ticket, repo, targetBranch?, sourceBranch? }); a `params.hold`
// ({ id, question }) for `onHold` Effects and `params.actionRecord` for `act` Effects (HAC §5.3).
import type { ConfirmResult, EffectRequest, EffectResult, JsonValue } from '../../visit/ph/sdk'
import { isObj } from './plugin'
import type { PortRead } from './plugin'
import type { WriteCtx, WriteOutcomeView } from '../pkd/shared/ports'

export interface RunContext {
  ticket: string
  repo: string
  targetBranch?: string
  sourceBranch?: string
  title?: string
}

export function runContext(req: EffectRequest): RunContext | null {
  const r = isObj(req.params) ? req.params.run : undefined
  if (!isObj(r)) return null
  const ticket = isObj(r.ticket) ? r.ticket.key : r.ticket
  if (typeof ticket !== 'string' || typeof r.repo !== 'string') return null
  const s = (k: string) => (typeof r[k] === 'string' ? (r[k] as string) : undefined)
  return {
    ticket,
    repo: r.repo,
    targetBranch: s('targetBranch'),
    sourceBranch: s('sourceBranch'),
    title: s('title'),
  }
}

export const noRunContext = (): EffectResult => ({
  kind: 'failed',
  reason: 'scope-refused',
  detail: { message: 'params.run (ticket, repo) missing: the Effect cannot name its target' },
})

export function writeCtx(
  req: EffectRequest,
  repositories: string[],
  refPatterns: string[] = [],
): WriteCtx {
  return {
    idempotencyKey: req.idempotencyKey,
    ...(req.expectVersion ? { expect: req.expectVersion } : {}),
    scope: {
      repositories,
      refPatterns,
      ...(req.subject.planId ? { planId: req.subject.planId } : {}),
    },
    correlation: { runId: req.subject.runId ?? undefined, entryKey: req.entryKey },
    deadline: req.deadline,
    signal: req.signal,
  }
}

const HOLD_AT_ONCE = new Set([
  'core/external:credential-rejected',
  'core/external:scope-rejected',
  'core/external:hook-rejected',
])

/** EXT WriteOutcome → Effector result (E1–E5). */
export function fromWrite<T>(
  o: WriteOutcomeView<T>,
  ref: (v: T | undefined) => string,
): EffectResult {
  switch (o.kind) {
    case 'applied':
      return {
        kind: 'done',
        externalRef: ref(o.value),
        ...(o.externalVersion ? { version: o.externalVersion } : {}),
      }
    case 'version-mismatch':
      return { kind: 'expectMismatch', observed: o.current ?? '' }
    case 'refused':
      return {
        kind: 'refused',
        message: o.verbatim ?? 'refused',
        needsRebase: !!o.needsRebase,
        ...(o.reason ? { reason: o.reason } : {}),
      }
    case 'unknown':
      return {
        kind: 'unknown',
        detail: { message: o.evidence?.error ?? o.evidence?.message ?? 'outcome unknown' },
      }
    default: {
      const message = o.evidence?.error ?? o.evidence?.message ?? o.reason ?? 'write failed'
      if (o.reason && HOLD_AT_ONCE.has(o.reason))
        return { kind: 'failed', reason: 'scope-refused', detail: { message, raw: o.reason } }
      return { kind: 'failed', reason: 'transient', detail: { message, raw: o.reason ?? '' } }
    }
  }
}

/** EXT confirm read → ConfirmResult. */
export function fromConfirm(
  r: PortRead<{ applied: boolean; value?: unknown }>,
  ref: string,
): ConfirmResult {
  if (r.kind === 'content')
    return r.value.applied ? { kind: 'applied', externalRef: ref } : { kind: 'notApplied' }
  if (r.kind === 'absent') return { kind: 'notApplied' }
  return { kind: 'unreadable', detail: { message: r.evidence?.message ?? r.reason } }
}

export const actionRecord = (req: EffectRequest): Record<string, JsonValue> | null => {
  const a = isObj(req.params) ? req.params.actionRecord : undefined
  return isObj(a) ? a : null
}
