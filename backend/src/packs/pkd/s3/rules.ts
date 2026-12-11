// S3 `qa` Rules (PKD §6.4) and the CI-cause Deriver (§6.8). Rules are total over every FactValue
// state: anything but content answers false (PI-4).
import type {
  DeriverManifest,
  DeriverPlugin,
  FactBag,
  RuleManifest,
  RulePlugin,
  SignalOut,
} from '../../../visit/ph/sdk'
import { contentOf, manifestOf } from '../../lib/plugin'
import { touches } from './lib/facts'
import type { CiCauseRecord } from './lib/ports'
import { CONCLUSIVE } from './sources'

const m = (id: string) => manifestOf<RuleManifest>(id)
const CI = 'pkd.ci-cause@1'

// K-166, K-167: what `ci-not-conclusive` awaits — the head's cause is green or code.
export const CI_CONCLUSIVE: RulePlugin = {
  manifest: m('pkd/rule/ci-conclusive'),
  test(facts) {
    const r = contentOf<CiCauseRecord>(facts, CI)
    return !!r && CONCLUSIVE.has(r.cause)
  },
}

// F-182: the exploration phase runs only when the change touches a user-facing path.
export const UI_TOUCHED: RulePlugin = {
  manifest: m('pkd/rule/ui-touched'),
  test: (facts) => touches(facts, 'ui'),
}

// F-182: the security phase runs only when the change touches a sensitive path.
export const SENSITIVE_PATHS_TOUCHED: RulePlugin = {
  manifest: m('pkd/rule/sensitive-paths-touched'),
  test: (facts) => touches(facts, 'sensitive'),
}

type PlanFact = { isLead?: boolean; isMember?: boolean }
// K-350: the contract-copy check only for a Plan member (the lead holds no copy).
export const IS_PLAN_MEMBER: RulePlugin = {
  manifest: m('pkd/rule/is-plan-member'),
  test(facts) {
    const p = contentOf<PlanFact>(facts, 'core.plan@1')
    return !!p && p.isMember === true && p.isLead !== true
  },
}

/** K-360, K-166, K-168, F-133: the signals one CiCause yields; one per name, keyed by pipeline and sha. */
export function ciSignals(r: CiCauseRecord): SignalOut[] {
  const names: string[] = []
  if (r.cause === 'code') names.push('ci-code-red')
  if (r.cause === 'infra' || r.cause === 'target-red' || r.cause === 'unclear')
    names.push('ci-attention')
  names.push('ci-attributed')
  return names.map((signal) => ({ signal, eventKey: `${signal}:${r.pipelineId}:${r.sha}` }))
}

export const CI_CAUSE_DERIVER: DeriverPlugin = {
  manifest: manifestOf<DeriverManifest>('pkd/deriver/ci-cause'),
  derive({ facts, run }) {
    const r = contentOf<CiCauseRecord>(facts as FactBag, CI)
    if (!r) return { kind: 'none' }
    const signals = ciSignals(r).filter((s) => s.eventKey !== run.lastEventKey)
    return signals.length === 0 ? { kind: 'none' } : { kind: 'signals', signals }
  },
}

export const S3_RULES: RulePlugin[] = [
  CI_CONCLUSIVE,
  UI_TOUCHED,
  SENSITIVE_PATHS_TOUCHED,
  IS_PLAN_MEMBER,
]
