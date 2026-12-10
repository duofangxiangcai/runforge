import type { ModuleEntry } from './contract-artifact'

export interface GraphFindings {
  duplicateNames: string[]
  unresolvedDeps: Array<{ module: string; dependsOn: string }>
  cycles: string[][]
  rootCount: number
  width: number
  criticalPathLength: number
  moduleCount: number
}

// The corpus says both "every module depends only on modules cut before it" and "the harness does
// not check the order of the module list". Those two statements agree only if "before" means
// dependency order rather than table order: any acyclic graph admits a topological order, so
// "depends only on modules cut before it" and "the graph is acyclic" are the same statement.
// Therefore there is no forward-reference rule here: a module naming a dependency that appears
// later in the `modules` array is not a defect by itself, and `findCycles` below never looks at
// array position at all — only a genuine cycle is a defect. Do not "fix" this by adding a position
// check; that would contradict the corpus reading above.

// UC-S1-6: "the harness computes the root count, the width and the length of the critical path"
// and the module count. Only dependencies naming a module of THIS cut are edges -- a name that
// resolves to nothing is findUnresolvedDeps' finding, and treating it as an edge here would hide a
// root. A cyclic cut has no topological layering, so the layer-derived numbers are reported as 0
// rather than guessed: `cycles` is the finding that describes that cut, and inspectGraph's caller
// already reds on it.
function shapeOf(modules: readonly ModuleEntry[], cyclic: boolean) {
  const present = new Set(modules.map((m) => m.name))
  const edges = (m: ModuleEntry): string[] => m.dependsOn.filter((d) => present.has(d))
  const moduleCount = modules.length

  if (cyclic) return { rootCount: 0, width: 0, criticalPathLength: 0, moduleCount }

  const rootCount = modules.filter((m) => edges(m).length === 0).length

  // Layer each module at 1 + the deepest layer among its dependencies. The cut is acyclic here, so
  // a memoised walk terminates.
  const depth = new Map<string, number>()
  const byName = new Map(modules.map((m) => [m.name, m]))
  const layerOf = (name: string): number => {
    const cached = depth.get(name)
    if (cached !== undefined) return cached
    const m = byName.get(name)
    const deps = m === undefined ? [] : edges(m)
    const value = deps.length === 0 ? 1 : 1 + Math.max(...deps.map(layerOf))
    depth.set(name, value)
    return value
  }

  const layers = modules.map((m) => layerOf(m.name))
  const criticalPathLength = layers.length === 0 ? 0 : Math.max(...layers)
  const counts = new Map<number, number>()
  for (const layer of layers) counts.set(layer, (counts.get(layer) ?? 0) + 1)
  const width = counts.size === 0 ? 0 : Math.max(...counts.values())

  return { rootCount, width, criticalPathLength, moduleCount }
}

/**
 * Pure graph questions about a parsed contract's modules: names repeated, dependencies that name no
 * module in the list, and dependency cycles. Knows nothing about specs, markdown or which of these
 * findings is a red — a later unit combines this with spec-level rules to decide that.
 */
export function inspectGraph(modules: readonly ModuleEntry[]): GraphFindings {
  const duplicateNames = findDuplicateNames(modules)
  const cycles = findCycles(modules)
  const unresolvedDeps = findUnresolvedDeps(modules)
  return {
    duplicateNames,
    unresolvedDeps,
    cycles,
    ...shapeOf(modules, cycles.length > 0),
  }
}

function findDuplicateNames(modules: readonly ModuleEntry[]): string[] {
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  for (const m of modules) {
    if (seen.has(m.name)) duplicates.add(m.name)
    else seen.add(m.name)
  }
  return [...duplicates]
}

function findUnresolvedDeps(
  modules: readonly ModuleEntry[],
): Array<{ module: string; dependsOn: string }> {
  const knownNames = new Set(modules.map((m) => m.name))
  const unresolved: Array<{ module: string; dependsOn: string }> = []
  for (const m of modules) {
    for (const dep of m.dependsOn) {
      if (!knownNames.has(dep)) unresolved.push({ module: m.name, dependsOn: dep })
    }
  }
  return unresolved
}

// Plain depth-first search with a visiting set (`onStack`) for cycle detection. A dependency that
// names no known module is simply not an edge here — that is `findUnresolvedDeps`'s finding, not a
// reason to fail this search. Every root is visited once (`visited` guards against reprocessing a
// module already fully explored from an earlier root); a back edge into a node still `onStack`
// closes a cycle, reported as the stack slice from that node onward, self-dependency included.
function findCycles(modules: readonly ModuleEntry[]): string[][] {
  const knownNames = new Set(modules.map((m) => m.name))
  const adjacency = new Map<string, string[]>()
  for (const m of modules) {
    const edges = (adjacency.get(m.name) ?? []).concat(m.dependsOn.filter((d) => knownNames.has(d)))
    adjacency.set(m.name, edges)
  }

  const cycles: string[][] = []
  const visited = new Set<string>()
  const onStack = new Set<string>()
  const stack: string[] = []

  const visit = (name: string): void => {
    if (visited.has(name)) return
    if (onStack.has(name)) {
      const start = stack.indexOf(name)
      cycles.push(stack.slice(start))
      return
    }
    onStack.add(name)
    stack.push(name)
    for (const dep of adjacency.get(name) ?? []) {
      visit(dep)
    }
    stack.pop()
    onStack.delete(name)
    visited.add(name)
  }

  for (const name of knownNames) {
    visit(name)
  }

  return cycles
}
