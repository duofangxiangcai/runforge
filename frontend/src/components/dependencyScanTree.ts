import type { ProjectRepoRole } from '@/stores/projects'
import type {
  ExternalLeaf,
  ScanEdge,
  ScanNode,
  ScanResult,
  ScanRoot,
} from '@/stores/dependencyScan'
import { byName, splitRepoPath } from './projectSetRows'

// The dependency scan's result as the dialog's list (design record 2026-11-04, §7.1): each
// repository once, under the repository that first led to it, with the edges that did, and the
// selection the admin saves. External or unknown coordinates (third-party Maven artifacts, npm
// packages, or a house artifact whose project the index did not read) are no repository the project
// can hold, so a row folds them away instead of listing them as rows. Pure, so the rules are tested
// without mounting the dialog.

export interface ScanRow {
  project: string
  // Nesting below the start repository the row was reached from.
  depth: number
  node: ScanNode
  // Set on a start repository: the ref it was read at.
  root?: ScanRoot
  // The edges from the row's parent to this repository (one per kind).
  incoming: ScanEdge[]
  // Every other repository whose manifests lead here.
  alsoUsedBy: string[]
  externals: ExternalLeaf[]
  // The scan stopped collecting this repository's externals at its cap: there are more.
  externalsMore: boolean
}

const lower = (s: string): string => s.toLowerCase()

/** The scan's repositories in tree order: each one after the repository that led to it. */
export function scanRows(result: ScanResult): ScanRow[] {
  const { nodes, edges } = result.tree
  const byParent = new Map<string, ScanNode[]>()
  for (const n of nodes) {
    if (n.treeParent === null) continue
    const key = lower(n.treeParent)
    byParent.set(key, [...(byParent.get(key) ?? []), n])
  }
  const roots = new Map(result.roots.map((r) => [lower(r.project), r]))
  const rows: ScanRow[] = []
  const visit = (n: ScanNode, depth: number): void => {
    const into = edges.filter((e) => lower(e.provider) === lower(n.project))
    const parent = n.treeParent === null ? null : lower(n.treeParent)
    rows.push({
      project: n.project,
      depth,
      node: n,
      root: roots.get(lower(n.project)),
      incoming: parent === null ? [] : into.filter((e) => lower(e.consumer) === parent),
      alsoUsedBy: [
        ...new Set(into.filter((e) => lower(e.consumer) !== parent).map((e) => e.consumer)),
      ],
      externals: n.externals,
      externalsMore: n.externalsTruncated,
    })
    for (const child of byParent.get(lower(n.project)) ?? []) visit(child, depth + 1)
  }
  for (const n of nodes) if (n.treeParent === null) visit(n, 0)
  return rows
}

/** The ticked repositories at the start: the project's own, with the role they have. */
export function initialSelection(
  members: readonly { repo: string; role: ProjectRepoRole }[],
  result: ScanResult,
): Record<string, ProjectRepoRole> {
  const found = new Set(result.tree.nodes.map((n) => lower(n.project)))
  return Object.fromEntries(
    members.filter((m) => found.has(lower(m.repo))).map((m) => [lower(m.repo), m.role]),
  )
}

/**
 * The ticks for a newly finished scan or a changed set (addendum 2026-11-05, E3): the members it
 * found with the role the set gives them now, as `initialSelection` has them, and every tick the
 * admin set in the dialog, role included, for a repository the result still offers. `basis` is the
 * set `previous` was derived from: a tick that only shows the role a member had there is the set's,
 * not the admin's, so the set's current role (or its absence) wins over it. A member tick whose role
 * differs from `basis` was changed in the dialog and is kept. A tick for a repository the result no
 * longer found is dropped.
 */
export function carrySelection(
  previous: Record<string, ProjectRepoRole>,
  basis: readonly { repo: string; role: ProjectRepoRole }[],
  members: readonly { repo: string; role: ProjectRepoRole }[],
  result: ScanResult,
): Record<string, ProjectRepoRole> {
  const found = new Set(result.tree.nodes.map((n) => lower(n.project)))
  const was = new Map(basis.map((m) => [lower(m.repo), m.role]))
  const out = initialSelection(members, result)
  for (const [key, role] of Object.entries(previous)) {
    if (found.has(key) && was.get(key) !== role) out[key] = role
  }
  return out
}

/**
 * The edges saved as build pairs: those between two repositories that are in the project after
 * the save (ticked now, or members already), one per consumer and provider.
 */
export function edgesToSave(
  result: ScanResult,
  selected: Record<string, ProjectRepoRole>,
  members: readonly { repo: string }[],
): { consumer: string; provider: string }[] {
  const inProject = new Set([...Object.keys(selected), ...members.map((m) => lower(m.repo))])
  const seen = new Set<string>()
  const out: { consumer: string; provider: string }[] = []
  for (const e of result.tree.edges) {
    if (!inProject.has(lower(e.consumer)) || !inProject.has(lower(e.provider))) continue
    const key = `${lower(e.consumer)} ${lower(e.provider)}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ consumer: e.consumer, provider: e.provider })
  }
  return out
}

/** The nodes the save writes: every ticked repository with its role, in tree order. */
export function nodesToSave(
  result: ScanResult,
  selected: Record<string, ProjectRepoRole>,
): { repo: string; role: ProjectRepoRole }[] {
  return result.tree.nodes
    .filter((n) => selected[lower(n.project)] !== undefined)
    .map((n) => ({ repo: n.project, role: selected[lower(n.project)] }))
}

const namespaceOf = (project: string): string => splitRepoPath(project).namespace

/**
 * The namespaces a namespace tick can add from (addendum 2026-11-05, E6): those of the rows that
 * are no member of the project, each once regardless of case (spelled as its first row spells it),
 * sorted. A path without a namespace offers none.
 */
export function offeredNamespaces(
  rows: readonly ScanRow[],
  members: readonly { repo: string }[],
): string[] {
  const memberSet = new Set(members.map((m) => lower(m.repo)))
  const out = new Map<string, string>()
  for (const r of rows) {
    const ns = namespaceOf(r.project)
    if (ns === '' || memberSet.has(lower(r.project)) || out.has(lower(ns))) continue
    out.set(lower(ns), ns)
  }
  return [...out.values()].sort(byName)
}

/**
 * The selection with every offered row of `namespace` ticked (addendum 2026-11-05, E6): rows the
 * scan found, directly in that namespace (any case), and no member. A new tick is read-only, as a
 * tick by hand; a row ticked already keeps its role.
 */
export function tickNamespace(
  rows: readonly ScanRow[],
  members: readonly { repo: string }[],
  selected: Record<string, ProjectRepoRole>,
  namespace: string,
): Record<string, ProjectRepoRole> {
  const memberSet = new Set(members.map((m) => lower(m.repo)))
  const next = { ...selected }
  for (const r of rows) {
    const key = lower(r.project)
    if (lower(namespaceOf(r.project)) !== lower(namespace) || memberSet.has(key)) continue
    next[key] = next[key] ?? 'read'
  }
  return next
}

/**
 * The rows that depend on a row and are offered for a tick (addendum 2026-11-05, E6), read from
 * the scan's edges alone: the consumers of an edge into it, and with `transitive` their consumers
 * in turn, each once (a cycle ends where it started). Only repositories the scan placed as rows,
 * and no member of the project; the walk still passes through a member. Sorted by name.
 *
 * The edges are turned around once, so asking for every row of a result walks each row's own
 * dependants only, not every edge again per row.
 */
export function dependantsIndex(
  result: ScanResult,
  members: readonly { repo: string }[],
): (project: string, transitive: boolean) => string[] {
  const rows = new Map(result.tree.nodes.map((n) => [lower(n.project), n.project]))
  const memberSet = new Set(members.map((m) => lower(m.repo)))
  const consumersOf = new Map<string, string[]>()
  for (const e of result.tree.edges) {
    const consumer = lower(e.consumer)
    if (!rows.has(consumer)) continue
    const provider = lower(e.provider)
    const list = consumersOf.get(provider)
    if (!list) consumersOf.set(provider, [consumer])
    else if (!list.includes(consumer)) list.push(consumer)
  }
  return (project, transitive) => {
    const seen = new Set([lower(project)])
    const found: string[] = []
    let frontier = [lower(project)]
    while (frontier.length > 0) {
      const next: string[] = []
      for (const provider of frontier) {
        for (const consumer of consumersOf.get(provider) ?? []) {
          if (seen.has(consumer)) continue
          seen.add(consumer)
          next.push(consumer)
          if (!memberSet.has(consumer)) found.push(rows.get(consumer)!)
        }
      }
      frontier = transitive ? next : []
    }
    return found.sort(byName)
  }
}

/** The offered dependants of one row; see `dependantsIndex`. */
export function offeredDependants(
  result: ScanResult,
  members: readonly { repo: string }[],
  project: string,
  transitive: boolean,
): string[] {
  return dependantsIndex(result, members)(project, transitive)
}

/**
 * The selection with every offered dependant of `project` ticked: new ticks are read-only, as one
 * by hand, and a row ticked already keeps its role.
 */
export function tickDependants(
  result: ScanResult,
  members: readonly { repo: string }[],
  selected: Record<string, ProjectRepoRole>,
  project: string,
  transitive: boolean,
): Record<string, ProjectRepoRole> {
  const next = { ...selected }
  for (const repo of offeredDependants(result, members, project, transitive)) {
    next[lower(repo)] = next[lower(repo)] ?? 'read'
  }
  return next
}
