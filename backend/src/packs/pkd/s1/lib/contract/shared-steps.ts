import { byCodeUnit } from '../../../shared/order.util'
import { GLUE_COLUMN } from '../../../shared/acceptance/glue'
import type { ModuleEntry } from './contract-artifact'
import { splitList } from './parse'
import { withCanonicalVerifiedBy } from './verified-by'

/**
 * One step of one accepted acceptance scenario, without its Gherkin keyword, with the scenario and
 * the spec it belongs to. Station 0's `ClassifiedStep` has this shape and more.
 */
export interface StepOfSpec {
  specId: string
  scenario: string
  text: string
}

/**
 * A step the scenarios of two or more modules carry, and the one module that writes its definition.
 *
 * Modules of one layer run in parallel, each on its own branch, and each module's contract-coverage
 * gate reads the step definitions of its own branch only. Left to themselves, every module defines
 * the step, and the combined layer then holds one copy per module, which cucumber-js reports as
 * ambiguous; or a module leaves it to another and is red on a branch where nobody defined it. Both
 * happened on the 2026-10-13 live run of ticket 119 (JobRun 14), so the owner is computed here,
 * once, and handed to station 1's facts, station 2's brief and station 2's gate alike.
 */
export interface SharedStep {
  // The step as a definition binds it: the text with every double-quoted value replaced.
  shape: string
  // Every distinct step text of that shape, sorted.
  texts: string[]
  owner: string
  // Every module whose scenarios carry the shape, the owner included, sorted.
  users: string[]
}

// A double-quoted value is what a cucumber expression's `{string}` binds, so two steps that differ
// only there share one definition. Single quotes are left alone: in step prose they are
// apostrophes (`the address component's default country`), not values.
const QUOTED_VALUE = /"[^"\n]*"/g

/** The step as a step definition binds it: its double-quoted values replaced by one placeholder. */
export function stepShape(text: string): string {
  return text.replace(QUOTED_VALUE, '"<value>"')
}

// How far down the cut a module sits: 0 when it depends on no module of the cut, otherwise one more
// than its deepest dependency. A module in a cycle (red at station 1 already) counts the edge that
// closes it as nothing rather than recursing forever.
function depths(modules: readonly ModuleEntry[]): Map<string, number> {
  const byName = new Map(modules.map((m) => [m.name, m]))
  const depth = new Map<string, number>()
  const visiting = new Set<string>()
  const measure = (name: string): number => {
    const known = depth.get(name)
    if (known !== undefined) return known
    const entry = byName.get(name)
    if (entry === undefined || visiting.has(name)) return -1
    visiting.add(name)
    const deepest = Math.max(-1, ...entry.dependsOn.map(measure))
    visiting.delete(name)
    depth.set(name, deepest + 1)
    return deepest + 1
  }
  for (const m of modules) measure(m.name)
  return depth
}

// A scenario is addressed by its spec and its name together: two specs may each carry a scenario of
// the same name.
const scenarioKey = (specId: string, name: string): string => JSON.stringify([specId, name])

/**
 * The modules of the cut a `Glue` cell names: the whole cell, or one of its comma or semicolon
 * entries, equal to a module name. Anything else (the dash a list cell spells "none" with, "this
 * module", a person) names no module. Exported for `checkContract`, which names the cells a
 * `shared-step-unordered` red asks to edit.
 */
export function glueModules(module: ModuleEntry, names: ReadonlySet<string>): string[] {
  const cell = (module.extra[GLUE_COLUMN] ?? '').trim()
  return [cell, ...splitList(cell)].filter((entry) => names.has(entry))
}

/**
 * The modules that use each accepted scenario, keyed by `scenarioKey`.
 *
 * A module uses a scenario it lists under `Verified by`, in either spelling station 1 accepts
 * (`withCanonicalVerifiedBy`). A scenario no module lists is used by every module fulfilling its
 * spec, the fallback the contract-coverage gate applies too (`scenariosVerifiedElsewhere`), so the
 * module a gate checks a step against is a user of it. A module a user names under `Glue` writes
 * the glue of that user's scenarios, so it uses them as well. `Fulfills` alone makes no module a
 * user of a scenario another module lists: on the 2026-10-14 live run of ticket 119 (JobRun 14) a
 * harness module had to claim a spec only to become the owner of its shared steps, and its brief
 * then handed it that spec's requirements as its own.
 */
function scenarioUsers(
  modules: readonly ModuleEntry[],
  steps: readonly StepOfSpec[],
): Map<string, Set<string>> {
  const scenarios = [
    ...new Map(steps.map((s) => [scenarioKey(s.specId, s.scenario), s])).values(),
  ].map((s) => ({ name: s.scenario, specId: s.specId }))
  const canonical = withCanonicalVerifiedBy(modules, scenarios)
  const names = new Set(modules.map((m) => m.name))
  const users = new Map<string, Set<string>>()
  for (const scenario of scenarios) {
    const listing = canonical.filter((m) => m.verifiedBy.includes(scenario.name))
    const direct =
      listing.length > 0
        ? listing
        : modules.filter((m) => m.fulfills.some((ref) => ref.id === scenario.specId))
    const all = new Set(direct.map((m) => m.name))
    for (const m of direct) for (const glue of glueModules(m, names)) all.add(glue)
    users.set(scenarioKey(scenario.specId, scenario.name), all)
  }
  return users
}

/**
 * The steps several modules share, each with the module that owns its definition.
 *
 * A module uses a step when a scenario it uses carries it (`scenarioUsers`). The owner is the
 * module the cut places first: the smallest dependency depth, so a user that depends on another
 * user always runs on a tree that already carries the owner's definition, and then the module name
 * in code-unit order. Never the row order: no contract rule reads it, and the same cut written in
 * another order must name the same owner. Whether every user really depends on the owner is
 * `checkContract`'s question (`shared-step-unordered`).
 */
export function sharedSteps(
  modules: readonly ModuleEntry[],
  steps: readonly StepOfSpec[],
): SharedStep[] {
  const usersByScenario = scenarioUsers(modules, steps)
  const byShape = new Map<string, { texts: Set<string>; users: Set<string> }>()
  for (const step of steps) {
    const shape = stepShape(step.text)
    const entry = byShape.get(shape) ?? { texts: new Set<string>(), users: new Set<string>() }
    entry.texts.add(step.text)
    for (const user of usersByScenario.get(scenarioKey(step.specId, step.scenario)) ?? []) {
      entry.users.add(user)
    }
    byShape.set(shape, entry)
  }

  const depth = depths(modules)
  const first = (a: string, b: string) =>
    (depth.get(a) ?? 0) - (depth.get(b) ?? 0) || byCodeUnit(a, b)
  return [...byShape.entries()]
    .filter(([, entry]) => entry.users.size > 1)
    .sort(([a], [b]) => byCodeUnit(a, b))
    .map(([shape, entry]) => ({
      shape,
      texts: [...entry.texts].sort(byCodeUnit),
      owner: [...entry.users].sort(first)[0],
      users: [...entry.users].sort(byCodeUnit),
    }))
}
