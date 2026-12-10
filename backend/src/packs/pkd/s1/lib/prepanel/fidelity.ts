import type { ContractArtifact, ModuleEntry, SpecRef } from '../contract/contract-artifact'
import { oneLine } from '../../../shared/text'

/**
 * An accepted spec WITH its text. Declared here rather than reusing `AcceptedSpecs`
 * (`../contract/checks.ts`), which is `{ id, version }[]` and says so in four comments that rest on
 * it -- widening that type would put a body on every call site that only ever wanted an id.
 *
 * Structurally what `AcceptedSpecsMaterial.specs` already is (`harness/context/context-mounter.ts`),
 * so the round service passes its own material straight in.
 */
export interface CitedSpecText {
  id: string
  version: number
  body: string
}

// Same wording as `checks.ts`'s own `NOT_CHECKED`, and for the same reason it exists there: a check
// that did not run must say so rather than leaving its absence indistinguishable from a clean pass.
const NOT_CHECKED = 'not checked, no accepted spec set was supplied'

// One line per fact, because `station1Material` renders each as a `- ` bullet. The spec text
// is carried WHOLE and merely unwrapped -- not truncated. A shortened spec in front of the panel is
// the same defect this check exists to close, one step smaller: the panel would again be judging a
// claim against text it cannot fully see.

const claimOf = (module: ModuleEntry, ref: SpecRef): string =>
  `module "${module.name}" claims ${ref.id}${ref.version === null ? '' : ` v${ref.version}`}`

/**
 * `UC-S1-15`: put the cited spec's own text beside the claim that cites it.
 *
 * **Facts, never reds.** Whether a module's four fields MEAN what the spec says is a reading, not a
 * computation, and a mechanical check that guessed at it would be red wherever a legitimate variant
 * exists -- the posture `UC-S1-11` fixes for this station and the reason the panel exists. Every
 * other contract check reads the spec id as a string: the graph checks resolve it, `spec-uncovered`
 * counts it, `fulfills-unaccepted-version` compares it against what station 0 accepted. None of them
 * reads the spec. So a contract built on a MISREAD spec passes all of them, is implemented at
 * station 2, is judged against the same misread contract at station 3, and arrives at station 4 as a
 * change that satisfies everything anybody wrote down (`s4-station-4.md`, `UC-S4-4`).
 *
 * **It re-decides nothing.** A cited spec that station 0 never accepted, and an accepted spec no
 * module claims, are already red in `checkContract`. This reports what it could not resolve and
 * leaves the verdict to the check that owns it; two checkers reding one fact would give the
 * authoring agent one defect written twice.
 *
 * **Version matching is by id, not by id AND version.** A claim citing v1 of a spec accepted at v2
 * is a `fulfills-unaccepted-version` red elsewhere, and answering it here with "text not resolved"
 * as well would hide the accepted text from the panel exactly when the panel most needs to see how
 * far the two have drifted. The fact names both versions when they differ, so the drift is visible
 * rather than silently reconciled.
 */
export function contractFidelityFacts(
  contract: ContractArtifact,
  specs: readonly CitedSpecText[] | null,
): string[] {
  if (specs === null) return [`spec-fidelity: ${NOT_CHECKED}`]

  const claims = contract.modules.flatMap((module) =>
    module.fulfills.map((ref) => ({ module, ref })),
  )
  // Said out loud rather than left as an empty stretch of the fact list. `spec-uncovered` reds the
  // accepted specs nobody claimed; this says the pairing ran and had nothing to pair, which is a
  // different sentence and the one a reader of these facts is owed.
  if (claims.length === 0) {
    return ['spec-fidelity: no module of this contract claims a spec']
  }

  const byId = new Map(specs.map((spec) => [spec.id, spec]))
  return claims.map(({ module, ref }) => {
    const spec = byId.get(ref.id)
    if (spec === undefined) {
      return (
        `spec-fidelity: ${claimOf(module, ref)}, whose text this round could not resolve — ` +
        'it is not in the accepted set'
      )
    }
    const drift =
      ref.version !== null && ref.version !== spec.version
        ? ` (the accepted version is v${spec.version})`
        : ''
    return `spec-fidelity: ${claimOf(module, ref)}${drift} — ${oneLine(spec.body)}`
  })
}
