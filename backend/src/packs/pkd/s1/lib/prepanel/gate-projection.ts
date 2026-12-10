import type { GateArtifact, ScenarioRef } from '../../../shared/prepanel/gate-artifact'
import type { PlanArtifact } from '../compile/plan-artifact'
import type { ContractArtifact } from '../contract/contract-artifact'
import {
  withCanonicalVerifiedBy,
  type AcceptanceScenarios,
  type AcceptedSpecs,
} from '../contract/checks'

/**
 * Station 1's plan and contract, projected into what the shared pre-panel checks read.
 *
 * THIS FUNCTION ONLY SAYS WHAT IS THERE. What a missing field means for the round is
 * `./shared-phase.ts`'s question, and it answers it the way station 1 answers it everywhere else: a
 * check whose input this round lacks is a recorded fact, never a red. Read that file before
 * changing a `null` here into anything else.
 *
 * `declaredSpecIds` is `null` where station 0 has a list, and that is a load-bearing difference
 * between the two callers. A station 1 round can still arrive with `accepted === null` —
 * `Station1PanelFn`'s signature says so — and then there is nothing to resolve a spec reference
 * against. That is NOT an empty set of accepted specs; it is the absence of the material.
 *
 * What HAS changed: `null` is no longer what a production round normally carries. The
 * `accepted-specs` preload source has a producer on both ends now and
 * `PRELOAD_SOURCES_WITHOUT_PRODUCER` is empty, so `station1-round.service.ts` sends a real set and
 * the rules reading this field run. `null` has gone back to meaning the one thing it always said —
 * this round could not be told what station 0 accepted — rather than describing every round.
 *
 * `availableScenarios` is the accepted acceptance scenarios, spec and name each, exactly when
 * `acceptanceScenarios` was supplied, and `null` exactly when it was not. It is station 0's list,
 * never the contract's: the contract is the artifact under judgement, and letting it supply its own
 * denominator would be the waiver the gate exists to prevent. `null` keeps saying what it says for
 * `declaredSpecIds`: this round could not be told what was accepted.
 *
 * From WP-38.7 fix round 1 until the live route walk of 2026-10-08 the field
 * was `null` UNCONDITIONALLY, because how a `Verified by` cell addresses an accepted scenario was
 * unsettled in two halves. Both are settled now, and the ruling is recorded here because this is
 * where the edit happens:
 *
 * - THE SPELLING (settled 2026-10-06, `withCanonicalVerifiedBy`): a cell names a scenario by its
 *   bare name as station 0 accepted it, or as the context lists it, `<name> (<specId>)` with the
 *   scenario's OWN spec id. Anything else resolves to no scenario.
 * - THE PAIRING (settled 2026-10-08): a resolved cell references the scenario under the spec
 *   station 0 accepted it under, never under the module's `Fulfills`. `Fulfills` says what a module
 *   implements, and which spec's scenario exercises a module is a different question. The context
 *   already names that spec beside every scenario, and the parenthesised spelling above is resolved
 *   against it.
 *
 * A cell that resolves to no accepted scenario is NOT a reference here. Judging it is
 * `checkContract`'s (`verifiedByFindings`), and that check has ruled both shapes already: a cell
 * naming no accepted scenario at all is red (`verified-by-unresolvable`), and an unknown entry
 * beside a real one is a fact, because the extra entry may be deliberate. Projecting the unknown
 * entry would turn that fact into a `missing-scenario` red and the red into two reds for one defect.
 *
 * Rejected, with the reason each one lost:
 *
 * - The cross-product of each module's `fulfills` and its `verifiedBy` (what this function built
 *   before). A module claiming two specs and verified by a scenario of one of them reds under the
 *   other, a red for a legitimate shape that no contract could clear.
 * - "The scenario must be accepted under at least one spec the module claims". It would be a new red
 *   over a shape with a legitimate variant, an integration module verified by a scenario of a spec
 *   it does not implement, and `UC-S1-11` makes such findings facts, never gates.
 * - Keeping the field `null`. The rule never ran, and the fact naming that absence ("how a
 *   'Verified by' cell names one is unsettled") reached the panel as a description of the
 *   contract. A live walk shows the result: the completeness
 *   and correctness lanes raised it as a major finding against every plan, in four of five rounds,
 *   and no plan could clear it.
 *
 * Under this ruling `missing-scenario` cannot red on a station-1 projection: every reference is
 * built from a scenario that exists. That is the ruling, not an accident, because the per-cell
 * judgement already runs in `checkContract`, against the same scenarios and the same spelling. It
 * is not the unfailable rule `documents` below warns about either: nothing is synthesised, the
 * references are the contract's own cells, and the cells this rule cannot judge are judged, and
 * can red, one check over. What the rule adds here is what it adds at station 0: the shared table
 * runs whole, and no `not checked` fact reaches the panel about a check that has in fact been done.
 *
 * `documents`: the two prose sources this projection can genuinely reach, carrying exactly what the
 * artifacts contain — no synthesised prefix. `plan.because` is the only free-text field
 * `PlanArtifact` carries after parsing — everything else on it is a table row, a yes/no verdict, or
 * a fixed-vocabulary name. `ContractArtifact` carries no prose field at all, so its document is a
 * rendering of the one thing it does have: which module claims which spec. `template-mismatch` is
 * NOT one of the shared rules that reads these anymore (WP-38.7 fix round 1): "the template" is per
 * artifact type, and station 1's plan/contract carry no `Ticket:` trailer by their own template
 * (`station1/guide/station1.guide.md`) — station 0 owns that check for its own artifact now. An
 * earlier version of this function prefixed each document with a synthesised `Ticket: <work order
 * id>` line so the (then-shared) rule would pass; that made the check UNFAILABLE for this caller,
 * which is worse than the unconditional red it replaced — an unconditional red is at least visible.
 * See the task report for the full account.
 */
export function planAndContractToGate(
  plan: PlanArtifact,
  contract: ContractArtifact,
  accepted: AcceptedSpecs | null,
  acceptanceScenarios: AcceptanceScenarios | null = null,
): GateArtifact {
  const workOrder = contract.workOrder ?? plan.workOrder ?? 'unknown-work-order'

  const contractText = contract.modules
    .map((module) => `${module.name}: fulfills ${module.fulfills.map((ref) => ref.id).join(', ')}`)
    .join('\n')

  // Each resolved cell under the spec station 0 accepted the scenario under (see the pairing ruling
  // above). A name accepted under two specs references both. Without a scenario set nothing
  // resolves, and there is nothing to reference.
  const referencedScenarios: ScenarioRef[] =
    acceptanceScenarios === null
      ? []
      : withCanonicalVerifiedBy(contract.modules, acceptanceScenarios).flatMap((module) =>
          module.verifiedBy.flatMap((name) =>
            acceptanceScenarios
              .filter((scenario) => scenario.name === name)
              .map((scenario) => ({ specId: scenario.specId, name })),
          ),
        )

  return {
    documents: [
      { id: `${workOrder}:plan`, text: plan.because },
      { id: `${workOrder}:contract`, text: contractText },
    ],
    declaredSpecIds: accepted === null ? null : accepted.map((spec) => spec.id),
    referencedSpecIds: contract.modules.flatMap((module) => module.fulfills),
    availableScenarios:
      acceptanceScenarios === null
        ? null
        : acceptanceScenarios.map((scenario) => ({ specId: scenario.specId, name: scenario.name })),
    referencedScenarios,
  }
}
