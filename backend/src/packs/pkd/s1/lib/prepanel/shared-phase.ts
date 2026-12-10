import { runSharedChecks } from '../../../shared/prepanel/run'
import { SHARED_RULES, type RuleNeed, type SharedRule } from '../../../shared/prepanel/rules'
import type { PrePanelVerdict } from '../../../shared/prepanel/result'
import type { PlanArtifact } from '../compile/plan-artifact'
import type { ContractArtifact } from '../contract/contract-artifact'
import type { AcceptanceScenarios, AcceptedSpecs } from '../contract/checks'
import { planAndContractToGate } from './gate-projection'

/**
 * TWO DIFFERENT ABSENCES, AND ONLY ONE OF THEM IS RED.
 *
 * - A check whose input is missing FOR THIS ROUND is RED under `check-unrunnable`. That is this
 *   package's own ruling (design record §3) and it stands: a checker that has quietly broken must
 *   not buy a model call, and the round after it is fixed runs the check again.
 * - A check whose PRODUCER DOES NOT EXIST YET in the pipeline is a FACT. Red there is not
 *   fail-closed, it is a permanently dead gate: no plan, no contract and no accepted set can ever
 *   satisfy it, so every station-1 round returns red at pre-panel and the panel is never reached
 *   again — while the authoring Agent is handed a cause that means "fix the harness" and can act on
 *   none of it.
 *
 * Station 1 had already ruled that way for its own checks, and this function follows that ruling
 * rather than contradicting it. `checkContract` (`../contract/checks.ts`) skips its accepted-specs
 * checks when `accepted === null` and records what it did not check:
 *
 *   "Named rather than assumed, and neither alternative is acceptable: red would fail a round for
 *   something no plan and no contract can put right, and a silent pass would make the absence
 *   indistinguishable from a clean result."
 *
 * Quoted as written. The RULING is what is being followed here: an absence is named, never red and
 * never silent, whichever absence it happens to be. (This quotation used to carry a note that its
 * first clause had expired — the clause is gone from the original now, so the note went with it.)
 *
 * Both nullable projection fields are now in the same state — `planAndContractToGate` derives
 * both, and each is `null` exactly when its material did not reach this round:
 *
 * - `declaredSpecIds` is `null` exactly when `accepted === null`. The `accepted-specs` preload
 *   source has a producer (station 0 records what the human accepted, the engine reads it back for
 *   the job run being dispatched), so a production round arrives with a real set and the rules
 *   needing this field RUN.
 * - `availableScenarios` is `null` exactly when `acceptanceScenarios === null`. The names come from
 *   `AcceptedSpecsMaterial.acceptance`, the same scenarios `Station1RoundService` hands to
 *   `checkContract`, so a production round runs `contract-scenarios` too.
 *
 * `availableScenarios` stayed `null` unconditionally until 2026-10-08, because how a `Verified by`
 * cell addresses an accepted scenario was unsettled, in spelling and in pairing. Wiring it up under
 * the cross-product pairing the projection then built would have made every contract whose module
 * claims two specs red at pre-panel. Both halves are ruled now, and the ruling and the alternatives
 * it rejected are recorded where the edit happens, on `planAndContractToGate`
 * (`./gate-projection.ts`). Read it before changing how `referencedScenarios` is built: a pairing
 * that reds a legitimate contract shape turns this phase into a dead gate again.
 *
 * Keeping the field `null` was not free either, and that is why it was settled rather than left.
 * The fact naming the skipped rule said the scenarios "do not reach this projection" and that the
 * cell's naming was "unsettled". The panel read that as a defect of the contract, raised it as a
 * major finding, and no plan could clear it (live walk).
 *
 * `checkContract`'s own unlisted-scenario finding stays a FACT and not a red: a scenario no module
 * lists may be one the cut defers on purpose, which is a person's judgement, not the round's.
 */

// One sentence per unmet need, in `checkContract`'s own `not checked` vocabulary so the two halves
// of station 1's pre-panel phase read alike in the facts the panel is handed. Each names the only
// reason its field can be `null` now: the material did not reach this round. The scenario sentence
// is `checkContract`'s own `NO_SCENARIO_SET`, word for word.
const NOT_CHECKED: Record<RuleNeed, string> = {
  declaredSpecIds: 'not checked, no accepted spec set was supplied',
  availableScenarios: 'not checked, no acceptance scenario set was supplied',
}

/**
 * The shared pre-panel phase as station 1 runs it: the shared table minus the rules whose input did
 * not reach this round, plus one fact per rule that did not run and why.
 *
 * Derived from the projection rather than from `accepted` directly, so whenever a field is not
 * `null`, the rules reading it run with no edit here.
 */
export function runStation1SharedChecks(
  plan: PlanArtifact,
  contract: ContractArtifact,
  accepted: AcceptedSpecs | null,
  // The scenarios `checkContract` resolves `Verified by` cells against: the denominator of
  // `contract-scenarios`, and what the projection spells each cell against. Optional: a caller that
  // has none gets that rule skipped and named in `facts`.
  acceptanceScenarios: AcceptanceScenarios | null = null,
): PrePanelVerdict {
  const artifact = planAndContractToGate(plan, contract, accepted, acceptanceScenarios)
  const unproduced = new Set(
    (Object.keys(NOT_CHECKED) as RuleNeed[]).filter((need) => artifact[need] === null),
  )

  const notRun = (rule: SharedRule): RuleNeed[] => rule.needs.filter((need) => unproduced.has(need))
  const skipped = SHARED_RULES.filter((rule) => notRun(rule).length > 0)
  const ran = SHARED_RULES.filter((rule) => notRun(rule).length === 0)

  const verdict = runSharedChecks(artifact, ran)
  return {
    ...verdict,
    facts: [
      ...verdict.facts,
      ...skipped.flatMap((rule) => notRun(rule).map((need) => `${rule.id}: ${NOT_CHECKED[need]}`)),
    ],
  }
}
