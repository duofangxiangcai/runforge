import type { ArtifactSet, UseCaseEntry } from './artifact-set'

/**
 * The index beside the repository files, not a second copy of the truth. The four artifacts
 * `compile` produces (see artifact-set.ts, parse.ts) live in the repository; this is what
 * addressing, the cross-round version comparison, and the gate view read instead of re-walking the
 * workspace on every access.
 *
 * `specs` carries only what those three consumers need — id, version, bodyHash — never `body`: a
 * projection that also held the spec text would invite a second place to read "what the spec says",
 * and the repository file is the only place that question may be answered from.
 *
 * `useCases` and `edgeCases` carry no hash: no version invariant covers them (they have no version
 * line, and `checkVersions` reads `specs` alone), so there is no cross-round question about their
 * text for a hash to answer. Their entries are carried whole because addressing reads them by id.
 *
 * See docs/superpowers/specs/2026-09-08-station-0-four-artifacts-design.md, "The artifacts: files
 * are the truth, the projection is an index".
 */
export interface Projection {
  workOrder: string
  round: number
  specs: Array<{ id: string; version: number; bodyHash: string }>
  useCases: UseCaseEntry[]
  edgeCases: UseCaseEntry[]
}

/**
 * Builds the projection for one round from the artifact set `compile` produced. Pure: nothing here
 * reads a clock, a store or anything but its three arguments — the guard in projection.spec.ts is
 * what keeps the writing seam this function feeds into that way too.
 */
export function projectionOf(workOrder: string, round: number, set: ArtifactSet): Projection {
  return {
    workOrder,
    round,
    specs: set.specs.map((spec) => ({
      id: spec.id,
      version: spec.version,
      bodyHash: spec.bodyHash,
    })),
    // Copied like `specs`: the projection is handed to a store, and sharing the set's arrays would
    // let a later change to the set rewrite what the stored index says.
    useCases: set.useCases.map((entry) => ({ ...entry })),
    edgeCases: set.edgeCases.map((entry) => ({ ...entry })),
  }
}
