import {
  canonicalJson,
  type AwaitedFact,
  type FactBag,
  type PluginHost,
  type PluginId,
} from '../../visit/ph'
import type { RuleExpr } from '../wfr/workflow-source'
import type { EffectOutcomeKind, EffectOutcomeMove } from './swp.types'
import { sha256Hex } from '../../core/util/sha256'

// SWP's pure parts (SWP §2): Attempt rows → dispatch/none/completed (K-276), Effect outcome rows →
// effectOutcome moves (fix-1), the one awaited-fact evaluator (fix-1, fix-2 I-5), and the
// deterministic eventKeys every derived Signal carries (SI-2).

export interface AttemptRowView {
  attempt_id: string
  entry_key: string
  unit: string | null
  state: string
}

export function attemptSignal(
  rows: readonly AttemptRowView[],
  visit: { entryKey: string; dispatches: boolean; dispatchGen: number; dispatchedGen: number },
): { kind: 'dispatch'; eventKey: string } | { kind: 'none' } | { kind: 'completed' } {
  const mine = rows.filter((r) => r.entry_key === visit.entryKey)
  if (
    mine.some((r) => ['queued', 'provisioning', 'running', 'collected', 'gating'].includes(r.state))
  )
    return { kind: 'none' }
  // An undispatched generation is dispatched even when the Visit already has (ended) Attempt rows: a resume
  // deferred by dispatchHold / disk / shed / outage / throttle is retried here, never lost.
  if (visit.dispatches && visit.dispatchGen !== visit.dispatchedGen) {
    return { kind: 'dispatch', eventKey: `dispatch:${visit.entryKey}:${visit.dispatchGen}` }
  }
  if (mine.length === 0) return { kind: 'none' }
  // failed | abandoned rows are VEX's to consume inside the station; nothing here.
  return mine.every((r) => r.state === 'passed') ? { kind: 'completed' } : { kind: 'none' }
}

// effect_outcome_v row (EXT §2.5).
export interface EffectOutcomeView {
  id: string | number
  outbox_id: string | number
  run_id: string
  outcome: EffectOutcomeKind
  failure_reason: string | null
  needs_rebase: boolean
  last_error: string | null
  evidence: Record<string, unknown> | null
  try: number
}

export function effectOutcomes(
  rows: readonly EffectOutcomeView[],
  runId?: string,
): EffectOutcomeMove[] {
  return [...rows]
    .sort((a, b) => Number(a.id) - Number(b.id))
    .map((r) => ({
      kind: 'effectOutcome' as const,
      // Plan-scoped rows reach every member: the member Run is the caller's, not the inserting Run.
      runId: runId ?? r.run_id,
      eventKey: `outcome:${r.id}`,
      outboxId: Number(r.outbox_id),
      outcomeId: Number(r.id),
      outcome: r.outcome,
      ...(r.failure_reason ? { failureReason: r.failure_reason } : {}),
      needsRebase: r.needs_rebase,
      ...(r.last_error ? { lastError: r.last_error } : {}),
      ...(r.evidence ? { evidence: r.evidence } : {}),
      try: r.try,
    }))
}

// A RuleExpr (plugin ref / all / any / not) evaluated through PH. A failed fact or a rule error is
// "not observed" — never true on a read we could not make (SI-4).
export function evalRuleExpr(ph: Pick<PluginHost, 'evalRule'>, r: RuleExpr, bag: FactBag): boolean {
  return tri(ph, r, bag) === true
}

// Three-valued so `not` over an unreadable fact stays unknown instead of turning true.
function tri(ph: Pick<PluginHost, 'evalRule'>, r: RuleExpr, bag: FactBag): boolean | null {
  if ('all' in r) {
    const v = r.all.map((x) => tri(ph, x, bag))
    return v.includes(false) ? false : v.includes(null) ? null : true
  }
  if ('any' in r) {
    const v = r.any.map((x) => tri(ph, x, bag))
    return v.includes(true) ? true : v.includes(null) ? null : false
  }
  if ('not' in r) {
    const v = tri(ph, r.not, bag)
    return v === null ? null : !v
  }
  const out = ph.evalRule(r.plugin as PluginId, bag, (r.params ?? {}) as never)
  return out.kind === 'value' ? out.value : null
}

// observed(a, bag) = bag has a.fact as content && PH.evalRule(a.rule, bag).
export function observed(ph: Pick<PluginHost, 'evalRule'>, a: AwaitedFact, bag: FactBag): boolean {
  if (bag.get(a.fact).state !== 'content') return false
  const out = ph.evalRule(a.rule, bag, {} as never)
  return out.kind === 'value' && out.value
}

// SI-2: hash(signal, source, objectId, objectVersion) for facts that are not Deriver Signals.
export function factEventKey(signal: string, ...parts: unknown[]): string {
  return `${signal}:${sha256Hex(canonicalJson(parts)).slice(0, 32)}`
}
