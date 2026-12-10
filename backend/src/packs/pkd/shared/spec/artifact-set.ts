/**
 * Station 0 compiles the agent's workspace files into four separate artifacts: specs, acceptance
 * scenarios, a use-case list and an edge-case list, plus reviewer notes. This module holds the
 * shapes only — see parse.ts for the pure function that produces them.
 *
 * See docs/superpowers/specs/2026-09-08-station-0-four-artifacts-design.md, "The artifacts: files
 * are the truth, the projection is an index".
 */

/**
 * One spec, as station 0 hands it downstream. `body` is the spec text after its ID heading,
 * unchanged. `bodyHash` excludes the version line: it answers "did the text change", and a version
 * raise with no text change must not read as a text change.
 */
export interface Spec {
  id: string
  version: number
  body: string
  bodyHash: string
  /**
   * Set on a spec the agent proposes in answer to its own level 4 question (`Proposed: pending
   * ESCALATION <n>`): the position of that question among the attempt's `ESCALATION` lines. The
   * person at the gate accepts the set with or without it (`../gates/proposed-specs.ts`). Absent on
   * every other spec.
   */
  proposedFor?: number
}

/**
 * One entry of the use-case list or the edge-case list, addressable on its own — reading it never
 * requires reading its neighbours.
 */
export interface UseCaseEntry {
  id: string
  text: string
}

/**
 * One Gherkin scenario tied to the spec it proves. `literalInput`/`literalExpected` are `null`
 * when the scenario carries no literal example value.
 */
export interface AcceptanceScenario {
  specId: string
  name: string
  steps: string[]
  literalInput: string | null
  literalExpected: string | null
}

/** The four artifacts station 0 delivers for one round. */
export interface ArtifactSet {
  specs: Spec[]
  acceptance: AcceptanceScenario[]
  useCases: UseCaseEntry[]
  edgeCases: UseCaseEntry[]
  reviewerNotes: string
}

/** The shape the attempt bundle yields: one file, as the agent wrote it into the workspace. */
export interface WorkspaceFile {
  path: string
  content: string
}

/**
 * A compile that cannot resolve a spec set is a named failure, never an empty set that reads as
 * success (see the design record, "The round": "a compile that cannot resolve a spec set is a
 * named failure, never an empty set that passes").
 *
 * - `no-specs` — the workspace holds no spec markdown file.
 * - `unparseable-spec` — a spec file exists but its ID heading or version line does not parse.
 * - `use-case-list-folded-into-prose` — the use-case list is its own artifact of addressable
 *   entries; a non-empty spec set with zero use-case entries is this, with no separate checker
 *   (the corpus's open question 1, ruled in the design record).
 * - `missing-artifact` — one of the other three artifacts (acceptance, edge cases, reviewer
 *   notes) is empty.
 */
export type CompileFailure =
  | 'no-specs'
  | 'unparseable-spec'
  | 'use-case-list-folded-into-prose'
  | 'missing-artifact'

// Exactly two keys on the failure branch — no waiver, force or override field. One claim in
// uc-s0-2.spec.ts asserts this shape directly.
export type CompileResult = { ok: true; set: ArtifactSet } | { ok: false; cause: CompileFailure }
