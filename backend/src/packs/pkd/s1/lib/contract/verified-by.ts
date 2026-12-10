import type { ModuleEntry } from './contract-artifact'

/**
 * The acceptance scenarios station 0 accepted, name and spec per scenario: the denominator of every
 * `Verified by` check. The spec is carried beside the name because the planning agent's context
 * lists each scenario as `<name> (<specId>)`, and an entry copied in that form is resolved against
 * the pair (`canonicalVerifiedBy`). Structurally a subset of station 0's `AcceptanceScenario`,
 * declared here so this unit stays free of station 0's storage shape.
 *
 * Its own file rather than `checks.ts`, which re-exports it: `shared-steps.ts` reads a `Verified by`
 * cell the same way, and `checks.ts` imports `shared-steps.ts`.
 */
export type AcceptanceScenarios = ReadonlyArray<{ name: string; specId: string }>

// A `Verified by` entry ending in one parenthesised token, the spelling the context renders every
// accepted scenario in. The name is everything before the last `(`, so a scenario name that itself
// contains parentheses keeps them.
const WITH_SPEC_ID = /^(.*\S)\s*\(\s*([^()\s]+)\s*\)$/
const CODE_SPAN = /^`([^`]+)`$/

/**
 * The bare scenario name a `Verified by` entry stands for, or the entry unchanged when it stands
 * for none. Two spellings resolve: the scenario's name exactly as station 0 accepted it, and that
 * name followed by the scenario's OWN spec id in parentheses, which is how the context lists it and
 * how the guide's rule 13 tells the agent to write it. A spec id that is not the scenario's own
 * names a scenario station 0 never accepted under that spec, so the entry stays unresolved and the
 * checks treat it as the unknown name it is. The stable scenario id (`<specId>#<slug>`) is not a
 * spelling of this cell: the contract format names scenarios, and the context never shows the id.
 */
export function canonicalVerifiedBy(entry: string, scenarios: AcceptanceScenarios): string {
  if (scenarios.some((scenario) => scenario.name === entry)) return entry
  // One code span around the whole entry is quoting, not part of the name: it is how a scenario
  // name holding a comma or semicolon survives `splitList`, which cuts a list cell there (L-0221,
  // ticket 157). The quoted name resolves by the same two spellings, or the entry stays as written.
  const quoted = CODE_SPAN.exec(entry)
  if (quoted !== null) {
    const name = canonicalVerifiedBy(quoted[1].trim(), scenarios)
    return scenarios.some((scenario) => scenario.name === name) ? name : entry
  }
  const match = WITH_SPEC_ID.exec(entry)
  if (match === null) return entry
  const [, name, specId] = match
  return scenarios.some((scenario) => scenario.name === name && scenario.specId === specId)
    ? name
    : entry
}

// The modules with every `Verified by` entry in its canonical spelling. Without a scenario set
// nothing can be resolved, and the entries stay as written. Exported for the shared pre-panel
// projection (`../prepanel/gate-projection.ts`), which has to name the same scenario this check does.
export function withCanonicalVerifiedBy(
  modules: readonly ModuleEntry[],
  scenarios: AcceptanceScenarios | null,
): readonly ModuleEntry[] {
  if (scenarios === null) return modules
  return modules.map((module) => ({
    ...module,
    verifiedBy: module.verifiedBy.map((entry) => canonicalVerifiedBy(entry, scenarios)),
  }))
}
