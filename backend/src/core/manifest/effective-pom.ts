import type { PomDependency, PomModel, PomParent } from './pom'

// What a pom declares once its parent chain is merged (design record 2026-11-04, §7.1): inherited
// coordinates, properties merged nearest-wins, `${property}` interpolated in the pom's own context,
// and the version a dependency without one takes from a managed entry of the chain. Maven's own
// model builder does more (profiles, plugin management, BOM contents, settings); the scan needs only
// the coordinates that lead from one repository to another, and this is the subset that finds them.
// Pure: locating a parent (in the same repository or in another one) is the caller's.

// A parent chain longer than this is cut and reported; real chains are three to five long.
export const MAX_PARENT_DEPTH = 10
// How deep `${a}` may refer to `${b}` that refers to `${c}` ...
const MAX_REFERENCE_DEPTH = 10
// How many references one value may resolve in total: `${a}` = `${b}${b}`, `${b}` = `${c}${c}` ...
// doubles on every level, and this bounds it long before it hurts.
const MAX_REPLACEMENTS = 200
const MAX_VALUE_LENGTH = 2_000

export interface Interpolated {
  value: string
  // The property names that could not be resolved (unknown, a cycle, or a guard hit), sorted.
  unresolved: string[]
}

const REFERENCE = /\$\{([^${}]+)\}/g

/** `${name}` replaced through `lookup`, recursively, with depth, cycle and expansion guards. */
export function interpolate(
  value: string,
  lookup: (key: string) => string | undefined,
): Interpolated {
  const unresolved = new Set<string>()
  const budget = { left: MAX_REPLACEMENTS }
  const walk = (text: string, stack: readonly string[]): string =>
    text.replace(REFERENCE, (whole, rawKey: string) => {
      const key = rawKey.trim()
      if (stack.includes(key) || stack.length >= MAX_REFERENCE_DEPTH || budget.left <= 0) {
        unresolved.add(key)
        return whole
      }
      const raw = lookup(key)
      if (raw === undefined) {
        unresolved.add(key)
        return whole
      }
      budget.left--
      const resolved = walk(raw, [...stack, key])
      if (resolved.length > MAX_VALUE_LENGTH) {
        unresolved.add(key)
        return whole
      }
      return resolved
    })
  return { value: walk(value, []), unresolved: [...unresolved].sort() }
}

export interface LocatedPom {
  project: string
  path: string
  pom: PomModel
}

export interface ParentChain {
  // Nearest parent first.
  ancestors: LocatedPom[]
  // Why the chain ended before a pom without a parent: a parent no indexed pom produces, a parent
  // already in the chain, or the depth guard.
  stop?: 'external' | 'cycle' | 'depth'
  // The parent coordinates no indexed pom produces, when `stop` is `external`.
  external?: PomParent
}

const coordinateKey = (groupId: string | undefined, artifactId: string): string =>
  `${groupId ?? ''}:${artifactId}`

/** The parent chain of `start`, each parent found by `locate`, with cycle and depth guards. */
export function parentChain(
  start: LocatedPom,
  locate: (parent: PomParent, child: LocatedPom) => LocatedPom | undefined,
  maxDepth = MAX_PARENT_DEPTH,
): ParentChain {
  const seen = new Set([
    coordinateKey(start.pom.groupId ?? start.pom.parent?.groupId, start.pom.artifactId),
  ])
  const ancestors: LocatedPom[] = []
  let current = start
  while (current.pom.parent) {
    const parent = current.pom.parent
    if (ancestors.length >= maxDepth) return { ancestors, stop: 'depth' }
    const key = coordinateKey(parent.groupId, parent.artifactId)
    if (seen.has(key)) return { ancestors, stop: 'cycle' }
    const found = locate(parent, current)
    if (!found) return { ancestors, stop: 'external', external: parent }
    seen.add(key)
    ancestors.push(found)
    current = found
  }
  return { ancestors }
}

export interface ResolvedDependency extends PomDependency {
  section: 'dependencies' | 'dependencyManagement'
  // An import-scope entry of `<dependencyManagement>`: a BOM.
  bom: boolean
  // Where the version came from: written on the entry, or a managed entry of the chain.
  versionFrom?: 'declared' | 'managed'
}

export interface EffectivePom {
  groupId?: string
  artifactId: string
  version?: string
  packaging: string
  parent?: PomParent
  modules: string[]
  // The pom's OWN declarations, interpolated: what the inherited ones lead to is the parent's.
  dependencies: ResolvedDependency[]
  managed: ResolvedDependency[]
  // Every property name this pom's own declarations could not resolve, sorted.
  unresolved: string[]
}

function contextOf(
  pom: PomModel,
  ancestors: readonly PomModel[],
): (key: string) => string | undefined {
  const props = Object.create(null) as Record<string, string>
  for (const a of [...ancestors].reverse()) Object.assign(props, a.properties)
  Object.assign(props, pom.properties)
  const builtins = Object.create(null) as Record<string, string | undefined>
  const project: Record<string, string | undefined> = {
    groupId: pom.groupId ?? pom.parent?.groupId,
    artifactId: pom.artifactId,
    version: pom.version ?? pom.parent?.version,
    packaging: pom.packaging,
    'parent.groupId': pom.parent?.groupId,
    'parent.artifactId': pom.parent?.artifactId,
    'parent.version': pom.parent?.version,
  }
  for (const [key, value] of Object.entries(project)) {
    builtins[`project.${key}`] = value
    // The deprecated Maven 2 spelling, still found in old poms.
    builtins[`pom.${key}`] = value
  }
  return (key) => builtins[key] ?? props[key]
}

/** The pom's own declarations with the merged parent chain applied; `ancestors` nearest first. */
export function effectivePom(pom: PomModel, ancestors: readonly PomModel[]): EffectivePom {
  const lookup = contextOf(pom, ancestors)
  const unresolved = new Set<string>()
  const resolve = (value: string | undefined): string | undefined => {
    if (value === undefined) return undefined
    const out = interpolate(value, lookup)
    out.unresolved.forEach((u) => unresolved.add(u))
    return out.value
  }
  const groupId = resolve(pom.groupId ?? pom.parent?.groupId)
  const version = resolve(pom.version ?? pom.parent?.version)
  const artifactId = resolve(pom.artifactId) ?? pom.artifactId
  const entry = (d: PomDependency, section: ResolvedDependency['section']): ResolvedDependency => {
    const out: ResolvedDependency = {
      ...d,
      groupId: resolve(d.groupId) ?? d.groupId,
      artifactId: resolve(d.artifactId) ?? d.artifactId,
      section,
      bom: section === 'dependencyManagement' && d.scope === 'import',
    }
    if (d.version !== undefined) {
      out.version = resolve(d.version)
      out.versionFrom = 'declared'
    }
    return out
  }
  const managed = pom.managedDependencies.map((d) => entry(d, 'dependencyManagement'))
  // The managed versions a dependency without one may take: its own first, then the chain's,
  // nearest first, each interpolated in THIS pom's context as Maven's inheritance does.
  const managedVersion = (groupId: string, artifactId: string): string | undefined => {
    for (const source of [pom, ...ancestors]) {
      const m = source.managedDependencies.find(
        (d) =>
          d.scope !== 'import' &&
          d.version !== undefined &&
          interpolate(d.groupId, lookup).value === groupId &&
          interpolate(d.artifactId, lookup).value === artifactId,
      )
      if (m) return resolve(m.version)
    }
    return undefined
  }
  const dependencies = pom.dependencies.map((d) => {
    const out = entry(d, 'dependencies')
    if (out.version === undefined) {
      const v = managedVersion(out.groupId, out.artifactId)
      if (v !== undefined) {
        out.version = v
        out.versionFrom = 'managed'
      }
    }
    return out
  })
  const parent = pom.parent
    ? { ...pom.parent, version: resolve(pom.parent.version) ?? pom.parent.version }
    : undefined
  return {
    ...(groupId !== undefined ? { groupId } : {}),
    artifactId,
    ...(version !== undefined ? { version } : {}),
    packaging: pom.packaging,
    ...(parent ? { parent } : {}),
    modules: [...pom.modules],
    dependencies,
    managed,
    unresolved: [...unresolved].sort(),
  }
}
