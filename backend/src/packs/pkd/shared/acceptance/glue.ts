import type { Classification, ClassifiedStep } from './classification'

/**
 * The contract column naming who writes a scenario's missing glue.
 *
 * It rides the contract parser's `extra` carry-through rather than becoming a typed field: the
 * parser keeps an unrecognised column keyed by its header, so this needs no change to `ModuleEntry`
 * and no edit inside the contract cell.
 */
export const GLUE_COLUMN = 'Glue'

/**
 * The steps that make station 2 red.
 *
 * UC-S0-4: "Given a step with the class unresolved or ambiguous, When station 2 runs its static
 * gates, Then the step is red there". Both classes, never `resolved`.
 *
 * This is the predicate and nothing more. Turning it into a gate verdict belongs to whoever owns
 * `harness/gate/**` -- see the design record, "Where the reds land".
 */
export function redUnresolvedSteps(classification: Classification): readonly ClassifiedStep[] {
  return classification.filter((step) => step.class !== 'resolved')
}
