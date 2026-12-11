import type {
  ContractArtifact,
  InterfaceBlock,
  ModuleEntry,
  WorkOrderGroup,
} from './contract-artifact'
import type { BindingInterface, RepoCap } from '../../../shared/binding'
import { LEGACY_REPO_CAP } from '../../../shared/binding'
import { inspectGraph } from './graph'
import { byCodeUnit } from '../../../shared/order.util'
import type { Classification } from '../../../shared/acceptance/classification'
import {
  bindsScenariosByTitle,
  type GlueFramework,
} from '../../../shared/acceptance/acceptance-glue'
import { GLUE_COLUMN, redUnresolvedSteps } from '../../../shared/acceptance/glue'
import { namesNothing, splitList } from './parse'
import { isInterfaceId, responseValue, sameInterfaces } from './interfaces'
import { exposedSymbol, isSymbolShaped } from './exposed-symbol'
import { glueModules, sharedSteps } from './shared-steps'
import { withCanonicalVerifiedBy, type AcceptanceScenarios } from './verified-by'

/**
 * What the harness decides about a spec contract before any model is asked anything.
 *
 * Mirrors `prepanel/checks.ts`'s `PlanCheckVerdict` field for field, because the gate combines a
 * plan verdict and a contract verdict into one pre-panel outcome and reads both the same way.
 *
 * `red` is a list of sentences and not an enum, and every check appends independently: a contract
 * can name a spec without a version AND cut a cycle into its modules, and a round that reported
 * only the first would send the agent back twice for one submission. See `defensive-patterns.md`
 * §1 — the reasoning the plan checks already state, applied to the second artifact.
 *
 * `facts` is what the panel is told about this contract regardless of the verdict — the panel
 * refuses to review a round whose mechanical checks it cannot see ran, and two of the findings here
 * are facts rather than gates (see `checkContract`).
 */
export interface ContractCheckVerdict {
  passed: boolean
  red: string[]
  facts: string[]
}

/**
 * The accepted specs station 0's human gate signed off, id and version per spec.
 *
 * Declared structurally here rather than imported: station 0's projection carries its specs in an
 * inline anonymous type with no exported name, so there is nothing to import. A projection's spec
 * entry satisfies this type structurally, which is what keeps this unit from depending on station
 * 0's storage shape. `bodyHash` is deliberately absent and deliberately unused — whether a spec's
 * text moved under an unchanged version is `UC-S0-3`'s invariant, one station earlier, so comparing
 * hashes here would duplicate a check that has already run.
 */
export type AcceptedSpecs = ReadonlyArray<{ id: string; version: number }>

/**
 * The modules this work order already finished, and every spec each fulfils with the version it was
 * cut at: a module that fulfils two specs carries both. Structurally `ModuleStateRepo`'s
 * `FinishedModule` (`station0/round/module-state.repo.ts`), declared here for the reason
 * `AcceptedSpecs` is: this unit stays free of the store's module.
 */
export type FinishedModules = ReadonlyArray<{
  name: string
  cutAt: ReadonlyArray<{ id: string; version: number }>
}>

// Declared in `verified-by.ts`, which `shared-steps.ts` reads too, and re-exported here for the
// callers that have always imported them from this file.
export type { AcceptanceScenarios } from './verified-by'
export { withCanonicalVerifiedBy } from './verified-by'

/**
 * What `checkContract` reads beyond the contract, the accepted set and the scenario names. Every
 * field is optional and `null`-able, and both spell the same thing: nobody supplied it, which the
 * verdict then names as a fact rather than reading as a clean result.
 */
export interface ContractCheckContext {
  /**
   * `null` or absent: no finished-module state was supplied. A first planning run has none, which
   * is the correct state of the world (`UC-S1-2`'s ruling of 2026-09-20), so the check that would
   * read it declares itself not applicable. `[]` is a real answer: nothing finished.
   */
  finishedModules?: FinishedModules | null
  /**
   * Station 0's class for every step of every accepted acceptance scenario (`UC-S0-4`), stored
   * with the accepted set. `null` or absent: no classification was supplied, and the glue check
   * says it did not run. The contract never classifies a step itself (`UC-S1-9`); it only names
   * who writes the glue for the steps this says are open.
   */
  classification?: Classification | null
  /**
   * The visit must split the work: a human send-back to station 1 after a system-graded impact.
   * Absent is false. With it set, fewer than two work-order groups is red.
   */
  splitRequired?: boolean
  /**
   * The run already belongs to a plan. Absent is false. A work-order section is then a nested split
   * and red, unless the run leads a multi-repo plan (`planLead`).
   */
  inPlan?: boolean
  /**
   * The run leads a multi-repo plan: the plan is flagged `multi_repo` and its
   * `origin_job_run_id` is this run (`planLeadOf`). Re-planned, the lead restates its plan's work
   * orders, which station 2 cuts its contract by, unchanged (`work-order-plan-changed`). Keyed on
   * the plan's flag, like `resolveContract`, never on the switch or the run's own `repo_set`.
   * Absent for every other run.
   */
  planLead?: PlanLeadContext
  /**
   * The acceptance binding of the target repository's runtime profile (`glueForRuntime`), stored
   * with the accepted set beside the classification. It decides whether a step has a definition of
   * its own at all: under `karma-spec` or `junit` a test title binds a whole scenario, so no step is
   * shared and the shared-step rules do not run (run 41, ticket 151). `null` or absent: not known,
   * and those rules run as they always did.
   */
  acceptanceFramework?: GlueFramework | null
  /**
   * Multi-repo tickets (design record 2026-10-26, §2 planning (1)): the run's confirmed repository
   * set and what this deployment knows about each repository. Built by the collector only with
   * `WORKFLOW_MULTI_REPO` on and a confirmed `repo_set`. Absent, a work order with a cell beyond
   * `Order | Modules`, or a No-change row, is red (`work-order-multi-repo-off`).
   */
  multiRepo?: MultiRepoContractContext
  /**
   * The run is a member of a multi-repo plan, not its lead (`planMemberOf`). Its re-plan revises
   * only its own rows: the specs a sibling row fulfils count as claimed, and the lead's
   * `## Interfaces` and the sibling rows are not its to change (`interface-changed-by-member`,
   * `sibling-row-changed-by-member`). Absent for every other run, and for a member whose lead's
   * contract could not be read, which is then judged as before.
   */
  planMember?: PlanMemberContext
}

/** A member's own work order and what of the lead's accepted contract it may not change. */
export interface PlanMemberContext {
  planId: number
  /** The member's work order in the plan (`plan_sequence`). */
  order: number
  /** Its own modules, as the plan's group holds them. */
  modules: readonly string[]
  /**
   * The lead contract's rows of every other work order, with the spec ids each fulfils and what it
   * exposes: a member's own row may depend on a sibling's module and consume what it exposes.
   */
  siblingRows: readonly {
    name: string
    order: number
    fulfills: readonly string[]
    exposes: readonly string[]
  }[]
  /** The lead's accepted `## Interfaces` blocks; `[]` when it has none. */
  interfaces: readonly InterfaceBlock[]
}

/** The plan a re-planned multi-repo lead restates (`ContractCheckContext.planLead`). */
export interface PlanLeadContext {
  planId: number
  /** The plan's home repository, the lead's own: a work order without a `Repo` cell is in it. */
  home: string
  /** `work_order_plan.groups`, as `createWorkOrderPlan` wrote them. */
  groups: readonly WorkOrderGroup[]
}

/**
 * The `planLead` fact of a run: its plan when the plan is flagged `multi_repo` and records the run
 * as its origin, else `null` (a run of no plan, or of a plan it does not lead). The one reading of
 * "the lead" that the backend gate and the Pod's mounted plan facts share.
 */
export function planLeadOf(
  run: { id: number },
  plan: {
    id: number
    repo: string
    originJobRunId: number
    multiRepo: boolean
    groups: readonly WorkOrderGroup[]
  } | null,
): PlanLeadContext | null {
  if (plan === null || !plan.multiRepo || plan.originJobRunId !== run.id) return null
  return { planId: plan.id, home: plan.repo, groups: plan.groups }
}

/** The multi-repo half of `ContractCheckContext`. Every repository comparison is case-insensitive. */
export interface MultiRepoContractContext {
  /** The run's own repository; a work order without a `Repo` cell is in it. */
  home: string
  /** The confirmed `repo_set`: the home and every other repository the ticket works in. */
  repoSet: readonly string[]
  /** Inside this deployment's repositories (`WORKFLOW_REPOS`). */
  inScope: (repo: string) => boolean
  /** A forge binding exists for the repository. */
  bound: (repo: string) => boolean
  /** The interfaces the repository's binding declares; `[]` for none. */
  interfacesOf: (repo: string) => readonly BindingInterface[]
  /**
   * The cap the plan is held to (design record 2026-11-04, §4.2): the project's under project rules,
   * else (absent) the legacy 3 with the home counted.
   */
  cap?: RepoCap
  /**
   * Whether the run's pinned workflow version carries `planning -> done : plan-delegated`, so its
   * lead delegates every group (phase 1). `false` (a set confirmed before the Confirm-set guard, on
   * a version without the edge) keeps slice 1: the lead builds group 1, so the plan starts in the
   * home repository. Absent: phase 1.
   */
  delegates?: boolean
}

// The module fields that carry a name, a list or a set of spec references. `extra` is deliberately
// not one of them: it is a bag of unrecognised columns, and `isEmptyField` below reads a field as a
// string or an array, which `extra` is neither.
type ModuleField = 'name' | 'fulfills' | 'exposes' | 'verifiedBy' | 'dependsOn'

// `UC-S1-7`'s four fields, minus `Depends on` and plus the module's own name.
//
// `Depends on` is NOT here: an empty `Depends on` is the legitimate shape of a root module — the
// cut's first module depends on nothing, and every acyclic cut has at least one such module — so
// reading its emptiness as a missing field would red every well-formed contract. A row that names no
// module or exposes nothing is not a module of this cut. `Fulfills` and `Verified by` have one
// legitimate empty variant, the infrastructure module (`consumersOf`), and no other.
const REQUIRED_FIELDS: ReadonlyArray<[ModuleField, string]> = [
  ['name', 'Module'],
  ['fulfills', 'Fulfills'],
  ['exposes', 'Exposes'],
  ['verifiedBy', 'Verified by'],
]

const NOT_CHECKED = 'not checked, no accepted spec set was supplied'
const NO_SCENARIO_SET = 'not checked, no acceptance scenario set was supplied'

// A row with no name still has to be nameable in a sentence, or its red says which field is missing
// without saying whose.
const label = (module: ModuleEntry, index: number): string =>
  module.name.trim() === '' ? `row ${index + 1}` : `"${module.name}"`

const isEmptyField = (module: ModuleEntry, field: ModuleField): boolean => {
  const value: string | readonly unknown[] = module[field]
  return typeof value === 'string' ? value.trim() === '' : value.length === 0
}

/**
 * Runs the contract's mechanical rules and returns one verdict.
 *
 * Three findings are facts rather than reds, and all three are as binding as the reds:
 *
 * - **A duplicate spec CLAIM passes.** Two modules claiming the same spec id under `Fulfills` is a
 *   fact naming both modules and the spec (`UC-S1-11`), because the finding has a legitimate
 *   variant. Do not confuse it with a duplicate module NAME, which is red a few lines below: a
 *   shared spec id says two modules work toward one spec, while a shared module name makes every
 *   `Depends on` reference to it ambiguous and the graph ill-defined. Same word, different things.
 * - **A duplicate acceptance scenario under `Verified by` passes**, the same way and for the same
 *   reason: two modules verified by one scenario is a legitimate shape (`UC-S1-11`), not a gate.
 *   `duplicateVerificationFacts` below does for `verifiedBy` what `duplicateClaimFacts` does for
 *   `Fulfills`.
 * - **An accepted acceptance scenario NO module lists under `Verified by` passes too**, which is
 *   the same scenario's remaining clause and the reason this function takes
 *   `acceptanceScenarios`: the finding needs a denominator the contract cannot supply itself.
 *   `unlistedScenarioFacts` computes it, and it is a fact rather than a red for a reason worth
 *   stating, because the temptation to gate on it is real: a scenario nobody verifies may be one
 *   this cut defers on purpose, and the names are matched as written (bare, or followed by the
 *   scenario's own spec id, see `canonicalVerifiedBy`): a contract that spells its
 *   `Verified by` cells differently from station 0's scenario names would otherwise red every
 *   round over a spelling. `null` means no set was supplied and is recorded as `not checked`, the
 *   same vocabulary the accepted-specs checks use for their own absence. The gate sits one step
 *   further: a `Verified by` cell naming NO accepted scenario at all is red
 *   (`verifiedByFindings`), because such a module is verified by nothing the glue check can see.
 * - **The order of the module list is not checked.** `UC-S1-11` says so outright, and `graph.ts`
 *   explains why that does not contradict "every module depends only on modules cut before it":
 *   any acyclic graph admits a topological order, so the cycle check already carries that rule.
 *   Nothing here reads a module's position.
 *
 * Row order is kept out of the verdict's *text* as well, which takes three deliberate steps and did
 * not come for free: `red` is sorted before it is returned, a cycle is rotated to start at its
 * smallest member (the depth-first search would otherwise start it at whichever row it entered
 * first), and `duplicateClaimFacts` and `duplicateVerificationFacts` each sort both their sentences
 * and the names inside them. The same contract with its rows reversed therefore yields an identical
 * verdict, reds included — which is what lets an authoring agent read a second round's feedback as
 * the same defect rather than a new one.
 */
export function checkContract(
  contract: ContractArtifact,
  accepted: AcceptedSpecs | null,
  acceptanceScenarios: AcceptanceScenarios | null,
  context: ContractCheckContext = {},
): ContractCheckVerdict {
  const finished = context.finishedModules ?? null
  const classification = context.classification ?? null
  const red: string[] = []
  const facts: string[] = []

  if (!contract.declared) {
    return {
      passed: false,
      red: ['contract-not-declared: no file in the workspace declares itself a contract'],
      facts: ['contract-not-declared'],
    }
  }

  // The two header lines, checked BEFORE the no-modules return below rather than after it: neither
  // one is a per-module rule, so both are still answerable for a contract that names no modules at
  // all, and holding them back would send an agent that wrote neither line back a second time for
  // something this round already knew (`defensive-patterns.md` §1).
  if (contract.version === null) {
    red.push(
      'header-line-missing: the contract carries no "Version:" line, so the contract this round ' +
        'read cannot be told apart from the one a later round replaces it with',
    )
  }
  if (contract.cutFrom === null) {
    red.push(
      'header-line-missing: the contract carries no "Cut from: PLAN-<id> v<n>" line, so nothing ' +
        'says which plan version this cut was taken from',
    )
  }

  // A declared contract that names no modules, returned early for the same reason
  // `contract-not-declared` above is: every rule past this point is a rule ABOUT a module, and a
  // `forEach` over an empty list runs none of them — which is precisely how a contract cutting the
  // work into zero modules used to reach the panel with `{ passed: true, red: [] }` and an empty
  // module table. Zero modules is not a clean cut, it is the absence of one.
  //
  // ONE sentence for two causes on purpose, and it names both: the parser hands this check a
  // `ContractArtifact` whose `modules` is empty, and nothing in that shape records whether the file
  // had no rows to read or had rows this parser refused (a row missing its trailing `|` is dropped
  // silently by `TABLE_ROW`, and is the likelier of the two in practice). A red that picked one of
  // those two readings would be guessing, and guessing wrong sends the agent to inspect the half of
  // its file that is fine. Telling it both, in the words its own table uses, is answerable either
  // way. Splitting this into "no rows parsed" and "no modules cut" would first need the parser to
  // report the rows it rejected, which nothing here can see.
  if (contract.modules.length === 0) {
    red.push(
      'contract-names-no-modules: the file declares a contract but its module table names no ' +
        'module — either the table has no rows at all, or no row is written as one line opening ' +
        'and closing with "|"',
    )
    return { passed: false, red: [...red].sort(byCodeUnit), facts: ['contract-names-no-modules'] }
  }

  contract.modules.forEach((module, index) => {
    red.push(
      ...missingFieldReds(module, index, contract.modules),
      ...fulfillsReds(module, index, accepted, finished),
    )
  })

  const graph = inspectGraph(contract.modules)

  for (const name of graph.duplicateNames) {
    red.push(
      `module-name-duplicate: two modules are named "${name}", which leaves every "Depends on" ` +
        'naming it ambiguous',
    )
  }

  // A member's own rows may depend on a sibling's module, which only the lead's contract holds: a
  // sibling row resolves the name, and its Exposes are what the member may consume from it.
  const siblings = (context.planMember?.siblingRows ?? []).filter(
    (row) => !contract.modules.some((m) => m.name === row.name),
  )
  const resolvable: readonly { name: string; exposes: readonly string[] }[] = [
    ...contract.modules,
    ...siblings,
  ]

  for (const { module, dependsOn } of graph.unresolvedDeps) {
    if (siblings.some((row) => row.name === dependsOn)) continue
    red.push(
      `name-unresolvable: module "${module}" depends on "${dependsOn}", which is no module of ` +
        'this contract',
    )
  }

  // The corpus counts a dependency on a module that exposes nothing as unresolvable too: the name
  // resolves to a row, but the interface the dependent would build against does not exist.
  const exposesNothing = new Set(
    resolvable.filter((m) => m.exposes.length === 0).map((m) => m.name),
  )
  contract.modules.forEach((module, index) => {
    for (const dep of module.dependsOn) {
      if (exposesNothing.has(dep)) {
        red.push(
          `name-unresolvable: module ${label(module, index)} depends on "${dep}", which exposes ` +
            'nothing to depend on',
        )
      }
    }
  })

  // UC-S1-7's deferred question, ruled 2026-09-14: the contract gets a `Consumes` column and this
  // check. It rides `extra` rather than a typed field -- the parser keeps an unrecognised column
  // keyed by its header, so no `ModuleEntry` change is needed.
  //
  // Declarative on purpose. "The module uses only what its dependencies expose" is checked against
  // what the module DECLARES it consumes, never against its code: the code does not exist when this
  // check runs, and a check that implied otherwise would assert more than it can know.
  //
  // The cell is split by `splitList`, the parser of every other list column, so `—` consumes nothing
  // here exactly as it depends on nothing under `Depends on`.
  //
  // An identifier resolves only to the same identifier (`namesSameEntry`), and JobRun 45
  // (2026-10-28) is why that matters: the consumers needed `PasswordVisibilityToggleComponent`, the
  // module they depended on exposed only prose, and station 2's contract-coverage gate, which maps
  // every symbol a module newly exports to an identifier under its Exposes, stayed red for every
  // correct implementation. So the red names the dependency that lists no identifier at all as the
  // likely place to fix. A prose entry still resolves as written: a module whose delivery is no
  // exported code (a migration, styles, translations) has nothing else to expose, and this check
  // cannot see code to tell it from one that does export. Nothing here reads `Glue`, which no check
  // verifies, so naming a module there cannot waive the red.
  contract.modules.forEach((module, index) => {
    const consumes = splitList(module.extra.Consumes ?? '')
    if (consumes.length === 0) return

    const deps = resolvable.filter((other) => module.dependsOn.includes(other.name))
    const proseOnly = deps
      .filter((dep) => !dep.exposes.some(isSymbolShaped))
      .map((dep) => dep.name)
      .sort(byCodeUnit)
    for (const name of consumes) {
      if (deps.some((dep) => dep.exposes.some((e) => namesSameEntry(name, e)))) continue
      const where =
        isSymbolShaped(name) && proseOnly.length > 0
          ? `; ${proseOnly.map((n) => `"${n}"`).join(', ')}, which it depends on, names no ` +
            `exported identifier under Exposes: if it exports "${exposedSymbol(name)}", list it ` +
            'under its Exposes as an entry of its own, bare or in a code span'
          : ''
      red.push(
        `consumes-unresolvable: module ${label(module, index)} consumes "${name}", which no ` +
          `module it depends on exposes${where}`,
      )
    }
  })

  for (const cycle of graph.cycles) {
    const rotated = rotateToSmallest(cycle)
    red.push(`module-graph-cyclic: ${rotated.join(' -> ')} -> ${rotated[0]}`)
  }

  if (accepted === null) {
    // Named rather than assumed, and neither alternative is acceptable: red would fail a round for
    // something no plan and no contract can put right, and a silent pass would make the absence
    // indistinguishable from a clean result.
    //
    // This branch is no longer the normal path. The `accepted-specs` preload source HAS a producer
    // now, so a production round arrives with a real set and both checks below RUN. `null` means
    // what it always said — this round could not be told what station 0 accepted — which reaches
    // here when the attempt names no job run, or when the work order has not been accepted yet.
    facts.push(`fulfills-unaccepted-version: ${NOT_CHECKED}`, `spec-uncovered: ${NOT_CHECKED}`)
  } else {
    red.push(...uncoveredSpecReds(contract, accepted, context.planMember))
  }
  facts.push(...deferredFacts(contract, accepted))
  const workOrders = workOrderFindings(contract, context)
  red.push(...workOrders.red)
  facts.push(...workOrders.facts)
  if (context.planMember !== undefined) red.push(...planMemberReds(contract, context.planMember))
  const interfaceBlocks = interfaceBlockFindings(contract)
  red.push(...interfaceBlocks.red)
  facts.push(...interfaceBlocks.facts)
  // A deferral is a waiver the agent grants itself for `spec-uncovered`, and its reason is the only
  // thing the panel and station 4's reviewer can weigh it by. One with no reason waives a spec for
  // nothing anybody can check, so it is red (developer decision, 2026-10-01). Read off the
  // declaration alone: it holds with no accepted set, and beside a module claiming the same spec.
  for (const { id } of (contract.deferred ?? []).filter((d) => d.reason.trim() === '')) {
    red.push(
      `deferred-without-reason: ${JSON.stringify(id)} is declared deferred with no reason after its colon`,
    )
  }

  // Every check reading a `Verified by` entry reads it in its canonical spelling, the bare name, so
  // an entry written as the context lists it (`canonicalVerifiedBy`) counts as the scenario it names
  // in all four of them. The red and fact sentences quote an entry that resolves to nothing as the
  // agent wrote it, since such an entry is never rewritten.
  const verifying = withCanonicalVerifiedBy(contract.modules, acceptanceScenarios)
  const scenarioNames =
    acceptanceScenarios === null ? null : acceptanceScenarios.map((scenario) => scenario.name)

  const verification = verifiedByFindings(verifying, scenarioNames)
  red.push(...verification.red)
  facts.push(...verification.facts)

  const glue = glueFindings(verifying, classification)
  red.push(...glue.red)
  facts.push(...glue.facts)
  const shared = sharedStepFindings(contract, classification, context.acceptanceFramework ?? null)
  red.push(...shared.red)
  facts.push(
    ...shared.facts,
    ...infrastructureFacts(contract.modules),
    ...finishedModuleFacts(finished),
    `modules: ${contract.modules.length}`,
    ...cutShapeFacts(graph),
    `cut from: ${cutFromLabel(contract)}`,
    ...duplicateClaimFacts(contract.modules),
    ...duplicateVerificationFacts(verifying),
    ...unlistedScenarioFacts(verifying, scenarioNames),
  )

  // Sorted, so the same contract yields the same reds in the same order whatever order its rows are
  // in. The reds travel to the authoring agent as one round's feedback, and a defect that reads
  // differently on the second round reads as a new defect.
  return { passed: red.length === 0, red: [...red].sort(byCodeUnit), facts }
}

// One red per missing field rather than one per module: an agent told only about the first missing
// field comes back once per field. An infrastructure module fulfils no spec and is verified by no
// scenario of its own: what it delivers is what other modules consume (`consumersOf`).
function missingFieldReds(
  module: ModuleEntry,
  index: number,
  modules: readonly ModuleEntry[],
): string[] {
  // An infrastructure module fulfils no spec and is verified by no scenario of its own: what it
  // delivers is what other modules consume (`consumersOf`). One whose consumers name an identifier
  // it does not list yet counts too: `consumes-unresolvable` already asks it to list that
  // identifier, and a second red asking it to fill `Fulfills` would point at the JobRun 14 trap,
  // a spec claimed only to fill the cell.
  const infrastructure =
    module.fulfills.length === 0 &&
    (consumersOf(module, modules).length > 0 || awaitsIdentifier(module, modules))
  const red: string[] = []
  for (const [field, column] of REQUIRED_FIELDS) {
    if (infrastructure && (field === 'fulfills' || field === 'verifiedBy')) continue
    if (isEmptyField(module, field)) {
      red.push(
        `module-field-missing: module ${label(module, index)} names nothing under ${column}` +
          (field === 'fulfills' ? INFRASTRUCTURE_RULE : ''),
      )
    }
  }
  return red
}

// The reds of one module's `Fulfills` entries: a claim with no version, or one nobody accepted.
function fulfillsReds(
  module: ModuleEntry,
  index: number,
  accepted: AcceptedSpecs | null,
  finished: FinishedModules | null,
): string[] {
  const red: string[] = []
  for (const ref of module.fulfills) {
    if (ref.version === null) {
      red.push(
        `fulfills-without-version: module ${label(module, index)} claims "${ref.id}" with no ` +
          'version, so station 3 cannot know which spec text the module was cut against',
      )
    } else if (
      accepted !== null &&
      !isAccepted(accepted, ref.id, ref.version) &&
      !recordedByFinished(finished, ref.id, ref.version)
    ) {
      const claim = { id: ref.id, version: ref.version }
      red.push(unacceptedVersionRed(module, index, claim, accepted, finished))
    }
  }
  return red
}

// Covers a version nobody accepted and an id that resolves to no accepted spec at all: both are the
// same question asked of the same set, and splitting them would put a second spec-dependent cause on
// the `accepted: null` branch of `checkContract` for no gain.
//
// Two phrasings, because the subject differs. Where the id is known, the red is about the version.
// Where nothing accepted carries the id, there is no "that spec" to have a version, and a sentence
// saying otherwise would name a subject that does not exist.
//
// The finished-module half is named only when state was supplied: without it that half did not run
// (see `finishedModuleFacts`), and a sentence claiming no finished module recorded the version would
// state something nobody looked at.
function unacceptedVersionRed(
  module: ModuleEntry,
  index: number,
  ref: { id: string; version: number },
  accepted: AcceptedSpecs,
  finished: FinishedModules | null,
): string {
  const claimed = `module ${label(module, index)} claims "${ref.id}" v${ref.version}`
  const notAccepted =
    finished === null
      ? 'which is not an accepted version of that spec'
      : 'which is neither an accepted version of that spec nor one a finished module recorded'
  return accepted.some((spec) => spec.id === ref.id)
    ? `fulfills-unaccepted-version: ${claimed}, ${notAccepted}`
    : `fulfills-unaccepted-version: ${claimed}, and no accepted spec carries that id`
}

// `UC-S1-11`: "an uncovered spec ID WITHOUT A DECLARATION is red". The declaration is the contract's
// `## Deferred` section. A spec named there is left uncovered on purpose, which no check can tell
// from a forgotten one, so the declaration is what separates the two, and a declared one becomes a
// fact (`deferredFacts`). The red keeps its sentence: the guide's rule 6 names the section it could
// have been declared in, and other suites assert the sentence verbatim.
function uncoveredSpecReds(
  contract: ContractArtifact,
  accepted: AcceptedSpecs,
  member?: PlanMemberContext,
): string[] {
  // A member's sibling rows claim their specs in the lead's contract, which the sibling builds by.
  const claimedIds = new Set([
    ...contract.modules.flatMap((m) => m.fulfills.map((f) => f.id)),
    ...(member?.siblingRows ?? []).flatMap((row) => row.fulfills),
  ])
  const deferredIds = new Set((contract.deferred ?? []).map((d) => d.id))
  return [...new Set(accepted.map((s) => s.id))]
    .sort(byCodeUnit)
    .filter((id) => !claimedIds.has(id) && !deferredIds.has(id))
    .map((id) => `spec-uncovered: no module claims "${id}" under Fulfills`)
}

// A member of a multi-repo plan revises its own rows and nothing else (AIWB-9: member 62's re-plan
// rewrote the umbrella contract and deferred its sibling's specs, and the sibling never saw it).
function planMemberReds(contract: ContractArtifact, member: PlanMemberContext): string[] {
  const red: string[] = []
  if (!sameInterfaces(contract.interfaces ?? [], member.interfaces)) {
    const ids = member.interfaces.map((block) => block.id).join(', ') || 'none'
    red.push(
      `interface-changed-by-member: this run is a member of plan ${member.planId} and may not ` +
        `change the lead's ## Interfaces (${ids}); copy the lead's section word for word, and ` +
        'raise a level 4 under Open facts when the shared interface itself has to change',
    )
  }
  const own = member.modules.join(', ')
  for (const module of contract.modules) {
    const sibling = member.siblingRows.find((row) => row.name === module.name)
    if (sibling === undefined) continue
    red.push(
      `sibling-row-changed-by-member: module "${module.name}" belongs to work order ` +
        `${sibling.order} of plan ${member.planId}, another member builds it; keep only your own ` +
        `rows (${own})`,
    )
  }
  for (const { id } of contract.deferred ?? []) {
    const sibling = member.siblingRows.find((row) => row.fulfills.includes(id))
    if (sibling === undefined) continue
    red.push(
      `sibling-row-changed-by-member: "${id}" is fulfilled by module "${sibling.name}" of work ` +
        `order ${sibling.order}; a member never defers a spec a sibling builds`,
    )
  }
  return red
}

// A cycle is a ring, so where its sentence starts is arbitrary — and the depth-first search picks
// that start by row order, which is the one thing this unit must not let show. Rotating to the
// lexicographically smallest member picks the same start for the same ring every time, without
// changing which modules the ring holds or the direction it runs in.
const rotateToSmallest = (cycle: readonly string[]): string[] => {
  if (cycle.length === 0) return []
  let start = 0
  cycle.forEach((name, index) => {
    if (name < cycle[start]) start = index
  })
  return [...cycle.slice(start), ...cycle.slice(0, start)]
}

/**
 * `UC-S1-6`: the harness computes the shape of the cut from the recorded dependencies, and the
 * panel is handed it (station-1.md:94-97), so the Agent's stated reason for the cut is weighed
 * against numbers the Agent did not write. `inspectGraph` computing them reached nobody until they
 * were facts.
 *
 * A cyclic cut has no layering and `inspectGraph` reports 0 for all three by design. Those zeros
 * are not a shape — "root count: 0" would tell the panel something false about the cut — so the
 * fact says the shape was not computed and why. The cut is red on `module-graph-cyclic` anyway and
 * does not reach the panel; the fact keeps the verdict's own record honest regardless.
 */
function cutShapeFacts(graph: ReturnType<typeof inspectGraph>): string[] {
  if (graph.cycles.length > 0) return ['cut shape: not computed, the module graph is cyclic']
  return [
    `root count: ${graph.rootCount}`,
    `width: ${graph.width}`,
    `critical path length: ${graph.criticalPathLength}`,
  ]
}

// One fact per declared deferral, sorted by spec id so the verdict does not depend on the order the
// section lists them in. Facts, all of them; the one red a deferral can earn, a missing reason, is
// `checkContract`'s own. A deferral that names a spec nobody accepted defers nothing, and one that
// names a spec a module also claims may be a spec split on purpose. Both are worth the panel's
// attention and neither is a defect by construction, the posture `UC-S1-11` fixes for every finding
// with a legitimate variant. With no accepted set, whether the id resolves is not asked, the same
// `not checked` reading the coverage check itself takes.
// The module rules of the work-order section: every module in exactly one group, none unknown, and
// no dependency in a later group.
function moduleAssignmentFindings(
  contract: ContractArtifact,
  numbered: readonly WorkOrderGroup[],
): string[] {
  const red: string[] = []
  const names = new Set(contract.modules.map((m) => m.name))
  const groupOf = new Map<string, number>()
  numbered.forEach((group, index) => {
    for (const name of group.modules) {
      if (!names.has(name)) {
        red.push(
          `work-order-module-unknown: work order ${group.order} names "${name}", which is no ` +
            'module of this contract',
        )
      } else if (groupOf.has(name)) {
        red.push(`work-order-module-duplicate: module "${name}" sits in more than one work order`)
      } else {
        groupOf.set(name, index)
      }
    }
  })
  for (const name of names) {
    if (!groupOf.has(name)) {
      red.push(`work-order-module-unassigned: module "${name}" sits in no work order`)
    }
  }
  for (const module of contract.modules) {
    const own = groupOf.get(module.name)
    for (const dep of module.dependsOn) {
      const theirs = groupOf.get(dep)
      if (own !== undefined && theirs !== undefined && theirs > own) {
        red.push(
          `work-order-depends-on-later: module "${module.name}" depends on "${dep}", which sits ` +
            'in a later work order',
        )
      }
    }
  }
  return red
}

// The work-order section (`## Work orders`). Group rules apply only when the section is present;
// `work-order-split-required` is the one rule that also reads its absence. "Later" is the group
// order, and a module's group is where the section puts it: ordering by `inspectGraph` is not
// needed, since a dependency in a later group is the defect whatever the topological order is.
function workOrderFindings(
  contract: ContractArtifact,
  context: ContractCheckContext,
): { red: string[]; facts: string[] } {
  const red: string[] = []
  const groups = contract.workOrders ?? []
  // A No-change row names a repository and assigns no module, so the module rules skip it.
  const numbered = groups.filter((group) => group.noChange === undefined)
  const facts = (contract.workOrdersUnread ?? []).map(
    (line) =>
      'work orders: a line of the Work orders section is not a "| <n> | <module>, <module> |" ' +
      `row and assigns nothing: ${JSON.stringify(line)}`,
  )
  if (context.splitRequired === true && numbered.length < 2) {
    red.push(
      'work-order-split-required: this visit follows a human send-back after a system-graded ' +
        'impact, and the contract declares fewer than two work orders',
    )
  }
  // A multi-repo plan's lead, re-planned, states its plan's work orders again, which writes no new
  // plan (`createWorkOrderPlan`): its section is the plan's own and no nested split. It must be the
  // plan's own, though, since station 2 cuts the contract by `plan.groups` and never by the section.
  const lead = context.inPlan === true ? context.planLead : undefined
  if (context.inPlan === true && groups.length > 0 && lead === undefined) {
    red.push(
      'work-order-nested: the run already belongs to a plan, and a work order cannot be split again',
    )
  }
  if (lead !== undefined) red.push(...planChangedFindings(groups, lead))
  // Before the early return: a confirmed member with no work order is red with no section too. Only
  // for a run that writes a plan, or a lead restating one: any other run of a plan writes none, and
  // `work-order-nested` already answers its section. A lead with no multi-repo context of its own
  // (the switch turned off, or the set kept single) reads its plan by the plan's flag, as
  // `resolveContract` does, so its cells are not refused (`work-order-multi-repo-off`); they are
  // held to the plan instead, whose rules ran when it was written.
  if (context.inPlan !== true || (lead !== undefined && context.multiRepo !== undefined)) {
    red.push(...multiRepoFindings(groups, context.multiRepo, contract.interfaces ?? []))
  }
  if (groups.length === 0) return { red, facts }

  red.push(...moduleAssignmentFindings(contract, numbered))
  return { red, facts }
}

// A work order as the extended table writes it: every cell in the header's order, blank for none.
const rowOf = (group: WorkOrderGroup): string => {
  const cells =
    group.noChange !== undefined
      ? ['No change', group.repo ?? '', group.noChange.reason]
      : [
          String(group.order),
          group.modules.join(', '),
          group.repo ?? '',
          (group.after ?? []).join(', '),
          group.edge ?? '',
          group.mergeOrder ?? '',
          group.aloneSafe ?? '',
          group.confirm ?? '',
          group.handoff ?? '',
        ]
  return `|${cells.map((cell) => (cell === '' ? ' ' : ` ${cell} `)).join('|')}|`
}

// What two work orders are compared by: every cell, the repository case-insensitively with the home
// for a blank cell, the modules in any order, and a No change row by its repository and reason
// alone (the parser numbers it).
function comparableOf(group: WorkOrderGroup, home: string): string {
  const repo = (group.repo ?? home).toLowerCase()
  if (group.noChange !== undefined) return JSON.stringify([repo, group.noChange.reason.trim()])
  return JSON.stringify([
    group.order,
    [...group.modules].sort(byCodeUnit),
    repo,
    group.after ?? [],
    group.edge ?? '',
    group.mergeOrder ?? '',
    (group.aloneSafe ?? '').trim(),
    (group.confirm ?? '').trim(),
    group.handoff ?? '',
  ])
}

// `work-order-plan-changed`: the lead's section against its plan, a numbered work order matched by
// its order and a No change row by its repository. One red per work order the section misses or
// changes, naming the row as the plan holds it, and one per work order the plan does not hold.
function planChangedFindings(groups: readonly WorkOrderGroup[], lead: PlanLeadContext): string[] {
  const red: string[] = []
  const prefix = `work-order-plan-changed: this run leads plan ${lead.planId}, whose work orders are fixed: `
  const nameOf = (group: WorkOrderGroup): string =>
    group.noChange !== undefined
      ? `the No change row for ${group.repo ?? lead.home}`
      : `work order ${group.order}`
  const sameSlot = (a: WorkOrderGroup, b: WorkOrderGroup): boolean =>
    a.noChange !== undefined || b.noChange !== undefined
      ? a.noChange !== undefined &&
        b.noChange !== undefined &&
        sameRepo(a.repo ?? lead.home, b.repo ?? lead.home)
      : a.order === b.order
  for (const planned of lead.groups) {
    const stated = groups.filter((group) => sameSlot(group, planned))
    if (
      stated.length !== 1 ||
      comparableOf(stated[0], lead.home) !== comparableOf(planned, lead.home)
    ) {
      red.push(`${prefix}${nameOf(planned)} must read ${rowOf(planned)}`)
    }
  }
  for (const group of groups) {
    if (!lead.groups.some((planned) => sameSlot(group, planned))) {
      red.push(`${prefix}${nameOf(group)} is not one of them`)
    }
  }
  return red
}

// The cells `WorkOrderGroup` carries beyond `Order | Modules`.
const MULTI_REPO_CELLS = [
  'repo',
  'after',
  'edge',
  'mergeOrder',
  'aloneSafe',
  'confirm',
  'handoff',
  'noChange',
] as const

const sameRepo = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

// The planning gate for a plan across repositories (design record 2026-10-26, §2 planning (1)),
// with the phase-1 refusals of the values whose mechanics come later (§9). A work
// order's predecessors are its `After` orders, else the previous numbered row; its edge (explicit
// `together`, else an implicit `released`) applies to each predecessor (plan decision 7).
function multiRepoFindings(
  groups: readonly WorkOrderGroup[],
  ctx: MultiRepoContractContext | undefined,
  interfaces: readonly InterfaceBlock[] = [],
): string[] {
  if (ctx === undefined) {
    // No plan across repositories, so no Handoff can name a block and the parties rule below has no
    // binding to hold it to: a block here would reach station 2's brief and mount unchecked.
    return [
      ...groups
        .filter((group) => MULTI_REPO_CELLS.some((cell) => group[cell] !== undefined))
        .map(multiRepoOffRed),
      ...interfaces.map(
        (block) =>
          `interface-parties-mismatch: interface ${block.id} is named by no Handoff: only a plan ` +
          'across repositories pins an interface, so this contract has no "## Interfaces" section',
      ),
    ]
  }
  const numbered = groups.filter((group) => group.noChange === undefined)
  const plan: RepoPlan = {
    ctx,
    repoOf: (group) => group.repo ?? ctx.home,
    numbered,
    noChange: groups.filter((group) => group.noChange !== undefined),
    byOrder: new Map(numbered.map((group) => [group.order, group])),
    preds: new Map<number, number[]>(),
    interfaces,
  }
  const red = [...repoSetReds(groups, plan), ...repoCoverageReds(plan)]

  numbered.forEach((group, index) => {
    const after = afterOf(numbered, index)
    for (const order of after.filter((o) => !plan.byOrder.has(o))) {
      red.push(
        `work-order-after-unknown: work order ${group.order} runs after ${order}, which is no ` +
          'numbered work order of this plan',
      )
    }
    plan.preds.set(
      group.order,
      after.filter((o) => plan.byOrder.has(o)),
    )
  })

  red.push(...unavailableValueReds(plan), ...providerFirstReds(plan))
  const ring = orderCycle(plan.preds)
  if (ring !== null) {
    red.push(`work-order-cycle: work orders ${ring.join(', ')} run after each other in a ring`)
  }
  red.push(...sameRepoUnorderedReds(plan), ...numbered.flatMap((group) => handoffReds(plan, group)))
  red.push(...interfacePartiesReds(plan))
  return red
}

// What the multi-repo checks read of one plan: its numbered and No change groups, each numbered
// group by its order, and each one's predecessors (filled by `multiRepoFindings`).
interface RepoPlan {
  ctx: MultiRepoContractContext
  repoOf: (group: WorkOrderGroup) => string
  numbered: WorkOrderGroup[]
  noChange: WorkOrderGroup[]
  byOrder: Map<number, WorkOrderGroup>
  preds: Map<number, number[]>
  // The contract's `## Interfaces` blocks, which a Handoff with no mechanical check needs.
  interfaces: readonly InterfaceBlock[]
}

// A group carrying multi-repo cells in a run with no confirmed repository set.
function multiRepoOffRed(group: WorkOrderGroup): string {
  if (group.noChange !== undefined) {
    return (
      `work-order-multi-repo-off: the No change row for ${group.repo ?? 'no repository'} ` +
      'needs a confirmed repository set, and this run has none'
    )
  }
  return (
    `work-order-multi-repo-off: work order ${group.order} carries multi-repo cells, and ` +
    'this run has no confirmed repository set'
  )
}

const distinctRepos = (repos: readonly string[]): string[] =>
  repos.filter((repo, i) => repos.findIndex((r) => sameRepo(r, repo)) === i)

// More repositories than the cap. Legacy: every repository the plan names, the home included, at
// most 3. Under project rules: the repositories that carry a work order, the home only when it
// carries one, at most the project's cap.
function tooManyReds(groups: readonly WorkOrderGroup[], plan: RepoPlan): string[] {
  const { ctx, repoOf } = plan
  const cap = ctx.cap ?? LEGACY_REPO_CAP
  if (cap.countsHome === 'always') {
    const named = distinctRepos([ctx.home, ...groups.map(repoOf)])
    if (named.length <= cap.limit) return []
    return [
      `work-order-too-many-repos: the plan names ${named.length} repositories ` +
        `(${named.join(', ')}), and at most ${cap.limit} are allowed`,
    ]
  }
  const grouped = distinctRepos(plan.numbered.map(repoOf))
  if (grouped.length <= cap.limit) return []
  return [
    `work-order-too-many-repos: the plan gives work orders to ${grouped.length} repositories ` +
      `(${grouped.join(', ')}), and at most ${cap.limit} may carry one`,
  ]
}

// The repositories the plan names: each inside the run's set, this deployment and a binding, and
// no more of them than the cap (`tooManyReds`).
function repoSetReds(groups: readonly WorkOrderGroup[], plan: RepoPlan): string[] {
  const { ctx, repoOf } = plan
  const red: string[] = []
  const set = distinctRepos([ctx.home, ...ctx.repoSet])
  for (const repo of distinctRepos(groups.map(repoOf))) {
    if (!set.some((r) => sameRepo(r, repo))) {
      red.push(
        `work-order-repo-outside-set: ${repo} is not in the run's repository set (${set.join(', ')})`,
      )
    } else if (!ctx.inScope(repo)) {
      red.push(`work-order-repo-out-of-scope: ${repo} is outside this deployment's repositories`)
    } else if (!ctx.bound(repo)) {
      red.push(`work-order-repo-unbound: ${repo} has no forge binding`)
    }
  }
  return [...red, ...tooManyReds(groups, plan)]
}

// Every member of the set besides the home is worked in or declared No change with a reason. The
// home needs neither: from phase 1 the lead delegates every group (design record §2 lead after
// acceptance), so a plan may start in another repository and the home may build nothing at all.
function repoCoverageReds(plan: RepoPlan): string[] {
  const { ctx, repoOf, numbered, noChange } = plan
  const red: string[] = []
  const set = distinctRepos([ctx.home, ...ctx.repoSet])
  for (const member of set.filter((r) => !sameRepo(r, ctx.home))) {
    const built = numbered.some((group) => sameRepo(repoOf(group), member))
    const declared = noChange.some(
      (group) => sameRepo(repoOf(group), member) && group.noChange!.reason.trim() !== '',
    )
    if (!built && !declared) {
      red.push(
        `work-order-member-uncovered: ${member} is in the repository set, but no work order is ` +
          'in it and no No change row gives a reason',
      )
    }
  }
  if (ctx.delegates === false) red.push(...slice1HomeReds(plan))
  return red
}

// Slice 1, for a run whose pinned workflow version has no `plan-delegated` edge: its lead builds
// group 1 itself (`createWorkOrderPlan` keeps it at sequence 1), so the plan starts in the home.
function slice1HomeReds(plan: RepoPlan): string[] {
  const { ctx, repoOf, numbered, noChange } = plan
  const red: string[] = []
  if (noChange.some((group) => sameRepo(repoOf(group), ctx.home))) {
    red.push('work-order-home-no-change: the home repository carries group 1 in this version')
  }
  const first = numbered.find((group) => group.order === 1)
  if (first !== undefined && !sameRepo(repoOf(first), ctx.home)) {
    red.push(
      'work-order-home-not-first: the lead builds group 1: a plan that starts in another ' +
        'repository is not available yet',
    )
  }
  return red
}

// A work order whose repository provides an interface to the repository of a work order that runs
// before it, directly or anywhere up its predecessor chain: the consumer would merge first (a
// `together` predecessor is the pair's provider, `pair-hold.ts`). Read off both sides'
// declarations, so a pair no interface links passes. Phase 1 has no Confirm order for this
// deviation (§2 Plan order confirmation), so it is refused; slice 1 prevented it with its
// provider-home and home-first rules.
function providerFirstReds(plan: RepoPlan): string[] {
  const { ctx, repoOf, byOrder, preds } = plan
  const red: string[] = []
  for (const group of plan.numbered) {
    const provider = repoOf(group)
    for (const order of ancestorsOf(preds, group.order)) {
      const consumer = repoOf(byOrder.get(order)!)
      if (sameRepo(consumer, provider)) continue
      const entry =
        ctx
          .interfacesOf(provider)
          .find((i) => i.role === 'provider' && sameRepo(i.peer, consumer)) ??
        ctx.interfacesOf(consumer).find((i) => i.role === 'consumer' && sameRepo(i.peer, provider))
      if (entry === undefined) continue
      red.push(
        `work-order-provider-first: work order ${group.order} in ${provider} provides ${entry.id} ` +
          `to ${consumer}, whose work order ${order} runs before it; the provider's work order ` +
          'comes first',
      )
    }
  }
  return red
}

// Every work order that runs before `order` through its predecessor chain, nearest first, each once.
// A ring (refused as `work-order-cycle`) ends the walk instead of looping, and `order` itself is
// never its own ancestor.
function ancestorsOf(preds: ReadonlyMap<number, readonly number[]>, order: number): number[] {
  const seen = new Set<number>([order])
  const out: number[] = []
  const queue = [...(preds.get(order) ?? [])]
  while (queue.length > 0) {
    const next = queue.shift()!
    if (seen.has(next)) continue
    seen.add(next)
    out.push(next)
    queue.push(...(preds.get(next) ?? []))
  }
  return out
}

// A numbered group's predecessors as written: its `After` orders, else the previous numbered row.
function afterOf(numbered: readonly WorkOrderGroup[], index: number): readonly number[] {
  const { after } = numbered[index]
  if (after !== undefined && after.length > 0) return after
  return index > 0 ? [numbered[index - 1].order] : []
}

// The values whose mechanics come later (§9), per numbered group.
function unavailableValueReds(plan: RepoPlan): string[] {
  const { repoOf, byOrder, preds } = plan
  const red: string[] = []
  for (const group of plan.numbered) {
    const at = `work order ${group.order}`
    if (group.mergeOrder === 'any') {
      red.push(`work-order-merge-order-any: ${at}: merge order any is not available yet`)
    }
    if (group.confirm !== undefined) {
      red.push(`work-order-confirm: ${at}: confirm items are not available yet`)
    }
    if (group.edge === 'released') {
      red.push(`work-order-edge-released: ${at}: explicit released edges are not available yet`)
    }
    const crossRepo = (preds.get(group.order) ?? []).some(
      (order) => !sameRepo(repoOf(byOrder.get(order)!), repoOf(group)),
    )
    if (crossRepo && group.edge !== 'together') {
      red.push(
        `work-order-cross-repo-released: ${at}: cross-repository released order is not available yet`,
      )
    }
  }
  return red
}

// Whether `later` runs after `earlier` through a chain of predecessors; with `releasedOnly`, a
// chain of `released` edges only. A group's edge is the edge to each of its predecessors.
function runsAfter(plan: RepoPlan, later: number, earlier: number, releasedOnly: boolean): boolean {
  const seen = new Set<number>()
  const stack = [later]
  while (stack.length > 0) {
    const order = stack.pop()!
    if (seen.has(order)) continue
    seen.add(order)
    if (releasedOnly && (plan.byOrder.get(order)!.edge ?? 'released') !== 'released') continue
    for (const pred of plan.preds.get(order) ?? []) {
      if (pred === earlier) return true
      stack.push(pred)
    }
  }
  return false
}

// Two work orders in one repository have to be ordered by a chain of released edges.
function sameRepoUnorderedReds(plan: RepoPlan): string[] {
  const { repoOf, numbered } = plan
  const red: string[] = []
  numbered.forEach((a, i) => {
    for (const b of numbered.slice(i + 1)) {
      if (!sameRepo(repoOf(a), repoOf(b))) continue
      if (!runsAfter(plan, b.order, a.order, true) && !runsAfter(plan, a.order, b.order, true)) {
        red.push(
          `work-order-same-repo-unordered: work orders ${a.order} and ${b.order} are both in ` +
            `${repoOf(a)} and not ordered by a chain of released edges`,
        )
      }
    }
  })
  return red
}

// One group's `Handoff`: an interface its repository declares, with an available check, and a
// consumer ordered after every earlier work order of its provider.
function handoffReds(plan: RepoPlan, group: WorkOrderGroup): string[] {
  if (group.handoff === undefined) return []
  const { repoOf, numbered } = plan
  const id = group.handoff
  const entry = plan.ctx.interfacesOf(repoOf(group)).find((i) => i.id === id)
  if (entry === undefined) {
    return [
      `work-order-handoff-unknown: work order ${group.order}: handoff ${id} is declared by no ` +
        `interface of ${repoOf(group)}`,
    ]
  }
  if (entry.check === 'values' || entry.check === 'pin') {
    return [
      `work-order-handoff-check: work order ${group.order}: handoff ${id}: check ` +
        `${entry.check} is not available yet`,
    ]
  }
  // AIWB-9: a handoff whose interface no mechanical check reads pinned nothing, and the pair's
  // members each invented the wire shape. The contract's block is then what pins it.
  if (entry.check !== 'identical' && !plan.interfaces.some((block) => block.id === id)) {
    return [
      `work-order-handoff-unspecified: work order ${group.order}: handoff ${id} has no mechanical ` +
        `check, and the contract has no "### ${id}" block under "## Interfaces" with its method, ` +
        'path, parameters and one JSON response example per outcome',
    ]
  }
  if (entry.role !== 'consumer' || entry.check !== 'identical') return []
  return numbered
    .filter(
      (provider) =>
        provider.order < group.order &&
        sameRepo(repoOf(provider), entry.peer) &&
        !runsAfter(plan, group.order, provider.order, false),
    )
    .map(
      (provider) =>
        `work-order-handoff-before-provider: work order ${group.order} consumes ${id} and is ` +
        `not ordered after work order ${provider.order} of its provider ${entry.peer}`,
    )
}

// Each interface block's parties against the binding: the provider module sits in a work order of
// the repository the binding names provider, every consumer module in one of the consumer's. The
// sides come from the work order whose Handoff names the block, as `handoffReds` reads it. A block
// no Handoff names has no sides to check and pins nothing station 2 hands on, so it is red too.
function interfacePartiesReds(plan: RepoPlan): string[] {
  const { repoOf, numbered } = plan
  const red: string[] = []
  const repoOfModule = (name: string): string | undefined => {
    const group = numbered.find((g) => g.modules.includes(name))
    return group === undefined ? undefined : repoOf(group)
  }
  for (const block of plan.interfaces) {
    const at = `interface-parties-mismatch: interface ${block.id}`
    const handing = numbered.find((group) => group.handoff === block.id)
    const entry =
      handing === undefined
        ? undefined
        : plan.ctx.interfacesOf(repoOf(handing)).find((i) => i.id === block.id)
    if (handing === undefined || entry === undefined) {
      if (handing === undefined) red.push(`${at} is named by no Handoff of the work orders`)
      continue
    }
    const own = repoOf(handing)
    const sides = {
      provider: entry.role === 'provider' ? own : entry.peer,
      consumer: entry.role === 'consumer' ? own : entry.peer,
    }
    const parties: (readonly ['provider' | 'consumer', string])[] = [
      ...(block.providerModule === null ? [] : [['provider', block.providerModule] as const]),
      ...block.consumerModules.map((m) => ['consumer', m] as const),
    ]
    for (const [side, name] of parties) {
      const repo = repoOfModule(name)
      if (repo === undefined) {
        red.push(`${at}: ${side} module "${name}" sits in no work order`)
      } else if (!sameRepo(repo, sides[side])) {
        red.push(
          `${at}: ${side} module "${name}" is in ${repo}, and the binding names ${sides[side]} ` +
            `the ${side}`,
        )
      }
    }
  }
  return red
}

/**
 * The `## Interfaces` blocks' own shape, whatever the run: each names its provider and consumer
 * modules, method, path and parameters, and carries at least one response whose example is JSON.
 * A block with a line it cannot read is red too: that line pins nothing, and the Agent meant
 * something by it. The id names the fixture's mount path (`isInterfaceId`), and is unique, as is
 * every outcome within its block: a second one of the same name would replace the first unseen.
 */
function interfaceBlockFindings(contract: ContractArtifact): { red: string[]; facts: string[] } {
  const red: string[] = []
  const missing: [keyof InterfaceBlock, string][] = [
    ['providerModule', 'provider module'],
    ['consumerModules', 'consumer module'],
    ['method', 'method'],
    ['path', 'path'],
    ['parameters', 'parameters line (write `Parameters: none` when it takes none)'],
  ]
  const blocks = contract.interfaces ?? []
  const repeated = (names: readonly string[]): string[] => [
    ...new Set(names.filter((name, index) => names.indexOf(name) !== index)),
  ]
  for (const id of repeated(blocks.map((block) => block.id))) {
    red.push(`interface-malformed: interface ${id} is declared more than once`)
  }
  for (const block of blocks) {
    const at = `interface-malformed: interface ${block.id}`
    if (!isInterfaceId(block.id)) {
      red.push(`${at}: the id may hold only letters, digits, ".", "_" and "-", and no ".."`)
    }
    for (const outcome of repeated(block.responses.map((r) => r.outcome))) {
      red.push(`${at}: response "${outcome}" is declared more than once`)
    }
    for (const [field, what] of missing) {
      const value = block[field]
      if (value === null || (Array.isArray(value) && value.length === 0)) {
        red.push(`${at} names no ${what}`)
      }
    }
    if (block.responses.length === 0) {
      red.push(`${at} has no "#### Response: <outcome>" example`)
    }
    for (const response of block.responses) {
      if (responseValue(response.json) === undefined) {
        red.push(`${at}: the example of response "${response.outcome}" is no JSON`)
      }
    }
    for (const line of block.unread) {
      red.push(`${at}: a line is no field, response or example: ${JSON.stringify(line)}`)
    }
  }
  const facts = (contract.interfacesUnread ?? []).map(
    (line) =>
      'interfaces: a line of the Interfaces section stands outside any "### <interface id>" ' +
      `block and pins nothing: ${JSON.stringify(line)}`,
  )
  return { red, facts }
}

// The first ring among the work orders' predecessors, started at its smallest order so the same
// ring reads the same whatever order the rows are in; `null` for none.
function orderCycle(preds: ReadonlyMap<number, readonly number[]>): number[] | null {
  const state = new Map<number, 'open' | 'done'>()
  const path: number[] = []
  const visit = (order: number): number[] | null => {
    if (state.get(order) === 'done') return null
    if (state.get(order) === 'open') return path.slice(path.indexOf(order))
    state.set(order, 'open')
    path.push(order)
    for (const pred of preds.get(order) ?? []) {
      const ring = visit(pred)
      if (ring !== null) return ring
    }
    path.pop()
    state.set(order, 'done')
    return null
  }
  for (const order of preds.keys()) {
    const ring = visit(order)
    if (ring !== null) {
      const start = ring.indexOf(Math.min(...ring))
      return [...ring.slice(start), ...ring.slice(0, start)]
    }
  }
  return null
}

function deferredFacts(contract: ContractArtifact, accepted: AcceptedSpecs | null): string[] {
  // A section line the parser could not read as a bullet defers nothing. Stated, quoted like the
  // reason below, so the agent's intent is not lost in silence; the spec it may have meant stays
  // uncovered and red, which is the reading a missing declaration gets.
  const unread = (contract.deferredUnread ?? []).map(
    (line) =>
      'deferred: a line of the Deferred section is not a "- <SPEC-ID>: <reason>" bullet and ' +
      `defers nothing: ${JSON.stringify(line)}`,
  )
  const declared = [...(contract.deferred ?? [])]
    .sort((a, b) => byCodeUnit(a.id, b.id))
    .map(({ id, reason }) => {
      const subject = `deferred: "${id}" is declared deferred`
      if (accepted !== null && !accepted.some((spec) => spec.id === id)) {
        return `${subject}, but no accepted spec carries that id`
      }
      const claimants = contract.modules
        .filter((m) => m.fulfills.some((f) => f.id === id))
        .map((m) => `"${m.name}"`)
        .sort(byCodeUnit)
      if (claimants.length > 0) return `${subject} and is also claimed by ${claimants.join(', ')}`
      // The reason is the Agent's free text and lands among the harness's own sentences, so it is
      // quoted and escaped (`JSON.stringify`) rather than spliced in: a quote in it cannot end the
      // fact early, and nothing it says reads as something the harness stated.
      return reason.trim() === ''
        ? `${subject}, with no reason`
        : `${subject}, with the reason ${JSON.stringify(reason)}`
    })
  return [...declared, ...unread]
}

// `UC-S1-8`: "a version that nobody accepted is red" holds only where "no finished module recorded
// that version". A finished module keeps the version it was cut at when station 0 revises the spec,
// so a re-cut contract citing that version for it cites a text somebody did accept, just earlier.
// Any finished module's record counts, which is station-1.md's own wording ("one a finished module
// recorded"), not only the claiming module's, and any of the specs it recorded, not only its first.
const recordedByFinished = (
  finished: FinishedModules | null,
  id: string,
  version: number,
): boolean =>
  finished?.some((m) => m.cutAt.some((spec) => spec.id === id && spec.version === version)) ?? false

/**
 * `UC-S1-9`: "the contract states who writes the missing glue". A step station 0 classified
 * `unresolved` or `ambiguous` is open, and it is red at station 2 whoever writes the glue, so the
 * cut has to say who does. Red when a scenario with an open step is listed under `Verified by` by
 * at least one module and none of those modules names an owner under `Glue`: there is no
 * legitimate variant of an open step nobody is responsible for.
 *
 * A scenario with open steps that no module lists is not red here. That is the `unlisted scenario`
 * fact, which has its legitimate variant (a scenario verifying the integration), and with no module
 * listing it there is no row that could name the owner.
 *
 * The facts are W-08's other half: the class counts, every ambiguous step by name (the class some
 * runners report and others resolve silently, which nothing before station 2 used to show), and
 * every glue owner the contract names. The counts carry their own reading (`stepClassFact`), so the
 * panel does not take an expected unresolved step for a gap in the plan.
 */
function glueFindings(
  modules: readonly ModuleEntry[],
  classification: Classification | null,
): { red: string[]; facts: string[] } {
  if (classification === null) {
    return {
      red: [],
      facts: ['glue-owner-missing: not checked, no step classification was supplied'],
    }
  }

  const facts: string[] = []
  for (const step of classification.filter((s) => s.class === 'ambiguous')) {
    facts.push(
      `ambiguous step: "${step.text}" in scenario "${step.scenario}" matches ${step.matchCount} ` +
        'step definitions',
    )
  }

  // Keyed by spec id and scenario name together, the address `classify` gives a step: two specs may
  // each carry a scenario of the same name, and their open steps are not one scenario's count.
  // `Verified by` names a scenario by name only, so both are looked up under that name below.
  const openByScenario = new Map<string, { specId: string; scenario: string; open: number }>()
  for (const step of redUnresolvedSteps(classification)) {
    const key = JSON.stringify([step.specId, step.scenario])
    const entry = openByScenario.get(key) ?? {
      specId: step.specId,
      scenario: step.scenario,
      open: 0,
    }
    entry.open += 1
    openByScenario.set(key, entry)
  }

  const red: string[] = []
  const named: string[] = []
  const unowned: string[] = []
  const ordered = [...openByScenario.values()].sort(
    (a, b) => byCodeUnit(a.scenario, b.scenario) || byCodeUnit(a.specId, b.specId),
  )
  for (const { specId, scenario, open } of ordered) {
    const subject = `scenario "${scenario}" of "${specId}"`
    const listing = modules.filter((m) => m.verifiedBy.includes(scenario))
    if (listing.length === 0) {
      unowned.push(`${subject} (no module lists it under Verified by, so none names its owner)`)
      continue
    }
    // `—` is the contract's spelling of "none" in every cell (`namesNothing` in `parse.ts`), and
    // the guide's template offers it for this one, so it names nobody, exactly like a blank cell.
    // The cell is the owner's free text and no list, so it is not split.
    const owners = listing
      .map((m) => ({ module: m.name, owner: (m.extra[GLUE_COLUMN] ?? '').trim() }))
      .filter((o) => !namesNothing(o.owner))
      .sort((a, b) => byCodeUnit(a.module, b.module))
    if (owners.length === 0) {
      const names = listing
        .map((m) => `"${m.name}"`)
        .sort(byCodeUnit)
        .join(', ')
      red.push(
        `glue-owner-missing: ${subject} has ${open} step(s) no step definition ` +
          `resolves exactly once, and no module listing it (${names}) names under Glue who ` +
          'writes the missing glue',
      )
      unowned.push(`${subject} (red: glue-owner-missing)`)
      continue
    }
    for (const o of owners) {
      facts.push(`glue owner: "${o.module}" names "${o.owner}" for ${subject}`)
      named.push(`module "${o.module}" names ${JSON.stringify(o.owner)}`)
    }
  }
  const namedOwners = [...new Set(named)].sort(byCodeUnit)
  return { red, facts: [stepClassFact(classification, namedOwners, unowned), ...facts] }
}

// What the reviewers were handed before 2026-10-08 was the bare count, "step classes: 0 resolved,
// 3 unresolved, 0 ambiguous". Live (two work orders) every reviewer model read it as an
// open item of the PLAN — "the class of every step in the plan is left unsettled", "contradicting
// the claim that nothing is open" — round after round, although the count is about the accepted
// acceptance scenario and is exactly what a new feature looks like before it is built: no step
// definition exists yet, and the contract names who writes them. No plan the Agent could write
// cleared that, so planning escalated to a person for a finding with nothing behind it.
//
// Ruled 2026-10-08: the fact says what it counts, what `unresolved` means, that the count is
// expected before implementation, and who writes the glue, and says it is not a gap in the plan.
// That last clause is only stated when it is true: when a scenario with an open step has no named
// owner, the fact names that scenario instead, the same condition `glue-owner-missing` reds (or the
// unlisted case it deliberately leaves to the `unlisted scenario` fact). The counts stay first and
// unchanged, and no check moved: this is wording, not a verdict.
function stepClassFact(
  classification: Classification,
  owners: readonly string[],
  unowned: readonly string[],
): string {
  const count = (cls: string) => classification.filter((s) => s.class === cls).length
  const unresolved = count('unresolved')
  const ambiguous = count('ambiguous')
  const head =
    `step classes: ${count('resolved')} resolved, ${unresolved} unresolved, ${ambiguous} ` +
    'ambiguous (the Gherkin steps of the accepted acceptance scenarios, each matched against the ' +
    'step definitions that already exist in the target repository)'
  if (unresolved + ambiguous === 0) {
    return `${head}: every step already has exactly one step definition, so no glue is missing`
  }
  const meanings = [
    ...(unresolved > 0
      ? [
          '"unresolved" means no step definition exists for the step yet, which is expected for ' +
            'new behaviour before it is implemented',
        ]
      : []),
    ...(ambiguous > 0
      ? ['"ambiguous" means more than one existing step definition matches it']
      : []),
  ].join(', and ')
  if (unowned.length === 0) {
    return (
      `${head}. ${meanings}. Writing the missing step definitions is the job of the glue owner ` +
      `the contract names (${owners.join('; ')}), so this count is not an open item or a gap ` +
      'in the plan'
    )
  }
  const rest =
    owners.length > 0 ? `; the contract names a glue owner for the rest (${owners.join('; ')})` : ''
  return (
    `${head}. ${meanings}. Writing the missing step definitions needs a named glue owner, and ` +
    `none is named for ${unowned.join(', ')}${rest}`
  )
}

// Said beside a missing `Fulfills`, so the agent knows the one shape in which it may stay empty.
const INFRASTRUCTURE_RULE =
  '; a module may fulfil no spec only when another module names one of its Exposes under Consumes'

/**
 * The modules that name one of `module`'s `Exposes` under `Consumes`, each with what it consumes,
 * sorted by name. A row with an empty `Fulfills` and at least one consumer is an infrastructure
 * module: on the 2026-10-14 live run of ticket 119 (JobRun 14) rule 1 made the harness module claim
 * SPEC-MOVE-1, its brief then handed it that spec's requirements as its own, and it implemented the
 * MOVE fix in its layer. Whether the consumer also depends on it is `consumes-unresolvable`'s
 * question, asked the same way for every row. Exported for station 2's brief, which tells such a
 * module what it provides and to whom.
 */
export function consumersOf(
  module: ModuleEntry,
  modules: readonly ModuleEntry[],
): { name: string; consumed: string[] }[] {
  return modules
    .filter((other) => other.name !== module.name)
    .map((other) => ({
      name: other.name,
      consumed: splitList(other.extra.Consumes ?? '').filter((name) =>
        module.exposes.some((entry) => namesSameEntry(name, entry)),
      ),
    }))
    .filter((c) => c.consumed.length > 0)
    .sort((a, b) => byCodeUnit(a.name, b.name))
}

// Whether a `Consumes` entry names an `Exposes` entry: as written, or as the same symbol, the
// reading station 2 gives both (`exposedSymbol`), so `capitalize` consumes `` `capitalize(str)` ``.
// Prose matches only as written: it names no symbol to compare.
function namesSameEntry(consumed: string, exposed: string): boolean {
  if (consumed.trim() === exposed.trim()) return true
  return (
    isSymbolShaped(consumed) &&
    isSymbolShaped(exposed) &&
    exposedSymbol(consumed) === exposedSymbol(exposed)
  )
}

// Whether `module` lists no identifier under Exposes while a module depending on it consumes an
// identifier none of its dependencies lists: the JobRun 45 shape, which `consumes-unresolvable`
// reds on the consumer, naming this module.
function awaitsIdentifier(module: ModuleEntry, modules: readonly ModuleEntry[]): boolean {
  if (module.exposes.some(isSymbolShaped)) return false
  return modules
    .filter((other) => other.dependsOn.includes(module.name))
    .some((other) => {
      const deps = modules.filter((m) => other.dependsOn.includes(m.name))
      return splitList(other.extra.Consumes ?? '').some(
        (name) =>
          isSymbolShaped(name) &&
          !deps.some((dep) => dep.exposes.some((e) => namesSameEntry(name, e))),
      )
    })
}

// Said beside an infrastructure module that lists no identifier. Its shape is legal, and the right
// one for a delivery that is no exported code, but it is also how JobRun 45's contract read, and
// only the code tells the two apart: the panel gets the consequence to weigh against the plan.
const PROSE_ONLY_INFRASTRUCTURE =
  '. It names no exported identifier under Exposes, which fits a delivery that is no exported ' +
  'code (a migration, styles, configuration): a new public symbol it exports maps to no contract ' +
  "entry at station 2's contract-coverage gate, so a module exporting code its consumers use " +
  'lists that identifier under Exposes'

// One fact per infrastructure module, sorted by name, so the panel weighs a row with no spec as
// the infrastructure it claims to be and sees who consumes it.
function infrastructureFacts(modules: readonly ModuleEntry[]): string[] {
  return modules
    .filter((m) => m.fulfills.length === 0)
    .map((m) => ({
      name: m.name,
      consumers: consumersOf(m, modules),
      proseOnly: !m.exposes.some(isSymbolShaped),
    }))
    .filter((m) => m.consumers.length > 0)
    .sort((a, b) => byCodeUnit(a.name, b.name))
    .map(
      (m) =>
        `infrastructure module: "${m.name}" fulfils no spec; ` +
        m.consumers
          .map((c) => `"${c.name}" consumes ${c.consumed.map((n) => `"${n}"`).join(', ')}`)
          .join('; ') +
        (m.proseOnly ? PROSE_ONLY_INFRASTRUCTURE : ''),
    )
}

// Whether `from` reaches `to` through `Depends on`, directly or through other modules. A cycle
// (red on its own) ends the walk rather than looping.
function dependsTransitively(modules: readonly ModuleEntry[], from: string, to: string): boolean {
  const byName = new Map(modules.map((m) => [m.name, m]))
  const seen = new Set<string>()
  const walk = (name: string): boolean => {
    if (seen.has(name)) return false
    seen.add(name)
    return (byName.get(name)?.dependsOn ?? []).some((dep) => dep === to || walk(dep))
  }
  return walk(from)
}

/**
 * A step the scenarios of several modules carry has exactly one owner, and the harness names it
 * (`shared-steps.ts`): modules of one layer run in parallel on their own branches, so a step every
 * user defines is ambiguous once the layer is combined, and one a user leaves to another is red on
 * that user's own branch. Both happened on the 2026-10-13 live run of ticket 119 (JobRun 14). Each
 * share is a fact, and so is a share an existing step definition already resolves: nobody writes
 * that one.
 *
 * A share that needs an owner has two reds since the 2026-10-14 run of the same ticket, where the
 * share above was only a fact and the three modules built three shapes of the state the step sets:
 *
 * - `shared-step-unordered`: a user that does not reach the owner through `Depends on` runs beside
 *   it, on a branch where neither the step nor the state it sets exists. One red per share and
 *   user, naming both ways out.
 * - `shared-test-state-missing`: the contract has to declare that state once, in its
 *   `## Shared test state` section, which station 2 hands to every module's brief.
 *
 * The classification is the step list, the one carrying every step of every accepted scenario with
 * its spec and scenario. Without it neither red runs, and the fact says so.
 *
 * Neither runs under a binding whose steps have no definition of their own either: under a title
 * binding (`karma-spec`, `junit`, `bindsScenariosByTitle`) one test title binds a whole scenario,
 * so two modules never define the same step.
 * The rules were binding-agnostic until run 41 (ticket 151, 2026-10-16), where they reddened four
 * Gherkin texts of a Karma repository and planning invented an infrastructure module to clear them,
 * about 29% of the run's tokens. A binding that is not known keeps the rules, as before.
 */
function sharedStepFindings(
  contract: ContractArtifact,
  classification: Classification | null,
  framework: GlueFramework | null,
): { red: string[]; facts: string[] } {
  const state = contract.sharedTestState
  const stateFacts = (state ?? []).map((field) => `shared test state: ${JSON.stringify(field)}`)
  if (classification === null) {
    return {
      red: [],
      facts: ['shared steps: not checked, no step classification was supplied', ...stateFacts],
    }
  }
  if (bindsScenariosByTitle(framework)) {
    return {
      red: [],
      facts: [
        `shared steps: not checked, the acceptance binding is ${framework}: a spec title binds a ` +
          'whole scenario and no step has a definition of its own, so no module defines a step ' +
          'another one uses',
        ...stateFacts,
      ],
    }
  }
  const red: string[] = []
  const facts: string[] = []
  const owned: string[] = []
  for (const share of sharedSteps(contract.modules, classification)) {
    const texts = share.texts.map((text) => JSON.stringify(text)).join(', ')
    const users = share.users.map((name) => `"${name}"`).join(', ')
    const head = `shared step: ${texts} is used by the scenarios of ${users}`
    const resolved = classification
      .filter((step) => share.texts.includes(step.text))
      .every((step) => step.class === 'resolved')
    if (resolved) {
      facts.push(
        `${head}; a step definition in the repository already resolves it, so no module writes one`,
      )
      continue
    }
    facts.push(
      `${head}; "${share.owner}" writes its step definition (first in dependency order, then by ` +
        'name), and the others use it without defining it',
    )
    owned.push(texts)
    red.push(...unorderedUserReds(contract.modules, share, texts))
  }
  if (owned.length > 0 && (state ?? []).length === 0) {
    const where =
      state === undefined
        ? 'the contract has no "## Shared test state" section'
        : 'its "## Shared test state" section names no field as a "- " bullet'
    red.push(
      `shared-test-state-missing: the scenarios of several modules share ${owned.join(', ')}, ` +
        `which a module has to define, and ${where}: one bullet per field the shared steps set ` +
        'and read, so the modules build one shape of that state rather than one each',
    )
  }
  if (state !== undefined && owned.length === 0) {
    facts.push(
      'shared test state: declared, but no step the scenarios of several modules share needs an ' +
        'owner, so no module is bound to it',
    )
  }
  return { red, facts: [...facts, ...stateFacts] }
}

// One `shared-step-unordered` red per user of `share` that does not reach its owner through
// `Depends on`; `texts` is the share's steps as the reds quote them.
function unorderedUserReds(
  modules: readonly ModuleEntry[],
  share: { owner: string; users: readonly string[] },
  texts: string,
): string[] {
  const wayOut = unorderedWayOut(modules, share.users)
  return share.users
    .filter((user) => user !== share.owner && !dependsTransitively(modules, user, share.owner))
    .map(
      (user) =>
        `shared-step-unordered: "${user}" uses the shared step ${texts}, whose definition ` +
        `"${share.owner}" writes, but does not depend on "${share.owner}", directly or through ` +
        'another module; modules without a dependency between them run side by side, so neither ' +
        `the step nor the test state it sets is on the branch of "${user}". ${wayOut}`,
    )
}

/**
 * How a `shared-step-unordered` red tells the agent out of it, for one share and its users.
 *
 * A module counts as a user of a step only through a user's `Glue` cell, never through its own
 * (`shared-steps.ts`). In round 2 of run 41 (ticket 151, 2026-10-16) the agent had cut the root
 * module the advice asks for, every user depended on it, and it named itself under Glue; the round
 * repeated round 1's objection word for word, and "name it under Glue" did not say whose cell. So
 * a module every user already depends on, and that is no user, is named, with the Glue cells that
 * have to name it. Without one, the advice says whose cells.
 */
function unorderedWayOut(modules: readonly ModuleEntry[], users: readonly string[]): string {
  const names = new Set(modules.map((m) => m.name))
  const roots = modules
    .filter(
      (m) => !users.includes(m.name) && users.every((u) => dependsTransitively(modules, u, m.name)),
    )
    .map((m) => m.name)
    .sort(byCodeUnit)
  if (roots.length === 0) {
    return (
      'Fold the modules that use the step into one, or cut a root module that exposes the shared ' +
      'steps and the shared test state, make every module using the step depend on it, and name ' +
      'it in the Glue cell of every module using the step (a module naming itself under Glue does ' +
      'not make it a user)'
    )
  }
  const root = roots[0]
  const byName = new Map(modules.map((m) => [m.name, m]))
  const cells = users
    .filter((u) => {
      const entry = byName.get(u)
      return entry === undefined || !glueModules(entry, names).includes(root)
    })
    .map((u) => `"${u}"`)
    .join(', ')
  return (
    `"${root}", which every module using the step depends on, is named in no Glue cell of a ` +
    'module using it, so it does not count as a user and cannot own the step (a module naming ' +
    `itself under Glue does not make it a user): add "${root}" to the Glue cells of ${cells}, ` +
    'and it owns the step'
  )
}

// What the panel is told about the finished modules this check read, sorted by name so the facts do
// not depend on the order the store returned them in. `null` is the first-run case the ruling of
// 2026-09-20 names: not applicable, and said so. `[]` is a real answer and reads as one.
function finishedModuleFacts(finished: FinishedModules | null): string[] {
  if (finished === null) {
    return ['finished modules: not applicable, no finished-module state was supplied']
  }
  if (finished.length === 0) return ['finished modules: none']
  return [...finished]
    .sort((a, b) => byCodeUnit(a.name, b.name))
    .map(
      (m) =>
        `finished module: "${m.name}" was cut at ` +
        // An infrastructure module fulfils no spec, so it is recorded with none.
        (m.cutAt.length === 0
          ? 'no spec'
          : m.cutAt.map((spec) => `"${spec.id}" v${spec.version}`).join(', ')),
    )
}

const isAccepted = (accepted: AcceptedSpecs, id: string, version: number): boolean =>
  accepted.some((spec) => spec.id === id && spec.version === version)

const cutFromLabel = (contract: ContractArtifact): string =>
  contract.cutFrom ? `PLAN-${contract.cutFrom.plan} v${contract.cutFrom.version}` : '(none)'

// The fact says itself that it is no defect. Handed "duplicate claim" alone, a lane reviewer read it
// as one and returned a plan three rounds running for a shared claim the guide allows (inner panel,
// ticket 131, 2026-10-12).
const SHARED_CLAIM_NOTE = '(allowed: modules may share a spec, not a defect)'
const SHARED_VERIFICATION_NOTE = '(allowed: modules may share a scenario, not a defect)'

// A spec claimed by more than one module, as a fact naming the spec and every module claiming it.
// Sorted by spec id, and the module names sorted within each sentence, so the fact does not depend
// on the order of the module list.
function duplicateClaimFacts(modules: readonly ModuleEntry[]): string[] {
  const claimants = new Map<string, Set<string>>()
  for (const module of modules) {
    for (const ref of module.fulfills) {
      const names = claimants.get(ref.id) ?? new Set<string>()
      names.add(module.name)
      claimants.set(ref.id, names)
    }
  }

  return [...claimants.entries()]
    .filter(([, names]) => names.size > 1)
    .sort(([a], [b]) => byCodeUnit(a, b))
    .map(([id, names]) => {
      const claimedBy = [...names]
        .sort(byCodeUnit)
        .map((name) => `"${name}"`)
        .join(', ')
      return `duplicate claim: "${id}" is claimed by ${claimedBy} ${SHARED_CLAIM_NOTE}`
    })
}

// An ACCEPTED acceptance scenario that no module lists under `Verified by`, as one fact per
// scenario. `UC-S1-11`'s second clause of "A duplicate claim is a fact and not a gate", and a fact
// rather than a red for the reason `checkContract`'s header states: a scenario this cut verifies
// nowhere may be one it defers on purpose, and the names are compared as written (after
// `canonicalVerifiedBy`, which `checkContract` applies before calling this).
//
// The denominator is the accepted set and never the contract: asking the contract which scenarios
// exist would make it its own denominator, so a cut that lists one scenario and forgets nine would
// come back with nothing to say. `null` is therefore not the same as `[]` — `[]` means station 0
// accepted no scenario at all and every one of them is (vacuously) listed, `null` means nobody
// supplied the set and the check did not run, which is what the fact then says.
//
// Sorted and de-duplicated, so the facts do not depend on the order of either list.
function unlistedScenarioFacts(
  modules: readonly ModuleEntry[],
  acceptanceScenarios: readonly string[] | null,
): string[] {
  if (acceptanceScenarios === null) return [`unlisted scenario: ${NO_SCENARIO_SET}`]

  const listed = new Set(modules.flatMap((module) => module.verifiedBy))
  return [...new Set(acceptanceScenarios)]
    .filter((scenario) => !listed.has(scenario))
    .sort(byCodeUnit)
    .map((scenario) => `unlisted scenario: "${scenario}" is listed by no module under Verified by`)
}

/**
 * A `Verified by` cell has to name at least one acceptance scenario station 0 accepted. Every check
 * reading the cell looks a scenario up by name, so a cell naming none of them (a misspelling, or
 * entries joined by a separator `splitList` does not know) takes its module out of the glue check
 * (`UC-S1-9`) and leaves only `unlisted scenario` facts behind: the open step's glue duty would be
 * skipped without a word. No legitimate variant exists for a module verified by nothing that
 * exists, so it is red, the reading `UC-S1-11` gives "a name that resolves to nothing".
 *
 * A cell naming one accepted scenario beside an unknown one passes, and the unknown entry is a
 * fact: the module is verified by something real, and the extra entry may be a deliberate one.
 *
 * Not run, and said so, in two cases: no scenario set was supplied (`null`), or station 0 accepted
 * none (`[]`), where rule 1 still requires the cell to be filled and no cell could name a scenario,
 * so the red would be one no contract can put right. An empty cell is `module-field-missing`'s and
 * gets no second red here.
 */
function verifiedByFindings(
  modules: readonly ModuleEntry[],
  acceptanceScenarios: readonly string[] | null,
): { red: string[]; facts: string[] } {
  if (acceptanceScenarios === null) {
    return { red: [], facts: [`verified-by-unresolvable: ${NO_SCENARIO_SET}`] }
  }
  if (acceptanceScenarios.length === 0) {
    return {
      red: [],
      facts: ['verified-by-unresolvable: not checked, station 0 accepted no acceptance scenario'],
    }
  }

  const known = new Set(acceptanceScenarios)
  const red: string[] = []
  const facts: string[] = []
  modules.forEach((module, index) => {
    const unknown = module.verifiedBy.filter((scenario) => !known.has(scenario))
    if (unknown.length === 0) return
    const quoted = unknown.map((scenario) => `"${scenario}"`).join(', ')
    if (unknown.length === module.verifiedBy.length) {
      red.push(
        `verified-by-unresolvable: module ${label(module, index)} lists ${quoted} under Verified ` +
          'by, which names no accepted acceptance scenario; separate scenario names with "," or ' +
          '";" and write each as your context lists it: the scenario name, optionally followed ' +
          'by its own spec id in parentheses',
      )
      return
    }
    for (const scenario of unknown) {
      facts.push(
        `verified by: module ${label(module, index)} lists "${scenario}", which is no accepted ` +
          'acceptance scenario',
      )
    }
  })
  // Sorted, so the facts do not depend on row order, the same rule `red` follows in `checkContract`.
  facts.sort(byCodeUnit)
  return { red, facts }
}

// An acceptance scenario listed by more than one module under `Verified by`, as a fact naming the
// scenario and every module listing it. `UC-S1-11` names this a fact and not a gate, same as
// `duplicateClaimFacts` above and for the same reason: two modules verified by one scenario is a
// legitimate shape, not a defect. Sorted by scenario id, and the module names sorted within each
// sentence, so the fact does not depend on the order of the module list.
function duplicateVerificationFacts(modules: readonly ModuleEntry[]): string[] {
  const verifiers = new Map<string, Set<string>>()
  for (const module of modules) {
    for (const scenario of module.verifiedBy) {
      const names = verifiers.get(scenario) ?? new Set<string>()
      names.add(module.name)
      verifiers.set(scenario, names)
    }
  }

  return [...verifiers.entries()]
    .filter(([, names]) => names.size > 1)
    .sort(([a], [b]) => byCodeUnit(a, b))
    .map(([scenario, names]) => {
      const verifiedBy = [...names]
        .sort(byCodeUnit)
        .map((name) => `"${name}"`)
        .join(', ')
      return `duplicate verification: "${scenario}" is verified by ${verifiedBy} ${SHARED_VERIFICATION_NOTE}`
    })
}
