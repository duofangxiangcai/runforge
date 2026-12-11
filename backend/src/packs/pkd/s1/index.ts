// S1 `plan` plugins (PKD §5.3, §6): Sources impact-grading / open-facts / repo-set, Compiler
// plan-bundle, Check plan-bundle (the old station-1 pre-panel: plan + contract + shared + fidelity
// in one Verdict), Rules for the escalation-only gate and the Plan lead, Effector create-plan.
import type {
  AnyPlugin,
  CheckManifest,
  CheckPlugin,
  CompilerManifest,
  CompilerPlugin,
  EffectorManifest,
  EffectorPlugin,
  JsonValue,
  RuleManifest,
  RulePlugin,
  SourceManifest,
  SourcePlugin,
} from '../../../visit/ph/sdk'
import {
  manifestOf,
  contentOf,
  artifactBody,
  verdict,
  sentences,
  isObj,
  sized,
} from '../../lib/plugin'
import type { LedgerReadPort, LedgerWritePort } from '../shared/ports'
import { entryJson, readLedgerEntries } from '../shared/sources'
import { mergeVerdicts, type PrePanelVerdict } from '../shared/prepanel/result'
import { workspaceFiles, SPEC_BUNDLE, type SpecBundle } from '../s0/compiler'
import { parsePlan } from './lib/compile/parse'
import type { PlanArtifact } from './lib/compile/plan-artifact'
import { checkPlan, checkArtifactFiles, type PlanCheckVerdict } from './lib/prepanel/checks'
import { runStation1SharedChecks } from './lib/prepanel/shared-phase'
import { contractFidelityFacts } from './lib/prepanel/fidelity'
import { contractFrom } from './lib/contract/parse'
import type { ContractArtifact, WorkOrderGroup } from './lib/contract/contract-artifact'
import {
  checkContract,
  type AcceptanceScenarios,
  type AcceptedSpecs,
  type ContractCheckVerdict,
} from './lib/contract/checks'

export const PLAN_BUNDLE = 'pkd.plan-bundle@1'
export const CONTRACT = 'pkd.contract@1'
export const UNIT_LIST = 'pkd.unit-list@1'

export interface PlanBundle {
  plan: PlanArtifact
  contract: ContractArtifact
  variants: PlanArtifact['options']
  files: Array<{ path: string; content: string }>
}
export interface Unit {
  key: string
  dependsOn: string[]
  contractSlice: {
    fulfills: ContractArtifact['modules'][number]['fulfills']
    exposes: string[]
    verifiedBy: string[]
  }
  paths: string[]
}
export interface UnitList {
  units: Unit[]
  groups: WorkOrderGroup[]
}

// ---------------- Sources
const ledgerSource = (id: string, ledger: string): SourcePlugin => ({
  manifest: manifestOf<SourceManifest>(id),
  async read(req, ports) {
    const r = await readLedgerEntries(ports['ledger.read'] as LedgerReadPort, ledger, req)
    if (!r.ok) return r.result
    return sized({ ledger, entries: r.entries.map(entryJson) }, this.manifest.maxBytes)
  },
})

export const IMPACT_GRADING = ledgerSource('pkd/source/impact-grading', 'impact-grading') // F-157, K-352
export const OPEN_FACTS = ledgerSource('pkd/source/open-facts', 'open-facts') // K-325

// K-325, F-178: the decided repository set; absent = single repository.
export const REPO_SET_SOURCE: SourcePlugin = {
  manifest: manifestOf<SourceManifest>('pkd/source/repo-set'),
  async read(req, ports) {
    const r = await readLedgerEntries(ports['ledger.read'] as LedgerReadPort, 'repo-set', req)
    if (!r.ok) return r.result
    const latest = r.entries.at(-1)
    const repos = (latest?.payload as { repos?: string[] } | null)?.repos
    if (!latest || !Array.isArray(repos))
      return { kind: 'absent', why: 'no repository set decided' }
    return sized({ home: req.run.repo, repos }, this.manifest.maxBytes)
  },
}

// ---------------- Compiler
const splitPaths = (cell: string | undefined): string[] =>
  (cell ?? '')
    .split(/[,\s]+/)
    .map((p) => p.replace(/^`|`$/g, '').trim())
    .filter((p) => p.length > 0 && p !== '-' && p !== '—')

/** The Unit list the contract's module table cuts (K-325); `paths` from its Paths column (fix-2 P2). */
export function unitListOf(contract: ContractArtifact): UnitList {
  return {
    units: contract.modules.map((mod) => {
      const pathsCell = Object.entries(mod.extra).find(([k]) =>
        /^(paths|writes|write scope)$/i.test(k.trim()),
      )?.[1]
      return {
        key: mod.name,
        dependsOn: mod.dependsOn,
        contractSlice: { fulfills: mod.fulfills, exposes: mod.exposes, verifiedBy: mod.verifiedBy },
        paths: splitPaths(pathsCell),
      }
    }),
    groups: contract.workOrders ?? [],
  }
}

export const PLAN_BUNDLE_COMPILER: CompilerPlugin = {
  manifest: manifestOf<CompilerManifest>('pkd/compiler/plan-bundle'),
  compile({ deliverable }) {
    const files = workspaceFiles(deliverable.files, 'plan/')
    if (files === null)
      return {
        kind: 'failed',
        reason: 'unparsable',
        detail: { message: 'a plan/ file is not UTF-8 text' },
      }
    const plan = parsePlan(files)
    const contract = contractFrom(files, { multiRepo: true })
    if (!plan.declared && !contract.declared) {
      return {
        kind: 'failed',
        reason: 'unparsable',
        detail: { message: 'plan/ declares neither a plan nor a contract' },
      }
    }
    const bundle: PlanBundle = { plan, contract, variants: plan.options, files }
    const paths = files.map((f) => `plan/${f.path}`)
    return {
      kind: 'compiled',
      artifacts: [
        { type: PLAN_BUNDLE, body: bundle as unknown as JsonValue, files: paths },
        { type: CONTRACT, body: contract as unknown as JsonValue },
        { type: UNIT_LIST, body: unitListOf(contract) as unknown as JsonValue },
      ],
      refusals: [],
    }
  },
}

// ---------------- Check
const asVerdict = (v: PlanCheckVerdict | ContractCheckVerdict): PrePanelVerdict => ({
  passed: v.passed,
  red: v.red.map((sentence) => ({ cause: sentence, detail: '' })),
  facts: v.facts,
})

/**
 * The old `station1PrePanel`: the plan's, the contract's and the shared checks plus the fidelity
 * facts, all run before any verdict is read, merged into ONE verdict (K-319, K-320).
 */
export function planPrePanel(bundle: PlanBundle, spec: SpecBundle | null): PrePanelVerdict {
  const accepted: AcceptedSpecs | null = spec
    ? spec.specs.map((s) => ({ id: s.id, version: s.version }))
    : null
  const scenarios: AcceptanceScenarios | null = spec
    ? spec.acceptance.map((a) => ({ name: a.name, specId: a.specId }))
    : null
  const fileReds = checkArtifactFiles(bundle.files)
  return mergeVerdicts(
    asVerdict(checkPlan(bundle.plan)),
    asVerdict(checkContract(bundle.contract, accepted, scenarios, {})),
    runStation1SharedChecks(bundle.plan, bundle.contract, accepted, scenarios),
    {
      passed: fileReds.length === 0,
      red: fileReds.map((cause) => ({ cause, detail: '' })),
      facts: [],
    },
    // UC-S1-15 is a pairing the panel judges, never a gate: a verdict whose red is empty by construction.
    {
      passed: true,
      red: [],
      facts: contractFidelityFacts(
        bundle.contract,
        spec ? spec.specs.map((s) => ({ id: s.id, version: s.version, body: s.body })) : null,
      ),
    },
  )
}

export const PLAN_BUNDLE_CHECK: CheckPlugin = {
  manifest: manifestOf<CheckManifest>('pkd/check/plan-bundle'),
  evaluate(input) {
    const bundle = artifactBody<PlanBundle>(input, PLAN_BUNDLE)
    if (!bundle)
      return {
        kind: 'notRun',
        reason: 'unparsable',
        detail: { message: `no ${PLAN_BUNDLE} artifact reached the check` },
      }
    const v = planPrePanel(bundle, artifactBody<SpecBundle>(input, SPEC_BUNDLE))
    const reds = sentences(
      'plan',
      v.red.map((r) => (r.detail ? `${r.cause}: ${r.detail}` : r.cause)),
    ).map((r) => ({
      ...r,
      reproduction: {
        kind: 'citation' as const,
        artifact: PLAN_BUNDLE,
        path: 'plan/',
        quote: r.title,
      },
    }))
    // The facts travel whether or not the verdict passed (the panel reads them); factsOut is empty,
    // so they ride as minor Findings, never red.
    const advisory = v.facts.map((f, i) => ({
      category: `plan-fact:${i}`,
      severity: 'minor' as const,
      title: f.slice(0, 200),
      detail: f,
      reproduction: {
        kind: 'citation' as const,
        artifact: PLAN_BUNDLE,
        path: 'plan/',
        quote: f.slice(0, 200) || 'fact',
      },
    }))
    return verdict(this.manifest.id, 'plan', reds, [], { advisory })
  },
}

// ---------------- Rules
const rule = (id: string, test: RulePlugin['test']): RulePlugin => ({
  manifest: manifestOf<RuleManifest>(id),
  test,
})

type Hold = {
  reason?: string
  evidence?: {
    kind?: string
    station?: string
    counter?: { event?: string }
    findings?: Array<{ gateKind?: string; severity?: string }>
  }
}
type PlanFact = {
  isLead?: boolean
  isMember?: boolean
  members?: Array<{ state?: string; station?: string }>
}

// K-323, X-018: plan-gate is reached only by escalation (a counter or finding Hold here).
export const ESCALATED_HERE = rule('pkd/rule/escalated-here', (facts) => {
  const h = contentOf<Hold>(facts, 'core.hold@1')
  return !!h && (h.evidence?.kind === 'counter' || h.evidence?.kind === 'finding')
})

// K-323, F-162: every red at the Hold came from a panel lane, or the lane-no-verdict counter tripped.
export const ONLY_REVIEWER_FAILURE = rule('pkd/rule/only-reviewer-failure', (facts) => {
  const h = contentOf<Hold>(facts, 'core.hold@1')
  if (!h?.evidence) return false
  if (h.evidence.counter?.event === 'lane-no-verdict') return true
  const reds = (h.evidence.findings ?? []).filter((f) => f.severity !== 'minor')
  return reds.length > 0 && reds.every((f) => f.gateKind === 'panel')
})

export const IS_PLAN_LEAD = rule(
  'pkd/rule/is-plan-lead',
  (facts) => contentOf<PlanFact>(facts, 'core.plan@1')?.isLead === true,
)

const TERMINAL = new Set(['done', 'cancelled', 'aborted', 'closed'])
// The lead ends once every member is terminal (umbrella-follow, K-284).
export const PLAN_ALL_MEMBERS_TERMINAL = rule('pkd/rule/plan-all-members-terminal', (facts) => {
  const p = contentOf<PlanFact>(facts, 'core.plan@1')
  const members = p?.members ?? []
  return members.length > 0 && members.every((mb) => TERMINAL.has(String(mb.state)))
})

const groupsOf = (body: unknown): number => {
  const g =
    isObj(body) && Array.isArray(body.groups)
      ? (body.groups as Array<{ noChange?: unknown; modules?: unknown[] }>)
      : []
  return g.length
}
// K-282: a Plan only for two or more groups.
export const PLAN_HAS_GROUPS = rule('pkd/rule/plan-has-groups', (facts) => {
  const a = contentOf<{ type?: string; body?: unknown }>(facts, 'pkd.artifact@1')
  return !!a && a.type === UNIT_LIST && groupsOf(a.body) >= 2
})

// ---------------- Effector
// K-282, F-163: the Plan of a multi-group cut; invalid groups are config, never passed over.
export const CREATE_PLAN: EffectorPlugin = {
  manifest: manifestOf<EffectorManifest>('pkd/effector/create-plan'),
  async apply(req, ports) {
    const body = req.artifact?.body as unknown as UnitList | undefined
    const groups = body?.groups ?? []
    const bad = groups.filter((g) => !g.noChange && (!g.repo || g.modules.length === 0))
    if (groups.length < 2 || bad.length > 0) {
      return {
        kind: 'failed',
        reason: 'groups-invalid',
        detail: {
          message:
            groups.length < 2
              ? `a Plan needs two or more groups, found ${groups.length}`
              : `group(s) without repository or modules: ${bad.map((g) => g.order).join(', ')}`,
        },
      }
    }
    const r = await (ports['ledger.write'] as LedgerWritePort).write({
      ledger: 'plan',
      keyParts: {},
      payload: {
        groups: groups as unknown as JsonValue,
        units: (body?.units ?? []) as unknown as JsonValue,
        relay: 'providerFirst',
      },
      schemaVersion: 1,
      expect: req.expectVersion,
    })
    return r.outcome === 'written'
      ? { kind: 'done', externalRef: `plan:${r.key}`, version: String(r.version) }
      : { kind: 'expectMismatch', observed: String(r.current?.version ?? 'absent') }
  },
}

export const S1_PLUGINS: AnyPlugin[] = [
  IMPACT_GRADING,
  OPEN_FACTS,
  REPO_SET_SOURCE,
  PLAN_BUNDLE_COMPILER,
  PLAN_BUNDLE_CHECK,
  ESCALATED_HERE,
  ONLY_REVIEWER_FAILURE,
  IS_PLAN_LEAD,
  PLAN_ALL_MEMBERS_TERMINAL,
  PLAN_HAS_GROUPS,
  CREATE_PLAN,
]
