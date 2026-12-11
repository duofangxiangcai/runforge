// classify() — VEX.md §9.6, D-04, K-024, K-026. Pure. FF-14: this module imports types only and never
// sees log or error text; its input is exactly the four K-024 inputs plus the catalogue lookup.
import type { CounterEvent } from '../../engine/la/la.types'
import type {
  AwaitedFact,
  FailureClassName,
  OutageSubjectKind,
  Persistence,
  ReasonRef,
} from '../ph/sdk'
import type { Classification, ClassifyInput, OutOfBandMarker, RefusalClass } from './vex.types'

/** The catalogue row classify needs (PH CatalogReason). */
export interface ReasonRow {
  persistence: Persistence
  failureClass: FailureClassName
  counter: CounterEvent | null
  awaits?: AwaitedFact
  outageSubjects?: OutageSubjectKind[]
}
export type ReasonLookup = (r: ReasonRef) => ReasonRow | null

const UNDECLARED: ReasonRef = { element: 'core/plugin-host', name: 'undeclared' }
const CLASS_RANK: Record<FailureClassName, number> = {
  config: 3,
  'infra-resumable': 2,
  infra: 1,
  agent: 0,
}
const gw = (g: RefusalClass): ReasonRef => ({ element: 'core/gateway', name: g })
const OOM_CONFIG = new Set(['oom-at-ceiling', 'oom-mem-unreadable'])

/** Subject kind of an OutageWindow subject ('provider:<route>' → 'provider'). */
export const subjectKind = (s: string): string => s.split(':')[0]

export function classify(i: ClassifyInput, lookup: ReasonLookup): Classification {
  const r = lookup(i.reason)
  if (!r)
    return {
      failureClass: 'config',
      reason: UNDECLARED,
      counter: null,
      visibleToNext: false,
      basis: 'undeclared',
    } // K-002

  // A deterministic gateway refusal comes first (K-126): its zero-traffic consequence must not turn it into a rerun.
  const refusals = i.gatewayRefusals
    .map((g) => ({ g, row: lookup(gw(g)) }))
    .filter((x): x is { g: RefusalClass; row: ReasonRow } => x.row !== null)
    .sort((a, b) => CLASS_RANK[b.row.failureClass] - CLASS_RANK[a.row.failureClass])
  const g = refusals[0] ?? null
  if (g && g.row.persistence === 'permanent') {
    return {
      failureClass: g.row.failureClass,
      reason: gw(g.g),
      counter: null,
      visibleToNext: false,
      basis: 'gateway-refusal',
      ...(g.row.awaits ? { awaits: g.row.awaits } : {}),
    }
  }

  // fix-5 NEW-13: a permanent config reason is a recorded deterministic answer; only rows that declare
  // outageSubjects can be converted by an OutageWindow, and only on those subject kinds.
  const deterministic = r.persistence === 'permanent' && r.failureClass === 'config'
  const scope: readonly string[] | 'all' = r.outageSubjects ?? (deterministic ? [] : 'all')
  const hit = i.outageOverlap.some((s) => scope === 'all' || scope.includes(subjectKind(s)))
  if (hit)
    return {
      failureClass: 'infra',
      reason: i.reason,
      counter: 'infra-retry',
      visibleToNext: false,
      basis: 'outage',
    } // K-008

  const oomConfigRow = i.reason.element === 'core/workspace' && OOM_CONFIG.has(i.reason.name)
  const skipOob = deterministic && r.outageSubjects === undefined && !oomConfigRow
  if (!skipOob && i.outOfBand.length > 0) {
    const m = strongestMarker(i.outOfBand)
    if (m === 'oom' && r.failureClass === 'config') {
      return {
        failureClass: 'config',
        reason: i.reason,
        counter: null,
        visibleToNext: false,
        basis: 'out-of-band',
      } // W6
    }
    if (m === 'evicted') {
      return {
        failureClass: 'infra',
        reason: i.reason,
        counter: 'pressure-requeue',
        visibleToNext: false,
        basis: 'out-of-band',
      } // W7
    }
    return {
      failureClass: 'infra',
      reason: i.reason,
      counter: 'infra-retry',
      visibleToNext: false,
      basis: 'out-of-band',
    } // W9, K-070
  }

  if (g) {
    return {
      failureClass: 'infra',
      reason: gw(g.g),
      counter: g.row.counter,
      visibleToNext: false,
      basis: 'gateway-refusal',
    } // K-021
  }
  return {
    failureClass: r.failureClass,
    reason: i.reason,
    counter: r.counter,
    visibleToNext: r.failureClass === 'agent', // K-030
    basis: 'declared',
    ...(r.awaits ? { awaits: r.awaits } : {}),
  }
}

function strongestMarker(ms: readonly OutOfBandMarker[]): OutOfBandMarker {
  if (ms.includes('oom')) return 'oom'
  if (ms.includes('evicted')) return 'evicted'
  return ms[0]
}

/** K-004 defaults; a station overrides disposition and Counter per class (failureClasses). */
export const DEFAULT_DISPOSITION: Record<FailureClassName, 'retry' | 'holdAtOnce'> = {
  agent: 'retry',
  infra: 'retry',
  'infra-resumable': 'holdAtOnce',
  config: 'holdAtOnce',
}
