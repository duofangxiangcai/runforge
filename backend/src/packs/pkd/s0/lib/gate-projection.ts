import type { GateArtifact } from '../../shared/prepanel/gate-artifact'
import type { ArtifactSet } from '../../shared/spec/artifact-set'

/**
 * Station 0's four artifacts, projected into what the shared pre-panel checks read.
 *
 * `availableScenarios` is never null here: station 0 always holds its acceptance list, so an empty
 * one means "this set has no scenarios" — a traceability failure station 0 reports under its own
 * cause — and never "we had nothing to check against". Station 1 is the caller that can be in the
 * second position.
 *
 * The two `referenced` lists are empty because a spec set points outward at nothing: it declares
 * specs and carries their scenarios, and the hop from a spec to its scenario stays station 0's own
 * `traceability-broken`, which is the hop `uc-s0-5.spec.ts` claims.
 */
export function artifactSetToGate(set: ArtifactSet): GateArtifact {
  return {
    documents: set.specs.map((spec) => ({ id: spec.id, text: spec.body })),
    declaredSpecIds: set.specs.map((spec) => spec.id),
    referencedSpecIds: [],
    availableScenarios: set.acceptance.map((scenario) => ({
      specId: scenario.specId,
      name: scenario.name,
    })),
    referencedScenarios: [],
  }
}
