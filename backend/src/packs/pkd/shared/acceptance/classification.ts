/**
 * UC-S0-4: "each step gets exactly one class". One existing definition matches -> `resolved`, none
 * -> `unresolved`, two or more -> `ambiguous`.
 */
export type StepClass = 'resolved' | 'unresolved' | 'ambiguous'

/**
 * One step of one acceptance scenario, addressed and classified.
 *
 * `matchCount` is kept beside the class rather than being discarded once the class is derived:
 * `resolved` and `ambiguous` differ only in whether it is 1 or greater, so a test that asserts the
 * count fails for a stated reason where one asserting the class fails for an inferred one.
 */
export interface ClassifiedStep {
  specId: string
  scenario: string
  stepIndex: number
  text: string
  matchCount: number
  class: StepClass
}

/**
 * The classification of every step of every acceptance scenario in one round. It travels beside the
 * artifact set, never inside it: `compile` is pure and classification reads the workspace.
 */
export type Classification = readonly ClassifiedStep[]
